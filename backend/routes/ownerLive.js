// GET /api/owner-live/{leads,campaigns,calls} — live figures for ryan-crm's owner panel, read with
// CALLBY_SERVICE_TOKEN. Read-only. from/to are IST days (YYYY-MM-DD), default today, at most 92 days.
const express = require('express');
const router = express.Router();
const Lead = require('../models/Lead');
const CallLog = require('../models/CallLog');
const User = require('../models/User');
const { protect, requireFullAccess } = require('../middleware/auth');
const { tlNameMatch } = require('../lib/tlFilter');
const { parseRange } = require('../lib/istDay');
const { cached } = require('../lib/cache');

const MINUTE = 60_000, MAX_PHONES = 10_000, TZ = 'Asia/Kolkata';
const round1 = (n) => (n === null || n === undefined ? null : Math.round(n * 10) / 10);
const count = (cond) => ({ $sum: { $cond: [cond, 1, 0] } });

// ── Shared lead expressions ──
const has = (path) => ({ $gt: [path, ''] }); // a non-empty string; null and missing sort below ''
// `attempts` also counts: leads called before firstAttemptAt existed, until the backfill has run.
const ATTEMPTED = { $or: [{ $gt: ['$firstAttemptAt', null] }, { $gt: ['$attempts', 0] }] };
const NOT_ATTEMPTED = { firstAttemptAt: null, attempts: { $in: [0, null] } };
// Called before it reached us (imported later the same day) = 0 minutes, not a negative wait.
const MINUTES_TO_FIRST = { $cond: [{ $gt: ['$firstAttemptAt', null] }, { $max: [0, { $divide: [{ $subtract: ['$firstAttemptAt', '$createdAt'] }, MINUTE] }] }, null] };
const PLATFORM = { $switch: {
  branches: [
    { case: has('$metaRef.campaignId'), then: 'Meta' },
    { case: { $in: ['$webRef.platform', ['Google', 'Meta']] }, then: '$webRef.platform' },
    { case: { $or: [has('$metaRef.leadgenId'), { $eq: ['$source', 'Meta'] }] }, then: 'Meta' },
  ],
  default: 'Unknown',
} };

// One value as a plain string: ?source[$ne]=x must never reach a Mongo filter.
const str = (v) => (typeof v === 'string' ? v.trim() : '');

const endpoint = (name, build) => async (req, res) => {
  try {
    const q = Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, str(v)]).filter(([, v]) => v));
    const range = parseRange(q);
    const data = await cached(['owner-live', name, { ...q, from: range.from, to: range.to }], 15, () => build(q, range));
    return res.json({ success: true, data });
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ success: false, error: err.message });
    console.error(`[owner-live/${name}]`, err.name, err.codeName || '');
    return res.status(500).json({ success: false, error: 'Could not read live data' });
  }
};

function campaignOf({ metaRef: m, webRef: w }) {
  if (m?.campaignId) return { platform: 'Meta', id: m.campaignId, name: m.campaignName || null, adsetName: m.adsetName || null, adName: m.adName || null };
  if (w?.campaignId || w?.utmCampaign) return { platform: w.platform, id: w.campaignId || null, name: w.campaignId ? null : w.utmCampaign, adsetName: null, adName: null };
  return null;
}

