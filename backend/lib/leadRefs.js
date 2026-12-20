// Where a lead came from: reads the `meta` / `web` blocks of an intake payload, and decides what
// a second enquiry on a phone we already have may change. Used by POST /api/lead-pool/meta-webhook.
const Lead = require('../models/Lead');

const text = (v, max) => (v === undefined || v === null || typeof v === 'object' ? undefined : String(v).trim().slice(0, max) || undefined);
const digits = (v) => (/^\d+$/.test(text(v, 60) || '') ? text(v, 60) : undefined);
const bool = (v) => ([true, 'true', 1, '1'].includes(v) ? true : [false, 'false', 0, '0'].includes(v) ? false : undefined);
const compact = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

function normalizeMetaRef(meta) {
  if (!meta || typeof meta !== 'object') return undefined;
  const created = meta.createdTime || meta.created_time;
  const parsed = created ? new Date(created) : null;
  return {
    leadgenId:    meta.leadgenId || meta.leadgen_id || undefined,
    formId:       meta.formId    || meta.form_id    || undefined,
    pageId:       meta.pageId    || meta.page_id    || undefined,
    adId:         meta.adId      || meta.ad_id      || undefined,
    createdTime:  parsed && !Number.isNaN(parsed.getTime()) ? parsed : undefined,
    campaignId:   digits(meta.campaignId || meta.campaign_id),
    campaignName: text(meta.campaignName || meta.campaign_name, 200),
    adsetId:      digits(meta.adsetId || meta.adset_id),
    adsetName:    text(meta.adsetName || meta.adset_name, 200),
    adName:       text(meta.adName || meta.ad_name, 200),
    platform:     text(meta.platform, 20),
    isOrganic:    bool(meta.isOrganic ?? meta.is_organic),
  };
}

const WEB_KEYS = { utmSource: 300, utmMedium: 300, utmCampaign: 300, utmContent: 300, utmTerm: 300, gclid: 300, landingPage: 500, referrer: 500, crmLeadId: 300 };

function normalizeWebRef(web) {
  if (!web || typeof web !== 'object') return undefined;
  const ref = compact(Object.fromEntries(Object.entries(WEB_KEYS).map(([k, max]) => [k, text(web[k], max)])));
  if (!Object.keys(ref).length) return undefined;
  const src = (ref.utmSource || '').toLowerCase();
  ref.platform = ref.gclid || ['google', 'adwords'].includes(src) ? 'Google'
    : ['facebook', 'fb', 'instagram', 'ig'].includes(src) ? 'Meta' : 'Other';
  const campaignId = digits(ref.utmCampaign); // Google's {campaignid}
  if (campaignId) ref.campaignId = campaignId;
  return ref;
}

const CAMPAIGN_FIELDS = ['campaignId', 'campaignName', 'adsetId', 'adsetName', 'adName', 'platform', 'isOrganic'];
const empty = (v) => v === undefined || v === null || v === '';
// ISO 8601 with a timezone: without one, the server's own timezone would decide the day.
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;

/** The original time of a website backfill lead. @returns {{ at?: Date, error?: string }} */
function backfillTime(value, now = new Date()) {
  if (empty(value)) return { error: 'createdTime is required for a website backfill' };
  const at = typeof value === 'string' && ISO_TIME.test(value) ? new Date(value) : new Date(NaN);
  if (Number.isNaN(at.getTime())) return { error: 'createdTime must be an ISO date and time with a timezone, e.g. 2026-12-01T10:30:00.000Z' };
  return at > now ? { error: 'createdTime is in the future' } : { at };
}

// What a website backfill adds to a lead: only empty webRef fields, and nothing from a different
// enquiry than the one on record. An ad lead still waiting for its campaign is left alone (see adoptable).
function missingWeb(lead, webRef) {
  const own = lead.webRef || {}, ad = lead.metaRef || {};
  if (!webRef || (ad.adId && !ad.campaignId) || (own.crmLeadId && own.crmLeadId !== webRef.crmLeadId)) return {};
  const missing = (k) => empty(own[k]) || (k === 'platform' && own[k] === 'Other'); // 'Other' = not known
  return Object.fromEntries(Object.keys(webRef).filter((k) => missing(k) && webRef[k] !== own[k]).map((k) => [`webRef.${k}`, webRef[k]]));
}
const setMeta = (ref, keys) => Object.fromEntries(keys.filter((k) => !empty(ref[k])).map((k) => [`metaRef.${k}`, ref[k]]));

