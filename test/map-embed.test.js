// 위치 정보(지도 퍼가기) 주소 검사: 서버 src/mapEmbed.js 와 브라우저 사본(web/javascript.html #map-embed)을 같은 표로 검사하고, RPC 를 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { MAP_EMBED_ERROR, embedPosition, parseMapEmbed } from '../src/mapEmbed.js';
import { addRestaurant, addUser, startApp } from './helpers.js';

const js = fs.readFileSync(new URL('../web/javascript.html', import.meta.url), 'utf8');
const block = js.slice(js.indexOf('// #map-embed:'), js.indexOf('// #/map-embed'));
const browser = vm.runInNewContext(block + '; ({ parseMapEmbed, restaurantMapSrc })', { URL });

const EMBED = 'https://www.google.com/maps/embed?pb=!1m18!1m12!1m3!1d3165.1!2d127.0!3d37.5!2m3!1f0!2f0!3f0!3m2!1i1024!2i768!4f13.1';
const CASES = [
  ['embed URL', EMBED, { url: EMBED }],
  ['iframe HTML (double quotes, &amp;)', `<iframe src="${EMBED.replace('?', '?x=1&amp;')}" width="600" height="450" style="border:0;" allowfullscreen="" loading="lazy" referrerpolicy="no-referrer-when-downgrade"></iframe>`, { url: EMBED.replace('?', '?x=1&') }],
  ["iframe HTML (single quotes, upper case)", `<IFRAME SRC='${EMBED}'></IFRAME>`, { url: EMBED }],
  ['surrounding spaces', `  ${EMBED}\n`, { url: EMBED }],
  ['empty = remove', '   ', { url: '' }],
  ['null = remove', null, { url: '' }],
  ['share link', 'https://maps.app.goo.gl/abcd1234', { error: MAP_EMBED_ERROR }],
  ['place page', 'https://www.google.com/maps/place/%EA%B0%80%EA%B2%8C/@37.5,127.0,17z', { error: MAP_EMBED_ERROR }],
  ['other host', 'https://evil.example/maps/embed?pb=1', { error: MAP_EMBED_ERROR }],
  ['look-alike host', 'https://www.google.com.evil.example/maps/embed?pb=1', { error: MAP_EMBED_ERROR }],
  ['maps.google.com search (not embed)', 'https://maps.google.com/maps?q=x&output=embed', { error: MAP_EMBED_ERROR }],
  ['http', EMBED.replace('https:', 'http:'), { error: MAP_EMBED_ERROR }],
  ['javascript:', 'javascript:alert(1)', { error: MAP_EMBED_ERROR }],
  ['iframe with javascript: src', '<iframe src="javascript:alert(1)"></iframe>', { error: MAP_EMBED_ERROR }],
  ['credentials', 'https://user:pw@www.google.com/maps/embed?pb=1', { error: MAP_EMBED_ERROR }],
  ['port', 'https://www.google.com:8443/maps/embed?pb=1', { error: MAP_EMBED_ERROR }],
  ['iframe without src', '<iframe width="600"></iframe>', { error: MAP_EMBED_ERROR }],
  ['not a URL', '가게 이름', { error: MAP_EMBED_ERROR }],
  ['too long', `${EMBED}&x=${'a'.repeat(2000)}`, { error: '지도 주소가 너무 깁니다(2,000자 이하).' }],
];

test('parseMapEmbed: server and browser copies agree on every case', () => {
  for (const [name, input, want] of CASES) {
    assert.deepEqual(parseMapEmbed(input), want, `server: ${name}`);
    assert.deepEqual({ ...browser.parseMapEmbed(input) }, want, `browser: ${name}`);
  }
});

test('restaurantMapSrc: checked embed URL, else the legacy search; a bad stored value never reaches the iframe', () => {
  assert.equal(browser.restaurantMapSrc({ mapUrl: EMBED, name: '가' }), EMBED);
  const search = 'https://maps.google.com/maps?q=%ED%95%99%EB%8F%99%EC%A0%90&hl=ko&z=15&output=embed';
  assert.equal(browser.restaurantMapSrc({ mapUrl: '', location: '학동점', name: '가' }), search);
  assert.equal(browser.restaurantMapSrc({ mapUrl: 'javascript:alert(1)', location: '학동점', name: '가' }), search);
});

