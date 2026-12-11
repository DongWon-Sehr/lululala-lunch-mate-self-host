import { randomUUID } from 'node:crypto';
import { nowIso } from '../db.js';
import { calculateAveragePrice, updateMenus } from './menu.js';
import { embedPosition, fetchEmbedPosition, isPosition, parseMapEmbed } from '../mapEmbed.js';
import { fail, ok, thrown } from './util.js';

const SELECT = `
  SELECT r.*,
    (SELECT COUNT(*) FROM likes l WHERE l.restaurant_id = r.id AND l.enabled = 1)  AS like_count,
    (SELECT COUNT(*) FROM review v WHERE v.restaurant_id = r.id AND v.enabled = 1) AS review_count,
    COALESCE((SELECT ROUND(AVG(v.rate), 1) FROM review v
              WHERE v.restaurant_id = r.id AND v.enabled = 1), 0)                  AS rate
  FROM restaurant r`;

const toRestaurant = (r) => ({
  ...(r.lat != null ? { lat: r.lat, lng: r.lng } : embedPosition(r.map_embed_url) || { lat: null, lng: null }), // 지도 보기 핀
  id: r.id,
  name: r.name,
  category: r.category,
  tag: r.tag,
  tags: r.tag ? r.tag.split(',').map((t) => t.trim()) : [],
  signature_menu: r.signature_menu,
  price: r.price,
  location: r.location,
  mapUrl: r.map_embed_url || '', // embed URL from "위치 정보 수정하기"; empty = map search by location/name
  rate: r.rate,
  like_count: r.like_count,
  review_count: r.review_count,
  enabled: r.enabled === 1,
  created_by: r.created_by,
  created_at: r.created_at,
  updated_at: r.updated_at,
});

const tagString = (form) => (Array.isArray(form.tags) ? form.tags.join(',') : '');
const signatureOf = (menus) => menus.find((m) => m.is_signature === true)?.name || '';
const getRestaurant = async (db, id) => toRestaurant(await db.prepare(`${SELECT} WHERE r.id = ?`).bind(id).first());

export async function apiGetRestaurants({ db, user }) {
  const rows = (await db.prepare(`${SELECT} WHERE r.enabled = 1 ORDER BY r.rowid`).all()).results.map(toRestaurant);
  // 둘러보기에는 등록자 이메일(created_by)을 보내지 않는다
  return ok(user.viewer ? rows.map((r) => ({ ...r, created_by: null })) : rows, null);
}

export async function apiAddRestaurant({ db, user }, form) {
  if (!form?.name) return thrown('상호명은 필수입니다.');
  const id = randomUUID();
  const now = nowIso();
  const menus = Array.isArray(form.menus) ? form.menus : [];
  const price = calculateAveragePrice(menus);
  const signature = signatureOf(menus);
  // A new restaurant has no menu rows yet, so updateMenus only builds inserts.
  const { statements, error } = await updateMenus(db, id, menus, user.email, now);
  if (error) return fail(error);
  await db.batch([
    db
      .prepare(
        `INSERT INTO restaurant (id, name, category, tag, signature_menu, price, location, enabled, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, '', 1, ?, ?, ?)`,
      )
      .bind(id, String(form.name), form.category || '기타', tagString(form), String(signature), price, user.email || 'SYSTEM', now, now),
    ...statements,
  ]);
  return ok(await getRestaurant(db, id), '식당 추가 완료');
}

export async function apiUpdateRestaurant({ db, user }, form) {
  if (!form?.id) return thrown('ID가 없습니다.');
  const existing = await db.prepare('SELECT price, signature_menu FROM restaurant WHERE id = ?').bind(String(form.id)).first();
  if (!existing) return thrown('식당을 찾을 수 없습니다.');
  if (!form.name) return thrown('상호명은 필수입니다.');
  const now = nowIso();
  let price = existing.price;
  let signature = existing.signature_menu;
  let statements = [];
  if (form.menus) {
    // Menu ids are read before the batch; two people saving the same menu at once can interleave (last save wins, design-v3 6.4 #11).
    let error;
    ({ statements, price, error } = await updateMenus(db, String(form.id), form.menus, user.email, now));
    if (error) return fail(error);
    signature = signatureOf(form.menus);
  }
  await db.batch([
    ...statements,
    db
      .prepare('UPDATE restaurant SET name = ?, category = ?, tag = ?, signature_menu = ?, price = ?, updated_at = ? WHERE id = ?')
      .bind(String(form.name), form.category || '기타', tagString(form), String(signature), price, now, String(form.id)),
  ]);
  return ok(await getRestaurant(db, String(form.id)), '식당 정보 수정 완료');
}

/** 위치 정보(지도 퍼가기 주소) 저장·삭제. Same permission as apiUpdateRestaurant (any signed-in user, policy 3.1). */
export async function apiUpdateRestaurantMap({ db }, id, input) {
  const existing = await db.prepare('SELECT id FROM restaurant WHERE id = ? AND enabled = 1').bind(String(id ?? '')).first();
  if (!existing) return fail('식당을 찾을 수 없습니다.');
  const { url, error } = parseMapEmbed(input);
  if (error) return fail(error);
  // 새 주소의 좌표(주소 안, 없으면 Google 퍼가기 페이지)로 지도 보기 핀도 옮긴다(못 읽거나 삭제면 핀은 그대로)
  const pos = url ? embedPosition(url) || (await fetchEmbedPosition(url)) : null;
  await db
    .prepare('UPDATE restaurant SET map_embed_url = ?, lat = COALESCE(?, lat), lng = COALESCE(?, lng), updated_at = ? WHERE id = ?')
    .bind(url || null, pos?.lat ?? null, pos?.lng ?? null, nowIso(), existing.id)
    .run();
  return ok(await getRestaurant(db, existing.id), url ? '위치 정보를 저장했습니다.' : '위치 정보를 삭제했습니다.');
}

/** 지도 보기 핀 위치 저장(카카오맵에서 찍기·자동 찾기). 위치 정보와 같은 권한(로그인한 사용자, 둘러보기 불가). */
export async function apiUpdateRestaurantPosition({ db }, id, lat, lng) {
  const existing = await db.prepare('SELECT id FROM restaurant WHERE id = ? AND enabled = 1').bind(String(id ?? '')).first();
  if (!existing) return fail('식당을 찾을 수 없습니다.');
  if (!isPosition(Number(lat), Number(lng))) return fail('지도 위치가 올바르지 않습니다.');
  await db.prepare('UPDATE restaurant SET lat = ?, lng = ?, updated_at = ? WHERE id = ?').bind(Number(lat), Number(lng), nowIso(), existing.id).run();
  return ok(await getRestaurant(db, existing.id), '지도 위치를 저장했습니다.');
}

export async function apiDeleteRestaurant({ db }, id) {
  const r = await db.prepare('UPDATE restaurant SET enabled = 0 WHERE id = ?').bind(String(id ?? '')).run();
  if (r.meta.changes === 0) return thrown('식당을 찾을 수 없습니다.');
  return ok(null, '식당 삭제 완료');
}
