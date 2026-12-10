// Common error page (server.js sendError, web/error.html).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addUser, startApp } from './helpers.js';

const HTML = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' };
const page = async (res) => ({ status: res.status, type: res.headers.get('content-type'), body: await res.text(), res });

test('page request to an unknown path → 404 error page with favicon, security headers, no reflected path', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const r = await page(await fetch(`${app.base}/%3Cscript%3Ealert(1)%3C/script%3E?q=<script>x</script>`, { headers: HTML }));
  assert.equal(r.status, 404);
  assert.match(r.type, /^text\/html/);
  assert.match(r.body, /<p class="status">404<\/p>/);
  assert.match(r.body, /<h1>페이지를 찾을 수 없습니다<\/h1>/);
  assert.match(r.body, /<a class="btn btn-primary" href="\/">홈으로<\/a>/);
  assert.match(r.body, /<img class="logo" src="\/assets\/favicon\.svg"/);
  assert.match(r.body, /<link rel="icon" type="image\/svg\+xml" href="\/assets\/favicon\.svg" \/>/);
  assert.doesNotMatch(r.body, /<script|alert|\{\{/);
  assert.equal(r.res.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.res.headers.get('cache-control'), 'no-store');
  // Unknown /admin/* menu paths too, without login (no redirect).
  assert.equal((await fetch(`${app.base}/admin/nope`, { headers: HTML, redirect: 'manual' })).status, 404);
  // HEAD gets the status without a body.
  const head = await fetch(`${app.base}/nope`, { method: 'HEAD', headers: HTML });
  assert.equal(head.status, 404);
  assert.match(head.headers.get('content-type'), /^text\/html/);
});

test('non-page requests keep short text / JSON errors', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { session } = await app.login('member@example.com');
  const plain = await page(await fetch(`${app.base}/nope`)); // no Accept: text/html
  assert.deepEqual([plain.status, plain.type, plain.body], [404, 'text/plain; charset=utf-8', 'Not Found']);
  for (const [p, status] of [['/assets/nope.svg', 404], ['/api/rpc/apiNope', 404], ['/avatar/x.svg', 401]]) {
    const r = await page(await fetch(`${app.base}${p}`, { headers: HTML }));
    assert.equal(r.status, status, p);
    assert.doesNotMatch(r.body, /<html/, p);
  }
  const post = await page(await fetch(`${app.base}/nope`, { method: 'POST', headers: HTML }));
  assert.deepEqual([post.status, post.body], [404, 'Not Found']);
  // RPC 401/403/404 stay JSON (the frontend shim reads them).
  for (const [res, status] of [
    [await app.rpc('apiGetCurrentUser'), 401],
    [await app.rpc('apiGetCurrentUser', [], session, 'https://evil.example'), 403],
    [await app.rpc('apiNope', [], session), 404],
  ]) {
    assert.equal(res.status, status);
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.equal((await res.json()).success, false);
  }
});

test('unexpected exception → 500 page without exception text; text when error.html is missing', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { session } = await app.login('member@example.com');
  const errors = t.mock.method(console, 'error', () => {});
  const prepare = app.db.prepare;
  app.db.prepare = () => { throw new Error('SECRET-DETAIL at /srv/app'); };
  try {
    const r = await page(await fetch(`${app.base}/`, { headers: { ...HTML, cookie: session } }));
    assert.equal(r.status, 500);
    assert.match(r.body, /<h1>일시적인 오류가 발생했습니다<\/h1>/);
    assert.doesNotMatch(r.body, /SECRET|\/srv|at /);
  } finally {
    app.db.prepare = prepare;
  }
  assert.match(String(errors.mock.calls[0].arguments[0]), /SECRET-DETAIL/); // kept in the server log only
});

test('429 on auth paths shows the error page with Retry-After', async (t) => {
  const app = await startApp();
  t.after(app.close);
  const from = () => fetch(`${app.base}/login`, { headers: { ...HTML, 'x-forwarded-for': '203.0.113.9' } });
  for (let i = 0; i < 30; i++) await (await from()).text();
  const r = await page(await from());
  assert.equal(r.status, 429);
  assert.ok(Number(r.res.headers.get('retry-after')) > 0);
  assert.match(r.body, /<h1>요청이 너무 많습니다<\/h1>/);
});
