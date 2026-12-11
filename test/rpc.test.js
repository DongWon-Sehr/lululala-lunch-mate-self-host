import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addRestaurant, addUser, startApp } from './helpers.js';

async function setup(t) {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'admin@example.com', role: 'ADMIN' });
  addUser(app.db, { email: 'member@example.com' });
  addUser(app.db, { email: 'other@example.com' });
  const s = {
    admin: (await app.login('admin@example.com')).session,
    member: (await app.login('member@example.com')).session,
    other: (await app.login('other@example.com')).session,
  };
  const call = async (who, name, ...args) => (await app.rpc(name, args, s[who])).json();
  return { app, s, call };
}

test('RPC without session → 401; wrong or missing Origin → 403; Referer fallback ok', async (t) => {
  const { app, s } = await setup(t);
  assert.equal((await app.rpc('apiGetCurrentUser', [], '')).status, 401);
  assert.equal((await app.rpc('apiGetCurrentUser', [], s.member, 'https://evil.example.com')).status, 403);
  assert.equal((await app.rpc('apiGetCurrentUser', [], s.member, null)).status, 403);
  const viaReferer = await app.fetch(`/api/rpc/apiGetCurrentUser`, {
    method: 'POST',
    headers: { cookie: s.member, referer: `${app.env.appOrigin}/somewhere`, 'Content-Type': 'application/json' },
    body: '{"args":[]}',
  });
  assert.equal(viaReferer.status, 200);
  assert.equal((await app.rpc('apiNope', [], s.member)).status, 404);
  assert.equal((await app.rpc('constructor', [], s.member)).status, 404);
});

test('RPC body over 100KB → 413', async (t) => {
  const { app, s } = await setup(t);
  const res = await app.rpc('apiDismissTutorial', ['x'.repeat(110 * 1024)], s.member);
  assert.equal(res.status, 413);
});

test('apiGetCurrentUser / isAdmin for ADMIN and MEMBER', async (t) => {
  const { call } = await setup(t);
  const me = (await call('member', 'apiGetCurrentUser')).data;
  assert.deepEqual(me, { email: 'member@example.com', profileUrl: me.profileUrl, isAdmin: false, role: 'MEMBER', name: me.name, department: 'Not Assigned', dept: null, team: null, rosterHidden: true }); // 부서 없음 → 명단 못 봄
  assert.match(me.profileUrl, /^\/avatar\/[\w-]+\.svg$/);
  const adm = (await call('admin', 'apiGetCurrentUser')).data;
  assert.deepEqual([adm.isAdmin, adm.rosterHidden], [true, false]); // 관리자는 부서가 없어도 명단을 본다
});

test('MEMBER is refused all admin RPCs (HTTP 200, success:false)', async (t) => {
  const { app, call } = await setup(t);
  const target = app.db.prepare(`SELECT id FROM users WHERE email = 'other@example.com'`).get().id;
  for (const [name, args] of [
    ['apiSaveExcludedEmails', [['other@example.com']]],
    ['apiAdminListUsers', []],
    ['apiAdminSetUserStatus', [target, 'DISABLED']],
    ['apiAdminSetUserRole', [target, 'ADMIN']],
    ['apiAdminDeleteUser', [target]],
    ['apiAdminUpdateUser', [target, { name: 'x', department: 'y' }]],
    ['apiAdminPreapproveUser', [{ email: 'new@example.com' }]],
  ]) {
    const res = await call('member', name, ...args);
    assert.equal(res.success, false, name);
    assert.match(res.message, /권한 없음/, name);
  }
  assert.equal(app.db.prepare(`SELECT role FROM users WHERE email = 'member@example.com'`).get().role, 'MEMBER');
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM excluded').get().n, 0);
});

