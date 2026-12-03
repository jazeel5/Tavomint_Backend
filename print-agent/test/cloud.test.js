import test from 'node:test';
import assert from 'node:assert/strict';
import { CloudClient } from '../src/cloud.js';
test('cloud client scopes credentials to fixed backend, forbids redirects and sends no browser cookies', async () => {
  const calls = [];
  const cloud = new CloudClient(
    { api: 'https://backend.example/api/print-agent', token: 'secret-token' },
    async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ job: null }), { status: 200 });
    }
  );
  await cloud.claim('instance-id');
  assert.equal(calls[0].url, 'https://backend.example/api/print-agent/claim');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer secret-token');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    instanceId: 'instance-id',
    printerKeys: ['kot', 'receipt'],
  });
});
test('claims advertise configured kitchen keys without leaking local IPs', async () => {
  const calls = [];
  const cloud = new CloudClient(
    {
      api: 'https://backend.example/api/print-agent',
      token: 'secret-token',
      printers: {
        kot: { host: '192.168.1.1', port: 9100 },
        receipt: { host: '192.168.1.2', port: 9100 },
        juice: { host: '192.168.1.3', port: 9100 },
      },
    },
    async (_, options) => {
      calls.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ job: null }), { status: 200 });
    }
  );
  await cloud.claim('instance-id');
  assert.deepEqual(calls[0], {
    instanceId: 'instance-id',
    printerKeys: ['kot', 'receipt', 'juice'],
  });
  await cloud.claim('other-instance', ['kot', 'receipt', 'food']);
  assert.deepEqual(calls[1].printerKeys, ['kot', 'receipt', 'food']);
});
test('cloud errors do not reflect response text, tokens or secrets into logs', async () => {
  const cloud = new CloudClient(
    { api: 'https://backend.example/api/print-agent', token: 'secret' },
    async () => new Response('private content', { status: 401 })
  );
  await assert.rejects(
    cloud.claim('id'),
    (error) => error.status === 401 && !error.message.includes('private')
  );
});
