// Run: node --test routes/misAuth.test.js
// Exercises real HTTP requests against the registered Express routers with real JWT
// verification (protect -> isAdmin / requireFullAccess / requireOrgAccess / isManager),
// stubbing only User.findById / User.distinct so no database connection is required.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-for-mis-auth';
process.env.FEATURE_RETRY_QUEUE = 'true';

const User = require('../models/User');
const authRouter = require('./auth');
const employeesRouter = require('./employees');
const usersRouter = require('./users');
const leadsRouter = require('./leads');
const leadPoolRouter = require('./leadPool');
const scriptsRouter = require('./scripts');
const auditLogRouter = require('./auditLog');
const agentDetailRouter = require('./agentDetail');
const leadFunnelRouter = require('./leadFunnel');
const leadSourceRouter = require('./leadSource');
const phoneMatchRouter = require('./phoneMatch');
const retryQueueRouter = require('./retryQueue');
const workforceSummaryRouter = require('./workforceSummary');

const USERS = {
  admin:          { _id: '64b000000000000000000010', name: 'Admin',   role: 'admin',    isActive: true },
  superAdmin:     { _id: '64b000000000000000000011', name: 'Ryan',    role: 'manager',  isActive: true, isSuperAdmin: true },
  mis:            { _id: '64b000000000000000000012', name: 'MIS',     role: 'mis',      isActive: true },
  serviceAccount: { _id: '64b000000000000000000013', name: 'Svc',     role: 'manager',  isActive: true, isServiceAccount: true },
  manager:        { _id: '64b000000000000000000014', name: 'Mgr',     role: 'manager',  isActive: true },
  tl:             { _id: '64b000000000000000000015', name: 'TL',      role: 'tl',       isActive: true },
  employee:       { _id: '64b000000000000000000016', name: 'Agent',   role: 'employee', isActive: true },
};

const BY_ID = Object.fromEntries(Object.values(USERS).map((u) => [u._id, u]));
const tokenFor = (key) => jwt.sign({ id: USERS[key]._id }, process.env.JWT_SECRET, { expiresIn: '1h' });

const origFindById = User.findById;
const origDistinct = User.distinct;

let server;
let baseUrl;

test.before(async () => {
  User.findById = async (id) => BY_ID[String(id)] || null;
  User.distinct = async () => ['64b000000000000000000016'];

  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  app.use('/api/employees', employeesRouter);
  app.use('/api/users', usersRouter);
  app.use('/api/leads', leadFunnelRouter);
  app.use('/api/leads', leadSourceRouter);
  app.use('/api/leads', phoneMatchRouter);
  app.use('/api/leads', retryQueueRouter);
  app.use('/api/leads', workforceSummaryRouter);
  app.use('/api/leads', agentDetailRouter);
  app.use('/api/leads', leadsRouter);
  app.use('/api/lead-pool', leadPoolRouter);
  app.use('/api/scripts', scriptsRouter);
  app.use('/api/audit-log', auditLogRouter);

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  User.findById = origFindById;
  User.distinct = origDistinct;
  if (server) await new Promise((resolve) => server.close(resolve));
});

