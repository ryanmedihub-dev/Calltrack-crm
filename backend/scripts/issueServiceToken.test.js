// Run: node --test scripts/issueServiceToken.test.js   (models stubbed, no DB needed)
const test = require('node:test');
const assert = require('node:assert');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { protect, requireFullAccess } = require('../middleware/auth');
const { issueServiceToken } = require('./issueServiceToken');

process.env.JWT_SECRET = 'dummy';
const account = (x) => ({ _id: '64b000000000000000000009', name: 'CRM', email: 'crm@x.com', role: 'employee', isServiceAccount: true, isActive: true, isDeleted: false, ...x });
let db;
User.find = (f) => ({ select: () => ({ lean: async () => db.filter((u) => u.isServiceAccount === f.isServiceAccount && (!f.email || u.email === f.email)) }) });
User.findById = async (id) => { const u = db.find((x) => x._id === id); return u ? new User({ ...u, password: 'x' }) : null; };

// The status the real middleware answers with; 200 = let through.
const gate = async (token) => {
  let status = 200;
  const req = { headers: { authorization: `Bearer ${token}` } }, res = { status: (s) => { status = s; return { json: () => {} }; } };
  await protect(req, res, () => requireFullAccess(req, res, () => {}));
  return status;
};

test('the issued token passes the owner-live middleware, until the account is deactivated', async () => {
  db = [account()];
  const { token, expiresAt } = await issueServiceToken();
  assert.deepStrictEqual(Object.keys(jwt.decode(token)).sort(), ['exp', 'iat', 'id']);
  assert.ok(Math.abs(expiresAt - Date.now() - 365 * 864e5) < 60e3);
  assert.strictEqual(await gate(token), 200);
  db = [account({ isActive: false })];
  assert.strictEqual(await gate(token), 401);
});

test('refuses a missing, inactive, deleted or ambiguous account and a bad expiry', async () => {
  for (const [users, reason] of [[[], /No service account/], [[account({ isServiceAccount: false })], /No service account/], [[account({ isActive: false })], /not active/], [[account({ isDeleted: true })], /not active/], [[account(), account({ email: 'b@x.com' })], /--email/]]) {
    db = users;
    await assert.rejects(issueServiceToken(), reason);
  }
  assert.strictEqual((await issueServiceToken({ email: 'B@x.com' })).account.email, 'b@x.com');
  for (const expiresIn of ['365', '0d', 'x', '1y']) await assert.rejects(issueServiceToken({ expiresIn }), /expiry/);
});
