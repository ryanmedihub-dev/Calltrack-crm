// Folds the duplicate leads the Meta intake created (phone has no unique index) into the lead that
// was already there. Run from backend/, after a mongodump, dry run first:
//   node scripts/mergeIntakeDuplicates.js --since=2026-12-20T14:30:00Z --dry-run
//   node scripts/mergeIntakeDuplicates.js --since=2026-12-20T14:30:00Z
// Candidates: every 'meta-backfill' lead, and 'meta-webhook' leads inserted since --since, whose
// phone has another lead. One that anybody worked on is listed, never merged. Safe to re-run.
// Prints counts and ids only.
const mongoose = require('mongoose');
const Lead = require('../models/Lead');
const { pickCanonical, foldLead, touchedBy, FOLD_FIELDS } = require('../lib/leadRefs');

const BATCH = 500;
const isBackfill = (l) => l.importedBy === 'meta-backfill';

async function mergeIntakeDuplicates({ since, dryRun = true }) {
  const out = { candidates: 0, merged: 0, mergedAsRepeatEnquiry: 0, canonicalLeadsUpdated: 0, skipped: {} };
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
      const foldable = candidates.filter((l) => !touchedBy(l)).sort((a, b) => isBackfill(a) - isBackfill(b) || (String(a._id) < String(b._id) ? -1 : 1));
      for (const l of candidates) if (touchedBy(l)) skip(touchedBy(l), l);

      // Only candidates on this phone: keep the first one inserted.
      const staying = leads.filter((l) => !foldable.includes(l));
      const keep = staying.length ? pickCanonical(staying) : foldable.shift();
      if (!staying.length) skip('keptAsOnlyLead', keep);

      for (const l of foldable) {
        const r = await foldLead(keep._id, l, { dryRun });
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
  const since = new Date(args.find((a) => a.startsWith('--since='))?.slice(8) || NaN);
  // Deletes leads, so a mistyped --dry-run must not turn into a real run.
  if (Number.isNaN(since.getTime()) || args.some((a) => a !== '--dry-run' && !a.startsWith('--since='))) {
    console.error('Usage: node scripts/mergeIntakeDuplicates.js --since=<ISO time> [--dry-run]');
    process.exit(1);
  }
  require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
  mongoose.set('autoIndex', false);
  mongoose.connect(process.env.MONGO_URI)
    .then(() => mergeIntakeDuplicates({ since, dryRun }))
    .then((r) => {
      console.log(dryRun ? 'DRY RUN, nothing written' : 'Done', { ...r, skipped: Object.fromEntries(Object.entries(r.skipped).map(([k, v]) => [k, v.length])) });
      for (const [reason, list] of Object.entries(r.skipped)) console.log(`skipped (${reason}):`, list.join(' '));
      return mongoose.disconnect();
    })
    .catch((err) => { console.error('Merge failed:', err.name, err.codeName || ''); process.exit(1); });
}

module.exports = { mergeIntakeDuplicates };