async function buildLeads(q, { from, to, start, end }, now = new Date()) {
  const match = { createdAt: { $gte: start, $lt: end } };
  if (q.source) match.source = q.source === 'Unknown' ? { $in: [null, '', 'Unknown'] } : q.source;
  if (q.status) match.status = q.status;
  if (q.campaignId) match.$or = [{ 'metaRef.campaignId': q.campaignId }, { 'webRef.campaignId': q.campaignId }];
  if (q.attempted === 'no') Object.assign(match, NOT_ATTEMPTED);
  if (q.attempted === 'yes') match.$nor = [NOT_ATTEMPTED];
  const limit = Math.min(500, Math.max(1, parseInt(q.limit, 10) || 300));
  const waitingOver = (min) => count({ $and: [{ $not: [ATTEMPTED] }, { $lt: ['$createdAt', new Date(now - min * MINUTE)] }] });

  const [{ summary: [s = {}], sources, platforms, page }] = await Lead.aggregate([
    { $match: match },
    { $project: { // leads are fat (changelog, callLogs): keep only what is shown
      name: 1, phone: 1, city: 1, source: 1, createdAt: 1, status: 1, engagement: 1, engagementScore: 1, attempts: 1, connectedCallCount: 1,
      firstAttemptAt: 1, lastCallAt: 1, lastCallDuration: 1, assignedTo: 1, enquiryCount: 1, lastEnquiryAt: 1, importedBy: 1, metaRef: 1, webRef: 1,
      livePlatform: PLATFORM, minutes: MINUTES_TO_FIRST,
    } },
    ...(q.platform ? [{ $match: { livePlatform: q.platform } }] : []),
    { $facet: {
      summary: [{ $group: {
        _id: null, total: { $sum: 1 }, attempted: count(ATTEMPTED),
        waitingOver15: waitingOver(15), waitingOver60: waitingOver(60),
        connected: count({ $gt: ['$connectedCallCount', 0] }), interestedPlus: count({ $gte: ['$engagementScore', 4] }),
        reEnquiries: count({ $gt: ['$enquiryCount', 1] }), avg: { $avg: '$minutes' }, minutes: { $push: '$minutes' },
      } }],
      sources: [{ $group: { _id: { $cond: [has('$source'), '$source', 'Unknown'] }, n: { $sum: 1 } } }, { $sort: { n: -1, _id: 1 } }],
      platforms: [{ $group: { _id: '$livePlatform', n: { $sum: 1 } } }],
      page: [{ $sort: { createdAt: -1 } }, { $limit: limit }],
    } },
  ]).allowDiskUse(true);

  const agents = new Map((await User.find({ _id: { $in: [...new Set(page.map((l) => l.assignedTo).filter(Boolean).map(String))] } })
    .select('name tlName ryanEmployeeCode').lean()).map((u) => [String(u._id), u]));
  const mins = (s.minutes || []).filter((m) => m !== null).sort((a, b) => a - b), mid = mins.length >> 1;
  const byKey = (rows) => Object.fromEntries(rows.map((r) => [r._id, r.n]));
  const total = s.total || 0, attempted = s.attempted || 0;
  return {
    range: { from, to },
    summary: {
      total, attempted, notAttempted: total - attempted, waitingOver15: s.waitingOver15 || 0, waitingOver60: s.waitingOver60 || 0,
      avgMinutesToFirstAttempt: round1(s.avg), medianMinutesToFirstAttempt: mins.length ? round1(mins.length % 2 ? mins[mid] : (mins[mid - 1] + mins[mid]) / 2) : null,
      connected: s.connected || 0, interestedPlus: s.interestedPlus || 0,
      bySource: byKey(sources), byPlatform: { Meta: 0, Google: 0, Unknown: 0, ...byKey(platforms) }, reEnquiries: s.reEnquiries || 0,
    },
    leads: page.map((l) => {
      const a = l.assignedTo && agents.get(String(l.assignedTo));
      const called = Boolean(l.firstAttemptAt) || l.attempts > 0;
      return {
        id: String(l._id), name: l.name, phone: l.phone, city: l.city || null, source: l.source || null, createdAt: l.createdAt,
        campaign: campaignOf(l),
        firstAttemptAt: l.firstAttemptAt || null, minutesToFirstAttempt: round1(l.minutes), minutesWaiting: called ? null : Math.max(0, Math.floor((now - l.createdAt) / MINUTE)),
        attempts: l.attempts || 0, connectedCallCount: l.connectedCallCount || 0, status: l.status, engagement: l.engagement || null,
        lastCallAt: l.lastCallAt || null, lastCallDuration: l.lastCallDuration || 0,
        agent: a ? { id: String(a._id), name: a.name, team: a.tlName || null, ryanEmployeeCode: a.ryanEmployeeCode || null } : null,
        enquiryCount: l.enquiryCount || 1, lastEnquiryAt: l.lastEnquiryAt || null, importedBy: l.importedBy || null,
      };
    }),
  };
}

