import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addRestaurant, addUser, startApp } from './helpers.js';
import { classifySource, summarizeTraffic, trafficRange } from '../src/services/traffic.js';

const CF = { CLOUDFLARE_API_TOKEN: 'tok', CLOUDFLARE_ACCOUNT_ID: 'acc', CF_ANALYTICS_SITE_TAG: 'site' };
const row = (count, dims, visits = count) => ({ count, sum: { visits }, dimensions: dims });

test('summarizeTraffic: menus grouped by path, restaurant details counted per id with names, top lists kept', () => {
  const acc = {
    total: [{ count: 20, sum: { visits: 8 } }],
    // UTC hours: 2026-12-10T16Z = 12/11 01시 KST, 2026-12-09T14Z = 12/09 23시 KST (out of a 2-day KST window ending 12/11)
    hourly: [row(5, { datetimeHour: '2026-12-10T14:00:00Z' }, 2), row(15, { datetimeHour: '2026-12-10T16:00:00Z' }, 6), row(7, { datetimeHour: '2026-12-09T14:00:00Z' })],
    paths: [
      row(6, { requestPath: '/restaurants' }),
      row(4, { requestPath: '/restaurants/a1' }),
      row(3, { requestPath: '/restaurants/b2' }),
      row(2, { requestPath: '/restaurants/a1' }), // same id twice (other host) adds up
      row(2, { requestPath: '/wheel' }),
      row(1, { requestPath: '/admin/org' }),
      row(1, { requestPath: '/login' }),
      row(1, { requestPath: '/weird' }),
    ],
    devices: [row(12, { deviceType: 'mobile' })],
    countries: [row(20, { countryName: 'KR' })],
  };
  const now = new Date('2026-12-11T03:30:00Z'); // 12/11 12:30 KST
  const s = summarizeTraffic(acc, { a1: '김밥집' }, 2, now);
  assert.equal(s.pageViews, 20);
  assert.equal(s.visits, 8);
  // KST days: 12/10 gets 23시(14Z) = 5, 12/11 gets 01시(16Z) = 15; 12/09 is outside the bars
  assert.deepEqual(s.series.map((b) => [b.label, b.pageViews, b.visits]), [['12/10', 5, 2], ['12/11', 15, 6]]);
  const day = summarizeTraffic(acc, {}, 1, now).series; // 24 KST hours ending 12시
  assert.equal(day.length, 24);
  assert.deepEqual([day[0].label, day[23].label], ['13시', '12시']);
  assert.equal(day.find((b) => b.key === '2026-12-11T01').pageViews, 15);
  assert.deepEqual(s.menus.map((m) => [m.name, m.count]), [['식당 상세', 9], ['식당 리스트', 6], ['오늘 뭐먹지?', 2]]); // 로그인·관리자·그 밖의 주소는 뺌
  assert.deepEqual(s.menus.map((m) => m.uri).slice(0, 3), ['/restaurants/<id>', '/restaurants', '/wheel']);
  assert.deepEqual(s.restaurants, [{ id: 'a1', name: '김밥집', count: 6 }, { id: 'b2', name: '(삭제된 식당)', count: 3 }]);
  assert.equal(summarizeTraffic(undefined, {}, 1).pageViews, 0); // empty account

  // ranges: 1 day = last 24h; 7 days = from KST midnight 6 days ago
  assert.equal(trafficRange(1, now).from.toISOString(), '2026-12-10T03:30:00.000Z');
  assert.equal(trafficRange(7, now).from.toISOString(), '2026-12-04T15:00:00.000Z'); // 12/05 00:00 KST
});

