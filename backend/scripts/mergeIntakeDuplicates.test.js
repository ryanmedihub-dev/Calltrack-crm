// Run: node --test scripts/mergeIntakeDuplicates.test.js   (models stubbed, no DB needed)
const test = require('node:test');
const assert = require('node:assert');
const { ObjectId } = require('mongoose').Types;
const Lead = require('../models/Lead');
const { mergeIntakeDuplicates } = require('./mergeIntakeDuplicates');
const { foldRace } = require('../lib/leadRefs');

const since = new Date('2026-12-20T14:30:00Z');
const id = (min) => ObjectId.createFromTime(since.getTime() / 1000 + min * 60);
let db, updates;
const q = (v) => ({ select: () => ({ lean: async () => v }) });
Lead.find = (f) => q(f.$or
  ? db.filter((l) => l.importedBy === 'meta-backfill' || (l.importedBy === 'meta-webhook' && String(l._id) >= String(f.$or[1]._id.$gte)))
  : db.filter((l) => [f.phone.$in || f.phone].flat().includes(l.phone)));
Lead.findOne = ({ _id }) => q(db.find((l) => l._id === _id) || null);
Lead.exists = async ({ _id }) => db.some((l) => l._id === _id);
Lead.updateOne = async (filter, update) => { updates.push({ filter, update }); return { modifiedCount: 1 }; };
Lead.deleteOne = async ({ _id }) => { const n = db.length; db = db.filter((l) => l._id !== _id); return { deletedCount: n - db.length }; };

const lead = (_id, x) => ({ _id, phone: '1', createdAt: _id.getTimestamp(), attempts: 0, callLogs: [], changelog: [], status: 'new', ...x });
const old = () => lead(id(-9999), { importedBy: 'sheet', enquiryCount: 1, attempts: 3, assignedTo: 'E' });
const live = (x) => lead(id(5), { importedBy: 'meta-webhook', source: 'Meta', metaRef: { leadgenId: '2', campaignId: '66' }, ...x });
const copy = (x) => lead(id(9), { importedBy: 'meta-backfill', metaRef: { leadgenId: '1', campaignId: '55' }, createdAt: new Date('2026-12-02'), ...x });
const run = async (leads, dryRun = false) => { db = leads; updates = []; return mergeIntakeDuplicates({ since, dryRun }); };

test('a backfill copy fills the campaign, does not bump enquiryCount, and is deleted', async () => {
  const keep = old(), out = await run([keep, copy()]);
  assert.deepStrictEqual([out.candidates, out.merged, out.mergedAsRepeatEnquiry, out.canonicalLeadsUpdated], [1, 1, 0, 1]);
  assert.deepStrictEqual(updates.map((u) => u.update), [{ $set: { 'metaRef.leadgenId': '1', 'metaRef.campaignId': '55' } }]);
  assert.deepStrictEqual(db, [keep]);
});

test('a live copy becomes a repeat enquiry that points back at it', async () => {
  const keep = old(), dup = live(), out = await run([keep, dup]);
  const { $inc, $max, $push } = updates[0].update;
  assert.deepStrictEqual([out.merged, out.mergedAsRepeatEnquiry, $inc.enquiryCount, $max.lastEnquiryAt], [1, 1, 1, dup.createdAt]);
  assert.deepStrictEqual([$push.enquiries.$each[0].at, $push.enquiries.$slice, $push.changelog.details.mergedFrom], [dup.createdAt, -20, dup._id]);
  assert.deepStrictEqual(db, [keep]);
});

test('a copy somebody worked on is listed, not merged', async () => {
  for (const [reason, x] of Object.entries({ attempts: { attempts: 1 }, callLogs: { callLogs: ['c'] }, assigned: { assignedTo: 'E' }, changelog: { changelog: [{ action: 'note_added' }] }, status: { status: 'interested' } })) {
    const dup = live(x), out = await run([old(), dup]);
    assert.deepStrictEqual([out.merged, out.skipped, updates.length, db.length], [0, { [reason]: [String(dup._id)] }, 0, 2]);
  }
});

test('dry run writes nothing; leads without a twin or from before --since are left alone', async () => {
  const out = await run([old(), live(), copy()], true);
  assert.deepStrictEqual([out.candidates, out.merged, updates.length, db.length], [2, 2, 0, 3]);
  assert.strictEqual((await run([live()])).candidates, 0);
  assert.strictEqual((await run([old(), live({ _id: id(-5) })])).candidates, 0);
});

test('only intake copies on a phone: the first one inserted stays', async () => {
  const first = live(), out = await run([copy(), first]);
  assert.deepStrictEqual([out.merged, out.skipped.keptAsOnlyLead, db], [1, [String(first._id)], [first]]);
});

test('two webhooks creating the same phone at once leave one lead', async () => {
  const at = new Date(), [a, b] = [0, 1].map(() => lead(new ObjectId(), { createdAt: at, importedBy: 'meta-webhook', metaRef: { leadgenId: '1' } }));
  db = [a, b]; updates = [];
  const results = await Promise.all([foldRace('1', b._id), foldRace('1', a._id)]);
  assert.deepStrictEqual([results, db], [[false, undefined], [a]]);
});
