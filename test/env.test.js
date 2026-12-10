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
};

test('valid production env loads', () => {
  const env = loadEnv(prod);
  assert.deepEqual(env.providers, ['google']);
  assert.deepEqual(env.superAdminEmails, ['boss@example.com']);
});

for (const [label, patch, re] of [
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

const GOOGLE = { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' };

test('APP_SECRET is required outside production too (isolates cannot share a made-up one)', () => {
  assert.throws(() => loadEnv({ ...GOOGLE }), /APP_SECRET/);
  assert.equal(loadEnv({ APP_SECRET: 's', ...GOOGLE }).appOrigin, 'http://localhost:3300');
});

test('Google keys are required in development too (no other way to log in); the old fake flag does nothing', () => {
  for (const patch of [{}, { GOOGLE_CLIENT_ID: 'id' }, { GOOGLE_CLIENT_SECRET: 'secret' }, { OAUTH_FAKE_ENABLED: 'true' }]) {
    assert.throws(() => loadEnv({ NODE_ENV: 'development', APP_SECRET: 's', ...patch }), /Google 로그인 키 없음/, JSON.stringify(patch));
  }
  assert.deepEqual(loadEnv({ APP_SECRET: 's', OAUTH_FAKE_ENABLED: 'true', ...GOOGLE }).providers, ['google']);
});
