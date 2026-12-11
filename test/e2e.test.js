import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { cpSync, mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VIEW_PATHS } from '../src/app.js';
import { assembleIndex, build } from '../scripts/build.js';
import { addUser, startApp } from './helpers.js';

test('E2E: unauthenticated → /login, Google login (test adapter) → assembled index → RPC round trip', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  assert.equal((await app.get('/healthz')).status, 200);
  assert.equal((await app.get('/')).headers.get('location'), '/restaurants'); // 메인 → 식당 리스트 주소
  const anon = await app.get('/restaurants');
  assert.equal(anon.status, 302);
  assert.equal(anon.headers.get('location'), '/login');

  const { session } = await app.login('member@example.com');
  assert.equal((await app.get('/', session)).headers.get('location'), '/restaurants');
  const page = await app.get('/restaurants', session);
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
  assert.deepEqual(res, { success: true, data: { email: 'member@example.com', profileUrl: res.data.profileUrl, isAdmin: false, role: 'MEMBER', name: 'member@example.com', department: 'Not Assigned', dept: null, team: null, rosterHidden: true }, message: 'Success' });
});

test('menu paths: index with a session, /login without; unknown paths 404; same list as the frontend', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { session } = await app.login('member@example.com');
  const index = await (await app.get('/restaurants', session)).text();
  for (const path of [...VIEW_PATHS, '/restaurants/048ff3a4-246e-437b-9e5d-18275c311112']) {
    const res = await app.get(path, session);
    assert.equal(res.status, 200, path);
    assert.equal(await res.text(), index, path);
    assert.equal((await app.get(path)).headers.get('location'), '/login', path);
  }
  assert.equal((await app.get('/nope', session)).status, 404);
  assert.equal((await app.get('/wheel/', session)).status, 404);
  assert.equal((await app.get('/restaurants/a/b', session)).status, 404);
  assert.equal((await app.get('/restaurants/', session)).status, 404);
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

test('missing web/index.html → GET / is 503 but the app still serves RPC', async (t) => {
  const { mkdtempSync, copyFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'llm-empty-'));
  for (const f of ['login.html', 'pending.html']) copyFileSync(fileURLToPath(new URL(`../web/${f}`, import.meta.url)), join(dir, f));
  const app = await startApp({ webDir: dir });
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { session } = await app.login('member@example.com');
  assert.equal((await app.get('/restaurants', session)).status, 503);
  // No error.html in this web dir either → short text even for a page request.
  const page = await app.fetch(`/restaurants`, { headers: { cookie: session, accept: 'text/html' } });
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

test('assets: build copies web/assets to dist with _routes.json/_headers; /favicon.ico via ASSETS; favicon links on every page', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'llm-build-'));
  cpSync(fileURLToPath(new URL('../web/', import.meta.url)), join(root, 'web'), { recursive: true });
  build(root);
  assert.deepEqual(readdirSync(join(root, 'dist/assets')).sort(), ['apple-touch-icon.png', 'favicon-32.png', 'favicon.svg', 'og.png']);
  // Static /assets/* never reach the Function (no session, no per-request cost); everything else does.
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'dist/_routes.json'), 'utf8')), { version: 1, include: ['/*'], exclude: ['/assets/*'] });
  assert.match(readFileSync(join(root, 'dist/_headers'), 'utf8'), /^\/assets\/\*\n {2}Cache-Control: public, max-age=\d{6,}\n {2}X-Content-Type-Options: nosniff\n$/);
  assert.match(readFileSync(join(root, 'src/generated/pages.js'), 'utf8'), /^\/\/ .*\nexport default \{"indexHtml":/);

  const app = await startApp({ webDir: fileURLToPath(new URL('../web/', import.meta.url)) });
  t.after(app.close);
  const ico = await app.get('/favicon.ico');
  assert.deepEqual([ico.status, ico.headers.get('content-type')], [200, 'image/png']);
  assert.equal(ico.headers.get('x-content-type-options'), 'nosniff');
  for (const p of ['/login', '/privacy', '/pending']) assert.match(await (await app.get(p)).text(), /<link rel="icon" type="image\/svg\+xml" href="\/assets\/favicon\.svg" \/>/, p);
  for (const p of ['/login', '/pending']) assert.match(await (await app.get(p)).text(), /<img class="logo" src="\/assets\/favicon\.svg" alt="" width="60" height="60" \/>/, p);
});

test('common security headers on every Function response (Caddy used to add them)', async (t) => {
  const app = await startApp();
  t.after(app.close);
  for (const res of [await app.get('/login'), await app.get('/healthz'), await app.get('/nope'), await app.rpc('apiGetCurrentUser')]) {
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=31536000');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  }
});

test('login page link preview: og tags with absolute APP_ORIGIN URLs, og image exists', async (t) => {
  const { mkdtempSync, copyFileSync, existsSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'llm-og-'));
  for (const f of ['login.html', 'pending.html']) copyFileSync(fileURLToPath(new URL(`../web/${f}`, import.meta.url)), join(dir, f));
  const app = await startApp({ webDir: dir });
  t.after(app.close);
  const html = await (await app.get('/login')).text();
  assert.doesNotMatch(html, /\{\{origin\}\}/);
  assert.match(html, /<title>룰루랄라 뉴슐랭 가이드<\/title>/);
  assert.match(html, new RegExp(`<meta property="og:image" content="${app.env.appOrigin}/assets/og\\.png\\?v=\\d+\\.\\d+\\.\\d+" />`));
  assert.ok(html.includes(`<meta property="og:url" content="${app.env.appOrigin}/" />`));
  assert.ok(existsSync(fileURLToPath(new URL('../web/assets/og.png', import.meta.url))));
});