// Which attribution a repeat enquiry may write. First ad touch wins, so: nothing once the lead has
// a campaign, and nothing for an ad lead whose campaign simply hasn't been sent yet (it has an
// adId) — the backfill of that same leadgenId fills it, and the later campaign must not get there first.
function adoptable(lead, metaRef, webRef) {
  const own = lead.metaRef || {};
  if (own.campaignId || lead.webRef?.campaignId || own.adId) return {};
  const missing = (keys) => keys.filter((k) => empty(own[k]));
  if (metaRef?.campaignId) return setMeta(metaRef, ['adId', ...CAMPAIGN_FIELDS, ...missing(['leadgenId', 'formId', 'pageId', 'createdTime'])]);
  if (webRef && (webRef.campaignId || !lead.webRef)) return { webRef };
  return metaRef && !own.leadgenId ? setMeta(metaRef, Object.keys(metaRef)) : {};
}

// `phone` is NOT unique in production, so a phone can have several leads and everything here must
// cope with that. The one that counts: has an owner, then most called, then oldest.
const LEAD_FIELDS = 'metaRef webRef enquiryCount createdAt assignedTo attempts extraDetails';
const FOLD_FIELDS = `${LEAD_FIELDS} phone source status importedBy callLogs changelog`;
const findLeads = (phone, fields = LEAD_FIELDS) => Lead.find({ phone }).select(fields).lean();
const pickCanonical = (leads) => [...leads].sort((a, b) => !!b.assignedTo - !!a.assignedTo
  || (b.attempts || 0) - (a.attempts || 0) || a.createdAt - b.createdAt || (String(a._id) < String(b._id) ? -1 : 1))[0];

/**
 * What an enquiry changes on a lead we already have. Never assignedTo, pooledAt, status or createdAt.
 * `fillOnly` (a historical re-send, or a Meta lead already on record) only fills gaps.
 * `mergedFrom` is the duplicate lead this enquiry was wrongly stored as.
 * @returns {{ repeat: boolean, ops: [object, object][] }} repeat = a genuine repeat enquiry, logged by the last op
 */
function planEnquiry(lead, { source, metaRef, webRef, extraDetails = [], now = new Date(), fillOnly = false, mergedFrom }) {
  const ops = [];
  const set = ($set) => { if (Object.keys($set).length) ops.push([{ _id: lead._id }, { $set }]); };

  if (extraDetails.length && !lead.extraDetails?.length) { // only fills a gap, so a re-delivery can't overwrite answers on record
    ops.push([{ _id: lead._id, $or: [{ extraDetails: { $size: 0 } }, { extraDetails: { $exists: false } }] }, { $set: { extraDetails } }]);
  }

  const leadgenId = metaRef?.leadgenId, crmLeadId = webRef?.crmLeadId, own = lead.metaRef || {};
  if (fillOnly) {
    if (metaRef && (!own.leadgenId || own.leadgenId === leadgenId)) set(setMeta(metaRef, Object.keys(metaRef).filter((k) => empty(own[k]))));
    set(missingWeb(lead, webRef));
    return { repeat: false, ops };
  }
  if (leadgenId && leadgenId === own.leadgenId) { // the same Meta lead again: a re-delivery
    set(setMeta(metaRef, CAMPAIGN_FIELDS.filter((k) => empty(own[k]))));
    return { repeat: false, ops };
  }
  if (crmLeadId && crmLeadId === lead.webRef?.crmLeadId) return { repeat: false, ops };

  const attribution = adoptable(lead, metaRef, webRef);
  // A Meta form filled before this lead existed here, on a lead with no Meta lead of its own (e.g.
  // uploaded from the sheet): that is where the lead came from, not a second enquiry.
  if (metaRef?.createdTime && metaRef.createdTime <= lead.createdAt && !own.leadgenId) {
    set(attribution);
    return { repeat: false, ops };
  }

  const at = mergedFrom ? now : metaRef?.createdTime || now;
  const entry = compact({
    at, source, platform: metaRef ? 'Meta' : webRef?.platform,
    campaignId: metaRef?.campaignId || webRef?.campaignId, campaignName: metaRef?.campaignName || webRef?.utmCampaign,
    leadgenId, formId: metaRef?.formId, crmLeadId,
  });
  // The filter makes a re-delivery of a repeat we already logged a no-op, also when two arrive at once.
  const seen = [
    ...(leadgenId ? [{ 'enquiries.leadgenId': { $ne: leadgenId } }] : []),
    ...(crmLeadId ? [{ 'enquiries.crmLeadId': { $ne: crmLeadId } }] : []),
    ...(mergedFrom ? [{ 'changelog.details.mergedFrom': { $ne: mergedFrom } }] : []),
  ];
  ops.push([{ _id: lead._id, ...(seen.length && { $and: seen }) }, {
    $inc: { enquiryCount: lead.enquiryCount ? 1 : 2 }, // leads from before this field have none: theirs was the first
    $max: { lastEnquiryAt: at },
    $push: {
      enquiries: { $each: [entry], $slice: -20 },
      changelog: { changedByName: 'Lead intake', action: 're_enquiry', details: compact({ source, campaignId: entry.campaignId, campaignName: entry.campaignName, mergedFrom }) },
    },
    ...(Object.keys(attribution).length && { $set: attribution }),
  }]);
  return { repeat: true, ops };
}

