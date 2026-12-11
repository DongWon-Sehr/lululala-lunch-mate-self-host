import { serializeCookie } from '../auth/cookies.js';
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
  '/login': '로그인 화면',
};
const menuOf = (path) =>
  MENU_LABELS[path] || (RESTAURANT_DETAIL.test(path) ? '식당 상세' : path.startsWith('/admin') ? '관리자 설정' : '기타');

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
    ${group('referers', 'refererHost')}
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
export function summarizeTraffic(acc, names, days, now = new Date(), selfHost = '') {
  const rows = (k) => acc?.[k] || [];
  const top = (k, dim, empty = '(알 수 없음)') => rows(k).map((r) => ({ name: r.dimensions[dim] || empty, count: r.count }));
  const menus = {};
  const restaurants = {};
  for (const r of rows('paths')) {
    const path = r.dimensions.requestPath || '';
    const label = menuOf(path);
    menus[label] = (menus[label] || 0) + r.count;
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
    menus: Object.entries(menus).map(([name, count]) => ({ name, count })).sort(byCount),
    restaurants: Object.entries(restaurants)
      .map(([id, count]) => ({ id, name: names[id] || '(삭제된 식당)', count }))
      .sort(byCount)
      .slice(0, 10),
    // 카톡 인앱 브라우저 등은 유입 주소를 안 보냄. 우리 주소면 로그인 → 목록 같은 사이트 안 이동
    referers: top('referers', 'refererHost', '직접·앱 내 이동').map((r) => (selfHost && r.name === selfHost ? { ...r, name: '사이트 내 이동' } : r)),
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
    await db
      .prepare('INSERT INTO app_opens (date, kind, count) VALUES (?, ?, 1) ON CONFLICT (date, kind) DO UPDATE SET count = count + 1')
      .bind(today, user.viewer ? 'viewer' : 'member')
      .run();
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

export async function apiAdminGetTrafficStats({ db, env }, days = 7) {
  const n = TRAFFIC_DAYS.includes(Number(days)) ? Number(days) : 7;
  const appOpens = await appOpenStats(db, n);
  const { token, accountId, siteTag } = env.cfAnalytics || {};
  if (!token || !accountId || !siteTag) return ok({ configured: false, appOpens });
  const { from, to } = trafficRange(n);
  let body;
  try {
    const res = await fetch(GRAPHQL_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        query: QUERY,
        variables: { a: accountId, f: { siteTag, datetime_geq: from.toISOString(), datetime_lt: to.toISOString() } },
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
  return ok({ ...summarizeTraffic(acc, names, n, to, new URL(env.appOrigin).host), appOpens });
}
