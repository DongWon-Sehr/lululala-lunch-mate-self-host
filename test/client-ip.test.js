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
  const start = await app.get('/auth/fake?email=member%40example.com');
  const loc = new URL(start.headers.get('location'));
  await app.fetch(loc.pathname + loc.search, { headers: { cookie: app.cookieOf(start, 'llm_oauth_state'), 'cf-connecting-ip': '203.0.113.9' } });
  assert.equal(app.db.prepare('SELECT ip FROM sessions').get().ip, '203.0.113.9');
});
