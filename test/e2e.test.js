import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import { VIEW_PATHS, assembleIndex } from '../server.js';
import { addUser, startApp } from './helpers.js';

test('E2E: unauthenticated → /login, fake login → assembled index → RPC round trip', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  assert.equal((await app.get('/healthz')).status, 200);
  const anon = await app.get('/');
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get('location'), '/login');

  const { session } = await app.login('member@example.com');
  const page = await app.get('/', session);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('content-security-policy'), "frame-ancestors 'none'");
  assert.equal((await app.get('/login')).headers.get('x-frame-options'), 'DENY');
  const privacy = await app.get('/privacy');
  assert.equal(privacy.status, 200);
  assert.equal(privacy.headers.get('x-frame-options'), 'DENY');
  assert.equal(privacy.headers.get('content-security-policy'), "frame-ancestors 'none'");
  assert.match(await privacy.text(), /개인정보 처리방침/);
  const html = await page.text();
  assert.doesNotMatch(html, /<\?!=/);
  assert.match(html, /<style>body\{\}<\/style>/);
  assert.match(html, /data-app-url="\/"/);
  assert.match(html, /<title>뉴슐랭 가이드<\/title>/);

  const res = await (await app.rpc('apiGetCurrentUser', [], session)).json();
  assert.match(res.data.profileUrl, /^\/avatar\/[\w-]+\.svg$/);
  assert.deepEqual(res, { success: true, data: { email: 'member@example.com', profileUrl: res.data.profileUrl, isAdmin: false, role: 'MEMBER', name: 'member@example.com', department: 'Not Assigned', dept: null, team: null }, message: 'Success' });
});

test('menu paths: index with a session, /login without; unknown paths 404; same list as the frontend', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { session } = await app.login('member@example.com');
  const index = await (await app.get('/', session)).text();
  for (const path of VIEW_PATHS) {
    const res = await app.get(path, session);
    assert.equal(res.status, 200, path);
    assert.equal(await res.text(), index, path);
    assert.equal((await app.get(path)).headers.get('location'), '/login', path);
  }
  assert.equal((await app.get('/nope', session)).status, 404);
  assert.equal((await app.get('/wheel/', session)).status, 404);
  assert.equal((await app.get('/admin/nope', session)).status, 404);

  const js = readFileSync(new URL('../web/javascript.html', import.meta.url), 'utf8');
  const paths = (name) => Object.values(JSON.parse(js.match(new RegExp(`const ${name} = (\\{[^}]+\\});`))[1].replace(/(\w+):/g, '"$1":')));
  assert.deepEqual([...new Set([...paths('VIEW_PATHS'), ...paths('ADMIN_TAB_PATHS')])].sort(), [...VIEW_PATHS].sort());
});

test('no legacy Google Sheet / Apps Script links left in web/ and src/', () => {
  for (const dir of ['../web/', '../src/', '../src/auth/', '../src/services/']) {
    for (const f of readdirSync(new URL(dir, import.meta.url)).filter((n) => /\.(html|js|sql)$/.test(n))) {
      const text = readFileSync(new URL(dir + f, import.meta.url), 'utf8');
      assert.doesNotMatch(text, /docs\.google\.com\/spreadsheets|script\.google\.com/, dir + f);
    }
  }
});

test('누구랑 먹지? dev mix uses the isDev flag, no department-name keywords left', () => {
  const js = readFileSync(new URL('../web/javascript.html', import.meta.url), 'utf8');
  assert.match(js, /if \(u\.isDev\) devs\.push\(u\)/);
  assert.doesNotMatch(js, /devKeywords|'Solution Development'|includes\(k\)/);
});

test('missing web/index.html → GET / is 503 but server still serves RPC', async (t) => {
  const { mkdtempSync, copyFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'llm-empty-'));
  for (const f of ['login.html', 'pending.html']) copyFileSync(fileURLToPath(new URL(`../web/${f}`, import.meta.url)), join(dir, f));
  const app = await startApp({ webDir: dir });
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { session } = await app.login('member@example.com');
  assert.equal((await app.get('/', session)).status, 503);
  // No error.html in this web dir either → short text even for a page request.
  const page = await fetch(`${app.base}/`, { headers: { cookie: session, accept: 'text/html' } });
  assert.deepEqual([page.status, await page.text()], [503, 'Service Unavailable']);
  assert.equal((await app.rpc('apiGetCurrentUser', [], session)).status, 200);
});

test('real web/index.html assembles with no template tags left', () => {
  const html = assembleIndex(fileURLToPath(new URL('../web/', import.meta.url)));
  assert.ok(html, 'web/index.html exists');
  assert.doesNotMatch(html, /<\?!?=?/);
  assert.match(html, /google\.script|script\.run/);
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(html.includes(`const APP_VERSION = "v${version}";`), 'header version comes from package.json');
});

test('backup: VACUUM INTO dated file, same-day overwrite, keeps newest N', async () => {
  const { mkdtempSync, readdirSync, statSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { backup } = await import('../server.js');
  const { makeDb } = await import('./helpers.js');
  const dir = mkdtempSync(join(tmpdir(), 'llm-bk-'));
  for (const d of ['20260101', '20260102', '20260103']) writeFileSync(join(dir, `app-${d}.db`), '');
  const db = makeDb();
  const now = new Date(2026, 11, 10, 9, 0, 0);
  assert.equal(backup(db, dir, 2, now), join(dir, 'app-20261210.db'));
  backup(db, dir, 2, now);
  assert.deepEqual(readdirSync(dir).sort(), ['app-20260103.db', 'app-20261210.db']);
  // A failed VACUUM INTO must not cost the day's existing backup.
  const size = statSync(join(dir, 'app-20261210.db')).size;
  db.close();
  assert.throws(() => backup(db, dir, 2, now));
  assert.deepEqual(readdirSync(dir).sort(), ['app-20260103.db', 'app-20261210.db']);
  assert.equal(statSync(join(dir, 'app-20261210.db')).size, size);
});

test('assets: favicon without session, allow-list only, no traversal; favicon links on every page', async (t) => {
  const app = await startApp({ webDir: fileURLToPath(new URL('../web/', import.meta.url)) });
  t.after(app.close);
  const svg = await app.get('/assets/favicon.svg');
  assert.equal(svg.status, 200);
  assert.equal(svg.headers.get('content-type'), 'image/svg+xml');
  assert.match(svg.headers.get('cache-control'), /max-age=\d{6,}/);
  const ico = await app.get('/favicon.ico');
  assert.deepEqual([ico.status, ico.headers.get('content-type')], [200, 'image/png']);
  assert.equal((await app.get('/assets/apple-touch-icon.png')).status, 200);
  assert.equal((await app.get('/assets/nope.svg')).status, 404);
  assert.equal((await app.get('/assets/.hidden.svg')).status, 404);
  assert.equal((await app.get('/assets/x.html')).status, 404);
  // Raw paths, not normalized by fetch.
  const raw = (path) => new Promise((resolve) => http.get(app.base + path, (r) => { r.resume(); resolve(r.statusCode); }));
  for (const p of ['/assets/../package.json', '/assets/..%2fpackage.json', '/assets/%2e%2e/server.js']) assert.equal(await raw(p), 404, p);
  for (const p of ['/login', '/privacy', '/pending']) assert.match(await (await app.get(p)).text(), /<link rel="icon" type="image\/svg\+xml" href="\/assets\/favicon\.svg" \/>/, p);
  for (const p of ['/login', '/pending']) assert.match(await (await app.get(p)).text(), /<img class="logo" src="\/assets\/favicon\.svg" alt="" width="60" height="60" \/>/, p);
});
