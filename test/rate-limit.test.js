import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientIp } from '../src/auth/routes.js';
import { createRateLimiter } from '../server.js';
import { startApp } from './helpers.js';

const req = (remoteAddress, xff) => ({ socket: { remoteAddress }, headers: xff ? { 'x-forwarded-for': xff } : {} });

test('clientIp: trusts the last X-Forwarded-For hop only from a private peer', () => {
  assert.equal(clientIp(req('172.18.0.3', '203.0.113.7')), '203.0.113.7');
  assert.equal(clientIp(req('::ffff:172.18.0.3', '1.1.1.1, 203.0.113.7')), '203.0.113.7');
  assert.equal(clientIp(req('127.0.0.1', '203.0.113.7')), '203.0.113.7');
  assert.equal(clientIp(req('198.51.100.9', '203.0.113.7')), '198.51.100.9');
  assert.equal(clientIp(req('172.18.0.3')), '172.18.0.3');
});

test('rate limiter: blocks over the limit, recovers after the window', () => {
  const limit = createRateLimiter(60_000);
  const t0 = 1_000_000;
  for (let i = 0; i < 3; i++) assert.equal(limit('k', 3, t0), 0);
  assert.equal(limit('k', 3, t0 + 1000), 59);
  assert.equal(limit('other', 3, t0 + 1000), 0);
  assert.equal(limit('k', 3, t0 + 60_000), 0);
});

test('auth paths: 429 with Retry-After per client IP behind the proxy; /healthz and RPC exempt', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const from = (ip) => fetch(`${app.base}/login`, { headers: { 'x-forwarded-for': ip } });
  for (let i = 0; i < 30; i++) assert.equal((await from('203.0.113.1')).status, 200);
  const blocked = await from('203.0.113.1');
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal((await from('203.0.113.2')).status, 200);
  for (let i = 0; i < 35; i++) assert.equal((await fetch(`${app.base}/healthz`)).status, 200);
  for (let i = 0; i < 35; i++) assert.equal((await app.rpc('apiGetRestaurants')).status, 401);
});
