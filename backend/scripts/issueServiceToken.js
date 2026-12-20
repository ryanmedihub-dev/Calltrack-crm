// Prints a new CALLBY_SERVICE_TOKEN for ryan-crm. Run from backend/:
//   node scripts/issueServiceToken.js              # 365 days
//   node scripts/issueServiceToken.js 90d
//   node scripts/issueServiceToken.js 365d --email=crm@example.com   # if there are several service accounts
// Reads the database and writes nothing. The token goes to stdout only: don't redirect it to a file.
// Older tokens keep working until they expire; deactivating the account stops all of them.
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const User = require('../models/User');

async function issueServiceToken({ expiresIn = '365d', email } = {}) {
  if (!/^[1-9]\d{0,3}[dh]$/.test(expiresIn)) throw new Error('The expiry must look like 365d or 12h'); // jwt reads a bare "365" as milliseconds
  if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is not set. Run this from backend/');

  const found = await User.find({ isServiceAccount: true, ...(email && { email: email.toLowerCase() }) }).select('name email isActive isDeleted').lean();
  const active = found.filter((u) => u.isActive && !u.isDeleted);
  if (!found.length) throw new Error(`No service account${email ? ` with the email ${email}` : ''} (isServiceAccount: true)`);
  if (!active.length) throw new Error(`The service account is not active: ${found.map((u) => u.email).join(', ')}`);
  if (active.length > 1) throw new Error(`Several service accounts, pick one with --email=: ${active.map((u) => u.email).join(', ')}`);

  const [account] = active;
  const token = jwt.sign({ id: account._id }, process.env.JWT_SECRET, { expiresIn }); // same payload as signToken() in routes/auth.js
  return { account, token, expiresAt: new Date(jwt.decode(token).exp * 1000) };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const email = args.find((a) => a.startsWith('--email='))?.slice(8);
  const [expiresIn, ...extra] = args.filter((a) => !a.startsWith('--email='));
  if (extra.length || email === '') {
    console.error('Usage: node scripts/issueServiceToken.js [365d] [--email=<service account>]');
    process.exit(1);
  }
  require('dotenv').config({ path: require('path').join(__dirname, '../.env') });
  mongoose.set('autoIndex', false);
  mongoose.connect(process.env.MONGO_URI)
    .then(() => issueServiceToken({ expiresIn, email }))
    .then(({ account, token, expiresAt }) => {
      console.log(`Signed for: ${account.name} <${account.email}>`);
      console.log(`Expires:    ${expiresAt.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' })} IST`);
      console.log(token);
      return mongoose.disconnect();
    })
    .catch((err) => { console.error('No token issued:', err.message); process.exit(1); });
}

module.exports = { issueServiceToken };