test('apiAdminGetTrafficStats: ADMIN 이상, "not configured" without settings, queries Cloudflare with the site filter', async (t) => {
  const app = await startApp({ envOverrides: CF });
  t.after(app.close);
  addUser(app.db, { email: 'super@example.com', role: 'SUPER_ADMIN' });
  addUser(app.db, { email: 'admin@example.com', role: 'ADMIN' });
  addUser(app.db, { email: 'member@example.com' });
  const rest = addRestaurant(app.db, { name: '김밥집' });
  const sup = (await app.login('super@example.com')).session;
  const adm = (await app.login('admin@example.com')).session;
  const mem = (await app.login('member@example.com')).session;

  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return Response.json({ data: { viewer: { accounts: [{ total: [{ count: 3, sum: { visits: 2 } }], paths: [{ count: 3, sum: { visits: 2 }, dimensions: { requestPath: `/restaurants/${rest}` } }] }] } } });
  };
  t.after(() => (globalThis.fetch = realFetch));

  const denied = await (await app.rpc('apiAdminGetTrafficStats', [7], mem)).json();
  assert.equal(denied.success, false);
  assert.equal(calls.length, 0);
  assert.equal((await (await app.rpc('apiAdminGetTrafficStats', [7], adm)).json()).success, true); // ADMIN 도 볼 수 있음
  calls.length = 0;

  await app.get('/restaurants', mem); // 서버가 센 오늘 첫 화면 1번
  const res = await (await app.rpc('apiAdminGetTrafficStats', [30], sup)).json();
  assert.equal(res.success, true);
  assert.equal(res.data.visits, 1); // 상단 방문은 Cloudflare(2)가 아니라 서버 집계
  assert.equal(res.data.series.at(-1).visits, 1);
  const hourly = (await (await app.rpc('apiAdminGetTrafficStats', [1], sup)).json()).data;
  assert.deepEqual([hourly.visits, hourly.series.length, hourly.series.at(-1).visits], [1, 24, 1]); // 1일: 시간대 칸(app_open_hours)
  assert.equal(res.data.days, 30);
  assert.deepEqual(res.data.restaurants, [{ id: rest, name: '김밥집', count: 3 }]);
  assert.equal(calls[0].url, 'https://api.cloudflare.com/client/v4/graphql');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok');
  const { variables } = JSON.parse(calls[0].init.body);
  assert.equal(variables.a, 'acc');
  assert.equal(variables.f.siteTag, 'site');
  assert.equal(variables.f.bot, 0); // Cloudflare 가 봇으로 본 조회는 뺀다
  const span = new Date(variables.f.datetime_lt) - new Date(variables.f.datetime_geq);
  assert.ok(span > 29 * 86400000 && span <= 30 * 86400000, String(span)); // 30 KST days up to now
  assert.equal(res.data.series.length, 30);

  globalThis.fetch = async () => Response.json({ data: null, errors: [{ message: 'not authorized' }] });
  const err = await (await app.rpc('apiAdminGetTrafficStats', [7], sup)).json();
  assert.deepEqual([err.success, err.message], [false, 'Cloudflare 통계를 불러오지 못했습니다: not authorized']);
});

test('apiAdminGetTrafficStats: missing settings → configured:false without calling Cloudflare', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'super@example.com', role: 'SUPER_ADMIN' });
  const sup = (await app.login('super@example.com')).session;
  const res = await (await app.rpc('apiAdminGetTrafficStats', [7], sup)).json();
  assert.equal(res.data.configured, false);
  assert.ok(res.data.appOpens); // 로그인 vs 둘러보기는 Cloudflare 설정 없이도
});

test('app opens: each browser counts once per KST day (llm_seen cookie) as member or viewer; stats even without Cloudflare', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'admin@example.com', role: 'ADMIN' });
  const adm = (await app.login('admin@example.com')).session;
  const viewer = app.cookieOf(await app.submit('/auth/viewer'), 'llm_viewer');
  const first = await app.get('/restaurants', adm);
  const seen = app.cookieOf(first, 'llm_seen');
  assert.match(seen, /^llm_seen=\d{4}-\d{2}-\d{2}$/);
  assert.equal(app.cookieOf(await app.get('/wheel', `${adm}; ${seen}`), 'llm_seen'), undefined); // 같은 날 다시: 안 셈
  await app.get('/wheel', adm); // 쿠키 없는 다른 브라우저: 셈
  await app.get('/restaurants', `${viewer}; llm_seen=2000-01-01`); // 어제 쿠키: 셈
  await app.get('/login'); // 로그인 화면은 앱 열기가 아님
  await app.get('/restaurants'); // 로그인 안 함 → /login, 세지 않음
  await app.rpc('apiGetRestaurants', [], adm); // RPC 도 세지 않음
  const res = await (await app.rpc('apiAdminGetTrafficStats', [7], adm)).json();
  assert.equal(res.data.configured, false);
  assert.deepEqual([res.data.appOpens.member, res.data.appOpens.viewer], [2, 1]);
  assert.equal(res.data.appOpens.daily.length, 7);
  assert.equal(res.data.appOpens.daily.at(-1).member, 2);
});

