const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const { protect, isManager, requireFullAccess, canAccessEmployee } = require('../middleware/auth');
const normalizePhone = require('../lib/normalizePhone');
const getPusher = require('../lib/pusher');
const { logAction } = require('../lib/audit');
const { normalizeExtraDetails } = require('../lib/normalizeExtraDetails');
const { normalizeMetaRef, normalizeWebRef, backfillTime, findLeads, recordRepeat, foldRace } = require('../lib/leadRefs');
const redis = require('../lib/redis');
const { emitOwnerLive } = require('../lib/liveEvents');
const { FEATURES } = require('../config/features');

// Feature gate. Registered before every handler in this file so one check closes the whole
// surface. 404 rather than 403: to a client this endpoint does not exist right now, which is
// also what the dashboard/app treat as "hide the feature" instead of "you lack permission".
// EXCEPTION: the Meta lead-ads webhook is NOT part of the pool feature — it is how leads get
// into the system at all, and Meta must keep receiving 200s or it will disable the
// subscription. It stays open.
router.use((req, res, next) => {
  if (FEATURES.LEAD_POOL) return next();
  if (req.path === '/meta-webhook') return next();
  return res.status(404).json({ success: false, error: 'Route not found' });
});

// Tunable because the right values depend on how the floor actually works, and these will be
// adjusted after watching real recycle volume for a week.
const RECYCLE_AFTER_MS      = 30 * 60 * 1000;  // grace period after claim / after a short call
const SHORT_CALL_MAX_SEC    = 60;              // a call at or under this didn't amount to a conversation
const MAX_RECYCLES          = 3;               // after this many, the lead sticks with its holder

// Statuses that mean a claimed lead is being worked successfully — the recycle sweep must
// never pull these back into the pool out from under the agent closing them.
const RECYCLE_PROTECTED_STATUSES = ['booking_done', 'converted', 'interested', 'follow_up'];

// ── Core design note ───────────────────────────────────────────────────────────
// Pool membership is not a stored flag: "in the pool" is `assignedTo: null` AND a status that
// still means "nobody has settled this lead yet". The full reasoning, and the definition itself,
// live in lib/poolFilter.js so the maintenance scripts that act on these leads share one source
// of truth with the screens that display them.
const { POOL_FILTER, MAX_POOL_ATTEMPTS } = require('../lib/poolFilter');
const { assignOverAttemptedLeadsToLastCaller } = require('../lib/assignToLastCaller');

// Just "unassigned", without the status narrowing above. Only for the manager oversight report,
// which exists precisely to surface leads that were worked while still unclaimed — narrowing it
// to POOL_FILTER would hide the strongest evidence of the behaviour it is meant to catch.
const UNASSIGNED_FILTER = { assignedTo: null };

// Indian mobile numbers: 10 digits starting 6-9, post-normalisation.
const PHONE_RE = /^[6-9]\d{9}$/;

const ALLOWED_SOURCES = ['Meta', 'WhatsApp', 'Instagram', 'Web Chat', 'Website', 'Referral', 'Excel Upload'];

const CHANNEL = 'lead-pool';

// Pusher is optional infrastructure (getPusher() returns null when unconfigured). A realtime
// outage must never fail the write that triggered it, so every broadcast is best-effort.
function broadcast(event, payload) {
  try {
    const pusher = getPusher();
    if (!pusher) return;
    pusher.trigger(CHANNEL, event, payload).catch(() => {});
  } catch {}
}

