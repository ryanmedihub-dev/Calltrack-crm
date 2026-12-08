// Run: node --test middleware/auth.test.js
const test = require('node:test');
const assert = require('node:assert');
const {
  protect,
  isAdmin,
  isManager,
  isEmployee,
  requireFullAccess,
  requireOrgAccess,
  isSystemAdmin,
  isMisUser,
  hasFullAccess,
  hasOrgReadAccess,
  scoped,
  canAccessEmployee,
  scopeKey,
} = require('./auth');
const User = require('../models/User');
const employeesRouter = require('../routes/employees');
const authRouter = require('../routes/auth');
const usersRouter = require('../routes/users');
const leadsRouter = require('../routes/leads');
const scriptsRouter = require('../routes/scripts');
const auditLogRouter = require('../routes/auditLog');

const A = '64b000000000000000000001', B = '64b000000000000000000002';
const admin   = { user: { _id: 'x', role: 'admin' }, teamIds: null };
const mis     = { user: { _id: 'mis1', role: 'mis' }, teamIds: null };
const manager = { user: { _id: 'm1', role: 'manager' }, teamIds: [A] };

// Helper to invoke an Express middleware synchronously/async and capture status/next.
async function runMiddleware(mw, req) {
  let calledNext = false;
  let statusCode = null;
  let body = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(payload) { body = payload; return this; },
  };
  await mw(req, res, () => { calledNext = true; });
  return { calledNext, statusCode, body };
}

// Helper to find a route's middleware stack on an Express router.
function getRouteMiddlewares(router, method, path) {
  const layer = router.stack.find(
    (l) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()]
  );
  assert.ok(layer, `Route ${method.toUpperCase()} ${path} not found`);
  return layer.route.stack.map((s) => s.handle);
}

test('User model includes mis in role enum', () => {
  const roles = User.schema.path('role').enumValues;
  assert.ok(roles.includes('mis'));
  assert.ok(roles.includes('admin'));
  assert.ok(roles.includes('manager'));
  assert.ok(roles.includes('tl'));
  assert.ok(roles.includes('employee'));
});

test('role helper predicates', () => {
  assert.ok(isSystemAdmin({ role: 'admin' }));
  assert.ok(isSystemAdmin({ role: 'manager', isSuperAdmin: true }));
  assert.ok(!isSystemAdmin({ role: 'mis' }));
  assert.ok(!isSystemAdmin({ role: 'manager', isServiceAccount: true }));

  assert.ok(isMisUser({ role: 'mis' }));
  assert.ok(!isMisUser({ role: 'admin' }));
  assert.ok(!isMisUser({ role: 'manager' }));

  assert.ok(hasFullAccess({ role: 'admin' }));
  assert.ok(hasFullAccess({ role: 'manager', isSuperAdmin: true }));
  assert.ok(hasFullAccess({ role: 'manager', isServiceAccount: true }));
  assert.ok(!hasFullAccess({ role: 'mis' }));
  assert.ok(!hasFullAccess({ role: 'manager' }));
  assert.ok(!hasFullAccess({ role: 'tl' }));

  assert.ok(hasOrgReadAccess({ role: 'admin' }));
  assert.ok(hasOrgReadAccess({ role: 'mis' }));
  assert.ok(hasOrgReadAccess({ role: 'manager', isServiceAccount: true }));
  assert.ok(!hasOrgReadAccess({ role: 'manager' }));
  assert.ok(!hasOrgReadAccess({ role: 'tl' }));
  assert.ok(!hasOrgReadAccess({ role: 'employee' }));
});

test('protect rejects unauthenticated requests with 401', async () => {
  const res = await runMiddleware(protect, { headers: {} });
  assert.strictEqual(res.calledNext, false);
  assert.strictEqual(res.statusCode, 401);
});

test('isAdmin allows only Admin / isSuperAdmin and rejects MIS, Manager, TL, Employee, ServiceAccount with 403', async () => {
  for (const u of [{ role: 'admin' }, { role: 'manager', isSuperAdmin: true }]) {
    const r = await runMiddleware(isAdmin, { user: u });
    assert.strictEqual(r.calledNext, true);
  }
  for (const u of [
    { role: 'mis' },
    { role: 'manager' },
    { role: 'tl' },
    { role: 'employee' },
    { role: 'manager', isServiceAccount: true },
  ]) {
    const r = await runMiddleware(isAdmin, { user: u });
    assert.strictEqual(r.calledNext, false);
    assert.strictEqual(r.statusCode, 403);
  }
});

test('isManager allows Admin, MIS, Manager, TL, ServiceAccount and rejects Employee', async () => {
  for (const u of [
    { role: 'admin' },
    { role: 'mis' },
    { role: 'manager' },
    { role: 'tl' },
    { role: 'manager', isServiceAccount: true },
  ]) {
    const r = await runMiddleware(isManager, { user: u });
    assert.strictEqual(r.calledNext, true);
  }
  const emp = await runMiddleware(isManager, { user: { role: 'employee' } });
  assert.strictEqual(emp.calledNext, false);
  assert.strictEqual(emp.statusCode, 403);
});

