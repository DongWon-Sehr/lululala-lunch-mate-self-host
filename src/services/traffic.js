import { parseCookies, serializeCookie } from '../auth/cookies.js';
import { todayKst } from '../auth/session.js';
import { fail, ok } from './util.js';

// Cloudflare Web Analytics (RUM) via the GraphQL Analytics API. ADMIN 이상(services/index.js adminOnly).
const GRAPHQL_URL = 'https://api.cloudflare.com/client/v4/graphql';
export const TRAFFIC_DAYS = [1, 7, 30];
const RESTAURANT_DETAIL = /^\/restaurants\/([\w-]{1,64})$/;
// requestPath → menu label (식당 상세는 한 줄로 묶고 식당별은 따로 센다)
const MENU_LABELS = {
  '/restaurants': '식당 리스트',
  '/wheel': '오늘 뭐먹지?',
  '/lunch-mate': '누구랑 먹지?',
  '/hall-of-fame': '명예의 전당',
  '/mypage': '마이페이지',
};
// 메뉴가 아닌 주소(로그인 화면·관리자 설정·그 밖)는 null: 메뉴별 조회에서 뺀다
const menuOf = (path) => MENU_LABELS[path] || (RESTAURANT_DETAIL.test(path) ? '식당 상세' : null);
// 화면에서 메뉴명 아래에 보이는 주소
const MENU_URIS = { ...Object.fromEntries(Object.entries(MENU_LABELS).map(([uri, label]) => [label, uri])), '식당 상세': '/restaurants/<id>' };

const LIMITS = { total: 1, hourly: 1000, paths: 1000, countries: 100 };
const group = (field, dims) =>
  `${field}: rumPageloadEventsAdaptiveGroups(limit: ${LIMITS[field] || 10}, filter: $f${
    field === 'hourly' ? ', orderBy: [datetimeHour_ASC]' : field === 'total' ? '' : ', orderBy: [count_DESC]'
  }) { count sum { visits }${dims ? ` dimensions { ${dims} }` : ''} }`;
const QUERY = `query ($a: string!, $f: AccountRumPageloadEventsAdaptiveGroupsFilter_InputObject) {
  viewer { accounts(filter: { accountTag: $a }) {
    ${group('total')}
    ${group('hourly', 'datetimeHour')}
    ${group('paths', 'requestPath')}
    ${group('devices', 'deviceType')}
    ${group('countries', 'countryName')}
  } }
}`;

const KST_MS = 9 * 3600000;
const kst = (ms) => new Date(ms + KST_MS).toISOString(); // "YYYY-MM-DDTHH:…" in KST

/** Query range: last 24 hours for 1 day, otherwise KST midnight (days−1) days ago → now, so the bars are whole KST days. */
export function trafficRange(days, now = new Date()) {
  if (days === 1) return { from: new Date(now.getTime() - 86400000), to: now };
  const todayKst = Date.parse(kst(now.getTime()).slice(0, 10) + 'T00:00:00Z') - KST_MS;
  return { from: new Date(todayKst - (days - 1) * 86400000), to: now };
}

/** Chart buckets in KST: 24 hours (1 day) or one per day, zero-filled. */
function buckets(rows, days, now) {
  const hourly = days === 1;
  const key = (ms) => (hourly ? kst(ms).slice(0, 13) : kst(ms).slice(0, 10));
  const step = hourly ? 3600000 : 86400000;
  const count = hourly ? 24 : days;
  const out = new Map();
  for (let i = count - 1; i >= 0; i--) {
    const k = key(now.getTime() - i * step);
    out.set(k, { key: k, label: hourly ? `${k.slice(11)}시` : k.slice(5).replace('-', '/'), pageViews: 0, visits: 0 });
  }
  for (const r of rows) {
    const b = out.get(key(Date.parse(r.dimensions.datetimeHour)));
    if (b) {
      b.pageViews += r.count;
      b.visits += r.sum?.visits || 0;
    }
  }
  return [...out.values()];
}

/** Pure: GraphQL account node + restaurant names → the screen's numbers. */
export function summarizeTraffic(acc, names, days, now = new Date()) {
  const rows = (k) => acc?.[k] || [];
  const top = (k, dim, empty = '(알 수 없음)') => rows(k).map((r) => ({ name: r.dimensions[dim] || empty, count: r.count }));
  const menus = {};
  const restaurants = {};
  for (const r of rows('paths')) {
    const path = r.dimensions.requestPath || '';
    const label = menuOf(path);
    if (label) menus[label] = (menus[label] || 0) + r.count;
    const id = path.match(RESTAURANT_DETAIL)?.[1];
    if (id) restaurants[id] = (restaurants[id] || 0) + r.count;
  }
  const byCount = (a, b) => b.count - a.count;
  return {
    configured: true,
    days,
    pageViews: rows('total')[0]?.count || 0,
    visits: rows('total')[0]?.sum?.visits || 0,
    series: buckets(rows('hourly'), days, now),
    menus: Object.entries(menus)
      .map(([name, count]) => ({ name, uri: MENU_URIS[name], count }))
      .sort(byCount),
    restaurants: Object.entries(restaurants)
      .map(([id, count]) => ({ id, name: names[id] || '(삭제된 식당)', count }))
      .sort(byCount)
      .slice(0, 10),
    devices: top('devices', 'deviceType'),
    countries: top('countries', 'countryName'), // ISO 3166-1 alpha-2 (KR); the screen turns it into a name·flag·globe
  };
}