test('review permissions: nobody edits others (ADMIN included), ADMIN may delete', async (t) => {
  const { app, call } = await setup(t);
  const rid = addRestaurant(app.db);
  const added = await call('member', 'apiAddReview', { restaurant_id: rid, rate: '4', user_name: '닉', comment: '맛있다', user_email: 'spoof@example.com' });
  assert.equal(added.success, true);
  assert.equal(added.data.user_email, 'member@example.com');
  const id = added.data.id;
  for (const who of ['admin', 'other']) {
    const r = await call(who, 'apiUpdateReview', { id, rate: 1, comment: 'x' });
    assert.equal(r.message, 'Error: 권한 없음: 본인이 작성한 리뷰만 수정할 수 있습니다.');
  }
  assert.equal((await call('other', 'apiDeleteReview', id)).message, 'Error: 권한 없음: 본인이 작성한 리뷰만 삭제할 수 있습니다.');
  const own = await call('member', 'apiUpdateReview', { id, rate: 5, comment: '최고' });
  assert.equal(own.success, true);
  assert.equal(own.data.user_name, '닉');
  assert.equal((await call('admin', 'apiDeleteReview', id)).success, true);
  assert.equal((await call('member', 'apiGetAllReviews')).data.reviews.length, 0);
  assert.equal((await call('member', 'apiAddReview', { restaurant_id: rid, rate: 6, user_name: 'a', comment: 'b' })).message, 'Error: 별점 오류');
});

test('admin: apiAdminSetUserStatus refuses SUPER_ADMIN and self', async (t) => {
  const { app, call } = await setup(t);
  const sup = addUser(app.db, { email: 'boss@example.com', role: 'SUPER_ADMIN' });
  const self = app.db.prepare(`SELECT id FROM users WHERE email = 'admin@example.com'`).get().id;
  assert.equal((await call('admin', 'apiAdminSetUserStatus', sup.id, 'DISABLED')).success, false);
  assert.equal((await call('admin', 'apiAdminSetUserStatus', self, 'DISABLED')).success, false);
  const list = (await call('admin', 'apiAdminListUsers')).data;
  const row = list.find((u) => u.email === 'boss@example.com');
  assert.equal(row.role, 'SUPER_ADMIN');
  assert.equal(typeof row.id, 'string');
  assert.equal(row.is_super_admin, undefined);
});

test('admin: excluded save', async (t) => {
  const { call } = await setup(t);
  const ex = await call('admin', 'apiSaveExcludedEmails', ['B@example.com', 'a@example.com', 'b@example.com']);
  assert.deepEqual(ex.data, ['b@example.com', 'a@example.com']);
  assert.deepEqual((await call('admin', 'apiGetExcludedEmails')).data, ['b@example.com', 'a@example.com']);
  assert.deepEqual((await call('member', 'apiGetExcludedEmails')).data, []); // 부서 없는 멤버는 명단·제외 인원을 못 봄
});

test('restaurant + menu overwrite: reuse, soft delete, insert, created_by kept, average price', async (t) => {
  const { app, call } = await setup(t);
  const add = await call('member', 'apiAddRestaurant', {
    name: '국밥집',
    category: '',
    tags: ['따뜻', '혼밥'],
    created_by: 'spoof@example.com',
    menus: [
      { name: '국밥', price: '9000', is_signature: true },
      { name: '수육', price: 20000, is_signature: false },
      { name: '  ', price: 1 },
    ],
  });
  assert.equal(add.success, true);
  const r = add.data;
  assert.deepEqual([r.category, r.tags, r.price, r.signature_menu, r.created_by, r.enabled], ['기타', ['따뜻', '혼밥'], 14500, '국밥', 'member@example.com', true]);
  const firstIds = app.db.prepare('SELECT id FROM menu WHERE restaurant_id = ? ORDER BY rowid').all(r.id).map((m) => m.id);

  // fewer menus: first row reused, second soft-deleted
  const upd = await call('other', 'apiUpdateRestaurant', { id: r.id, name: '국밥집2', category: '한식', tags: [], menus: [{ name: '순대국', price: -5, is_signature: false }] });
  assert.equal(upd.data.price, 0);
  assert.equal(upd.data.signature_menu, '');
  let rows = app.db.prepare('SELECT * FROM menu WHERE restaurant_id = ? ORDER BY rowid').all(r.id);
  assert.deepEqual(rows.map((m) => [m.id, m.name, m.enabled, m.is_signature, m.created_by]), [
    [firstIds[0], '순대국', 1, 0, 'member@example.com'],
    [firstIds[1], '수육', 0, 0, 'member@example.com'],
  ]);

  // more menus: both rows reused, third inserted by the caller
  await call('other', 'apiUpdateRestaurant', { id: r.id, name: '국밥집2', category: '한식', menus: [{ name: 'a', price: 1000 }, { name: 'b', price: 2000, is_signature: true }, { name: 'c', price: 0 }] });
  rows = app.db.prepare('SELECT * FROM menu WHERE restaurant_id = ? ORDER BY rowid').all(r.id);
  assert.deepEqual(rows.map((m) => [m.name, m.enabled, m.created_by]), [['a', 1, 'member@example.com'], ['b', 1, 'member@example.com'], ['c', 1, 'other@example.com']]);
  const menus = (await call('member', 'apiGetAllMenus')).data;
  assert.equal(menus.length, 3);
  assert.strictEqual(menus[1].is_signature, true);
  assert.strictEqual(menus[0].is_signature, false);

  // no menus → price/signature kept
  const keep = await call('member', 'apiUpdateRestaurant', { id: r.id, name: '국밥집3', category: '한식' });
  assert.deepEqual([keep.data.price, keep.data.signature_menu, keep.data.created_by], [1500, 'b', 'member@example.com']);

  assert.equal((await call('member', 'apiAddRestaurant', { name: '' })).message, 'Error: 상호명은 필수입니다.');
  assert.equal((await call('member', 'apiDeleteRestaurant', 'nope')).message, 'Error: 식당을 찾을 수 없습니다.');
  assert.equal((await call('member', 'apiDeleteRestaurant', r.id)).success, true);
  assert.equal((await call('member', 'apiGetRestaurants')).data.length, 0);
});

