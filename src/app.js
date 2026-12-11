// Router for Pages Functions (design-v3 3.1): server.js ported from node:http to Request → Response.
import { AVATAR_KEY_RE, avatarSvg } from './avatar.js';
import { loadEnv } from './env.js';
import { createAdapters } from './auth/oauth.js';
import { assertSameOrigin, currentUser, handleAuth, sendHtml } from './auth/routes.js';
import { hasRole } from './auth/session.js';
import { parseCookies } from './auth/cookies.js';
import { SEEN_COOKIE, countAppOpen, countAppSource } from './services/traffic.js';
import { adminOnly, handlers, viewerAllowed } from './services/index.js';

const MAX_BODY = 100 * 1024;
const STATUS_TEXT = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 413: 'Payload Too Large', 500: 'Internal Server Error', 503: 'Service Unavailable' };

/** Menu paths served as the SPA (web/javascript.html VIEW_PATHS must list the same; checked in test/e2e.test.js). */
export const VIEW_PATHS = ['/restaurants', '/wheel', '/lunch-mate', '/hall-of-fame', '/mypage', '/admin', '/admin/org', '/admin/excluded', '/admin/traffic'];
/** 둘러보기가 열 수 있는 메뉴. 다른 메뉴 주소는 식당 리스트로 보낸다. */
const VIEWER_PATHS = ['/restaurants', '/wheel', '/lunch-mate', '/hall-of-fame'];
/** 식당 상세 모달 주소(web/javascript.html restaurantIdFromPath 와 같은 꼴). 누구나 열 수 있는 메뉴와 같이 다룬다. */
export const RESTAURANT_PATH = /^\/restaurants\/[\w-]{1,64}$/;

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

// What Caddy used to add (design-v3 7.5). Static /assets/* get theirs from dist/_headers.
const COMMON_HEADERS = {
  'Strict-Transport-Security': 'max-age=31536000',
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex, nofollow',
};

const text = (status, body = STATUS_TEXT[status], headers = {}) =>
  new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...headers } });

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

/**
 * Error response: the common error page for a browser page request (GET/HEAD, Accept text/html, not a machine path),
 * otherwise short plain text. Falls back to text when there is no error page.
 */
function sendError(pages, request, path, status) {
  const wantsPage = (request.method === 'GET' || request.method === 'HEAD') && /text\/html/.test(request.headers.get('accept') || '') && !NO_ERROR_PAGE.test(path);
  if (!wantsPage || !pages.errorHtml) return text(status);
  const [title, message] = ERROR_TEXT[status] || ERROR_DEFAULT;
  const fill = { status: String(status), title, message };
  return sendHtml(status, pages.errorHtml.replace(/\{\{(status|title|message)\}\}/g, (_, k) => fill[k]));
}

async function readArgs(request) {
  if (Number(request.headers.get('content-length') || 0) > MAX_BODY) throw Object.assign(new Error('Payload too large'), { status: 413 });
  const raw = await request.text();
  if (raw.length > MAX_BODY) throw Object.assign(new Error('Payload too large'), { status: 413 });
  const args = raw ? (JSON.parse(raw).args ?? []) : [];
  if (!Array.isArray(args)) throw new Error('args must be an array');
  return args;
}

