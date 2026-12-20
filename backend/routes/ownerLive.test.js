// Run: node --test routes/ownerLive.test.js   (models stubbed, no DB needed)
const test = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const express = require('express');
const User = require('../models/User');
const Lead = require('../models/Lead');
const { normalizeWebRef, normalizeMetaRef } = require('../lib/leadRefs');
const { istDayBounds, parseRange } = require('../lib/istDay');

process.env.JWT_SECRET = 'test';
process.env.META_WEBHOOK_TOKEN = 'hook';
const TL = '64b000000000000000000002';
User.findById = async (id) => new User({ _id: id, name: 'Lead', email: 'tl@x.com', role: 'tl', password: 'x' });
User.distinct = async () => [];

let existing, created, updates;
Lead.create = async (doc) => {
  created = doc;
  return { _id: 'N' };
};
Lead.find = () => ({ select: () => ({ lean: async () => [existing || []].flat() }) }); // no unique index: only this finds a duplicate
Lead.updateOne = async (filter, update) => { updates.push({ filter, update }); return { modifiedCount: 1 }; };

const app = express().use(express.json()).use('/pool', require('./leadPool')).use('/live', require('./ownerLive'));
let server;
test.before(() => new Promise((r) => { server = app.listen(0, r); }));
test.after(() => { server.close(); });
const url = (p) => `http://127.0.0.1:${server.address().port}${p}`;