test('restaurant aggregates: rate, like_count, review_count computed', async (t) => {
  const { app, call } = await setup(t);
  const rid = addRestaurant(app.db, { name: 'A' });
  for (const [who, rate] of [['member', 4], ['other', 5], ['admin', 3]]) await call(who, 'apiAddReview', { restaurant_id: rid, rate, user_name: who, comment: 'c' });
  const third = (await call('member', 'apiGetAllReviews')).data.reviews.find((v) => v.rate === 3);
  await call('admin', 'apiDeleteReview', third.id);
  await call('member', 'apiToggleLike', rid);
  const [r] = (await call('member', 'apiGetRestaurants')).data;
  assert.deepEqual([r.rate, r.like_count, r.review_count, r.mapUrl, typeof r.id], [4.5, 1, 2, '', 'string']);
  assert.deepEqual((await call('member', 'apiGetAllReviews')).data.reviewCountMap, { [rid]: 2 });
});

test('like toggle and tutorial upsert', async (t) => {
  const { app, call } = await setup(t);
  const rid = addRestaurant(app.db);
  assert.deepEqual(await call('member', 'apiToggleLike', rid), { success: true, data: { liked: true }, message: '찜했습니다.' });
  assert.deepEqual((await call('member', 'apiGetUserLikes')).data, [rid]);
  assert.deepEqual(await call('member', 'apiToggleLike', rid), { success: true, data: { liked: false }, message: '찜을 해제했습니다.' });
  assert.deepEqual((await call('member', 'apiGetUserLikes')).data, []);
  assert.equal((await call('member', 'apiToggleLike', rid)).data.liked, true);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM likes').get().n, 1);

  assert.equal((await call('member', 'apiDismissTutorial', '')).message, 'Error: feature key가 없습니다.');
  await call('member', 'apiDismissTutorial', 'halloffame_v140');
  await call('member', 'apiDismissTutorial', 'halloffame_v140');
  assert.deepEqual((await call('member', 'apiGetMyTutorials')).data, ['halloffame_v140']);
  assert.deepEqual((await call('other', 'apiGetMyTutorials')).data, []);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM tutorial').get().n, 1);
});

test('hall of fame: score order and restaurant stats', async (t) => {
  const { app, call } = await setup(t);
  const a = addRestaurant(app.db, { name: 'A', created_by: 'member@example.com' });
  const b = addRestaurant(app.db, { name: 'B', created_by: 'SYSTEM' });
  for (const who of ['member', 'other', 'admin']) {
    await call(who, 'apiAddReview', { restaurant_id: a, rate: 5, user_name: who, comment: 'c' });
    await call(who, 'apiAddReview', { restaurant_id: b, rate: who === 'admin' ? 1 : 3, user_name: who, comment: 'c' });
  }
  await call('other', 'apiToggleLike', a);
  await call('other', 'apiUpdateRestaurant', { id: b, name: 'B', category: '한식', menus: [{ name: 'm', price: 1000 }] });
  const hof = (await call('admin', 'apiGetHallOfFame')).data; // 부서 없는 멤버는 가려서 받으므로 관리자로 본다
  // member: 1 restaurant*10 + 2 reviews*5 = 20; other: 10 + 1 menu*1 + 0.5; admin: 10 (email tiebreak not needed)
  assert.deepEqual(hof.users.map((u) => [u.email, u.score]), [['member@example.com', 20], ['other@example.com', 11.5], ['admin@example.com', 10]]);
  assert.equal(hof.users.some((u) => u.email === 'system'), false);
  assert.equal(hof.topRated[0].id, a);
  assert.equal(hof.controversial[0].id, b);
  assert.equal(hof.trending.length, 2);
  assert.deepEqual(hof.memories, []);
  assert.ok(Math.abs(hof.globalMeanRate - 22 / 6) < 1e-9);
});

