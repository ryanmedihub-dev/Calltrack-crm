// Folds the duplicate leads the Meta intake created (phone has no unique index) into the lead that
// was already there. Run from backend/, after a mongodump, dry run first:
//   node scripts/mergeIntakeDuplicates.js --since=2026-12-20T14:30:00Z --dry-run
//   node scripts/mergeIntakeDuplicates.js --since=2026-12-20T14:30:00Z
// then both again with --include-touched, which also merges copies agents already worked on.
// Candidates: every 'meta-backfill' lead, and 'meta-webhook' leads inserted since --since, whose
// phone has another lead. One that anybody worked on is only listed without --include-touched. Safe to re-run.
// Prints counts and ids only.
const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const CallLog = require('../models/CallLog');
const { pickCanonical, foldLead, planEnquiry, applyPlan, enquiryOf, touchedBy, FOLD_FIELDS } = require('../lib/leadRefs');
const { settleEngagementAndStatus, AUTO_STATUSES } = require('../lib/applyCallToLead');

const BATCH = 500;
const isBackfill = (l) => l.importedBy === 'meta-backfill';

const LAST_CALL = ['lastCallAt', 'lastCallType', 'lastCallDuration', 'lastCallNote', 'lastCallSummary', 'lastCallEmployee', 'lastCallEmployeePhone', 'lastCallEngagement'];
const isAuto = (l) => AUTO_STATUSES.includes(l.status || 'new');

// What an agent's work on `copy` changes on `keep`. One update, so it lands whole or not at all.
function planWork(keep, copy) {
  const set = {};
  if ((copy.lastCallAt || 0) > (keep.lastCallAt || 0)) for (const k of LAST_CALL) if (copy[k] != null) set[k] = copy[k];
  if (copy.followUpDate && !keep.followUpDate) set.followUpDate = copy.followUpDate;
  if (copy.assignedTo && !keep.assignedTo) Object.assign(set, { assignedTo: copy.assignedTo, assignedAt: copy.assignedAt || null, assignedVia: copy.assignedVia || null });
  // A status an agent set by hand (booking_done, ...) can't be derived from calls, so it has to move too.
  if (!isAuto(copy) && isAuto(keep)) set.status = copy.status;

  const entries = (copy.changelog || []).map((c) => ({ ...c, details: { ...c.details, mergedFrom: copy._id } }));
  const merged = { changedByName: 'Lead intake', action: 'lead_merged', details: { mergedFrom: copy._id, assignedTo: copy.assignedTo || null, status: copy.status } };
  const update = {
    $inc: { attempts: copy.attempts || 0, connectedCallCount: copy.connectedCallCount || 0 },
    $max: { engagementScore: copy.engagementScore || 0 },
    $addToSet: { callLogs: { $each: copy.callLogs || [] }, tags: { $each: copy.tags || [] } },
    $push: { changelog: { $each: [...entries, merged] } },
    ...(copy.firstAttemptAt && { $min: { firstAttemptAt: copy.firstAttemptAt } }),
    ...(Object.keys(set).length && { $set: set }),
  };
  return {
    update,
    // Never counts the same copy's calls twice, should a failed run be repeated.
    filter: { _id: keep._id, $nor: [{ changelog: { $elemMatch: { action: 'lead_merged', 'details.mergedFrom': copy._id } } }] },
    ownerConflict: !!(copy.assignedTo && keep.assignedTo && String(copy.assignedTo) !== String(keep.assignedTo)),
    statusConflict: !isAuto(copy) && !isAuto(keep) && copy.status !== keep.status,
  };
}

// The copy is taken out FIRST, so a call synced from now on can only land on the lead that stays, and
// nothing that reached the copy before is missed. Put back if anything fails.
async function mergeWorkedLead(keepId, copyId, { dryRun }) {
  const keep = await Lead.findOne({ _id: keepId }).lean();
  const copy = keep && await (dryRun ? Lead.findOne({ _id: copyId }) : Lead.findOneAndDelete({ _id: copyId })).lean();
  if (!copy) return { deleted: false };
  const enquiry = planEnquiry(keep, enquiryOf(copy));
  const { filter, update, ownerConflict, statusConflict } = planWork(keep, copy);
  const result = { deleted: true, updated: true, repeat: enquiry.repeat, ownerConflict, statusConflict, keep, copy };
  if (dryRun) return { ...result, calls: await CallLog.countDocuments({ leadId: copyId }) };
  try {
    const { repeat } = await applyPlan(enquiry);
    await Lead.updateOne(filter, update);
    if (copy.engagement) await settleEngagementAndStatus(keepId, { key: copy.engagement, score: copy.engagementScore || 0 }, copy.engagementUpdatedAt || copy.lastCallAt);
    const calls = (await CallLog.updateMany({ leadId: copyId }, { $set: { leadId: keepId } })).modifiedCount;
    return { ...result, repeat, calls };
  } catch (err) {
    await Lead.collection.insertOne(copy);
    throw err;
  }
}

