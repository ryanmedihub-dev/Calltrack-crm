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

/**
 * An enquiry on a phone that already has a lead. Never touches assignedTo, pooledAt or status.
 * `backfill` (a historical re-send) only fills gaps and is never a repeat enquiry.
 * @returns {Promise<boolean>} true = a genuine repeat enquiry, false = something we already had
 */
async function recordRepeat({ phone, source, metaRef, webRef, extraDetails = [], now = new Date(), backfill = false }) {
  const lead = await Lead.findOne({ phone }).select('_id metaRef webRef enquiryCount createdAt').lean();
  if (!lead) return false;

  if (extraDetails.length) { // only fills a gap, so a re-delivery can't overwrite answers on record
    await Lead.updateOne(
      { _id: lead._id, $or: [{ extraDetails: { $size: 0 } }, { extraDetails: { $exists: false } }] },
      { $set: { extraDetails } }
    );
  }

  const leadgenId = metaRef?.leadgenId, crmLeadId = webRef?.crmLeadId, own = lead.metaRef || {};
  if (backfill) {
    if (metaRef && (!own.leadgenId || own.leadgenId === leadgenId)) {
      const set = setMeta(metaRef, Object.keys(metaRef).filter((k) => empty(own[k])));
      if (Object.keys(set).length) await Lead.updateOne({ _id: lead._id }, { $set: set });
    }
    return false;
  }
  if (leadgenId && leadgenId === own.leadgenId) { // the same Meta lead again: re-delivery or backfill
    const set = setMeta(metaRef, CAMPAIGN_FIELDS.filter((k) => empty(own[k])));
    if (Object.keys(set).length) await Lead.updateOne({ _id: lead._id }, { $set: set });
    return false;
  }
  if (crmLeadId && crmLeadId === lead.webRef?.crmLeadId) return false;

  const attribution = adoptable(lead, metaRef, webRef);
  // A Meta form filled before this lead existed here, on a lead with no Meta lead of its own (e.g.
  // uploaded from the sheet): that is where the lead came from, not a second enquiry.
  if (metaRef?.createdTime && metaRef.createdTime <= lead.createdAt && !own.leadgenId) {
    if (Object.keys(attribution).length) await Lead.updateOne({ _id: lead._id }, { $set: attribution });
    return false;
  }

  const at = metaRef?.createdTime || now; // a backfilled enquiry keeps its own time
  const entry = compact({
    at, source, platform: metaRef ? 'Meta' : webRef?.platform,
    campaignId: metaRef?.campaignId || webRef?.campaignId, campaignName: metaRef?.campaignName || webRef?.utmCampaign,
    leadgenId, formId: metaRef?.formId, crmLeadId,
  });
  // The filter makes a re-delivery of a repeat we already logged a no-op, also when two arrive at once.
  const seen = [...(leadgenId ? [{ 'enquiries.leadgenId': { $ne: leadgenId } }] : []), ...(crmLeadId ? [{ 'enquiries.crmLeadId': { $ne: crmLeadId } }] : [])];
  const res = await Lead.updateOne({ _id: lead._id, ...(seen.length && { $and: seen }) }, {
    $inc: { enquiryCount: lead.enquiryCount ? 1 : 2 }, // leads from before this field have none: theirs was the first
    $max: { lastEnquiryAt: at },
    $push: {
      enquiries: { $each: [entry], $slice: -20 },
      changelog: { changedByName: 'Lead intake', action: 're_enquiry', details: compact({ source, campaignId: entry.campaignId, campaignName: entry.campaignName }) },
    },
    ...(Object.keys(attribution).length && { $set: attribution }),
  });
  return res.modifiedCount > 0;
}

module.exports = { normalizeMetaRef, normalizeWebRef, recordRepeat };