export const SEEN_COOKIE = 'llm_seen';

/**
 * 화면 HTML 을 내줄 때, 이 브라우저가 오늘(KST) 처음이면 한 번 센다(하루 방문 브라우저 수).
 * llm_seen 쿠키에 오늘 날짜만 적어 새로고침·재방문을 거른다(IP·사용자 id 는 남기지 않음).
 * Returns the Set-Cookie value to send, or null when already counted today. 기록 실패는 화면을 막지 않게 로그만.
 */
export async function countAppOpen(db, user, seen, { secure }, now = new Date()) {
  const today = todayKst(now);
  if (seen === today) return null;
  try {
    await db.batch([
      db
        .prepare('INSERT INTO app_opens (date, kind, count) VALUES (?, ?, 1) ON CONFLICT (date, kind) DO UPDATE SET count = count + 1')
        .bind(today, user.viewer ? 'viewer' : 'member'),
      db
        .prepare('INSERT INTO app_open_hours (hour, count) VALUES (?, 1) ON CONFLICT (hour) DO UPDATE SET count = count + 1')
        .bind(kst(now.getTime()).slice(0, 13)),
    ]);
  } catch (err) {
    console.error(`[app_opens] ${err}`);
  }
  return serializeCookie(SEEN_COOKIE, today, { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: 2 * 86400 });
}

/** 로그인 vs 둘러보기 앱 열기: 기간의 KST 날짜별(1일이면 오늘 하루), 빈 날 0. Cloudflare 설정과 무관하게 나온다. */
export async function appOpenStats(db, days, now = new Date()) {
  const keys = [];
  for (let i = days - 1; i >= 0; i--) keys.push(todayKst(new Date(now.getTime() - i * 86400000)));
  const rows = (await db.prepare('SELECT date, kind, count FROM app_opens WHERE date >= ? AND date <= ?').bind(keys[0], keys.at(-1)).all()).results;
  const daily = keys.map((key) => ({ key, label: key.slice(5).replace('-', '/'), member: 0, viewer: 0 }));
  const byKey = Object.fromEntries(daily.map((d) => [d.key, d]));
  for (const r of rows) if (byKey[r.date]) byKey[r.date][r.kind] += r.count;
  return { member: daily.reduce((n, d) => n + d.member, 0), viewer: daily.reduce((n, d) => n + d.viewer, 0), daily };
}