async function mergeIntakeDuplicates({ since, dryRun = true, includeTouched = false }) {
  const out = { candidates: 0, merged: 0, mergedAsRepeatEnquiry: 0, mergedTouched: 0, callsMoved: 0, canonicalLeadsUpdated: 0, skipped: {}, ownerConflicts: [], statusConflicts: [] };
  const updated = new Set();
  const skip = (reason, l) => { (out.skipped[reason] ||= []).push(String(l._id)); };

  const sinceId = mongoose.Types.ObjectId.createFromTime(Math.floor(since.getTime() / 1000));
  const found = await Lead.find({ $or: [{ importedBy: 'meta-backfill' }, { importedBy: 'meta-webhook', _id: { $gte: sinceId } }] }).select('phone').lean();
  const ids = new Set(found.map((l) => String(l._id)));
  const phones = [...new Set(found.map((l) => l.phone))];

  for (let i = 0; i < phones.length; i += BATCH) {
    const byPhone = new Map();
    for (const l of await Lead.find({ phone: { $in: phones.slice(i, i + BATCH) } }).select(FOLD_FIELDS).lean()) {
      byPhone.set(l.phone, [...(byPhone.get(l.phone) || []), l]);
    }
    for (const leads of byPhone.values()) {
      if (leads.length < 2) continue;
      const candidates = leads.filter((l) => ids.has(String(l._id)));
      out.candidates += candidates.length;
      // Live copies first: their enquiry must be logged before a backfill copy of it fills the canonical lead.
      candidates.sort((a, b) => isBackfill(a) - isBackfill(b) || (String(a._id) < String(b._id) ? -1 : 1));

      // The lead that stays: one from before the mistake, else a live one, else a backfill copy.
      const rank = (l) => (!ids.has(String(l._id)) ? 0 : isBackfill(l) ? 2 : 1);
      const best = Math.min(...leads.map(rank));
      const keep = pickCanonical(leads.filter((l) => rank(l) === best));

      for (const l of candidates) {
        if (l === keep) { skip('keptAsOnlyLead', l); continue; }
        const touched = touchedBy(l);
        if (touched && !includeTouched) { skip(touched, l); continue; }
        const r = touched ? await mergeWorkedLead(keep._id, l._id, { dryRun }) : await foldLead(keep._id, l, { dryRun });
        if (touched && r.deleted) { out.mergedTouched++; out.callsMoved += r.calls; }
        if (r.ownerConflict) out.ownerConflicts.push(`lead ${keep._id}: kept owner ${r.keep.assignedTo}, copy ${l._id} had ${r.copy.assignedTo}`);
        if (r.statusConflict) out.statusConflicts.push(`lead ${keep._id}: kept ${r.keep.status}, copy ${l._id} had ${r.copy.status}`);
        if (r.updated) updated.add(String(keep._id));
        if (r.repeat) out.mergedAsRepeatEnquiry++;
        if (r.deleted) out.merged++; else skip('changedMeanwhile', l);
      }
    }
  }
  out.canonicalLeadsUpdated = updated.size;
  return out;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const includeTouched = args.includes('--include-touched');
  const since = new Date(args.find((a) => a.startsWith('--since='))?.slice(8) || NaN);
  // Deletes leads, so a mistyped --dry-run must not turn into a real run.
  if (Number.isNaN(since.getTime()) || args.some((a) => !['--dry-run', '--include-touched'].includes(a) && !a.startsWith('--since='))) {
    console.error('Usage: node scripts/mergeIntakeDuplicates.js --since=<ISO time> [--include-touched] [--dry-run]');
    process.exit(1);
  }
  require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
  mongoose.set('autoIndex', false);
  mongoose.connect(process.env.MONGO_URI)
    .then(() => mergeIntakeDuplicates({ since, dryRun, includeTouched }))
    .then(({ ownerConflicts, statusConflicts, ...r }) => {
      console.log(dryRun ? 'DRY RUN, nothing written' : 'Done', { ...r, ownerConflicts: ownerConflicts.length, statusConflicts: statusConflicts.length, skipped: Object.fromEntries(Object.entries(r.skipped).map(([k, v]) => [k, v.length])) });
      for (const [reason, list] of Object.entries(r.skipped)) console.log(`skipped (${reason}):`, list.join(' '));
      for (const c of ownerConflicts) console.log('different owners, for a manager:', c);
      for (const c of statusConflicts) console.log('different statuses, for a manager:', c);
      return mongoose.disconnect();
    })
    .catch((err) => { console.error('Merge failed:', err.name, err.codeName || ''); process.exit(1); });
}

module.exports = { mergeIntakeDuplicates };
