import test from 'node:test';
import assert from 'node:assert/strict';
import session from 'express-session';
import { schemas } from '../src/shared/validation.js';
import {
  REMEMBER_ME_MS,
  setLoginPersistence,
} from '../src/modules/auth/session-policy.js';

test('Remember me defaults off and accepts only a boolean', () => {
  const login = { email: 'owner@example.com', password: 'example password' };
  assert.equal(schemas.login.parse(login).rememberMe, false);
  for (const rememberMe of [true, false])
    assert.equal(
      schemas.login.parse({ ...login, rememberMe }).rememberMe,
      rememberMe
    );
  for (const rememberMe of ['true', 'false', 1, null])
    assert.equal(
      schemas.login.safeParse({ ...login, rememberMe }).success,
      false
    );
});

test('remembered sessions persist for 30 days without weakening cookie protections', () => {
  const value = {
    cookie: new session.Cookie({
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
    }),
  };
  const before = Date.now();
  setLoginPersistence(value, true);
  assert.equal(value.cookie.originalMaxAge, REMEMBER_ME_MS);
  assert.ok(value.cookie.expires.valueOf() >= before + REMEMBER_ME_MS);
  const serialized = value.cookie.serialize('poss.sid', 'opaque-session-id');
  assert.match(serialized, /Expires=/);
  assert.match(serialized, /HttpOnly/);
  assert.match(serialized, /Secure/);
  assert.match(serialized, /SameSite=Lax/);
  // Signing in without Remember me replaces the persistent lifetime.
  setLoginPersistence(value, false);
  assert.equal(value.cookie.expires, null);
  assert.equal(value.cookie.originalMaxAge, null);
  assert.doesNotMatch(
    value.cookie.serialize('poss.sid', 'new-session-id'),
    /Expires=|Max-Age=/
  );
});
