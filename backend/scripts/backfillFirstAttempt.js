// Sets Lead.firstAttemptAt from the calls already linked to each lead. Run from backend/:
//   node scripts/backfillFirstAttempt.js --dry-run   # counts only, writes nothing
//   node scripts/backfillFirstAttempt.js
// Looks at every attempted lead, not only those without a value: a lead called again after the
// deploy but before this ran has that later call as its first attempt. Only ever moves the time
// earlier, so it is safe to re-run. Prints counts only.
const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const CallLog = require('../models/CallLog');

const BATCH = 500;

async function backfillFirstAttempt({ dryRun = true } = {}) {
  const out = { attemptedLeads: 0, toSet: 0, toMoveEarlier: 0, noLinkedCall: 0, written: 0 };
  for (let after = null; ;) {
    const leads = await Lead.find({ attempts: { $gt: 0 }, ...(after && { _id: { $gt: after } }) }).sort({ _id: 1 }).limit(BATCH).select('firstAttemptAt').lean();
    if (!leads.length) return out;
    after = leads[leads.length - 1]._id;
    out.attemptedLeads += leads.length;

    const firsts = new Map((await CallLog.aggregate([
      { $match: { leadId: { $in: leads.map((l) => l._id) }, $or: [{ callType: 'outgoing' }, { callType: 'incoming', duration: { $gt: 0 } }] } },
      { $group: { _id: '$leadId', at: { $min: '$timestamp' } } },
    ])).map((r) => [String(r._id), r.at]));

    const ops = [];
    for (const l of leads) {
      const at = firsts.get(String(l._id));
      if (!at) { if (!l.firstAttemptAt) out.noLinkedCall++; continue; }
      if (l.firstAttemptAt && l.firstAttemptAt <= at) continue;
      if (l.firstAttemptAt) out.toMoveEarlier++; else out.toSet++;
      ops.push({ updateOne: { filter: { _id: l._id }, update: { $min: { firstAttemptAt: at } } } });
    }
    if (ops.length && !dryRun) out.written += (await Lead.bulkWrite(ops, { ordered: false })).modifiedCount;
  }
}

if (require.main === module) {
  require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
  const dryRun = process.argv.includes('--dry-run');
  mongoose.set('autoIndex', false); // index builds are their own step, see MIGRATION.md
  mongoose.connect(process.env.MONGO_URI)
    .then(() => backfillFirstAttempt({ dryRun }))
    .then((r) => { console.log(dryRun ? 'DRY RUN, nothing written' : 'Done', r); return mongoose.disconnect(); })
    .catch((err) => { console.error('Backfill failed:', err.name, err.codeName || ''); process.exit(1); });
}

module.exports = { backfillFirstAttempt };
