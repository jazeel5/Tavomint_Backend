import test from 'node:test';
import assert from 'node:assert/strict';
import {
  permissionCatalog,
  permissionKeys,
  defaultPermissions,
  hasPermission,
} from '../src/modules/access/permissions.js';
import {
  routePermissions,
  protectRoutes,
} from '../src/modules/access/route-permissions.js';

test('Default role capabilities include every prerequisite and preserve financial restrictions', () => {
  assert.equal(new Set(permissionKeys).size, permissionKeys.length);
  for (const role of ['admin', 'manager', 'cashier', 'waiter', 'kitchen']) {
    const permissions = defaultPermissions(role);
    for (const entry of permissionCatalog.filter((p) =>
      permissions.includes(p.key)
    ))
      for (const required of entry.requires)
        assert.ok(
          permissions.includes(required),
          `${role}: ${entry.key} requires ${required}`
        );
  }
  assert.equal(hasPermission({ role: 'waiter' }, 'orders.pay'), false);
  assert.equal(hasPermission({ role: 'kitchen' }, 'delivery.manage'), false);
  assert.equal(hasPermission({ role: 'cashier' }, 'employees.manage'), false);
  assert.equal(
    hasPermission(
      { role: 'custom_billing', permissions: ['orders.pay'] },
      'orders.pay'
    ),
    true
  );
  assert.equal(
    hasPermission({ role: 'cashier', permissions: [] }, 'orders.pay'),
    false
  );
  assert.equal(hasPermission({ role: 'custom_billing' }, 'orders.pay'), false);
});
test('Every declared route uses known permissions and security administration remains admin-only', () => {
  for (const [route, permissions] of Object.entries(routePermissions)) {
    for (const permission of permissions)
      assert.ok(
        permission === '@admin' || permissionKeys.includes(permission),
        route
      );
    if (/ \/(roles|staff(?!\/assignable)|audit|data-reset)/.test(route))
      assert.deepEqual(permissions, ['@admin'], route);
  }
});
test('New unclassified staff routes fail at startup; denied requests cannot pass legacy role hooks', () => {
  const router = {
    stack: [{ route: { path: '/unclassified', methods: { get: true } } }],
  };
  assert.throws(
    () => protectRoutes([{ path: '/', router }]),
    /Missing permission policy/
  );
  const guard = protectRoutes([
    {
      path: '/',
      router: {
        stack: [
          { route: { path: '/orders/:id/pay', methods: { post: true } } },
        ],
      },
    },
  ]);
  const req = {
    method: 'POST',
    path: '/orders/example/pay',
    user: { role: 'custom', permissions: [] },
  };
  assert.throws(
    () => guard(req, {}, () => assert.fail('Unauthorized handler ran')),
    /permission/
  );
  assert.equal(req.permissionChecked, undefined);
  let reached = false;
  guard(
    { ...req, user: { role: 'custom', permissions: ['orders.pay'] } },
    {},
    () => {
      reached = true;
    }
  );
  assert.equal(reached, true);
});