test('menu price: non-finite values are stored as 0', async (t) => {
  const { app, call } = await setup(t);
  const r = (await call('member', 'apiAddRestaurant', { name: 'inf', category: '한식', tags: [], menus: [{ name: 'a', price: '1e400' }, { name: 'b', price: 'Infinity' }] })).data;
  assert.deepEqual(app.db.prepare('SELECT price FROM menu WHERE restaurant_id = ? ORDER BY rowid').all(r.id).map((m) => m.price), [0, 0]);
  assert.equal(r.price, 0);
});

test('menu cap 15: add/update refuse growth past 15, DB unchanged; mixed delete+add ok; over-cap restaurant may still save', async (t) => {
  const { app, call } = await setup(t);
  const MSG = '메뉴는 최대 15개까지 등록할 수 있습니다.';
  const menus = (n, p = 'm') => Array.from({ length: n }, (_, i) => ({ name: `${p}${i + 1}`, price: 1000 }));
  const names = (id) => app.db.prepare('SELECT name FROM menu WHERE restaurant_id = ? AND enabled = 1 ORDER BY rowid').all(id).map((m) => m.name);

  const r = (await call('member', 'apiAddRestaurant', { name: '열다섯', category: '한식', menus: menus(15) })).data;
  assert.equal(names(r.id).length, 15);

  const add16 = await call('member', 'apiAddRestaurant', { name: '열여섯', category: '한식', menus: menus(16) });
  assert.deepEqual([add16.success, add16.message], [false, MSG]);
  assert.equal(app.db.prepare("SELECT COUNT(*) AS n FROM restaurant WHERE name = '열여섯'").get().n, 0);

  const before = app.db.prepare('SELECT * FROM menu WHERE restaurant_id = ? ORDER BY rowid').all(r.id);
  const upd16 = await call('member', 'apiUpdateRestaurant', { id: r.id, name: '바뀜', category: '한식', menus: menus(16) });
  assert.deepEqual([upd16.success, upd16.message], [false, MSG]);
  assert.deepEqual(app.db.prepare('SELECT * FROM menu WHERE restaurant_id = ? ORDER BY rowid').all(r.id), before);
  assert.equal(app.db.prepare('SELECT name FROM restaurant WHERE id = ?').get(r.id).name, '열다섯');

  // delete two, add two → still 15
  const mixed = [...menus(15).slice(2), { name: 'x1', price: 1 }, { name: 'x2', price: 1 }];
  assert.equal((await call('member', 'apiUpdateRestaurant', { id: r.id, name: '열다섯', category: '한식', menus: mixed })).success, true);
  assert.deepEqual(names(r.id), mixed.map((m) => m.name));

  // a restaurant already over the cap (pre-cap data) can save without growing, not grow further
  const legacy = addRestaurant(app.db, { name: '옛날' });
  const ins = app.db.prepare("INSERT INTO menu (id, restaurant_id, name, price, is_signature, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, 0, 0, 1, 'SYSTEM', '', '')");
  for (let i = 1; i <= 17; i++) ins.run(`legacy-${i}`, legacy, `o${i}`);
  assert.equal((await call('member', 'apiUpdateRestaurant', { id: legacy, name: '옛날2', category: '한식', menus: menus(17, 'o') })).success, true);
  assert.equal((await call('member', 'apiUpdateRestaurant', { id: legacy, name: '옛날3', category: '한식', menus: menus(18, 'o') })).message, MSG);
  assert.equal((await call('member', 'apiUpdateRestaurant', { id: legacy, name: '옛날4', category: '한식', menus: menus(16, 'o') })).success, true);
});

