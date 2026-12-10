import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.js';
import { loadEnv } from '../src/env.js';
import { createApp } from '../server.js';

export const ORIGIN = 'http://localhost:3000';

export function makeDb() {
  return openDb(join(mkdtempSync(join(tmpdir(), 'llm-test-')), 'app.db'));
}

export function addUser(db, { email, role = 'MEMBER', status = 'APPROVED', name = email.split('@')[0] }) {
  const now = new Date().toISOString();
  const id = randomUUID();
  db.prepare(
    `INSERT INTO users (id, email, name, status, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, email, name, status, role, now, now);
  return { id, email, name, role, status };
}

export function addRestaurant(db, { id = randomUUID(), name = '식당', enabled = 1, created_by = 'SYSTEM' } = {}) {
  const now = new Date().toISOString();
  db.prepare(`INSERT INTO restaurant (id, name, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`).run(id, name, enabled, created_by, now, now);
  return id;
}

/** Minimal web dir so tests do not depend on the real frontend files. */
export function fixtureWebDir() {
  const dir = mkdtempSync(join(tmpdir(), 'llm-web-'));
  writeFileSync(join(dir, 'index.html'), `<!DOCTYPE html><html><head><?!= include('style'); ?></head><body data-app-url="<?!= BASE_WEBAPP_URL ?>"><?!= include('gas-shim'); ?></body></html>`);
  writeFileSync(join(dir, 'style.html'), '<style>body{}</style>');
  writeFileSync(join(dir, 'gas-shim.html'), '<script>/*shim*/</script>');
  for (const f of ['login.html', 'pending.html', 'privacy.html', 'error.html']) writeFileSync(join(dir, f), readWeb(f));
  return dir;
}
const readWeb = (f) => readFileSync(new URL(`../web/${f}`, import.meta.url), 'utf8');

export async function startApp({ envOverrides = {}, adapters, webDir = fixtureWebDir(), db = makeDb() } = {}) {
  const env = loadEnv({ NODE_ENV: 'test', APP_ORIGIN: ORIGIN, APP_SECRET: 'x'.repeat(40), OAUTH_FAKE_ENABLED: 'true', ...envOverrides });
  const server = createApp({ env, db, webDir, ...(adapters ? { adapters } : {}) });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, cookie = '') => fetch(base + path, { redirect: 'manual', headers: { cookie } });
  const cookieOf = (res, name) => res.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith(`${name}=`) && c.length > name.length + 1);

  /** Runs the OAuth dance; returns { res, session } where session is the llm_session cookie pair or undefined. */
  async function login(email, provider = 'fake') {
    const start = await get(`/auth/${provider}?email=${encodeURIComponent(email)}`);
    const stateCookie = cookieOf(start, 'llm_oauth_state');
    const loc = new URL(start.headers.get('location'));
    const cbPath = provider === 'fake' ? loc.pathname + loc.search : `/auth/callback/${provider}?code=${encodeURIComponent(email)}&state=${loc.searchParams.get('state')}`;
    const res = await get(cbPath, stateCookie);
    return { res, session: cookieOf(res, 'llm_session') };
  }

  const rpc = (name, args = [], cookie = '', origin = ORIGIN) =>
    fetch(`${base}/api/rpc/${name}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie, ...(origin ? { origin } : {}) },
      body: JSON.stringify({ args }),
    });

  return { base, db, env, get, login, rpc, cookieOf, close: () => new Promise((r) => server.close(r)) };
}
