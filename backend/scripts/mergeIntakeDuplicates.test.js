// Run: node --test scripts/mergeIntakeDuplicates.test.js   (models stubbed, no DB needed)
const test = require('node:test');
const assert = require('node:assert');
const { ObjectId } = require('mongoose').Types;
const Lead = require('../models/Lead');
const CallLog = require('../models/CallLog');
const { mergeIntakeDuplicates } = require('./mergeIntakeDuplicates');
const { foldRace } = require('../lib/leadRefs');

const since = new Date('2026-12-20T14:30:00Z');
const id = (min) => ObjectId.createFromTime(since.getTime() / 1000 + min * 60);
let db, updates, moved;
const q = (v) => ({ lean: async () => v, select: () => ({ lean: async () => v }) });
CallLog.updateMany = async (filter, update) => { moved.push([filter.leadId, update.$set.leadId]); return { modifiedCount: 2 }; };
CallLog.countDocuments = async () => 2;
Lead.findOneAndDelete = ({ _id }) => { const l = db.find((x) => x._id === _id); db = db.filter((x) => x !== l); return q(l || null); };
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
const run = async (leads, dryRun = false, includeTouched = false) => { db = leads; updates = []; moved = []; return mergeIntakeDuplicates({ since, dryRun, includeTouched }); };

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

test('--include-touched moves the calls, sums the attempts and takes over a missing owner', async () => {
  const t = new Date('2026-12-20T16:00:00Z');
  const work = { attempts: 2, connectedCallCount: 1, callLogs: ['c1', 'c2'], assignedTo: 'A', assignedVia: 'first_call', lastCallAt: t, lastCallType: 'outgoing', firstAttemptAt: t, changelog: [{ action: 'call_linked', details: { duration: 5 } }] };
  const keep = { ...old(), assignedTo: null, lastCallAt: new Date('2026-12-01') }, dup = copy(work);
  const dry = await run([keep, dup], true, true);
  assert.deepStrictEqual([dry.mergedTouched, dry.callsMoved, updates.length, moved.length, db.length], [1, 2, 0, 0, 2]);

  const out = await run([keep, dup], false, true);
  const u = updates.find((x) => x.update.$inc).update;
  assert.deepStrictEqual([out.merged, out.mergedTouched, out.mergedAsRepeatEnquiry, out.ownerConflicts.length], [1, 1, 0, 0]);
  assert.deepStrictEqual([moved, db], [[[dup._id, keep._id]], [keep]]);
  assert.deepStrictEqual([u.$inc, u.$addToSet.callLogs.$each, u.$min.firstAttemptAt], [{ attempts: 2, connectedCallCount: 1 }, ['c1', 'c2'], t]);
  assert.deepStrictEqual([u.$set.assignedTo, u.$set.assignedVia, u.$set.lastCallAt], ['A', 'first_call', t]);
  assert.ok(u.$push.changelog.$each.every((c) => c.details.mergedFrom === dup._id));

  const both = await run([old(), copy(work)], false, true); // two owners: the canonical one stays
  assert.ok(!('assignedTo' in (updates.find((x) => x.update.$inc).update.$set || {})));
  assert.strictEqual(both.ownerConflicts.length, 1);
});

test('a failed merge puts the copy back', async () => {
  const { updateMany } = CallLog, restored = [];
  Lead.collection.insertOne = async (d) => { restored.push(d); };
  CallLog.updateMany = async () => { throw new Error('down'); };
  const dup = copy({ attempts: 1 });
  await assert.rejects(run([old(), dup], false, true), /down/);
  CallLog.updateMany = updateMany; delete Lead.collection.insertOne;
  assert.deepStrictEqual(restored, [dup]);
});

test('a lead that is not a backfill copy stays, even when the copy was worked on', async () => {
  const keep = { ...old(), assignedTo: null, attempts: 0 };
  await run([copy({ attempts: 4, assignedTo: 'A' }), copy({ _id: id(10) }), keep]);
  assert.deepStrictEqual(db.map((l) => l._id).sort(), [keep._id, id(9)].map((x) => db.find((l) => String(l._id) === String(x))._id).sort());
  assert.ok(updates.every((u) => u.filter._id === keep._id));
});

test('only backfill copies on a phone: exactly one stays, the one worked on if any', async () => {
  assert.deepStrictEqual([(await run([copy(), copy({ _id: id(10) })])).merged, db.length], [1, 1]);
  const worked = copy({ _id: id(10), attempts: 1 });
  for (const touched of [false, true]) { await run([copy(), worked], false, touched); assert.deepStrictEqual(db, [worked]); }
});

test('only intake copies on a phone: the live one stays', async () => {
  const first = live(), out = await run([copy(), first]);
  assert.deepStrictEqual([out.merged, out.skipped.keptAsOnlyLead, db], [1, [String(first._id)], [first]]);
});

test('two webhooks creating the same phone at once leave one lead', async () => {
  const at = new Date(), [a, b] = [0, 1].map(() => lead(new ObjectId(), { createdAt: at, importedBy: 'meta-webhook', metaRef: { leadgenId: '1' } }));
  db = [a, b]; updates = [];
  const results = await Promise.all([foldRace('1', b._id), foldRace('1', a._id)]);
  assert.deepStrictEqual([results, db], [[false, undefined], [a]]);
});
