import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { createServer, STATUS_CODES } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AVATAR_KEY_RE, avatarSvg } from './src/avatar.js';
import { openDb } from './src/db.js';
import { loadEnv } from './src/env.js';
import { createAdapters } from './src/auth/oauth.js';
import { assertSameOrigin, clientIp, currentUser, handleAuth, sendHtml } from './src/auth/routes.js';
import { applySuperAdmins, disableExpiredGuests, hasRole, purgeExpiredSessions } from './src/auth/session.js';
import { adminOnly, handlers } from './src/services/index.js';

const MAX_BODY = 100 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
/** web/assets/ files served without login (favicon on the login page). Only these types; names are matched, never resolved. */
const ASSET_TYPES = { '.svg': 'image/svg+xml', '.png': 'image/png' };

/** Menu paths served as the SPA (web/javascript.html VIEW_PATHS must list the same; checked in test/e2e.test.js). */
export const VIEW_PATHS = ['/', '/wheel', '/lunch-mate', '/hall-of-fame', '/mypage', '/admin', '/admin/org', '/admin/excluded'];

/** Error page wording by status (web/error.html). Fixed strings only: no request data or exception text reaches the page. */
const ERROR_TEXT = {
  403: ['접근할 수 없습니다', '이 페이지를 볼 권한이 없습니다.'],
  404: ['페이지를 찾을 수 없습니다', '주소가 바뀌었거나 없는 페이지입니다.'],
  429: ['요청이 너무 많습니다', '잠시 후 다시 시도해 주세요.'],
  500: ['일시적인 오류가 발생했습니다', '잠시 후 다시 시도해 주세요.'],
  503: ['서비스를 준비 중입니다', '잠시 후 다시 시도해 주세요.'],
};
const ERROR_DEFAULT = ['요청을 처리할 수 없습니다', '홈으로 돌아가 다시 시도해 주세요.'];
// Machine endpoints keep their short text/JSON errors (the frontend shim reads RPC 401/403).
const NO_ERROR_PAGE = /^\/(api|assets|avatar)\/|^\/(healthz|favicon\.ico)$/;

/**
 * Error response: the common error page for a browser page request (GET/HEAD, Accept text/html, not a machine path),
 * otherwise short plain text as before. Falls back to text when web/error.html could not be read.
 */
function sendError(app, req, res, path, status, headers = {}) {
  const wantsPage = (req.method === 'GET' || req.method === 'HEAD') && /text\/html/.test(req.headers.accept || '') && !NO_ERROR_PAGE.test(path);
  if (!wantsPage || !app.errorHtml) {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers }).end(STATUS_CODES[status]);
    return;
  }
  const [title, message] = ERROR_TEXT[status] || ERROR_DEFAULT;
  const fill = { status: String(status), title, message };
  sendHtml(res, status, app.errorHtml.replace(/\{\{(status|title|message)\}\}/g, (_, k) => fill[k]), headers);
}

/** The app version lives only in package.json; read once at startup and shown in the header. */
export const APP_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;

/** Legacy HtmlService template → plain HTML (design 5.2). Returns null when index.html is absent. */
export function assembleIndex(webDir) {
  const indexPath = join(webDir, 'index.html');
  if (!existsSync(indexPath)) return null;
  return readFileSync(indexPath, 'utf8')
    .replace(/<\?!=\s*include\('([\w-]+)'\);?\s*\?>/g, (_, name) => readFileSync(join(webDir, `${name}.html`), 'utf8'))
    .replace(/<\?!=\s*BASE_WEBAPP_URL\s*\?>/g, '/')
    .replace(/<\?!=\s*APP_VERSION\s*\?>/g, APP_VERSION)
    // HtmlService added these in legacy doGet (setTitle, addMetaTag).
    .replace(/<head>/, '<head>\n    <meta charset="utf-8" />\n    <meta name="viewport" content="width=device-width, initial-scale=1" />\n    <title>뉴슐랭 가이드</title>');
}

