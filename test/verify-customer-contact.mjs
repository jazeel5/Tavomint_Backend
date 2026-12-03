import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// Called only by the harness using its freshly created disposable database.
// Print jobs are inspected as HTML; no print-agent socket or live DB is used.
export async function verifyCustomerContact({
  test,
  admin,
  menu,
  appPool,
  baseUrl,
}) {
  const base = {
    name: 'Secondary contact guest',
    phone: '9000000201',
    address: 'Second contact street',
  };
  let guest, order, split, originalSettings, visibleSettings, agent;
  const queued = [];
  const currentGuest = async () =>
    (await admin.call('GET', '/customers')).find((row) => row.id === guest.id);
  const update = (contact) =>
    admin.call('PUT', `/customers/${guest.id}`, { ...base, ...contact });
  const createOrder = () =>
    admin.call(
      'POST',
      '/orders',
      {
        type: 'delivery',
        customerId: guest.id,
        items: [
          {
            menuItemId: menu.id,
            quantity: 1,
            notes: 'First contact test serving',
          },
          {
            menuItemId: menu.id,
            quantity: 1,
            notes: 'Second contact test serving',
          },
        ],
        idempotencyKey: randomUUID(),
      },
      201
    );

  await test('Customer optional contact accepts email or secondary phone and explicit replacement clears the old slot', async () => {
    guest = await admin.call(
      'POST',
      '/customers',
      { ...base, optionalContact: ' Contact@Example.Test ' },
      201
    );
    assert.equal(guest.email, 'contact@example.test');
    assert.equal(guest.alternatePhone, '');
    guest = await update({ optionalContact: ' +91 (900) 000-0202 ' });
    assert.equal(guest.alternatePhone, '+91 (900) 000-0202');
    assert.equal(guest.email, '');
    guest = await update({ optionalContact: ' replacement@example.test ' });
    assert.equal(guest.email, 'replacement@example.test');
    assert.equal(guest.alternatePhone, '');
    guest = await update({ optionalContact: '   ' });
    assert.equal(guest.email, '');
    assert.equal(guest.alternatePhone, '');
    assert.equal(guest.phone, base.phone);
  });

  await test('Legacy customer updates preserve omitted contacts, including concurrent edits to different contact fields', async () => {
    guest = await update({
      email: 'legacy@example.test',
      alternatePhone: '9000000202',
    });
    await Promise.all([
      update({ email: 'changed@example.test' }),
      update({ alternatePhone: '9000000203' }),
    ]);
    guest = await currentGuest();
    assert.equal(guest.email, 'changed@example.test');
    assert.equal(guest.alternatePhone, '9000000203');
    guest = await update({ notes: 'Contacts intentionally omitted' });
    assert.equal(guest.email, 'changed@example.test');
    assert.equal(guest.alternatePhone, '9000000203');
    for (const extra of [
      { optionalContact: 'call me tomorrow' },
      { optionalContact: '123' },
      { optionalContact: 'missing@' },
      { optionalContact: '9000000204', email: 'ambiguous@example.test' },
      { optionalContact: 'new@example.test', alternatePhone: '9000000204' },
      { alternatePhone: 'wrong number' },
    ])
      await admin.call(
        'PUT',
        `/customers/${guest.id}`,
        { ...base, ...extra },
        400
      );
    assert.deepEqual(await currentGuest(), guest);
  });

  await test('Bootstrap, customer accounts and loyalty expose the separate secondary phone', async () => {
    const bootstrap = await admin.call('GET', '/bootstrap');
    assert.equal(
      bootstrap.customers.find((row) => row.id === guest.id).alternatePhone,
      guest.alternatePhone
    );
    const accounts = await admin.call(
      'GET',
      `/customer-accounts?q=${guest.alternatePhone}`
    );
    assert.ok(
      accounts.items.some(
        (row) =>
          row.customerId === guest.id &&
          row.alternatePhone === guest.alternatePhone
      )
    );
    const account = await admin.call('GET', `/customer-accounts/${guest.id}`);
    assert.equal(account.customer.alternatePhone, guest.alternatePhone);
    const loyalty = await admin.call('GET', '/loyalty/accounts');
    assert.equal(
      loyalty.find((row) => row.customerId === guest.id).alternatePhone,
      guest.alternatePhone
    );
  });

  try {
    originalSettings = await admin.call('GET', '/printing/settings');
    visibleSettings = {
      ...originalSettings,
      autoPrintKot: false,
      kot: {
        ...originalSettings.kot,
        showCustomer: true,
        showCustomerName: true,
        showCustomerPhone: true,
      },
      receipt: {
        ...originalSettings.receipt,
        showCustomer: true,
        showCustomerName: true,
        showCustomerPhone: true,
        showCustomerEmail: true,
      },
    };
    await admin.call('PUT', '/printing/settings', visibleSettings);
    agent = await admin.call(
      'POST',
      '/printing/agents',
      { name: 'Secondary contact integration PC' },
      201
    );

    await test('Customer accounts and order history find formatted primary and secondary phones without matching empty normalized queries', async () => {
      const formattedGuest = await admin.call(
        'POST',
        '/customers',
        {
          name: 'Formatted contact search guest',
          phone: '+91 (900) 000-0211',
          alternatePhone: '+91 (900) 000-0212',
        },
        201
      );
      const formattedOrder = await admin.call(
        'POST',
        '/orders',
        {
          type: 'takeaway',
          customerId: formattedGuest.id,
          items: [{ menuItemId: menu.id, quantity: 1 }],
          idempotencyKey: randomUUID(),
        },
        201
      );
      assert.equal(formattedOrder.customerPhone, '+91 (900) 000-0211');
      assert.equal(formattedOrder.customerAlternatePhone, '+91 (900) 000-0212');
      for (const [query, expected] of [
        ['9000000211', true],
        ['9000000212', true],
        ['900 000 0211', true],
        ['(900)-000-0212', true],
        ['xyzcontactmissing', false],
        ['!!!', false],
      ]) {
        const encoded = encodeURIComponent(query);
        const [accounts, history] = await Promise.all([
          admin.call('GET', `/customer-accounts?q=${encoded}`),
          admin.call('GET', `/orders/history?search=${encoded}`),
        ]);
        assert.equal(
          accounts.items.some((row) => row.customerId === formattedGuest.id),
          expected,
          `Customer account search: ${query}`
        );
        assert.equal(
          history.items.some((row) => row.id === formattedOrder.id),
          expected,
          `Order history search: ${query}`
        );
      }
    });

    await test('Orders, KOT previews and queued HTML snapshot the secondary phone separately from email', async () => {
      order = await createOrder();
      assert.equal(order.customerAlternatePhone, '9000000203');
      assert.equal(order.customerEmail, 'changed@example.test');
      assert.equal(order.kotTickets[0].customerAlternatePhone, '9000000203');
      for (const kind of ['kot', 'receipt']) {
        const sourceId = kind === 'kot' ? order.kotTickets[0].id : order.id;
        const preview = await admin.call('POST', '/printing/preview', {
          kind,
          sourceId,
        });
        assert.match(preview.html, /Second phone: 9000000203/);
        assert.match(preview.html, /9000000201/);
        if (kind === 'kot')
          assert.doesNotMatch(preview.html, /changed@example\.test/);
        const result = await admin.call(
          'POST',
          '/printing/jobs',
          { kind, sourceId, requestKey: randomUUID() },
          201
        );
        const saved = (
          await appPool.query('SELECT id,html FROM print_jobs WHERE id=$1', [
            result.job.id,
          ])
        ).rows[0];
        assert.equal(saved.html, preview.html);
        queued.push(saved);
      }
      guest = await update({ alternatePhone: '9000000204' });
      const savedOrder = await admin.call('GET', `/orders/${order.id}`);
      assert.equal(savedOrder.customerAlternatePhone, '9000000203');
      for (const job of queued) {
        assert.equal(
          (
            await appPool.query('SELECT html FROM print_jobs WHERE id=$1', [
              job.id,
            ])
          ).rows[0].html,
          job.html
        );
      }
      const history = await admin.call(
        'GET',
        '/orders/history?search=9000000203'
      );
      assert.ok(
        history.items.some(
          (row) =>
            row.id === order.id && row.customerAlternatePhone === '9000000203'
        )
      );
    });

    await test('Phone visibility hides both customer numbers without hiding email and private e-bills retain the saved contact', async () => {
      for (const kind of ['kot', 'receipt']) {
        const sourceId = kind === 'kot' ? order.kotTickets[0].id : order.id;
        for (const hidden of [
          { showCustomerPhone: false },
          { showCustomer: false },
        ]) {
          const preview = await admin.call('POST', '/printing/preview', {
            kind,
            sourceId,
            config: {
              ...visibleSettings,
              [kind]: { ...visibleSettings[kind], ...hidden },
            },
          });
          assert.doesNotMatch(preview.html, /9000000201|9000000203/);
          if (kind === 'receipt' && hidden.showCustomerPhone === false)
            assert.match(preview.html, /changed@example\.test/);
        }
      }
      const response = await fetch(
        `${baseUrl}/api/orders/${order.id}/e-bill?download=1`,
        {
          headers: {
            Cookie: [...admin.cookies]
              .map(([key, value]) => `${key}=${value}`)
              .join('; '),
          },
        }
      );
      assert.equal(response.status, 200);
      const html = await response.text();
      assert.match(html, /Second phone: 9000000203/);
      assert.doesNotMatch(html, /9000000204/);
    });

    await test('Whole-line bill splits preserve the original secondary phone and historical link snapshot', async () => {
      split = await admin.call('POST', `/orders/${order.id}/split`, {
        itemIds: [order.items[0].id],
        reason: 'Separate guest payment',
        idempotencyKey: randomUUID(),
      });
      assert.equal(split.source.customerAlternatePhone, '9000000203');
      assert.equal(split.split.customerAlternatePhone, '9000000203');
      const link = (
        await appPool.query(
          'SELECT snapshot FROM order_bill_links WHERE source_order_id=$1 AND target_order_id=$2',
          [order.id, split.split.id]
        )
      ).rows[0];
      assert.equal(link.snapshot.original.customerAlternatePhone, '9000000203');
      assert.equal(
        link.snapshot.original.customerEmail,
        'changed@example.test'
      );
    });

    await test('Reassigning customer details refreshes the secondary-phone snapshot while old queued HTML remains immutable', async () => {
      const refreshed = await admin.call(
        'PATCH',
        `/orders/${split.split.id}/metadata`,
        { customerId: guest.id }
      );
      assert.equal(refreshed.customerAlternatePhone, '9000000204');
      assert.equal(refreshed.customerEmail, 'changed@example.test');
      const cleared = await admin.call(
        'PATCH',
        `/orders/${split.split.id}/metadata`,
        { customerId: null }
      );
      assert.equal(cleared.customerAlternatePhone, '');
      for (const job of queued)
        assert.equal(
          (
            await appPool.query('SELECT html FROM print_jobs WHERE id=$1', [
              job.id,
            ])
          ).rows[0].html,
          job.html
        );
    });
  } finally {
    for (const job of queued) {
      const state = (
        await appPool.query('SELECT status FROM print_jobs WHERE id=$1', [
          job.id,
        ])
      ).rows[0];
      if (state?.status === 'queued')
        await admin.call('POST', `/printing/jobs/${job.id}/cancel`, {});
    }
    if (originalSettings)
      await admin.call('PUT', '/printing/settings', originalSettings);
    if (agent) await admin.call('DELETE', `/printing/agents/${agent.agent.id}`);
  }
}