test('unexpected service exception → fixed message, no internals leaked', async (t) => {
  const { call } = await setup(t);
  const res = await call('member', 'apiToggleLike', 'no-such-restaurant');
  assert.deepEqual(res, { success: false, data: null, message: '시스템 오류가 발생했습니다.' });
});

test('review author email goes out only to the author (admins included); edit/delete still work', async (t) => {
  const { app, call } = await setup(t);
  const rid = addRestaurant(app.db);
  const mine = (await call('member', 'apiAddReview', { restaurant_id: rid, rate: 4, user_name: '닉', comment: 'a' })).data;
  const theirs = (await call('other', 'apiAddReview', { restaurant_id: rid, rate: 2, user_name: '익명', comment: 'b' })).data;
  const seen = async (who) => Object.fromEntries((await call(who, 'apiGetAllReviews')).data.reviews.map((r) => [r.id, r.user_email]));
  assert.deepEqual(await seen('member'), { [mine.id]: 'member@example.com', [theirs.id]: '' });
  assert.deepEqual(await seen('admin'), { [mine.id]: '', [theirs.id]: '' });
  const body = JSON.stringify(await call('admin', 'apiGetAllReviews'));
  assert.doesNotMatch(body, /member@example\.com|other@example\.com/);
  assert.equal((await call('member', 'apiUpdateReview', { id: mine.id, rate: 5, comment: 'c' })).success, true);
  assert.equal((await call('member', 'apiDeleteReview', mine.id)).success, true);
  assert.equal((await call('admin', 'apiDeleteReview', theirs.id)).success, true);
});