async function buildCampaigns(q, { from, to, start, end }) {
  const withPhones = q.includePhones === '1', status = (s) => count({ $eq: ['$status', s] });
  const rows = await Lead.aggregate([
    { $match: { createdAt: { $gte: start, $lt: end } } },
    { $project: {
      phone: 1, createdAt: 1, status: 1, engagementScore: 1, attempts: 1, connectedCallCount: 1, firstAttemptAt: 1, minutes: MINUTES_TO_FIRST, livePlatform: PLATFORM,
      name: { $cond: [has('$metaRef.campaignName'), { at: '$createdAt', name: '$metaRef.campaignName' }, null] },
      key: { $switch: {
        branches: [
          { case: has('$metaRef.campaignId'), then: { platform: 'Meta', id: '$metaRef.campaignId' } },
          { case: { $and: [has('$webRef.campaignId'), { $in: ['$webRef.platform', ['Google', 'Meta']] }] }, then: { platform: '$webRef.platform', id: '$webRef.campaignId' } },
        ],
        default: { platform: 'source', id: { $cond: [has('$source'), '$source', 'Unknown'] } },
      } },
    } },
    ...(q.platform ? [{ $match: { livePlatform: q.platform } }] : []),
    { $group: {
      _id: '$key', name: { $max: '$name' }, // the newest non-empty one
      leads: { $sum: 1 }, attempted: count(ATTEMPTED), connected: count({ $gt: ['$connectedCallCount', 0] }), interestedPlus: count({ $gte: ['$engagementScore', 4] }),
      followUp: status('follow_up'), notInterested: status('not_interested'), bookingDone: status('booking_done'), converted: status('converted'), lost: status('lost'),
      avg: { $avg: '$minutes' }, ...(withPhones && { phoneLeads: { $push: { phone: '$phone', leadAt: '$createdAt' } } }),
    } },
    { $sort: { leads: -1, _id: 1 } },
  ]).allowDiskUse(true);

  let left = MAX_PHONES, truncated = false;
  const campaigns = rows.map(({ _id, name, avg, phoneLeads, ...n }) => {
    const bySource = _id.platform === 'source', row = {
      key: `${_id.platform}:${_id.id}`, platform: bySource ? null : _id.platform, campaignId: bySource ? null : _id.id, campaignName: bySource ? null : name?.name || null,
      ...n, notAttempted: n.leads - n.attempted, avgMinutesToFirstAttempt: round1(avg),
    };
    if (withPhones) {
      row.phoneLeads = phoneLeads.slice(0, left); // one per lead, so a phone with two leads is here twice
      row.phones = row.phoneLeads.map((p) => p.phone);
      truncated ||= row.phones.length < phoneLeads.length;
      left -= row.phones.length;
    }
    return row;
  });
  return { range: { from, to }, campaigns, ...(withPhones && { truncated }) };
}

const CONNECTED = { $and: [{ $in: ['$callType', ['incoming', 'outgoing']] }, { $gt: ['$duration', 0] }] };
const CALL_TOTALS = { calls: { $sum: 1 }, connected: count(CONNECTED), talkSec: { $sum: { $ifNull: ['$duration', 0] } } };
const typeCount = (t) => count({ $eq: ['$callType', t] });

