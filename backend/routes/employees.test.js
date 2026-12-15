// Run: node --test routes/employees.test.js   (User model stubbed, no DB needed)
const test = require('node:test');
const assert = require('node:assert');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const express = require('express');
const User = require('../models/User');
const Lead = require('../models/Lead');

process.env.JWT_SECRET = 'test';
const ADMIN = '64b000000000000000000001', TL = '64b000000000000000000002';
const users = {
  [ADMIN]: new User({ _id: ADMIN, name: 'Admin', email: 'a@x.com', role: 'admin', password: bcrypt.hashSync('adminpw', 4) }),
  [TL]: new User({ _id: TL, name: 'Lead', email: 'tl@x.com', role: 'tl', password: 'old' }),
};
let written;
const query = (v) => ({ select: () => query(v), lean: () => query(v), then: (ok, no) => Promise.resolve(v).then(ok, no) });
User.findById = (id) => query(users[id]);
User.findOne = () => query(null);
User.findByIdAndUpdate = (_id, update) => { written = update; return query({ _id }); };
User.updateOne = async (_f, update) => { written = update.$set; };
Lead.countDocuments = async () => 0;

const app = express().use(express.json()).use('/e', require('./employees'));
let server;
test.before(() => new Promise((r) => { server = app.listen(0, r); }));
test.after(() => { server.close(); });

const call = async (method, path, body) => {
  written = undefined;
  const res = await fetch(`http://127.0.0.1:${server.address().port}/e${path}`, {
    method, body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${jwt.sign({ id: ADMIN }, 'test')}` },
  });
  return res.status;
};

test('PUT saves a new password, hashed, and the email', async () => {
  assert.strictEqual(await call('PUT', `/${TL}`, { name: 'Lead', email: 'New@X.com', password: 'secret1' }), 200);
  assert.ok(await bcrypt.compare('secret1', written.password));
  assert.strictEqual(written.email, 'new@x.com');
});

test('PUT without a password leaves it alone; short ones are rejected', async () => {
  assert.strictEqual(await call('PUT', `/${TL}`, { name: 'Lead' }), 200);
  assert.ok(!('password' in written));
  assert.strictEqual(await call('PUT', `/${TL}`, { password: '123' }), 400);
  assert.strictEqual(written, undefined);
});

test('deactivate and delete need the admin password', async () => {
  for (const [method, path] of [['PATCH', `/${TL}/status`], ['DELETE', `/${TL}`]]) {
    assert.strictEqual(await call(method, path, { isActive: false }), 403);
    assert.strictEqual(await call(method, path, { isActive: false, adminPassword: 'nope' }), 403);
    assert.strictEqual(written, undefined);
    assert.strictEqual(await call(method, path, { isActive: false, adminPassword: 'adminpw' }), 200);
    assert.strictEqual(written.isActive, false);
  }
});

test('admin accounts cannot be deactivated or deleted', async () => {
  assert.strictEqual(await call('PATCH', `/${ADMIN}/status`, { isActive: false, adminPassword: 'adminpw' }), 400);
  assert.strictEqual(await call('DELETE', `/${ADMIN}`, { adminPassword: 'adminpw' }), 400);
  assert.strictEqual(written, undefined);
});