test('viewer (로그인 없이 둘러보기): read-only RPCs only, no emails, list/wheel pages only; login and logout clear it', async (t) => {
  const { app, s } = await setup(t);
  const id = addRestaurant(app.db, { name: '김밥집', created_by: 'member@example.com' });
  const start = await app.submit('/auth/viewer');
  assert.equal(start.status, 302);
  assert.equal(start.headers.get('location'), '/restaurants');
  const v = app.cookieOf(start, 'llm_viewer');
  assert.match(v, /^llm_viewer=\d+\.[\w-]+$/); // 만료.서명
  const call = async (name, ...args) => (await app.rpc(name, args, v)).json();

  const me = await call('apiGetCurrentUser');
  assert.deepEqual([me.success, me.data.email, me.data.role, me.data.isAdmin], [true, '', 'VIEWER', false]);
  const list = await call('apiGetRestaurants');
  assert.equal(list.success, true);
  assert.equal(list.data.find((r) => r.id === id).created_by, null); // 등록자 이메일은 숨김
  assert.equal((await (await app.rpc('apiGetRestaurants', [], s.member)).json()).data.find((r) => r.id === id).created_by, 'member@example.com');
  assert.equal((await call('apiGetAllMenus')).success, true);
  assert.equal((await call('apiGetAllReviews')).success, true);

  // 명예의 전당: 순위·숫자는 같고, 이메일·이름·부서·사진은 랜덤 별명으로 가림
  app.db.prepare("UPDATE users SET name = '진짜이름' WHERE email = 'member@example.com'").run();
  addRestaurant(app.db, { name: '두번째', created_by: 'admin@example.com' });
  const real = (await (await app.rpc('apiGetHallOfFame', [], s.member)).json()).data;
  const hof = await call('apiGetHallOfFame');
  assert.equal(hof.success, true);
  const text = JSON.stringify(hof.data.users);
  assert.doesNotMatch(text, /@|진짜이름|example|googleusercontent|avatar\//);
  assert.deepEqual(hof.data.users.map((u) => u.score), real.users.map((u) => u.score));
  assert.equal(new Set(hof.data.users.map((u) => u.name)).size, hof.data.users.length);
  for (const u of hof.data.users) {
    assert.match(u.name, /^\S+ \S+$/);
    assert.ok(u.avatar && !u.thumbnailPhotoUrl && !u.department && !u.isGuest && !u.inactive);
  }

  // 쓰기·다른 메뉴 읽기는 HTTP 200 + success:false, DB 는 그대로
  for (const [name, args] of [
    ['apiToggleLike', [id]],
    ['apiAddReview', [{ restaurant_id: id, rate: 5, user_name: 'x', comment: 'x' }]],
    ['apiAddRestaurant', [{ name: '새집', category: '한식' }]],
    ['apiDeleteRestaurant', [id]],
    ['apiUpdateRestaurantMap', [id, '']],
    ['apiUpdateRestaurantPosition', [id, 37.5, 127]],
    ['apiDismissTutorial', ['x']],
    ['apiUpdateMyProfile', [{ name: 'x' }]],
    ['apiGetAllUsers', []],
    ['apiGetUserLikes', []],
    ['apiAdminListUsers', []],
  ]) {
    const res = await app.rpc(name, args, v);
    assert.equal(res.status, 200, name);
    assert.equal((await res.json()).success, false, name);
  }
  assert.equal(app.db.prepare('SELECT enabled FROM restaurant WHERE id = ?').get(id).enabled, 1);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM likes').get().n, 0);
  assert.equal(app.db.prepare('SELECT COUNT(*) AS n FROM review').get().n, 0);

  const page = (path) => app.fetch(path, { headers: { cookie: v, accept: 'text/html' } });
  assert.equal((await page('/restaurants')).status, 200);
  assert.equal((await page(`/restaurants/${id}`)).status, 200); // 식당 상세 주소
  assert.equal((await page('/wheel')).status, 200);
  assert.equal((await page('/hall-of-fame')).status, 200);
  assert.equal((await page('/lunch-mate')).status, 200); // 직접 입력한 이름만(명단 RPC 는 위에서 거부)
  for (const p of ['/mypage', '/admin']) {
    const r = await page(p);
    assert.deepEqual([r.status, r.headers.get('location')], [302, '/restaurants'], p);
  }
  assert.equal((await app.get('/avatar/abc.svg', v)).status, 401);
  assert.equal((await app.get('/restaurants', 'llm_viewer=0')).headers.get('location'), '/login');
  assert.equal((await app.get('/restaurants', 'llm_viewer=1')).headers.get('location'), '/login'); // 예전 서명 없는 값·손으로 만든 쿠키는 안 통함
  const [exp, sig] = v.split('=')[1].split('.');
  assert.equal((await app.get('/restaurants', `llm_viewer=${Number(exp) + 1}.${sig}`)).headers.get('location'), '/login'); // 만료를 늘린 위조

  const out = await app.fetch('/auth/logout', { method: 'POST', headers: { cookie: v, origin: app.env.appOrigin } });
  assert.equal(out.headers.get('location'), '/login');
  assert.ok(out.headers.getSetCookie().some((c) => c.startsWith('llm_viewer=;') && /Max-Age=0/i.test(c)));
  const { res } = await app.login('member@example.com');
  assert.ok(res.headers.getSetCookie().some((c) => c.startsWith('llm_viewer=;') && /Max-Age=0/i.test(c)));
});

test('부서 없는 로그인 사용자: 누구랑 먹지? 명단·기본 제외 인원은 빈 목록, 명예의 전당은 둘러보기처럼 가림. 부서가 생기면 다 보인다', async (t) => {
  const { app, call } = await setup(t);
  addRestaurant(app.db, { created_by: 'other@example.com' });
  await call('admin', 'apiSaveExcludedEmails', ['other@example.com']);
  assert.deepEqual((await call('member', 'apiGetAllUsers')).data, []);
  assert.deepEqual((await call('member', 'apiGetExcludedEmails')).data, []);
  const masked = (await call('member', 'apiGetHallOfFame')).data.users;
  assert.ok(masked.length > 0 && masked.every((u) => /^anon-/.test(u.email) && u.avatar)); // 이메일 대신 anon-N, 동물 이모지

  app.db.prepare(`INSERT INTO departments (id, name, sort_order) VALUES (1, '본부', 1)`).run();
  app.db.prepare(`UPDATE users SET department_id = 1 WHERE email IN ('member@example.com', 'other@example.com')`).run();
  assert.equal((await call('member', 'apiGetCurrentUser')).data.rosterHidden, false);
  assert.deepEqual((await call('member', 'apiGetAllUsers')).data.map((u) => u.email).sort(), ['member@example.com', 'other@example.com']); // 명단도 부서 있는 사람만
  assert.deepEqual((await call('member', 'apiGetExcludedEmails')).data, ['other@example.com']);
  assert.ok((await call('member', 'apiGetHallOfFame')).data.users.some((u) => u.email === 'other@example.com'));
});
