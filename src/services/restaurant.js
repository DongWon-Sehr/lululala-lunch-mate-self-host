import { randomUUID } from 'node:crypto';
import { nowIso, tx } from '../db.js';
import { calculateAveragePrice, updateMenus } from './menu.js';
import { parseMapEmbed } from '../mapEmbed.js';
import { fail, ok, thrown } from './util.js';

const SELECT = `
  SELECT r.*,
    (SELECT COUNT(*) FROM likes l WHERE l.restaurant_id = r.id AND l.enabled = 1)  AS like_count,
    (SELECT COUNT(*) FROM review v WHERE v.restaurant_id = r.id AND v.enabled = 1) AS review_count,
    COALESCE((SELECT ROUND(AVG(v.rate), 1) FROM review v
              WHERE v.restaurant_id = r.id AND v.enabled = 1), 0)                  AS rate
  FROM restaurant r`;

const toRestaurant = (r) => ({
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

export function apiGetRestaurants({ db }) {
  return ok(db.prepare(`${SELECT} WHERE r.enabled = 1 ORDER BY r.rowid`).all().map(toRestaurant), null);
}

export function apiAddRestaurant({ db, user }, form) {
  if (!form?.name) return thrown('상호명은 필수입니다.');
  const id = randomUUID();
  const now = nowIso();
  const menus = Array.isArray(form.menus) ? form.menus : [];
  const price = calculateAveragePrice(menus);
  const signature = signatureOf(menus);
  tx(db, () => {
    db.prepare(
      `INSERT INTO restaurant (id, name, category, tag, signature_menu, price, location, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, '', 1, ?, ?, ?)`,
    ).run(id, String(form.name), form.category || '기타', tagString(form), String(signature), price, user.email || 'SYSTEM', now, now);
    if (menus.length > 0) updateMenus(db, id, menus, user.email, now);
  });
  return ok(toRestaurant(db.prepare(`${SELECT} WHERE r.id = ?`).get(id)), '식당 추가 완료');
}

export function apiUpdateRestaurant({ db, user }, form) {
  if (!form?.id) return thrown('ID가 없습니다.');
  const existing = db.prepare('SELECT price, signature_menu FROM restaurant WHERE id = ?').get(String(form.id));
  if (!existing) return thrown('식당을 찾을 수 없습니다.');
  if (!form.name) return thrown('상호명은 필수입니다.');
  const now = nowIso();
  tx(db, () => {
    let price = existing.price;
    let signature = existing.signature_menu;
    if (form.menus) {
      price = updateMenus(db, String(form.id), form.menus, user.email, now);
      signature = signatureOf(form.menus);
    }
    db.prepare('UPDATE restaurant SET name = ?, category = ?, tag = ?, signature_menu = ?, price = ?, updated_at = ? WHERE id = ?').run(
      String(form.name), form.category || '기타', tagString(form), String(signature), price, now, String(form.id),
    );
  });
  return ok(toRestaurant(db.prepare(`${SELECT} WHERE r.id = ?`).get(String(form.id))), '식당 정보 수정 완료');
}

/** 위치 정보(지도 퍼가기 주소) 저장·삭제. Same permission as apiUpdateRestaurant (any signed-in user, policy 3.1). */
export function apiUpdateRestaurantMap({ db }, id, input) {
  const existing = db.prepare('SELECT id FROM restaurant WHERE id = ? AND enabled = 1').get(String(id ?? ''));
  if (!existing) return fail('식당을 찾을 수 없습니다.');
  const { url, error } = parseMapEmbed(input);
  if (error) return fail(error);
  db.prepare('UPDATE restaurant SET map_embed_url = ?, updated_at = ? WHERE id = ?').run(url || null, nowIso(), existing.id);
  return ok(toRestaurant(db.prepare(`${SELECT} WHERE r.id = ?`).get(existing.id)), url ? '위치 정보를 저장했습니다.' : '위치 정보를 삭제했습니다.');
}

export function apiDeleteRestaurant({ db }, id) {
  const r = db.prepare('UPDATE restaurant SET enabled = 0 WHERE id = ?').run(String(id ?? ''));
  if (r.changes === 0) return thrown('식당을 찾을 수 없습니다.');
  return ok(null, '식당 삭제 완료');
}
