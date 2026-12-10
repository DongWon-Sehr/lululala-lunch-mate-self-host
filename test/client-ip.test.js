import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clientIp } from '../src/auth/routes.js';
import { addUser, startApp } from './helpers.js';

test('clientIp: CF-Connecting-IP only (X-Forwarded-For ignored), recorded on the session; null when absent', async (t) => {
  const req = (headers) => new Request('http://localhost/', { headers });
  assert.equal(clientIp(req({ 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1' })), '203.0.113.7');
  assert.equal(clientIp(req({ 'x-forwarded-for': '198.51.100.1' })), null);
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { stateCookie, callbackPath } = await app.beginLogin();
  await app.fetch(callbackPath('member@example.com'), { headers: { cookie: stateCookie, 'cf-connecting-ip': '203.0.113.9' } });
  assert.equal(app.db.prepare('SELECT ip FROM sessions').get().ip, '203.0.113.9');
});