export const SOURCE_COOKIE = 'llm_src';
// 링크 미리보기·검색 봇(카톡 미리보기 kakaotalk-scrap, Slackbot, facebookexternalhit 등)은 사람 방문이 아니다
const BOT_UA = /bot|crawl|spider|scrap|preview|facebookexternalhit|headless|curl|wget/i;
// 앱 안 브라우저는 Referer 를 안 보내는 일이 많아 User-Agent 로 먼저 본다
const UA_SOURCES = [[/KAKAOTALK/i, 'kakao'], [/Instagram/, 'instagram'], [/FBAN|FBAV|FB_IAB/, 'facebook'], [/Slack/, 'slack'], [/\bLine\//, 'line'], [/NAVER\(inapp|whale.*NAVER/i, 'naver'], [/DaumApps/, 'daum']];
const HOST_SOURCES = [[/(^|\.)google\./, 'google'], [/(^|\.)naver\.(com|me)$/, 'naver'], [/(^|\.)daum\.net$/, 'daum'], [/(^|\.)bing\.com$/, 'bing'], [/(^|\.)kakao\.com$/, 'kakao'], [/(^|\.)instagram\.com$/, 'instagram'], [/(^|\.)(facebook\.com|fb\.me)$/, 'facebook'], [/(^|\.)slack\.com$/, 'slack'], [/^(t\.co|(.*\.)?(x|twitter)\.com)$/, 'x']];
export const SOURCE_LABELS = { kakao: '카카오톡', instagram: '인스타그램', facebook: '페이스북', slack: '슬랙', line: '라인', naver: '네이버', daum: '다음', google: '구글 검색', bing: 'Bing 검색', x: 'X(트위터)', direct: '직접 방문(주소 입력·즐겨찾기)' };

/** Referer·User-Agent → 출처 키(SOURCE_LABELS 의 키, 그 밖의 사이트는 호스트). 봇이면 null. */
export function classifySource(ua = '', referer = '', selfHost = '') {
  if (!ua || BOT_UA.test(ua)) return null;
  for (const [re, key] of UA_SOURCES) if (re.test(ua)) return key;
  let host = '';
  try { host = new URL(referer).hostname.toLowerCase(); } catch { /* 없거나 잘못된 Referer = 직접 */ }
  if (!host || host === selfHost) return 'direct';
  for (const [re, key] of HOST_SOURCES) if (re.test(host)) return key;
  return host.replace(/^www\./, '').slice(0, 64);
}

/** 로그인·앱 화면을 내줄 때: 이 브라우저가 오늘 처음이면 출처를 한 번 센다. Returns Set-Cookie 또는 null. 기록 실패는 화면을 막지 않는다. */
export async function countAppSource(db, request, { secure, selfHost }, now = new Date()) {
  const today = todayKst(now);
  if (parseCookies(request.headers.get('cookie'))[SOURCE_COOKIE] === today) return null;
  const source = classifySource(request.headers.get('user-agent') || '', request.headers.get('referer') || '', selfHost);
  if (!source) return null;
  try {
    await db
      .prepare('INSERT INTO app_sources (date, source, count) VALUES (?, ?, 1) ON CONFLICT (date, source) DO UPDATE SET count = count + 1')
      .bind(today, source)
      .run();
  } catch (err) {
    console.error(`[app_sources] ${err}`);
  }
  return serializeCookie(SOURCE_COOKIE, today, { httpOnly: true, secure, sameSite: 'Lax', path: '/', maxAge: 2 * 86400 });
}

/** 기간(KST 날짜, 1일이면 오늘)의 출처별 합계, 많은 순. */
export async function appSourceStats(db, days, now = new Date()) {
  const from = todayKst(new Date(now.getTime() - (days - 1) * 86400000));
  const rows = (await db.prepare('SELECT source, SUM(count) AS count FROM app_sources WHERE date >= ? AND date <= ? GROUP BY source ORDER BY count DESC, source').bind(from, todayKst(now)).all()).results;
  return rows.map((r) => ({ name: SOURCE_LABELS[r.source] || r.source, count: r.count }));
}

export async function apiAdminGetTrafficStats({ db, env }, days = 7) {
  const n = TRAFFIC_DAYS.includes(Number(days)) ? Number(days) : 7;
  const appOpens = await appOpenStats(db, n);
  const appSources = await appSourceStats(db, n);
  const { token, accountId, siteTag } = env.cfAnalytics || {};
  if (!token || !accountId || !siteTag) return ok({ configured: false, appOpens, appSources });
  const { from, to } = trafficRange(n);
  let body;
  try {
    const res = await fetch(GRAPHQL_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        query: QUERY,
        // bot: 0 = Cloudflare 가 봇으로 표시한 조회(헤드리스 브라우저 등) 제외
        variables: { a: accountId, f: { siteTag, bot: 0, datetime_geq: from.toISOString(), datetime_lt: to.toISOString() } },
      }),
      signal: AbortSignal.timeout(10000),
    });
    body = await res.json();
  } catch (err) {
    console.error(`[traffic] request failed: ${err}`);
    return fail('Cloudflare 통계를 불러오지 못했습니다(연결 실패).');
  }
  if (body?.errors?.length) {
    // Cloudflare's own message (permissions, query limits) is what the super admin needs to fix it; no secrets in it.
    console.error(`[traffic] graphql error: ${JSON.stringify(body.errors).slice(0, 500)}`);
    return fail(`Cloudflare 통계를 불러오지 못했습니다: ${String(body.errors[0]?.message || '').slice(0, 200)}`);
  }
  const acc = body?.data?.viewer?.accounts?.[0];
  const ids = [...new Set((acc?.paths || []).map((r) => r.dimensions.requestPath?.match(RESTAURANT_DETAIL)?.[1]).filter(Boolean))];
  const names = {};
  if (ids.length) {
    const found = await db.prepare(`SELECT id, name FROM restaurant WHERE id IN (${ids.map(() => '?').join(',')})`).bind(...ids).all();
    for (const r of found.results) names[r.id] = r.name;
  }
  return ok({ ...(await withServerVisits(db, summarizeTraffic(acc, names, n, to), appOpens)), appOpens, appSources });
}

/**
 * 상단 방문 = 서버 집계(하루 방문 브라우저 수, 아래 로그인/비로그인 합과 같음).
 * Cloudflare 방문은 측정 스크립트가 막히면(차단기·앱 안 브라우저) 빠져서 쓰지 않는다. 1일 보기 막대는 app_open_hours.
 */
async function withServerVisits(db, stats, appOpens) {
  const counts =
    stats.days === 1
      ? Object.fromEntries((await db.prepare('SELECT hour, count FROM app_open_hours WHERE hour >= ?').bind(stats.series[0].key).all()).results.map((r) => [r.hour, r.count]))
      : Object.fromEntries(appOpens.daily.map((d) => [d.key, d.member + d.viewer]));
  return { ...stats, visits: appOpens.member + appOpens.viewer, series: stats.series.map((b) => ({ ...b, visits: counts[b.key] || 0 })) };
}
