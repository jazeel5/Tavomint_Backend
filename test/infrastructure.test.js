import test from 'node:test';
import assert from 'node:assert/strict';
import { envInteger } from '../src/config/env.js';
import { errorHandler } from '../src/middleware/error-handler.js';

test('database tuning values reject unsafe pool sizes and invalid timeouts', () => {
  const key = 'TAVOMINT_UNIT_CONFIG';
  try {
    assert.equal(envInteger(key, 12, 1, 100), 12);
    process.env[key] = '20';
    assert.equal(envInteger(key, 12, 1, 100), 20);
    for (const value of ['0', '-1', '101', '1.5', 'Infinity', '12ms']) {
      process.env[key] = value;
      assert.throws(() => envInteger(key, 12, 1, 100), /must be an integer/);
    }
  } finally {
    delete process.env[key];
  }
});

test('database timeouts return a retryable response without database details', () => {
  for (const code of ['57014', '55P03']) {
    let status, body;
    const res = {
      status: (n) => {
        status = n;
        return res;
      },
      json: (v) => {
        body = v;
      },
    };
    errorHandler({ code, message: 'private SQL detail' }, {}, res, () =>
      assert.fail('Unexpected next')
    );
    assert.equal(status, 503);
    assert.match(body.error.message, /retry the same request/);
    assert.ok(!JSON.stringify(body).includes('private SQL detail'));
  }
});
