import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { routePermissions } from '../src/modules/access/route-permissions.js';

export async function verifyAccess({ test, admin, BrowserSession, appPool }) {
  const { apiRouteCatalog } = await import('../src/route-catalog.js');
  const password = 'Role-test-' + randomUUID();
  const email = `access-${randomUUID()}@example.test`;
  let catalog = await admin.call('GET', '/roles');
  let custom, member;
  const staff = new BrowserSession();
  await test('Administrators create custom roles and assign them to existing login accounts', async () => {
    custom = await admin.call(
      'POST',
      '/roles',
      {
        name: 'Menu assistant ' + randomUUID(),
        description: 'Only menu editing',
        permissions: ['menu.view', 'menu.availability', 'menu.manage'],
      },
      201
    );
    member = await admin.call(
      'POST',
      '/staff',
      { name: 'Role test', email, password, role: custom.key },
      201
    );
    const auth = await staff.login(email, password);
    assert.equal(auth.user.roleName, custom.name);
    assert.deepEqual(auth.user.permissions, [
      'menu.view',
      'menu.availability',
      'menu.manage',
    ]);
    await staff.call(
      'POST',
      '/categories',
      { name: 'Role test ' + randomUUID(), color: '#abcdef' },
      201
    );
    const b = await staff.call('GET', '/bootstrap');
    assert.ok(b.menuItems.length > 0);
    for (const field of ['customers', 'inventory', 'tables'])
      assert.deepEqual(b[field], []);
    await staff.call('GET', '/service-summary');
    await admin.call('DELETE', `/roles/${custom.id}`, undefined, 409);
  });
  await test('Custom roles cannot bypass any protected API by making requests directly', async () => {
    for (const route of apiRouteCatalog().filter((r) => r.authenticated)) {
      const key = route.method + ' ' + route.path.replace(/^\/api/, '');
      const required = routePermissions[key];
      if (
        !required.length ||
        required.some((p) => custom.permissions.includes(p))
      )
        continue;
      const path = route.path
        .replace(/^\/api/, '')
        .replace(/:[^/]+/g, randomUUID());
      await staff.call(
        route.method,
        path,
        route.method === 'GET' ? undefined : {},
        403
      );
    }
    await staff.call(
      'PUT',
      `/staff/${member.id}`,
      { name: 'Escalated', role: 'admin', active: true },
      403
    );
    await staff.call('GET', '/roles', undefined, 403);
  });
  await test('Selecting every permission still cannot grant administrator identity or edit login accounts', async () => {
    custom = await admin.call('PUT', `/roles/${custom.id}`, {
      name: custom.name,
      permissions: catalog.permissions.map((p) => p.key),
      revision: custom.revision,
    });
    await staff.login(email, password);
    await staff.call('GET', '/employees');
    for (const path of ['/roles', '/staff', '/data-reset/preview'])
      await staff.call('GET', path, undefined, 403);
    await staff.call(
      'PUT',
      `/staff/${member.id}`,
      { name: member.name, role: 'admin', active: true },
      403
    );
  });
  await test('Order-only staff still trigger automatic KOTs but cannot request manual printer copies', async () => {
    custom = await admin.call('PUT', `/roles/${custom.id}`, {
      name: custom.name,
      permissions: [
        'orders.view',
        'orders.manage',
        'menu.view',
        'customers.manage',
      ],
      revision: custom.revision,
    });
    await staff.login(email, password);
    const original = await admin.call('GET', '/printing/settings');
    const agents = await admin.call('GET', '/printing/agents');
    let createdAgent;
    try {
      if (!agents.items.some((a) => a.active))
        createdAgent = (
          await admin.call(
            'POST',
            '/printing/agents',
            { name: 'Access test agent' },
            201
          )
        ).agent;
      await admin.call('PUT', '/printing/settings', {
        ...original,
        autoPrintKot: true,
      });
      const menu = (await staff.call('GET', '/bootstrap')).menuItems.find(
        (item) =>
          item.available && !item.requiresVariant && !item.mealOptions?.combo
      );
      assert.ok(menu);
      const order = await staff.call(
        'POST',
        '/orders',
        {
          type: 'takeaway',
          discountCents: 0,
          items: [{ menuItemId: menu.id, quantity: 1 }],
          idempotencyKey: randomUUID(),
        },
        201
      );
      assert.ok(order.kotTickets.length);
      const queued = await appPool.query(
        "SELECT id FROM print_jobs WHERE kind='kot' AND source_id=$1",
        [order.kotTickets[0].id]
      );
      assert.ok(queued.rowCount > 0);
      await staff.call(
        'POST',
        '/printing/jobs',
        {
          kind: 'kot',
          sourceId: order.kotTickets[0].id,
          requestKey: randomUUID(),
        },
        403
      );
    } finally {
      await admin.call('PUT', '/printing/settings', original);
      if (createdAgent)
        await admin.call('DELETE', `/printing/agents/${createdAgent.id}`);
    }
  });
  await test('Role validation protects administrator access and rejects unknown grants and stale edits', async () => {
    const owner = (await admin.call('GET', '/auth/me')).user;
    await admin.call(
      'PUT',
      `/staff/${owner.id}`,
      { name: owner.name, role: 'cashier', active: true },
      409
    );
    await admin.call(
      'PUT',
      `/staff/${owner.id}`,
      { name: owner.name, role: 'admin', active: false },
      409
    );
    const administrator = catalog.roles.find((r) => r.key === 'admin');
    await admin.call(
      'PUT',
      `/roles/${administrator.id}`,
      { name: 'Admin', permissions: [], revision: administrator.revision },
      403
    );
    await admin.call('DELETE', `/roles/${administrator.id}`, undefined, 409);
    await admin.call(
      'POST',
      '/roles',
      { name: 'Unknown', permissions: ['@admin'] },
      400
    );
    await admin.call(
      'POST',
      '/roles',
      { name: 'Missing dependency', permissions: ['orders.pay'] },
      400
    );
    await admin.call(
      'POST',
      '/roles',
      { name: custom.name, permissions: [] },
      409
    );
    await admin.call(
      'PUT',
      `/staff/${member.id}`,
      { name: member.name, role: 'missing_role', active: true },
      400
    );
    const updated = await admin.call('PUT', `/roles/${custom.id}`, {
      name: custom.name,
      description: 'Access revoked',
      permissions: [],
      revision: custom.revision,
    });
    await admin.call(
      'PUT',
      `/roles/${custom.id}`,
      { name: custom.name, permissions: [], revision: custom.revision },
      409
    );
    custom = updated;
  });
  await test('Editing roles immediately revokes existing sessions, including restored stale session rows', async () => {
    await staff.call('GET', '/bootstrap', undefined, 401);
    await staff.login(email, password);
    await staff.call('GET', '/orders', undefined, 403);
    const raw = decodeURIComponent(staff.cookies.get('poss.sid')),
      sid = raw.slice(2, raw.lastIndexOf('.'));
    const snapshot = (
      await appPool.query('SELECT * FROM sessions WHERE sid=$1', [sid])
    ).rows[0];
    await admin.call('PUT', `/staff/${member.id}`, {
      name: member.name,
      role: 'waiter',
      active: true,
    });
    await appPool.query(
      'INSERT INTO sessions(sid,sess,expire) VALUES($1,$2,$3) ON CONFLICT(sid) DO UPDATE SET sess=EXCLUDED.sess,expire=EXCLUDED.expire',
      [snapshot.sid, snapshot.sess, snapshot.expire]
    );
    await staff.call('GET', '/bootstrap', undefined, 401);
    await staff.login(email, password);
    await staff.call('GET', '/orders');
    await staff.call('GET', '/reports', undefined, 403);
    await admin.call('DELETE', `/roles/${custom.id}`);
  });
  await test('Existing role permissions can be edited and restored without modifying their identities', async () => {
    const waiter = catalog.roles.find((r) => r.key === 'waiter');
    const changed = await admin.call('PUT', `/roles/${waiter.id}`, {
      name: waiter.name,
      description: waiter.description,
      permissions: [],
      revision: waiter.revision,
    });
    await staff.call('GET', '/auth/me', undefined, 401);
    await staff.login(email, password);
    await staff.call('GET', '/orders', undefined, 403);
    assert.deepEqual((await staff.call('GET', '/bootstrap')).menuItems, []);
    await admin.call('PUT', `/roles/${waiter.id}`, {
      name: waiter.name,
      description: waiter.description,
      permissions: waiter.permissions,
      revision: changed.revision,
    });
  });
  await admin.call('PUT', `/staff/${member.id}`, {
    name: member.name,
    role: 'waiter',
    active: false,
  });
}