export function backup(db, dir, keep, now = new Date()) {
  mkdirSync(dir, { recursive: true });
  const pad = (n) => String(n).padStart(2, '0');
  const file = join(dir, `app-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}.db`);
  // VACUUM INTO refuses to overwrite, so build a temp file and swap it in; a failure keeps the day's previous backup.
  const tmp = `${file}.tmp`;
  rmSync(tmp, { force: true });
  try {
    db.prepare('VACUUM INTO ?').run(tmp);
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  const files = readdirSync(dir).filter((f) => /^app-\d{8}\.db$/.test(f)).sort();
  for (const f of files.slice(0, Math.max(0, files.length - keep))) unlinkSync(join(dir, f));
  return file;
}

// Per-IP requests per minute on unauthenticated paths (design 8.1). RPC is session-gated and an office may share one IP, so it is not limited.
const AUTH_LIMIT = 30;

/** Fixed-window counter: returns 0 when allowed, else Retry-After seconds. */
// shortcut: in-memory, single process only; move to shared storage if the app ever runs more than one instance.
export function createRateLimiter(windowMs = 60_000) {
  const hits = new Map();
  let sweepAt = 0;
  return (key, limit, now = Date.now()) => {
    if (now >= sweepAt) {
      for (const [k, b] of hits) if (b.resetAt <= now) hits.delete(k);
      sweepAt = now + windowMs;
    }
    const b = hits.get(key);
    if (!b || b.resetAt <= now) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return 0;
    }
    if (b.count >= limit) return Math.max(1, Math.ceil((b.resetAt - now) / 1000));
    b.count++;
    return 0;
  };
}

const sendJson = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Payload too large'), { status: 413 }));
        // Drain instead of destroy so the 413 response still reaches the client.
        req.removeAllListeners('data').resume();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function handleRpc(app, req, res, name) {
  if (!assertSameOrigin(req, app.env.appOrigin)) return sendJson(res, 403, { success: false, data: null, message: 'Forbidden origin' });
  const user = currentUser(app, req);
  if (!user) return sendJson(res, 401, { success: false, data: null, message: '로그인이 필요합니다.' });
  const handler = Object.hasOwn(handlers, name) ? handlers[name] : null;
  if (!handler) return sendJson(res, 404, { success: false, data: null, message: `Unknown RPC: ${name}` });

  let args;
  try {
    const raw = await readBody(req);
    args = raw ? JSON.parse(raw).args ?? [] : [];
    if (!Array.isArray(args)) throw new Error('args must be an array');
  } catch (err) {
    return sendJson(res, err.status || 400, { success: false, data: null, message: err.message });
  }

  const started = Date.now();
  let result;
  if (adminOnly.has(name) && !hasRole(user, 'ADMIN')) {
    result = { success: false, data: null, message: '권한 없음: 관리자만 사용할 수 있습니다.' };
  } else {
    try {
      result = await handler({ db: app.db, env: app.env, user }, ...args);
    } catch (err) {
      console.error(`[${name}] error: ${err.stack || err}`);
      // Services report business errors via fail()/thrown() return values, so anything thrown here is unexpected: keep details in the log only.
      result = { success: false, data: null, message: '시스템 오류가 발생했습니다.' };
    }
  }
  console.log(`[${name}] ${result.success ? 'ok' : 'fail'} (${Date.now() - started}ms)`);
  sendJson(res, 200, result);
}