test('requireOrgAccess allows Admin, MIS, ServiceAccount and rejects Manager, TL, Employee', async () => {
  for (const u of [
    { role: 'admin' },
    { role: 'mis' },
    { role: 'manager', isSuperAdmin: true },
    { role: 'manager', isServiceAccount: true },
  ]) {
    const r = await runMiddleware(requireOrgAccess, { user: u });
    assert.strictEqual(r.calledNext, true);
  }
  for (const u of [{ role: 'manager' }, { role: 'tl' }, { role: 'employee' }]) {
    const r = await runMiddleware(requireOrgAccess, { user: u });
    assert.strictEqual(r.calledNext, false);
    assert.strictEqual(r.statusCode, 403);
  }
});

test('requireFullAccess rejects MIS, Manager, TL, Employee with 403', async () => {
  for (const u of [{ role: 'mis' }, { role: 'manager' }, { role: 'tl' }, { role: 'employee' }]) {
    const r = await runMiddleware(requireFullAccess, { user: u });
    assert.strictEqual(r.calledNext, false);
    assert.strictEqual(r.statusCode, 403);
  }
});

test('isEmployee unchanged: allows only employee', async () => {
  assert.strictEqual((await runMiddleware(isEmployee, { user: { role: 'employee' } })).calledNext, true);
  assert.strictEqual((await runMiddleware(isEmployee, { user: { role: 'mis' } })).statusCode, 403);
});

test('all employee/user mutation endpoints enforce isAdmin (MIS gets 403)', async () => {
  const adminOnlyMutations = [
    [employeesRouter, 'post', '/'],
    [employeesRouter, 'patch', '/:id/status'],
    [employeesRouter, 'patch', '/:id/target'],
    [employeesRouter, 'put', '/:id'],
    [employeesRouter, 'delete', '/:id'],
    [authRouter, 'post', '/register'],
    [usersRouter, 'get', '/'],
  ];

  for (const [router, method, path] of adminOnlyMutations) {
    const mws = getRouteMiddlewares(router, method, path);
    assert.ok(mws.includes(protect), `${method} ${path} must include protect`);
    assert.ok(mws.includes(isAdmin), `${method} ${path} must include isAdmin`);
    const misRes = await runMiddleware(isAdmin, { user: { role: 'mis' } });
    assert.strictEqual(misRes.statusCode, 403, `MIS must get 403 on ${method} ${path}`);
  }
});

test('employee read endpoints permit MIS via isManager', () => {
  for (const path of ['/', '/tl-names', '/:id']) {
    const mws = getRouteMiddlewares(employeesRouter, 'get', path);
    assert.ok(mws.includes(protect));
    assert.ok(mws.includes(isManager));
  }
});

test('operational lead/script endpoints permit MIS via requireOrgAccess, while audit-log stays restricted', () => {
  for (const [method, path] of [
    ['post', '/bulk-assign'],
    ['post', '/bulk-transfer'],
    ['delete', '/bulk-delete'],
    ['delete', '/:id'],
    ['patch', '/:id/link-call'],
  ]) {
    const mws = getRouteMiddlewares(leadsRouter, method, path);
    assert.ok(mws.includes(requireOrgAccess), `leads ${method} ${path} should use requireOrgAccess`);
  }
  for (const [method, path] of [['post', '/'], ['put', '/:id'], ['delete', '/:id']]) {
    const mws = getRouteMiddlewares(scriptsRouter, method, path);
    assert.ok(mws.includes(requireOrgAccess), `scripts ${method} ${path} should use requireOrgAccess`);
  }
  const auditMws = getRouteMiddlewares(auditLogRouter, 'get', '/');
  assert.ok(auditMws.includes(requireFullAccess), 'audit-log must remain requireFullAccess');
});

test('scoped() leaves admin and MIS filters alone and ANDs team for managers', () => {
  assert.deepStrictEqual(scoped(admin, { x: 1 }), { x: 1 });
  assert.deepStrictEqual(scoped(mis, { x: 1 }), { x: 1 });
  // Requested employee outside the team still gets intersected with the team.
  assert.deepStrictEqual(scoped(manager, { employeeId: B }), { employeeId: B, $and: [{ employeeId: { $in: [A] } }] });
  assert.deepStrictEqual(scoped(manager, {}, 'assignedTo'), { $and: [{ assignedTo: { $in: [A] } }] });
});

test('canAccessEmployee', () => {
  assert.ok(canAccessEmployee(admin, B));
  assert.ok(canAccessEmployee(mis, B));
  assert.ok(canAccessEmployee(manager, A));
  assert.ok(canAccessEmployee(manager, { _id: A })); // populated doc
  assert.ok(!canAccessEmployee(manager, B));
  assert.ok(!canAccessEmployee(manager, null));      // unassigned
});

test('cache keys never shared between scopes', () => {
  assert.strictEqual(scopeKey(admin), 'all');
  assert.strictEqual(scopeKey(mis), 'all');
  assert.strictEqual(scopeKey(manager), 'u:m1');
});
