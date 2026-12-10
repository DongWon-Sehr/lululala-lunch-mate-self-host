import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadEnv } from '../src/env.js';

const prod = {
  NODE_ENV: 'production',
  APP_ORIGIN: 'https://lunch.example.com',
  APP_SECRET: 'x'.repeat(32),
  SUPER_ADMIN_EMAILS: 'boss@example.com',
  GOOGLE_CLIENT_ID: 'id',
  GOOGLE_CLIENT_SECRET: 'secret',
  OAUTH_FAKE_ENABLED: 'false',
};

test('valid production env loads', () => {
  const env = loadEnv(prod);
  assert.deepEqual(env.providers, ['google']);
  assert.deepEqual(env.superAdminEmails, ['boss@example.com']);
});

for (const [label, patch, re] of [
  ['fake enabled', { OAUTH_FAKE_ENABLED: 'true' }, /OAUTH_FAKE_ENABLED/],
  ['no real provider', { GOOGLE_CLIENT_ID: '' }, /제공자/],
  ['google without secret', { GOOGLE_CLIENT_SECRET: '' }, /제공자/],
  ['short APP_SECRET', { APP_SECRET: 'short' }, /APP_SECRET/],
  ['http origin', { APP_ORIGIN: 'http://lunch.example.com' }, /APP_ORIGIN/],
  ['no super admin', { SUPER_ADMIN_EMAILS: ' ' }, /SUPER_ADMIN_EMAILS/],
]) {
  test(`production refuses: ${label}`, () => {
    assert.throws(() => loadEnv({ ...prod, ...patch }), re);
  });
}

for (const origin of ['https://lunch.example.com', 'http://lunch.example.com', 'http://localhost.example.com', 'http://127.0.0.1.nip.io:3000']) {
  test(`fake refused on non-local origin regardless of NODE_ENV: ${origin}`, () => {
    assert.throws(() => loadEnv({ NODE_ENV: 'development', OAUTH_FAKE_ENABLED: 'true', APP_ORIGIN: origin, APP_SECRET: 's' }), /OAUTH_FAKE_ENABLED/);
  });
}

test('fake allowed on local origins', () => {
  for (const origin of [undefined, 'http://localhost', 'http://127.0.0.1:8080/']) {
    assert.deepEqual(loadEnv({ OAUTH_FAKE_ENABLED: 'true', APP_ORIGIN: origin, APP_SECRET: 's' }).providers, ['fake']);
  }
});

test('APP_SECRET is required outside production too (isolates cannot share a made-up one)', () => {
  assert.throws(() => loadEnv({}), /APP_SECRET/);
  assert.equal(loadEnv({ APP_SECRET: 's' }).appOrigin, 'http://localhost:8788');
});