// Escapes user input before it reaches a $regex, so a search for "a+b" can't be parsed as a
// quantifier (or, with a pathological pattern, stall the query).
function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// GET /api/lead-pool — the pool itself.
// Deliberately `protect` and not `isManager`: the whole point is that agents browse it.
router.get('/', protect, async (req, res) => {
  try {
    const { search, source, tag, page = 1, limit = 30 } = req.query;
    const pageNum  = Math.max(1, parseInt(page) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit) || 30));

    const filter = { ...POOL_FILTER };
    if (source) filter.source = source;
    if (tag)    filter.tags = tag;
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: 'i' };
      filter.$or = [{ name: rx }, { phone: rx }];
    }

    const [leads, total] = await Promise.all([
      Lead.find(filter)
        // Least-worked first: every never-attempted lead, then the once-attempted, and so on.
        // A pool sorted purely by arrival buries the untouched numbers under whatever landed
        // most recently, so the same few leads get dialled repeatedly while others are never
        // called at all. `pooledAt` stays the tiebreaker WITHIN an attempt count, keeping the
        // old newest-first feel inside each band; `createdAt` covers rows predating pooledAt.
        // Backed by { assignedTo, status, attempts, pooledAt } — see models/Lead.js.
        .sort({ attempts: 1, pooledAt: -1, createdAt: -1 })
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        // extraDetails/metaRef.leadgenId ride along so the pool card can show budget and
        // timeline chips without a second round trip per lead. recycleCount/lastRecycledAt let
        // the card warn an agent that someone already tried this number and got nowhere.
        //
        // The call fields are the pool's link to the call log. Nothing new maintains them —
        // POST /api/calls/sync already links every synced call to a matching lead BY PHONE,
        // whether or not that lead was ever claimed, so a number dialled straight from an
        // agent's handset updates these on the pooled lead. They were simply never projected,
        // which is why Live Leads used to show no trace of calls made outside it.
        .select([
          'name phone email source city tags status pooledAt createdAt extraDetails',
          'metaRef.leadgenId recycleCount lastRecycledAt',
          'attempts connectedCallCount lastCallAt lastCallType lastCallDuration lastCallEmployee',
        ].join(' '))
        .lean(),
      Lead.countDocuments(filter),
    ]);

    return res.json({
      success: true,
      data: {
        leads,
        total,
        page: pageNum,
        pages: Math.ceil(total / limitNum) || 1,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

function csvEsc(v) { return `"${String(v ?? '').replace(/"/g, '""')}"`; }

// GET /api/lead-pool/export — CSV download of the whole open pool (not just the current page).
// Same filters as GET / (search/source/tag) so "export what I'm looking at" does what the Live
// Data page's export button implies. Streamed row-by-row rather than buffered, matching the
// existing GET /api/leads/export — the pool can run into the thousands and this must not hold
// the whole result set in memory to build one response.
router.get('/export', protect, async (req, res) => {
  try {
    const { search, source, tag } = req.query;
    const filter = { ...POOL_FILTER };
    if (source) filter.source = source;
    if (tag)    filter.tags = tag;
    if (search) {
      const rx = { $regex: escapeRegex(search), $options: 'i' };
      filter.$or = [{ name: rx }, { phone: rx }];
    }

    const filename = `open-lead-pool_${new Date().toISOString().slice(0, 10)}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);

    const header = [
      'Name', 'Phone', 'Email', 'Source', 'City', 'Tags', 'Status',
      'Attempts', 'Connected Calls', 'Last Call At', 'Last Call By',
      'Recycle Count', 'Waiting Since', 'Form Answers',
    ].join(',') + '\n';
    res.write(header);

    // Batched into ~64KB chunks before flushing — matches GET /api/leads/export's rationale:
    // cuts the res.write() call count drastically versus one write per row.
    const FLUSH_BYTES = 64 * 1024;
    let outBuf = '';

    const cursor = Lead.find(filter)
      // Same least-worked-first order as the listing, so the file reads in the order the screen
      // that produced it did.
      .sort({ attempts: 1, pooledAt: -1, createdAt: -1 })
      .select('name phone email source city tags status recycleCount pooledAt createdAt extraDetails attempts connectedCallCount lastCallAt lastCallEmployee')
      .lean()
      .cursor();

    for await (const doc of cursor) {
      const formAnswers = (doc.extraDetails || []).map((d) => `${d.label}: ${d.value}`).join(' | ');
      const waitingSince = doc.pooledAt || doc.createdAt;
      const line = [
        csvEsc(doc.name),
        doc.phone || '',
        csvEsc(doc.email),
        csvEsc(doc.source),
        csvEsc(doc.city),
        csvEsc((doc.tags || []).join('; ')),
        csvEsc(doc.status),
        doc.attempts || 0,
        doc.connectedCallCount || 0,
        doc.lastCallAt ? new Date(doc.lastCallAt).toLocaleString('en-IN') : '',
        csvEsc(doc.lastCallEmployee),
        doc.recycleCount || 0,
        waitingSince ? new Date(waitingSince).toLocaleString('en-IN') : '',
        csvEsc(formAnswers),
      ].join(',') + '\n';

      outBuf += line;
      if (outBuf.length >= FLUSH_BYTES) { res.write(outBuf); outBuf = ''; }
    }
    if (outBuf) res.write(outBuf);
    res.end();
  } catch (err) {
    if (!res.headersSent) return res.status(500).json({ success: false, error: err.message });
    res.end();
  }
});

// GET /api/lead-pool/stats
router.get('/stats', protect, async (req, res) => {
  try {
    // IST day boundary — the server runs UTC, so "today" has to be computed against
    // Asia/Kolkata or the counter rolls over at 5:30am local.
    const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
    const nowIST = new Date(Date.now() + IST_OFFSET_MS);
    nowIST.setUTCHours(0, 0, 0, 0);
    const todayStart = new Date(nowIST.getTime() - IST_OFFSET_MS);

    const [available, claimedToday, recycledToday, bySource, oldest] = await Promise.all([
      Lead.countDocuments(POOL_FILTER),
      Lead.countDocuments({ claimedAt: { $gte: todayStart } }),
      Lead.countDocuments({ lastRecycledAt: { $gte: todayStart } }),
      Lead.aggregate([
        { $match: POOL_FILTER },
        { $group: { _id: { $ifNull: ['$source', 'Unknown'] }, count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $project: { _id: 0, source: '$_id', count: 1 } },
      ]),
      Lead.find(POOL_FILTER).sort({ pooledAt: 1, createdAt: 1 }).select('pooledAt createdAt').limit(1).lean(),
    ]);

    return res.json({
      success: true,
      data: {
        available,
        claimedToday,
        recycledToday,
        bySource,
        oldestWaitingSince: oldest[0] ? (oldest[0].pooledAt || oldest[0].createdAt) : null,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/lead-pool/attempts-by-employee — who has been calling pool leads without claiming
// them. A lead stays in the pool (assignedTo: null) until someone taps "Attend", but the call
// sync auto-links any call to a matching lead by phone number regardless of assignment — so an
// employee can dial a pool number straight from their phone and rack up attempts on a lead that
// never shows as theirs. Managers use this to see who's actually working the pool.
router.get('/attempts-by-employee', protect, isManager, async (req, res) => {
  try {
    const rows = await Lead.aggregate([
      { $match: { ...UNASSIGNED_FILTER, attempts: { $gt: 0 } } },
      { $unwind: '$changelog' },
      { $match: { 'changelog.action': 'call_linked' } },
      {
        $group: {
          _id:           '$changelog.changedBy',
          employeeName:  { $first: '$changelog.changedByName' },
          attempts:      { $sum: 1 },
          leadIds:       { $addToSet: '$_id' },
          lastAttemptAt: { $max: '$changelog.changedAt' },
        },
      },
      ...(req.teamIds ? [{ $match: { _id: { $in: req.teamIds } } }] : []),
      {
        $project: {
          _id: 0,
          employeeId:   '$_id',
          employeeName: 1,
          attempts:     1,
          leadsTouched: { $size: '$leadIds' },
          lastAttemptAt: 1,
        },
      },
      { $sort: { attempts: -1 } },
    ]);

    return res.json({ success: true, data: rows });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/lead-pool/my-claims — what this agent has taken, newest first.
router.get('/my-claims', protect, async (req, res) => {
  try {
    const limitNum = Math.min(100, Math.max(1, parseInt(req.query.limit) || 25));
    const leads = await Lead.find({ claimedBy: req.user._id })
      .sort({ claimedAt: -1 })
      .limit(limitNum)
      .select('name phone source city tags status claimedAt lastCallAt attempts extraDetails recycleCount lastRecycledAt recycleLocked')
      .lean();
    return res.json({ success: true, data: leads });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/lead-pool/:id/claim — "Attend Lead".
router.post('/:id/claim', protect, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, error: 'Lead not found', code: 'NOT_FOUND' });
    }

    // The entire concurrency story is POOL_FILTER being part of the *filter*: MongoDB decides
    // which of two simultaneous taps wins, atomically. Splitting this into a find() followed by
    // a save() would reintroduce exactly the race this design exists to remove. The status half
    // of POOL_FILTER matters here too — a phone still showing a stale pool card must not be able
    // to claim a lead that has since been driven to 'interested' by whoever actually called it.
    const lead = await Lead.findOneAndUpdate(
      { _id: req.params.id, ...POOL_FILTER },
      {
        $set: {
          assignedTo: req.user._id,
          claimedAt:  new Date(),
          claimedBy:  req.user._id,
          pooledAt:   null,
        },
        $push: {
          changelog: {
            changedBy:     req.user._id,
            changedByName: req.user.name,
            action:        'assigned',
            details:       { source: 'lead_pool_claim' },
          },
        },
      },
      { new: true }
    );

    if (!lead) {
      // Distinguish the failure modes so the app can say something true and self-correct,
      // instead of showing a generic error the agent will just retry into the same wall.
      const current = await Lead.findById(req.params.id).select('assignedTo status').lean();
      if (!current) return res.status(404).json({ success: false, error: 'Lead not found', code: 'NOT_FOUND' });
      return current.assignedTo
        ? res.status(409).json({ success: false, error: 'This lead was just claimed by someone else', code: 'ALREADY_CLAIMED' })
        // Unassigned but no longer pool-eligible: somebody already worked this number without
        // claiming it. Same 409/self-correct handling on the client, different explanation.
        : res.status(409).json({ success: false, error: 'This lead has already been worked and is no longer open', code: 'ALREADY_CLAIMED' });
    }

    await logAction(req, 'lead.claim', {
      entity: 'Lead',
      entityId: lead._id,
      details: { name: lead.name, phone: lead.phone, source: lead.source },
    });

    broadcast('lead_claimed', {
      leadId: lead._id.toString(),
      claimedBy: req.user._id.toString(),
      claimedByName: req.user.name,
    });

    return res.json({ success: true, data: lead, message: 'Lead assigned to you' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/lead-pool/:id/release — put a lead back. Manager, or the current owner.
router.post('/:id/release', protect, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, error: 'Lead not found', code: 'NOT_FOUND' });
    }
    const lead = await Lead.findById(req.params.id);
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found', code: 'NOT_FOUND' });

    if (!lead.assignedTo || !canAccessEmployee(req, lead.assignedTo)) {
      return res.status(403).json({ success: false, error: 'Access denied' });
    }

    lead.assignedTo = null;
    lead.claimedAt  = null;
    lead.claimedBy  = null;
    // Re-stamped rather than restored, so a released lead surfaces at the top of the pool as
    // newly available instead of sinking under everything imported since it was created.
    lead.pooledAt   = new Date();
    lead.changelog.push({
      changedBy:     req.user._id,
      changedByName: req.user.name,
      action:        'updated',
      details:       { source: 'lead_pool_release' },
    });
    await lead.save();

    await logAction(req, 'lead.release', { entity: 'Lead', entityId: lead._id, details: { name: lead.name } });
    broadcast('lead_added', { leadId: lead._id.toString(), name: lead.name, source: lead.source });

    return res.json({ success: true, data: lead, message: 'Lead returned to the pool' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/lead-pool/push — manager pushes existing leads back into the pool in bulk.
router.post('/push', protect, requireFullAccess, async (req, res) => {
  try {
    const { leadIds } = req.body;
    if (!Array.isArray(leadIds) || leadIds.length === 0) {
      return res.status(400).json({ success: false, error: 'leadIds array required' });
    }
    const ids = leadIds.filter((id) => mongoose.Types.ObjectId.isValid(id));
    if (!ids.length) return res.status(400).json({ success: false, error: 'No valid lead ids' });

    const result = await Lead.updateMany(
      { _id: { $in: ids } },
      {
        $set: { assignedTo: null, claimedAt: null, claimedBy: null, pooledAt: new Date() },
        $push: {
          changelog: {
            changedBy:     req.user._id,
            changedByName: req.user.name,
            action:        'updated',
            details:       { source: 'lead_pool_push' },
          },
        },
      }
    );

    await logAction(req, 'lead.pool_push', { entity: 'Lead', details: { count: result.modifiedCount } });
    broadcast('pool_refreshed', { pushed: result.modifiedCount });

    return res.json({
      success: true,
      data: { pushed: result.modifiedCount },
      message: `${result.modifiedCount} lead(s) pushed to the pool`,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/lead-pool/:id/lock — manager stops a lead from ever auto-recycling again, without
// waiting for it to hit MAX_RECYCLES.
router.post('/:id/lock', protect, requireFullAccess, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, error: 'Lead not found', code: 'NOT_FOUND' });
    }
    const lead = await Lead.findByIdAndUpdate(
      req.params.id,
      {
        $set: { recycleLocked: true },
        $push: {
          changelog: {
            changedBy:     req.user._id,
            changedByName: req.user.name,
            action:        'updated',
            details:       { source: 'recycle_lock' },
          },
        },
      },
      { new: true }
    );
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found', code: 'NOT_FOUND' });
    return res.json({ success: true, data: lead, message: 'Lead will no longer auto-recycle' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// POST /api/lead-pool/:id/unlock — manager lets a capped-out or manually-pinned lead recycle again.
router.post('/:id/unlock', protect, requireFullAccess, async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(404).json({ success: false, error: 'Lead not found', code: 'NOT_FOUND' });
    }
    const lead = await Lead.findByIdAndUpdate(
      req.params.id,
      {
        $set: { recycleLocked: false },
        $push: {
          changelog: {
            changedBy:     req.user._id,
            changedByName: req.user.name,
            action:        'updated',
            details:       { source: 'recycle_unlock' },
          },
        },
      },
      { new: true }
    );
    if (!lead) return res.status(404).json({ success: false, error: 'Lead not found', code: 'NOT_FOUND' });
    return res.json({ success: true, data: lead, message: 'Lead can recycle again' });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ── Auto-recycle sweep ─────────────────────────────────────────────────────────
// Exported and run on a timer from server.js (not mounted as a route) — see the scheduling
// comment there for why it's a plain setInterval guarded to a single PM2 worker.
//
// A lead qualifies when it is claimed, unlocked, not being worked successfully, and either:
//   1. no call has happened since it was claimed, and the grace period has elapsed since claim, or
//   2. the most recent call came AFTER the claim, was short, and the grace period has elapsed
//      since that call.
//
// The `claimedAt <= cutoff` pre-filter below is a sound superset for both branches: branch 2
// requires `lastCallAt > claimedAt` AND `now - lastCallAt > RECYCLE_AFTER_MS`, which together
// imply `now - claimedAt > RECYCLE_AFTER_MS` too. So narrowing on claimedAt alone via the
// {recycleLocked, claimedAt} index never drops a real candidate, while keeping the sweep an
// index range scan instead of a collection scan.
async function runRecycleSweep() {
  const now = new Date();
  const cutoff = new Date(now.getTime() - RECYCLE_AFTER_MS);

  const candidates = await Lead.find({
    recycleLocked: false,
    claimedAt: { $ne: null, $lte: cutoff },
    assignedTo: { $ne: null },
    status: { $nin: RECYCLE_PROTECTED_STATUSES },
    // Recycling returns a lead to the pool, and a lead past MAX_POOL_ATTEMPTS is not poolable —
    // so recycling one would only unassign it into a place it cannot appear. Worse, the
    // auto-assign sweep would hand it straight back to the same last caller on its next tick and
    // the two sweeps would trade the lead every few minutes, inflating recycleCount until it hit
    // the cap. This bound is what keeps them from fighting over the same lead.
    attempts: { $lte: MAX_POOL_ATTEMPTS },
    $and: [
      // No future follow-up — a lead with a scheduled callback is being worked, not stalled.
      { $or: [{ followUpDate: null }, { followUpDate: { $exists: false } }, { followUpDate: { $lte: now } }] },
      // Never recycle off the back of a genuine connected conversation — only a lead whose most
      // recently recorded call was short (or that has never connected at all) is a candidate.
      { $or: [{ connectedCallCount: { $lte: 0 } }, { lastCallDuration: { $lte: SHORT_CALL_MAX_SEC } }] },
    ],
  })
    .select('_id assignedTo claimedAt lastCallAt lastCallDuration recycleCount')
    .lean();

  const ops = [];
  for (const lead of candidates) {
    const { claimedAt, lastCallAt, lastCallDuration } = lead;
    // Critical: a lead recycled once already carries the PREVIOUS holder's call in lastCallAt/
    // lastCallDuration. Comparing lastCallAt to claimedAt is what stops the new holder from
    // being punished for a call they didn't make — without it, every re-claimed lead would look
    // like an instant short-call recycle and blow through MAX_RECYCLES in one sweep.
    const callSinceClaim = lastCallAt && claimedAt && lastCallAt.getTime() > claimedAt.getTime();

    let reason = null;
    if (!callSinceClaim) {
      if (now.getTime() - claimedAt.getTime() > RECYCLE_AFTER_MS) reason = 'no_call';
    } else if ((lastCallDuration || 0) <= SHORT_CALL_MAX_SEC) {
      if (now.getTime() - lastCallAt.getTime() > RECYCLE_AFTER_MS) reason = 'short_call';
    }
    if (!reason) continue;

    const nextCount = (lead.recycleCount || 0) + 1;
    const willLock = nextCount >= MAX_RECYCLES;
    const setFields = { lastRecycledAt: now, recycleLocked: willLock };
    // Capped out: stays with whoever holds it rather than pooling a 4th time.
    if (!willLock) {
      setFields.assignedTo = null;
      setFields.claimedAt  = null;
      setFields.claimedBy  = null;
      setFields.pooledAt   = now;
    }

    ops.push({
      updateOne: {
        // recycleLocked: false re-checked at write time so a manager's lock/unlock click
        // racing with this sweep can't be clobbered by a stale read.
        filter: { _id: lead._id, recycleLocked: false },
        update: {
          $set: setFields,
          $inc: { recycleCount: 1 },
          $push: {
            changelog: {
              changedByName: 'Auto-recycle',
              action:        'assigned',
              details: {
                source:           'auto_recycle',
                reason,
                previousAssignee: lead.assignedTo,
                recycleCount:     nextCount,
                locked:           willLock,
              },
            },
          },
        },
      },
    });
  }

  if (!ops.length) return { candidates: candidates.length, recycled: 0 };

  const result = await Lead.bulkWrite(ops, { ordered: false });
  broadcast('pool_refreshed', { recycled: result.modifiedCount });
  return { candidates: candidates.length, recycled: result.modifiedCount };
}

// ── Auto-assign sweep ──────────────────────────────────────────────────────────
// Exported and run on the same timer as the recycle sweep (see server.js). Gives an owner to
// every unassigned lead that has been dialled more than MAX_POOL_ATTEMPTS times, so those leads
// end up with the person already working them rather than sitting unassigned and — because
// POOL_FILTER also caps attempts — invisible.
//
// POOL_FILTER is what guarantees an over-attempted lead never shows on the board; this is what
// stops it being orphaned. The filter is the correctness boundary, this is the cleanup.
async function runAutoAssignSweep() {
  const result = await assignOverAttemptedLeadsToLastCaller({ minAttempts: MAX_POOL_ATTEMPTS });
  if (result.assigned) {
    broadcast('pool_refreshed', { autoAssigned: result.assigned });
  }
  return result;
}

// ── Meta lead-ads webhook ──────────────────────────────────────────────────────
// Meta can't present a JWT, so these two routes sit outside `protect` and are gated by a
// shared secret instead. Both default CLOSED: if the env var is unset the endpoint rejects
// everything rather than silently accepting anonymous writes.
function verifyWebhookToken(req, res) {
  const expected = process.env.META_WEBHOOK_TOKEN;
  if (!expected) {
    res.status(503).json({ success: false, error: 'Webhook not configured' });
    return false;
  }
  const provided = req.headers['x-webhook-token'] || req.query.token;
  if (provided !== expected) {
    res.status(401).json({ success: false, error: 'Invalid webhook token' });
    return false;
  }
  return true;
}

// GET — Meta's subscription handshake. Echoes hub.challenge back verbatim.
router.get('/meta-webhook', (req, res) => {
  const expected = process.env.META_VERIFY_TOKEN;
  if (!expected) return res.status(503).send('Webhook not configured');
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === expected) return res.status(200).send(challenge);
  return res.sendStatus(403);
});

// POST — ingest one lead, or a batch under { leads: [...] }.
router.post('/meta-webhook', async (req, res) => {
  if (!verifyWebhookToken(req, res)) return;
  try {
    const body = req.body || {};
    const incoming = Array.isArray(body.leads) ? body.leads : [body];

    // Historical re-send. Strictly `true`, on the lead or on the whole batch.
    const isBackfill = (raw) => raw?.backfill === true || body.backfill === true;
    const isWebBackfill = (raw) => isBackfill(raw) && raw?.source === 'Website';
    // Checked before anything is written, so a refused batch can be fixed and sent again whole.
    for (const [i, raw] of incoming.entries()) {
      const { error } = isWebBackfill(raw) ? backfillTime(raw.createdTime) : {};
      if (error) return res.status(400).json({ success: false, error: Array.isArray(body.leads) ? `leads[${i}]: ${error}` : error });
    }

    let inserted = 0, duplicates = 0, reEnquiries = 0, backfilled = 0, backfillInserted = 0, invalid = 0;
    const insertedBySource = {};

    for (const raw of incoming) {
      const phone = normalizePhone(raw.phone || raw.phone_number || raw.mobile || '');
      if (!phone || !PHONE_RE.test(phone)) { invalid++; continue; }

      const extraDetails = normalizeExtraDetails(raw.extraDetails || raw.extra_details);
      const metaRef = normalizeMetaRef(raw.meta);
      const webRef = normalizeWebRef(raw.web);
      // Whitelisted rather than passed through: source drives the pool's filter dropdown and its
      // bySource stats, so one typo in a caller would permanently add a junk facet.
      const source = ALLOWED_SOURCES.includes(raw.source) ? raw.source : 'Meta';
      const now = new Date();
      const backfill = isBackfill(raw), webBackfill = isWebBackfill(raw);
      // A backfilled lead keeps its own time, or it would show up as waiting since today.
      const at = webBackfill ? backfillTime(raw.createdTime, now).at : backfill && metaRef?.createdTime <= now ? metaRef.createdTime : now;

      const lockKey = redis.key('lead-intake', phone);
      const locked = await redis.lock(lockKey, 5000);
      try {
        let leads = await findLeads(phone);
        let created = null;
        if (!leads.length) {
          try {
            created = await Lead.create({
              name:   raw.name || raw.full_name || phone,
              phone,
              email:  raw.email || undefined,
              city:   raw.city || raw.location || undefined,
              source,
              importedBy: webBackfill ? 'website-backfill' : backfill ? 'meta-backfill' : 'meta-webhook',
              // Always unassigned: that's what puts it in the pool.
              assignedTo: null,
              pooledAt:   at,
              createdAt:  at,
              extraDetails,
              enquiryCount: 1,
              lastEnquiryAt: at,
              ...(metaRef ? { metaRef } : {}),
              ...(webRef ? { webRef } : {}),
            });
          } catch (err) {
            if (err.code !== 11000) throw err; // only where phone has a unique index
            leads = await findLeads(phone);
          }
        }

        // Enrich only — never re-pool or re-assign: touching assignedTo/pooledAt/status would
        // take an actively-worked lead away from its owner mid-conversation.
        const failed = (value) => (e) => {
          console.error('[meta-webhook] repeat enquiry not recorded:', e.name, e.code || '');
          return value;
        };
        const repeat = created
          ? await foldRace(phone, created._id).catch(failed(undefined))
          : await recordRepeat(leads, { source, metaRef, webRef, extraDetails, now, fillOnly: backfill }).catch(failed(null)); // null: must not be reported as backfilled

        if (created && repeat === undefined) {
          inserted++;
          if (backfill) backfillInserted++;
          else insertedBySource[source] = (insertedBySource[source] || 0) + 1;
        } else if (backfill && repeat !== null) backfilled++;
        else if (repeat) reEnquiries++;
        else duplicates++;
      } catch {
        invalid++;
      } finally {
        if (locked) await redis.del(lockKey);
      }
    }

    if (inserted) broadcast('lead_added', { count: inserted, source: 'Meta' });
    for (const [source, count] of Object.entries(insertedBySource)) emitOwnerLive('lead_created', { count, source });
    if (backfillInserted) emitOwnerLive('lead_backfilled', { count: backfillInserted });
    if (reEnquiries) emitOwnerLive('lead_re_enquiry', { count: reEnquiries });

    return res.json({
      success: true,
      data: { inserted, duplicates, reEnquiries, backfilled, invalid, total: incoming.length },
      message: `${inserted} lead(s) added to the pool`,
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// router is a function (express.Router()), so it can carry the sweep alongside the routes
// without changing the `app.use('/api/lead-pool', leadPoolRoutes)` mount in server.js.
router.runRecycleSweep = runRecycleSweep;
router.runAutoAssignSweep = runAutoAssignSweep;

module.exports = router;