async function applyPlan({ repeat, ops }) {
  let last = 0, updated = false;
  for (const [filter, update] of ops) {
    last = (await Lead.updateOne(filter, update)).modifiedCount;
    if (last) updated = true;
  }
  return { repeat: repeat && last > 0, updated };
}

/** An enquiry on a phone that already has leads. @returns {Promise<boolean>} true = a genuine repeat enquiry */
async function recordRepeat(leads, enquiry) {
  if (!leads.length) return false;
  const { metaRef, webRef } = enquiry;
  const keep = pickCanonical(leads);
  const has = (l) => (metaRef?.leadgenId && metaRef.leadgenId === l.metaRef?.leadgenId)
    || (webRef?.crmLeadId && webRef.crmLeadId === l.webRef?.crmLeadId);
  const known = !has(keep) && leads.some(has); // stored on another lead of this phone: a re-delivery, not a repeat
  return (await applyPlan(planEnquiry(keep, { ...enquiry, fillOnly: enquiry.fillOnly || known }))).repeat;
}

// ── Folding a duplicate lead into the canonical one ────────────────────────────
const BACKFILLS = ['meta-backfill', 'website-backfill'], INTAKE = ['meta-webhook', ...BACKFILLS];
// Nobody has worked on this lead. The same rule twice: as a reason to report, and as the filter that
// guards the delete, in case someone called the lead since it was read.
const touchedBy = (l) => (l.attempts > 0 ? 'attempts' : l.callLogs?.length ? 'callLogs' : l.assignedTo ? 'assigned'
  : l.changelog?.some((c) => c.action !== 'created') ? 'changelog' : (l.status || 'new') !== 'new' ? 'status' : null);
const UNTOUCHED = {
  attempts: { $in: [0, null] }, 'callLogs.0': { $exists: false }, assignedTo: null,
  $nor: [{ changelog: { $elemMatch: { action: { $ne: 'created' } } } }], status: { $in: ['new', null] },
};

const enquiryOf = (dup) => ({
  source: dup.source, metaRef: dup.metaRef, webRef: dup.webRef, extraDetails: dup.extraDetails,
  now: dup.createdAt, fillOnly: BACKFILLS.includes(dup.importedBy), mergedFrom: dup._id,
});

/** Moves what `dup` knows onto lead `keepId`, then deletes `dup`. Safe to repeat or run twice at once. */
async function foldLead(keepId, dup, { dryRun = false } = {}) {
  const keep = await Lead.findOne({ _id: keepId }).select(LEAD_FIELDS).lean(); // fresh: an earlier fold may have changed it
  if (!keep) return { deleted: false, repeat: false, updated: false };
  const plan = planEnquiry(keep, enquiryOf(dup));
  if (dryRun) return { deleted: true, repeat: plan.repeat, updated: plan.ops.length > 0 };
  const done = await applyPlan(plan);
  if (!(await Lead.exists({ _id: keepId }))) return { ...done, deleted: false }; // never delete the last copy
  return { ...done, deleted: (await Lead.deleteOne({ _id: dup._id, ...UNTOUCHED })).deletedCount > 0 };
}

/**
 * Two webhooks for one new phone can both find no lead and both create one. Run after a create:
 * whoever checks last sees both, and everyone picks the same one to keep.
 * @returns {Promise<boolean|undefined>} undefined = the new lead stays; else it was folded, true = as a repeat enquiry
 */
async function foldRace(phone, newId) {
  const leads = await findLeads(phone, FOLD_FIELDS);
  if (leads.length < 2) return undefined;
  const keep = pickCanonical(leads);
  let mine;
  for (const l of leads) {
    const fresh = Date.now() - l._id.getTimestamp() < 10e3 && INTAKE.includes(l.importedBy) && !touchedBy(l);
    if (l === keep || !fresh) continue;
    const r = await foldLead(keep._id, l);
    if (String(l._id) === String(newId)) mine = r.repeat;
  }
  return mine;
}

module.exports = { normalizeMetaRef, normalizeWebRef, backfillTime, findLeads, pickCanonical, recordRepeat, foldRace, foldLead, planEnquiry, applyPlan, enquiryOf, touchedBy, FOLD_FIELDS };
