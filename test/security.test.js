import test from 'node:test';
import assert from 'node:assert/strict';
// Authentication middleware tests do not connect to PostgreSQL.
process.env.DATABASE_URL ||= 'postgresql://localhost/poss_unit_test';
const { csrfProtection } = await import('../src/modules/auth/auth.js');
const { config } = await import('../src/config/env.js');
function request({
  method = 'POST',
  origin,
  token = 'a'.repeat(64),
  sessionToken = 'a'.repeat(64),
} = {}) {
  let status = 200,
    passed = false;
  const req = {
    method,
    session: { csrfToken: sessionToken },
    get: (name) =>
      name === 'Origin' ? origin : name === 'X-CSRF-Token' ? token : undefined,
  };
  const res = {
    status: (value) => {
      status = value;
      return res;
    },
    json: () => res,
  };
  csrfProtection(req, res, () => {
    passed = true;
  });
  return { status, passed };
}
test('state changes require a matching token, including before login', () => {
  assert.equal(request().passed, true);
  assert.equal(request({ token: '' }).status, 403);
  assert.equal(request({ sessionToken: '' }).status, 403);
  assert.equal(request({ token: 'b'.repeat(64) }).status, 403);
  assert.equal(request({ token: 'short' }).status, 403);
  assert.equal(request({ method: 'GET', token: '' }).passed, true);
});
test('development accepts both loopback spellings of the configured origin', () => {
  const previous = { ...config };
  try {
    config.production = false;
    config.clientOrigin = 'http://localhost:5173';
    config.port = 4000;
    for (const origin of [
      'http://localhost:5173',
      'http://127.0.0.1:5173',
      'http://localhost:4000',
      'http://127.0.0.1:4000',
    ])
      assert.equal(request({ origin }).passed, true, origin);
    for (const origin of [
      'https://evil.example',
      'http://localhost:5000',
      'http://localhost.evil.example:5173',
    ])
      assert.equal(request({ origin }).status, 403, origin);
  } finally {
    Object.assign(config, previous);
  }
});
test('production accepts only the explicitly configured origin', () => {
  const previous = { ...config };
  try {
    config.production = true;
    config.clientOrigin = 'https://pos.example.com';
    assert.equal(request({ origin: 'https://pos.example.com' }).passed, true);
    for (const origin of [
      'http://localhost:4000',
      'http://127.0.0.1:5173',
      'https://pos.example.com.evil.example',
    ])
      assert.equal(request({ origin }).status, 403, origin);
  } finally {
    Object.assign(config, previous);
  }
});