async function req(method, path, { role, body } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (role) headers.Authorization = `Bearer ${tokenFor(role)}`;
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

test('unauthenticated requests receive 401 across protected endpoints', async () => {
  const endpoints = [
    ['POST',   '/api/employees'],
    ['PUT',    '/api/employees/64b000000000000000000016'],
    ['PATCH',  '/api/employees/64b000000000000000000016/status'],
    ['PATCH',  '/api/employees/64b000000000000000000016/target'],
    ['DELETE', '/api/employees/64b000000000000000000016'],
    ['POST',   '/api/auth/register'],
    ['GET',    '/api/users'],
    ['GET',    '/api/audit-log'],
    ['POST',   '/api/leads/bulk-assign'],
  ];
  for (const [method, path] of endpoints) {
    const r = await req(method, path, { body: method === 'GET' ? undefined : {} });
    assert.strictEqual(r.status, 401, `${method} ${path} should return 401 without token`);
  }
});

test('MIS receives HTTP 403 from every employee/user mutation and account-admin endpoint', async () => {
  const blocked = [
    ['POST',   '/api/employees',                                  { name: 'X', email: 'x@t.com', password: 'secret' }],
    ['PUT',    '/api/employees/64b000000000000000000016',         { name: 'X' }],
    ['PATCH',  '/api/employees/64b000000000000000000016/status',  { isActive: false }],
    ['PATCH',  '/api/employees/64b000000000000000000016/target',  { dailyTarget: 50 }],
    ['DELETE', '/api/employees/64b000000000000000000016',         {}],
    ['POST',   '/api/auth/register',                              { name: 'X', email: 'x@t.com', password: 'secret' }],
    ['GET',    '/api/users',                                      undefined],
  ];
  for (const [method, path, body] of blocked) {
    const r = await req(method, path, { role: 'mis', body });
    assert.strictEqual(r.status, 403, `MIS must get 403 on ${method} ${path}, got ${r.status}`);
  }
});

test('Admin and legacy isSuperAdmin pass isAdmin guard on employee mutation endpoints', async () => {
  // Sending invalid payload triggers 400 inside the route handler, proving isAdmin allowed it through.
  for (const role of ['admin', 'superAdmin']) {
    const r1 = await req('PATCH', '/api/employees/64b000000000000000000016/status', { role, body: { isActive: 'not-a-bool' } });
    assert.strictEqual(r1.status, 400, `${role} should pass isAdmin on PATCH status`);
    const r2 = await req('PATCH', '/api/employees/64b000000000000000000016/target', { role, body: { dailyTarget: -1 } });
    assert.strictEqual(r2.status, 400, `${role} should pass isAdmin on PATCH target`);
    const r3 = await req('POST', '/api/employees', { role, body: { role: 'invalid-role' } });
    assert.strictEqual(r3.status, 400, `${role} should pass isAdmin on POST /employees`);
  }
});

test('MIS receives HTTP 403 from audit-log and restricted integration endpoints', async () => {
  const restricted = [
    ['GET',  '/api/audit-log'],
    ['GET',  '/api/leads/funnel-data'],
    ['POST', '/api/leads/source-update'],
    ['POST', '/api/leads/phone-match'],
    ['GET',  '/api/leads/retry-queue'],
    ['GET',  '/api/leads/workforce-summary'],
    ['GET',  '/api/leads/agent-detail/64b000000000000000000016'],
  ];
  for (const [method, path] of restricted) {
    const r = await req(method, path, { role: 'mis', body: method === 'POST' ? {} : undefined });
    assert.strictEqual(r.status, 403, `MIS must get 403 on ${method} ${path}, got ${r.status}`);
  }
});

test('Service account retains access to integration endpoints (not 403)', async () => {
  const r = await req('POST', '/api/leads/phone-match', { role: 'serviceAccount', body: {} });
  assert.notStrictEqual(r.status, 401);
  assert.notStrictEqual(r.status, 403);
});

test('MIS passes requireOrgAccess on approved operational writes, while Manager/TL/Employee get 403', async () => {
  // Empty body triggers 400 validation inside handler, proving requireOrgAccess allowed MIS through.
  const misLead = await req('POST', '/api/leads/bulk-assign', { role: 'mis', body: {} });
  assert.strictEqual(misLead.status, 400, `MIS should pass requireOrgAccess on bulk-assign, got ${misLead.status}`);

  const misScript = await req('POST', '/api/scripts', { role: 'mis', body: {} });
  assert.strictEqual(misScript.status, 400, `MIS should pass requireOrgAccess on POST /scripts, got ${misScript.status}`);

  for (const role of ['manager', 'tl', 'employee']) {
    const r1 = await req('POST', '/api/leads/bulk-assign', { role, body: {} });
    assert.strictEqual(r1.status, 403, `${role} must get 403 on bulk-assign`);
    const r2 = await req('POST', '/api/scripts', { role, body: {} });
    assert.strictEqual(r2.status, 403, `${role} must get 403 on POST /scripts`);
  }
});

test('Admin can create an MIS user via POST /api/employees (role validation accepts mis)', async () => {
  const origFindOne = User.findOne;
  const origCreate = User.create;
  let createdPayload = null;
  try {
    User.findOne = async () => null;
    User.create = async (doc) => {
      createdPayload = doc;
      return { ...doc, _id: '64b000000000000000000099', toJSON() { const { password, ...rest } = this; return rest; } };
    };
    const r = await req('POST', '/api/employees', {
      role: 'admin',
      body: { name: 'MIS Staff', email: 'mis.staff@test.com', password: 'password123', role: 'mis' },
    });
    assert.strictEqual(r.status, 201);
    assert.strictEqual(createdPayload.role, 'mis');
    assert.strictEqual(r.json.data.role, 'mis');
    assert.strictEqual(r.json.data.password, undefined);
  } finally {
    User.findOne = origFindOne;
    User.create = origCreate;
  }
});

test('MIS cannot escalate privileges via PATCH /api/auth/profile', async () => {
  // Passing only role/isSuperAdmin without name or phone is rejected with 400 (fields ignored).
  const r = await req('PATCH', '/api/auth/profile', {
    role: 'mis',
    body: { role: 'admin', isSuperAdmin: true, isActive: true },
  });
  assert.strictEqual(r.status, 400);
});