/** app = { env, db, adapters?, webDir? } → http.Server (not listening). */
export function createApp({ env, db, adapters = createAdapters(env), webDir = fileURLToPath(new URL('./web/', import.meta.url)) }) {
  const app = { env, db, adapters, webDir, indexHtml: null, errorHtml: null };
  const rateLimit = createRateLimiter();
  try {
    app.indexHtml = assembleIndex(webDir);
  } catch (err) {
    console.error(`[web] index 조립 실패: ${err.message}`);
  }
  try {
    app.errorHtml = readFileSync(join(webDir, 'error.html'), 'utf8');
  } catch {
    console.warn(`[web] ${webDir}error.html 없음. 오류 응답은 짧은 텍스트`);
  }
  if (!app.indexHtml) console.warn(`[web] ${webDir}index.html 없음 또는 조립 실패. GET / 는 503`);

  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (req.method === 'GET' && url.pathname === '/healthz') {
        db.prepare('SELECT 1').get();
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
        return;
      }
      const assetName = req.method === 'GET' && (url.pathname === '/favicon.ico' ? 'favicon-32.png' : url.pathname.match(/^\/assets\/([\w.-]+)$/)?.[1]);
      if (assetName) {
        const type = !assetName.startsWith('.') && ASSET_TYPES[extname(assetName)];
        const file = type && join(app.webDir, 'assets', assetName);
        if (!file || !existsSync(file)) return void res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not Found');
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=2592000', 'X-Content-Type-Options': 'nosniff' });
        return void res.end(readFileSync(file));
      }
      if (['/login', '/pending', '/privacy'].includes(url.pathname) || url.pathname.startsWith('/auth/')) {
        const retryAfter = rateLimit(clientIp(req), AUTH_LIMIT);
        if (retryAfter) {
          return sendError(app, req, res, url.pathname, 429, { 'Retry-After': String(retryAfter) });
        }
      }
      if (await handleAuth(app, req, res, url)) return;
      const rpc = req.method === 'POST' && url.pathname.match(/^\/api\/rpc\/([\w]+)$/);
      if (rpc) return await handleRpc(app, req, res, rpc[1]);
      const avatar = req.method === 'GET' && url.pathname.match(/^\/avatar\/([^/]+)\.svg$/);
      if (avatar) {
        if (!currentUser(app, req)) return void res.writeHead(401, { 'Content-Type': 'text/plain' }).end('Unauthorized');
        if (!AVATAR_KEY_RE.test(avatar[1])) return void res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not Found');
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'private, max-age=31536000, immutable' });
        return void res.end(avatarSvg(avatar[1]));
      }
      if (req.method === 'GET' && VIEW_PATHS.includes(url.pathname)) {
        if (!currentUser(app, req)) {
          res.writeHead(302, { Location: '/login' }).end();
          return;
        }
        if (!app.indexHtml) return sendError(app, req, res, url.pathname, 503);
        return sendHtml(res, 200, app.indexHtml);
      }
      sendError(app, req, res, url.pathname, 404);
    } catch (err) {
      console.error(`[http] ${req.method} ${url.pathname}: ${err.stack || err}`);
      if (!res.headersSent) sendError(app, req, res, url.pathname, 500);
      else res.end();
    }
  });
}

if (import.meta.main) {
  let env;
  try {
    env = loadEnv();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const db = openDb(env.dbPath);
  applySuperAdmins(db, env.superAdminEmails);
  const runBackup = () => {
    try {
      console.log(`[backup] ${backup(db, env.backupDir, env.backupKeep)}`);
    } catch (err) {
      console.error(`[backup] 실패: ${err.message}`);
    }
    try {
      console.log(`[guests] 종료일 지난 게스트 ${disableExpiredGuests(db)}명 비활성화`);
    } catch (err) {
      console.error(`[guests] 정리 실패: ${err.message}`);
    }
    try {
      console.log(`[sessions] 만료·폐기 세션 ${purgeExpiredSessions(db)}건 삭제`);
    } catch (err) {
      console.error(`[sessions] 정리 실패: ${err.message}`);
    }
  };
  runBackup();
  setInterval(runBackup, DAY_MS).unref();
  createApp({ env, db }).listen(env.port, () =>
    console.log(`listening on :${env.port} (${env.nodeEnv}, providers: ${env.providers.join(',') || 'none'})`),
  );
}