const intake = async (body, lead = null) => {
  existing = lead && [lead].flat().map((l, i) => ({ _id: `L${i || ''}`, createdAt: new Date('2026-12-10T00:00:00Z'), ...l })); created = undefined; updates = [];
  const res = await fetch(url('/pool/meta-webhook'), { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Webhook-Token': 'hook' }, body: JSON.stringify({ phone: '9876543210', source: 'Meta', ...body }) });
  // Whatever the enquiry, the owner, the pool and the status are never touched.
  assert.ok(!/assignedTo|pooledAt|"status"/.test(JSON.stringify(updates)));
  assert.strictEqual(!!created, !lead); // a known phone never gets a second lead
  return (await res.json()).data;
};
const meta = (leadgen_id, campaign_id, x = {}) => ({ leadgen_id, ad_id: '7', created_time: '2026-12-15T05:00:00+0000', ...(campaign_id && { campaign_id, campaign_name: `C${campaign_id}` }), ...x });
const sets = () => Object.assign({}, ...updates.map((u) => u.update.$set));

test('a new lead stores the campaign', async () => {
  const d = await intake({ meta: meta('1', '55', { adset_id: 'x9', is_organic: 'false', platform: 'ig' }) });
  assert.deepStrictEqual([d.inserted, d.reEnquiries], [1, 0]);
  const { campaignId, campaignName, adsetId, isOrganic, platform } = created.metaRef;
  assert.deepStrictEqual([campaignId, campaignName, adsetId, isOrganic, platform], ['55', 'C55', undefined, false, 'ig']);
  assert.deepStrictEqual([created.assignedTo, created.enquiryCount], [null, 1]);
});

test('the same Meta lead again fills only the missing campaign fields', async () => {
  const d = await intake({ meta: meta('1', '55') }, { metaRef: { leadgenId: '1', adId: '7', campaignName: 'Kept' } });
  assert.deepStrictEqual([d.duplicates, d.reEnquiries], [1, 0]);
  assert.deepStrictEqual(sets(), { 'metaRef.campaignId': '55' });
});

test('a different Meta lead is a repeat enquiry and leaves the first campaign alone', async () => {
  const d = await intake({ meta: meta('2', '66') }, { enquiryCount: 1, metaRef: { leadgenId: '1', campaignId: '55' } });
  assert.deepStrictEqual([d.duplicates, d.reEnquiries], [0, 1]);
  const { $push, $inc, $max } = updates[0].update, e = $push.enquiries;
  assert.deepStrictEqual([e.$slice, e.$each[0].leadgenId, e.$each[0].campaignId, $push.changelog.action], [-20, '2', '66', 're_enquiry']);
  assert.deepStrictEqual([$inc.enquiryCount, $max.lastEnquiryAt.toISOString()], [1, '2026-12-15T05:00:00.000Z']);
  assert.deepStrictEqual(sets(), {});
  assert.deepStrictEqual(updates[0].filter.$and, [{ 'enquiries.leadgenId': { $ne: '2' } }]);
});

test('a repeat enquiry gives its campaign only to a lead that never had an ad', async () => {
  await intake({ meta: meta('2', '66') }, {});
  assert.deepStrictEqual([sets()['metaRef.campaignId'], updates[0].update.$inc.enquiryCount], ['66', 2]);
  // Came from an ad whose campaign is still to be backfilled: that one must win.
  await intake({ meta: meta('2', '66') }, { metaRef: { leadgenId: '1', adId: '3' } });
  assert.deepStrictEqual(sets(), {});
});

test('a Meta form older than an uploaded lead is its origin, not a repeat', async () => {
  const d = await intake({ meta: meta('1', '55', { created_time: '2026-12-09T05:00:00+0000' }) }, {});
  assert.deepStrictEqual([d.duplicates, d.reEnquiries, sets()['metaRef.leadgenId'], sets()['metaRef.campaignId']], [1, 0, '1', '55']);
});

test('backfill fills a lead without a metaRef and is never a repeat', async () => {
  const d = await intake({ backfill: true, meta: meta('1', '55', { form_id: '8', is_organic: false }) }, { enquiryCount: 1 });
  assert.deepStrictEqual([d.backfilled, d.duplicates, d.reEnquiries, d.inserted], [1, 0, 0, 0]);
  assert.deepStrictEqual(updates.map((u) => Object.keys(u.update)), [['$set']]); // no $inc, $push or $max
  assert.deepStrictEqual(sets(), {
    'metaRef.leadgenId': '1', 'metaRef.formId': '8', 'metaRef.adId': '7', 'metaRef.createdTime': new Date('2026-12-15T05:00:00Z'),
    'metaRef.campaignId': '55', 'metaRef.campaignName': 'C55', 'metaRef.isOrganic': false,
  });
});

test('backfill of the same Meta lead fills only what is missing', async () => {
  const own = { leadgenId: '1', adId: 'kept', createdTime: new Date('2026-12-15T05:00:00Z') };
  const d = await intake({ backfill: true, meta: meta('1', '55') }, { metaRef: own });
  assert.deepStrictEqual([d.backfilled, d.reEnquiries], [1, 0]);
  assert.deepStrictEqual(sets(), { 'metaRef.campaignId': '55', 'metaRef.campaignName': 'C55' });
});

test('backfill of a different Meta lead changes nothing', async () => {
  const d = await intake({ backfill: true, meta: meta('2', '66') }, { enquiryCount: 1, metaRef: { leadgenId: '1' } });
  assert.deepStrictEqual([d.backfilled, d.reEnquiries, updates], [1, 0, []]);
});

test('backfill of a new phone keeps the time of the Meta lead, unless that is in the future', async () => {
  const at = new Date(Date.now() - 864e5).toISOString();
  const d = await intake({ backfill: true, meta: meta('1', '55', { created_time: at }) });
  assert.deepStrictEqual([d.inserted, d.backfilled, created.importedBy], [1, 0, 'meta-backfill']);
  assert.deepStrictEqual([created.createdAt, created.pooledAt, created.lastEnquiryAt].map((t) => t.toISOString()), [at, at, at]);
  for (const created_time of [new Date(Date.now() + 864e5).toISOString(), 'junk', undefined]) {
    await intake({ backfill: true, meta: meta('1', '55', { created_time }) });
    assert.ok(Math.abs(Date.now() - created.createdAt) < 60e3);
  }
});

test('only a strict true is a backfill', async () => {
  for (const backfill of ['true', 1, undefined]) {
    const d = await intake({ backfill, meta: meta('2', '66') }, { enquiryCount: 1, metaRef: { leadgenId: '1' } });
    assert.deepStrictEqual([d.backfilled, d.reEnquiries], [0, 1]);
    await intake({ backfill, meta: meta('1', '55', { created_time: '2026-01-01T00:00:00Z' }) });
    assert.deepStrictEqual([created.importedBy, Date.now() - created.createdAt < 60e3], ['meta-webhook', true]);
  }
});

const web = { crmLeadId: 'abc', gclid: 'g', utmCampaign: '9' };
const past = '2026-12-02T05:00:00.000Z';
const webBackfill = (x, lead) => intake({ source: 'Website', backfill: true, createdTime: past, web, ...x }, lead);

test('website backfill of a new phone keeps the original time and stays unassigned', async () => {
  const d = await webBackfill();
  assert.deepStrictEqual([d.inserted, d.reEnquiries, created.importedBy, created.source, created.assignedTo, created.enquiryCount], [1, 0, 'website-backfill', 'Website', null, 1]);
  assert.deepStrictEqual([created.createdAt, created.pooledAt, created.lastEnquiryAt].map((t) => t.toISOString()), [past, past, past]);
});

test('website backfill of a known phone only fills what is missing in webRef', async () => {
  const d = await webBackfill({}, { enquiryCount: 1 });
  assert.deepStrictEqual([d.backfilled, d.inserted, d.reEnquiries, d.duplicates], [1, 0, 0, 0]);
  assert.deepStrictEqual(updates.map((u) => Object.keys(u.update)), [['$set']]); // no $inc, $push or $max
  assert.deepStrictEqual(sets(), { 'webRef.crmLeadId': 'abc', 'webRef.gclid': 'g', 'webRef.utmCampaign': '9', 'webRef.platform': 'Google', 'webRef.campaignId': '9' });

  await webBackfill({}, { webRef: { crmLeadId: 'abc', platform: 'Other', utmCampaign: 'kept' } });
  assert.deepStrictEqual(sets(), { 'webRef.gclid': 'g', 'webRef.platform': 'Google', 'webRef.campaignId': '9' });
  for (const lead of [{ webRef: normalizeWebRef(web) }, { webRef: { crmLeadId: 'other' } }, { metaRef: { leadgenId: '1', adId: '3' } }]) {
    const r = await webBackfill({}, lead); // sent twice, another enquiry, an ad lead whose campaign is still to come
    assert.deepStrictEqual([r.backfilled, r.reEnquiries, updates], [1, 0, []]);
  }
});

test('website backfill without a usable original time is refused, and nothing of the batch is stored', async () => {
  const post = async (body) => {
    created = undefined;
    const res = await fetch(url('/pool/meta-webhook'), { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Webhook-Token': 'hook' }, body: JSON.stringify(body) });
    return [res.status, (await res.json()).error, created];
  };
  const lead = { phone: '9876543210', source: 'Website', web };
  for (const [createdTime, reason] of [[undefined, /required/], [null, /required/], ['junk', /ISO/], [1, /ISO/], ['2026-12-01', /ISO/], ['2026-12-01T10:00:00', /ISO/], ['2026-13-01T10:00:00Z', /ISO/], [new Date(Date.now() + 864e5).toISOString(), /future/]]) {
    const [status, error, stored] = await post({ ...lead, backfill: true, createdTime });
    assert.deepStrictEqual([status, stored], [400, undefined]);
    assert.match(error, reason);
  }
  const [status, error, stored] = await post({ backfill: true, leads: [{ ...lead, createdTime: past }, lead] });
  assert.deepStrictEqual([status, stored], [400, undefined]);
  assert.match(error, /^leads\[1\]: createdTime is required/);
});

test('several leads on one phone: owner, then most called, then oldest', async () => {
  const pick = async (...leads) => {
    await intake({ meta: meta('2', '66') }, leads.map((l) => ({ enquiryCount: 1, ...l })));
    return updates[0].filter._id;
  };
  const old = new Date('2026-12-01T00:00:00Z');
  assert.strictEqual(await pick({ createdAt: old, attempts: 9 }, { assignedTo: 'E' }), 'L1');
  assert.strictEqual(await pick({ createdAt: old, attempts: 1 }, { attempts: 2 }), 'L1');
  assert.strictEqual(await pick({}, { createdAt: old }), 'L1');
});

test('a Meta lead already stored on another lead of the phone is not a repeat', async () => {
  const d = await intake({ meta: meta('2', '66') }, [{ assignedTo: 'E', metaRef: { leadgenId: '1' } }, { metaRef: { leadgenId: '2' } }]);
  assert.deepStrictEqual([d.duplicates, d.reEnquiries, updates], [1, 0, []]);
});

test('a unique index on phone, where there is one, still leads to the repeat rules', async () => {
  const { create, find } = Lead;
  Lead.create = async () => { Lead.find = find; throw Object.assign(new Error('dup'), { code: 11000 }); };
  Lead.find = () => ({ select: () => ({ lean: async () => [] }) });
  const d = await intake({ meta: meta('2', '66') }, { enquiryCount: 1, metaRef: { leadgenId: '1' } }).catch((e) => e).finally(() => { Object.assign(Lead, { create, find }); });
  assert.deepStrictEqual([updates.length, updates[0].update.$inc], [1, { enquiryCount: 1 }], String(d));
});

test('website leads: campaign from a numeric utm_campaign, platform from gclid or utm_source', async () => {
  assert.deepStrictEqual(normalizeWebRef({ utmCampaign: '23333246097', gclid: 'g', junk: 'x' }), { utmCampaign: '23333246097', gclid: 'g', platform: 'Google', campaignId: '23333246097' });
  assert.deepStrictEqual([normalizeWebRef({ utmSource: 'IG', utmCampaign: 'diwali' }), normalizeWebRef({}), normalizeWebRef({ utmSource: { $ne: 1 } })], [{ utmSource: 'IG', utmCampaign: 'diwali', platform: 'Meta' }, undefined, undefined]);
  assert.strictEqual(normalizeMetaRef(undefined), undefined);
  await intake({ source: 'Website', web });
  assert.deepStrictEqual([created.source, created.webRef.campaignId], ['Website', '9']);
  assert.strictEqual((await intake({ source: 'Website', web }, { webRef: { crmLeadId: 'abc' } })).reEnquiries, 0);
});

test('IST days and the 92-day limit', () => {
  const iso = (d) => d.toISOString();
  const { start, end } = istDayBounds('2026-12-20');
  assert.deepStrictEqual([iso(start), iso(end)], ['2026-12-19T18:30:00.000Z', '2026-12-20T18:30:00.000Z']);
  assert.strictEqual(parseRange({}, new Date('2026-12-19T18:29:59Z')).from, '2026-12-19');
  assert.strictEqual(parseRange({}, new Date('2026-12-19T18:30:00Z')).from, '2026-12-20');
  assert.strictEqual(parseRange({ from: '2026-10-01', to: '2026-12-31' }).days, 92);
  for (const bad of [{ from: '2026-09-30', to: '2026-12-31' }, { from: '2026-12-02', to: '2026-12-01' }, { from: '2026-02-30', to: '2026-03-01' }, { to: 'x' }]) {
    assert.throws(() => parseRange(bad), (e) => e.status === 400);
  }
});

test('owner-live is for full-access accounts only', async () => {
  for (const p of ['leads', 'campaigns', 'calls']) {
    assert.strictEqual((await fetch(url(`/live/${p}`))).status, 401);
    assert.strictEqual((await fetch(url(`/live/${p}`), { headers: { Authorization: `Bearer ${jwt.sign({ id: TL }, 'test')}` } })).status, 403);
  }
});