test('classifySource: in-app browsers by User-Agent, search/sites by Referer host, no Referer = direct, bots skipped', () => {
  const PC = 'Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/131 Safari/537.36';
  const self = 'lululala-lunchmate.pages.dev';
  assert.equal(classifySource('Mozilla/5.0 (iPhone) Mobile/15E148 KAKAOTALK 10.8.0', '', self), 'kakao');
  assert.equal(classifySource('Mozilla/5.0 (iPhone) Mobile/15E148 Instagram 300.0', 'https://l.instagram.com/', self), 'instagram');
  assert.equal(classifySource(PC, 'https://www.google.co.kr/', self), 'google');
  assert.equal(classifySource(PC, 'https://m.search.naver.com/search', self), 'naver');
  assert.equal(classifySource(PC, 'https://app.slack.com/client', self), 'slack');
  assert.equal(classifySource(PC, 'https://www.example.org/post/1', self), 'example.org'); // 그 밖의 사이트는 호스트만
  assert.equal(classifySource(PC, '', self), 'direct');
  assert.equal(classifySource(PC, `https://${self}/restaurants`, self), 'direct'); // 우리 사이트 안 이동
  assert.equal(classifySource('facebookexternalhit/1.1; kakaotalk-scrap/1.0', '', self), null); // 카톡 링크 미리보기 봇
  assert.equal(classifySource('Slackbot-LinkExpanding 1.0', '', self), null);
  assert.equal(classifySource('', '', self), null);
});

test('app sources: first page of the day (login or app) counts once per browser (llm_src); labels and totals in stats', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'admin@example.com', role: 'ADMIN' });
  const adm = (await app.login('admin@example.com')).session;
  const open = (path, ua, referer = '', cookie = '') => app.fetch(path, { headers: { 'user-agent': ua, ...(referer ? { referer } : {}), cookie } });
  const KAKAO = 'Mozilla/5.0 (iPhone) Mobile/15E148 KAKAOTALK 10.8.0';
  const PC = 'Mozilla/5.0 (Macintosh) Chrome/131 Safari/537.36';
  const first = await open('/login', KAKAO);
  const src = app.cookieOf(first, 'llm_src');
  assert.match(src, /^llm_src=\d{4}-\d{2}-\d{2}$/);
  assert.equal(app.cookieOf(await open('/login', KAKAO, '', src), 'llm_src'), undefined); // 같은 날 다시: 안 셈
  await open('/login', KAKAO); // 다른 카톡 브라우저
  await open('/restaurants', PC, 'https://www.google.com/', adm); // 로그인 사용자가 앱 화면으로 바로
  await open('/restaurants', PC, '', `${adm}; llm_src=2000-01-01`); // 어제 쿠키: 셈(직접)
  await open('/login', 'kakaotalk-scrap/1.0'); // 미리보기 봇: 안 셈
  await open('/restaurants', PC); // 로그인 안 함 → 302, 안 셈(리디렉트된 /login 에서 셈)
  const res = await (await app.rpc('apiAdminGetTrafficStats', [7], adm)).json();
  assert.deepEqual(res.data.appSources, [
    { name: '카카오톡', count: 2 },
    { name: '직접 방문(주소 입력·즐겨찾기)', count: 1 }, // 같은 수는 출처 키 순(direct < google)
    { name: '구글 검색', count: 1 },
  ]);
});