test('apiUpdateRestaurantMap: any signed-in user (same as restaurant edit), validates, saves, removes, shows in the list', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { session } = await app.login('member@example.com');
  const id = addRestaurant(app.db, { name: '식당' });
  const call = async (...args) => (await app.rpc('apiUpdateRestaurantMap', args, session)).json();
  assert.equal((await app.rpc('apiUpdateRestaurantMap', [id, EMBED])).status, 401);
  assert.deepEqual(await call(id, 'https://maps.app.goo.gl/x'), { success: false, data: null, message: MAP_EMBED_ERROR });
  assert.equal((await call('nope', EMBED)).message, '식당을 찾을 수 없습니다.');
  const saved = await call(id, `<iframe src="${EMBED}"></iframe>`);
  assert.deepEqual([saved.success, saved.data.mapUrl, saved.message], [true, EMBED, '위치 정보를 저장했습니다.']);
  assert.equal(app.db.prepare('SELECT map_embed_url FROM restaurant WHERE id = ?').get(id).map_embed_url, EMBED); // URL only, no HTML
  const list = (await (await app.rpc('apiGetRestaurants', [], session)).json()).data;
  assert.equal(list.find((r) => r.id === id).mapUrl, EMBED);
  const removed = await call(id, '');
  assert.deepEqual([removed.data.mapUrl, removed.message], ['', '위치 정보를 삭제했습니다.']);
  assert.equal(app.db.prepare('SELECT map_embed_url FROM restaurant WHERE id = ?').get(id).map_embed_url, null);
});

test('embedPosition: !2d 경도 !3d 위도 → { lat, lng }, 없거나 한국 밖이면 null', () => {
  assert.deepEqual(embedPosition(EMBED), { lat: 37.5, lng: 127 });
  assert.equal(embedPosition('https://www.google.com/maps/embed?pb=!1m3!1d1'), null);
  assert.equal(embedPosition('https://www.google.com/maps/embed?pb=!2d-74.0!3d40.7'), null); // 뉴욕
  assert.equal(embedPosition(null), null);
});

test('apiUpdateRestaurantPosition: 지도 핀 위치 저장(로그인 사용자), 범위 검사, 퍼가기 좌표보다 우선, 새 퍼가기 주소는 핀을 옮김', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { session } = await app.login('member@example.com');
  const id = addRestaurant(app.db, { name: '식당' });
  const rpc = async (name, ...args) => (await app.rpc(name, args, session)).json();
  const pos = async () => (await rpc('apiGetRestaurants')).data.find((r) => r.id === id);
  assert.deepEqual([(await pos()).lat, (await pos()).lng], [null, null]); // 아무 위치도 없으면 지도에 안 나옴
  await rpc('apiUpdateRestaurantMap', id, EMBED);
  assert.deepEqual([(await pos()).lat, (await pos()).lng], [37.5, 127]); // 퍼가기 주소의 좌표
  assert.equal((await rpc('apiUpdateRestaurantPosition', id, 40.7, -74)).message, '지도 위치가 올바르지 않습니다.');
  assert.equal((await rpc('apiUpdateRestaurantPosition', id, 'x', 127)).success, false);
  assert.equal((await rpc('apiUpdateRestaurantPosition', 'nope', 37.5, 127)).message, '식당을 찾을 수 없습니다.');
  const saved = await rpc('apiUpdateRestaurantPosition', id, 37.51, 127.02);
  assert.deepEqual([saved.success, saved.data.lat, saved.data.lng, saved.message], [true, 37.51, 127.02, '지도 위치를 저장했습니다.']);
  await rpc('apiUpdateRestaurantMap', id, ''); // 퍼가기 주소를 지워도 핀은 그대로
  assert.deepEqual([(await pos()).lat, (await pos()).lng], [37.51, 127.02]);
  await rpc('apiUpdateRestaurantMap', id, EMBED); // 새 퍼가기 주소에 좌표가 있으면 핀도 그리로
  assert.deepEqual([(await pos()).lat, (await pos()).lng], [37.5, 127]);
});

test('apiUpdateRestaurantMap: 좌표 없는 짧은 퍼가기 주소는 Google 퍼가기 페이지의 첫 카메라 [[[고도, 경도, 위도]] 로 핀을 잡고, 못 읽으면 핀 없음', async (t) => {
  const app = await startApp();
  t.after(app.close);
  addUser(app.db, { email: 'member@example.com' });
  const { session } = await app.login('member@example.com');
  const id = addRestaurant(app.db, { name: '칼국수' });
  const SHORT = 'https://www.google.com/maps/embed?pb=!1m5!3m3!1m2!1s0x357ca3000f7ebe07%3A0xe87c1ef6b0e80023!2z7Jqw!5e0';
  const calls = [];
  const realFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = realFetch));
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return new Response('x,null,[[[3164.97,127.0238338,37.5084177],[0,0,0],null,13.1],null,0');
  };
  const saved = await (await app.rpc('apiUpdateRestaurantMap', [id, SHORT], session)).json();
  assert.deepEqual([saved.data.lat, saved.data.lng, calls], [37.5084177, 127.0238338, [SHORT]]);

  const other = addRestaurant(app.db, { name: '다른집' });
  globalThis.fetch = async () => new Response('<html>consent</html>'); // 형식이 바뀌거나 막히면
  const missed = await (await app.rpc('apiUpdateRestaurantMap', [other, SHORT], session)).json();
  assert.deepEqual([missed.success, missed.data.mapUrl, missed.data.lat], [true, SHORT, null]); // 주소는 저장, 핀만 없음
});