async function handleRpc(app, request, name) {
  if (!assertSameOrigin(request, app.env.appOrigin)) return json(403, { success: false, data: null, message: 'Forbidden origin' });
  const user = await currentUser(app, request);
  if (!user) return json(401, { success: false, data: null, message: '로그인이 필요합니다.' });
  const handler = Object.hasOwn(handlers, name) ? handlers[name] : null;
  if (!handler) return json(404, { success: false, data: null, message: `Unknown RPC: ${name}` });

  let args;
  try {
    args = await readArgs(request);
  } catch (err) {
    return json(err.status || 400, { success: false, data: null, message: err.message });
  }

  const started = Date.now();
  let result;
  // 거부도 HTTP 200 + success:false: 프런트 로딩(Promise.all)이 실패 처리 없이 기다리는 호출이 있어서
  if (user.viewer && !viewerAllowed.has(name)) {
    result = { success: false, data: null, message: '둘러보기에서는 사용할 수 없습니다. 로그인해 주세요.' };
  } else if (adminOnly.has(name) && !hasRole(user, 'ADMIN')) {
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
  return json(200, result);
}

async function withSource(app, request, response) {
  const { appOrigin } = app.env;
  const cookie = await countAppSource(app.db, request, { secure: appOrigin.startsWith('https://'), selfHost: new URL(appOrigin).hostname });
  if (cookie) response.headers.append('Set-Cookie', cookie);
  return response;
}

async function route(app, request, url) {
  const { db, pages } = app;
  if (request.method === 'GET' && url.pathname === '/healthz') {
    await db.prepare('SELECT 1').first();
    return text(200, 'ok', { 'Content-Type': 'text/plain' });
  }
  if (request.method === 'GET' && url.pathname === '/favicon.ico') return app.assets.fetch(new URL('/assets/favicon-32.png', url));
  const auth = await handleAuth(app, request, url);
  // 유입 출처는 첫 화면에서 센다: 처음 오는 사람은 /restaurants → /login 으로 오고, 리디렉트를 거쳐도 Referer 는 그대로다
  if (auth) return request.method === 'GET' && url.pathname === '/login' && auth.status === 200 ? withSource(app, request, auth) : auth;
  const rpc = request.method === 'POST' && url.pathname.match(/^\/api\/rpc\/([\w]+)$/);
  if (rpc) return handleRpc(app, request, rpc[1]);
  const avatar = request.method === 'GET' && url.pathname.match(/^\/avatar\/([^/]+)\.svg$/);
  if (avatar) {
    const user = await currentUser(app, request);
    if (!user || user.viewer) return text(401, 'Unauthorized', { 'Content-Type': 'text/plain' });
    if (!AVATAR_KEY_RE.test(avatar[1])) return text(404, 'Not Found', { 'Content-Type': 'text/plain' });
    return new Response(avatarSvg(avatar[1]), { headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'private, max-age=31536000, immutable' } });
  }
  // 메인은 식당 리스트 주소로(트래픽 경로를 메뉴별로 보이게)
  if (request.method === 'GET' && url.pathname === '/') return new Response(null, { status: 302, headers: { Location: '/restaurants' } });
  const detail = RESTAURANT_PATH.test(url.pathname);
  if (request.method === 'GET' && (detail || VIEW_PATHS.includes(url.pathname))) {
    const user = await currentUser(app, request);
    if (!user) return new Response(null, { status: 302, headers: { Location: '/login' } });
    if (user.viewer && !detail && !VIEWER_PATHS.includes(url.pathname)) return new Response(null, { status: 302, headers: { Location: '/restaurants' } });
    if (!pages.indexHtml) return sendError(pages, request, url.pathname, 503);
    const seen = await countAppOpen(db, user, parseCookies(request.headers.get('cookie'))[SEEN_COOKIE], { secure: app.env.appOrigin.startsWith('https://') });
    return withSource(app, request, sendHtml(200, pages.indexHtml.replace('{{kakaoMapKey}}', app.env.kakaoMapKey), seen ? { 'Set-Cookie': seen } : {}));
  }
  return sendError(pages, request, url.pathname, 404);
}

/**
 * pages: HTML assembled at build time (scripts/build.js); adapters: OAuth override for tests.
 * Returns handle(request, bindings) where bindings = Pages env (DB, ASSETS, vars, secrets).
 */
export function createHandler({ pages, adapters }) {
  return async function handle(request, bindings) {
    const url = new URL(request.url);
    let res;
    try {
      const env = loadEnv(bindings);
      res = await route({ env, db: bindings.DB, assets: bindings.ASSETS, pages, adapters: adapters ?? createAdapters(env) }, request, url);
    } catch (err) {
      console.error(`[http] ${request.method} ${url.pathname}: ${err.stack || err}`);
      res = sendError(pages, request, url.pathname, 500);
    }
    // Responses from env.ASSETS are immutable; copy before adding headers.
    res = new Response(request.method === 'HEAD' ? null : res.body, res);
    for (const [k, v] of Object.entries(COMMON_HEADERS)) if (!res.headers.has(k)) res.headers.set(k, v);
    return res;
  };
}