async function buildCalls(q, { from, to, start, end, days }) {
  const match = { timestamp: { $gte: start, $lt: end } };
  const people = { role: 'employee', isActive: true, isDeleted: { $ne: true } };
  if (q.team) {
    people.tlName = tlNameMatch(q.team);
    match.employeeId = { $in: await User.distinct('_id', { role: 'employee', tlName: people.tlName }) };
  }
  const recentMatch = { ...match };
  if (q.since) {
    const since = new Date(q.since);
    if (Number.isNaN(since.getTime())) throw Object.assign(new Error('"since" must be a date and time'), { status: 400 });
    if (since >= start) recentMatch.timestamp = { $gt: since, $lt: end };
  }
  const hourOf = (path) => ({ $hour: { date: path, timezone: TZ } });

  const [[s = {}], [numbers], hours, perAgent, leadHours, employees, recent] = await Promise.all([
    CallLog.aggregate([{ $match: match }, { $group: { _id: null, ...CALL_TOTALS, outgoing: typeCount('outgoing'), incoming: typeCount('incoming'), missed: typeCount('missed'), rejected: typeCount('rejected') } }]),
    CallLog.aggregate([{ $match: match }, { $group: { _id: '$contactNumber' } }, { $count: 'n' }]).allowDiskUse(true),
    CallLog.aggregate([{ $match: match }, { $group: { _id: hourOf('$timestamp'), ...CALL_TOTALS } }]),
    CallLog.aggregate([{ $match: match }, { $group: { _id: '$employeeId', ...CALL_TOTALS, lastCallAt: { $max: '$timestamp' } } }]),
    days === 1 ? Lead.aggregate([{ $match: { createdAt: { $gte: start, $lt: end } } }, { $group: { _id: hourOf('$createdAt'), n: { $sum: 1 } } }]) : null,
    User.find(people).select('name tlName ryanEmployeeCode dailyTarget').lean(),
    CallLog.find(recentMatch).sort({ timestamp: -1 }).limit(50).select('employeeId callType duration timestamp engagement contactNumber contactName leadId')
      .populate('employeeId', 'name').populate('leadId', 'name').lean(),
  ]);

  const hour = new Map(hours.map((h) => [h._id, h])), leadHour = leadHours && new Map(leadHours.map((h) => [h._id, h.n]));
  const agent = new Map(perAgent.map((a) => [String(a._id), a]));
  return {
    range: { from, to },
    summary: {
      ...Object.fromEntries(['calls', 'outgoing', 'incoming', 'missed', 'rejected', 'connected', 'talkSec'].map((k) => [k, s[k] || 0])),
      uniqueNumbers: numbers?.n || 0, activeAgents: perAgent.length,
    },
    hourly: Array.from({ length: 24 }, (_, h) => ({ hour: h, calls: hour.get(h)?.calls || 0, connected: hour.get(h)?.connected || 0, ...(leadHour && { leads: leadHour.get(h) || 0 }) })),
    byAgent: employees.map((e) => { // agents with no call are listed too: the owner sees who hasn't started
      const a = agent.get(String(e._id)), calls = a?.calls || 0, target = e.dailyTarget || 0;
      return {
        employeeId: String(e._id), name: e.name, team: e.tlName || null, ryanEmployeeCode: e.ryanEmployeeCode || null,
        calls, connected: a?.connected || 0, talkSec: a?.talkSec || 0, dailyTarget: target, targetPct: target ? Math.round((calls / (target * days)) * 100) : null, lastCallAt: a?.lastCallAt || null,
      };
    }).sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
    recent: recent.map((c) => ({
      id: String(c._id), employeeId: c.employeeId ? String(c.employeeId._id) : null, employeeName: c.employeeId?.name || null, callType: c.callType, duration: c.duration || 0,
      timestamp: c.timestamp, engagement: c.engagement || null, contactNumber: c.contactNumber, contactName: c.contactName || null,
      leadId: c.leadId ? String(c.leadId._id) : null, leadName: c.leadId?.name || null,
    })),
  };
}

router.use(protect, requireFullAccess);
router.get('/leads', endpoint('leads', buildLeads));
router.get('/campaigns', endpoint('campaigns', buildCampaigns));
router.get('/calls', endpoint('calls', buildCalls));

module.exports = router;
