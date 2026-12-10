import { randomUUID } from 'node:crypto';
import { ok } from './util.js';

/** Per-restaurant menu cap: each kept menu is one batch statement and D1 allows 50 queries per call (design-v3 15). */
export const MAX_MENUS_PER_RESTAURANT = 15;
export const MENU_LIMIT_MESSAGE = `메뉴는 최대 ${MAX_MENUS_PER_RESTAURANT}개까지 등록할 수 있습니다.`;

export async function apiGetAllMenus({ db }) {
  const menus = (await db.prepare('SELECT id, restaurant_id, name, price, is_signature FROM menu WHERE enabled = 1 ORDER BY rowid').all()).results.map((m) => ({ ...m, is_signature: m.is_signature === 1 }));
  return ok(menus, null);
}

const validPrice = (p) => {
  const n = Number(p);
  return !Number.isFinite(n) || n < 0 ? 0 : Math.round(n);
};

// Average of priced menus only (legacy MenuService.calculateAveragePrice).
export function calculateAveragePrice(menus) {
  if (!menus || menus.length === 0) return 0;
  let sum = 0;
  let count = 0;
  for (const m of menus) {
    if (!m.name || !String(m.name).trim()) continue;
    const p = Number(m.price);
    if (Number.isFinite(p) && p > 0) {
      sum += p;
      count++;
    }
  }
  return count === 0 ? 0 : Math.round(sum / count);
}

/**
 * Overwrite strategy (policy 3.2): reuse rows in rowid order, soft-delete leftovers, insert the rest.
 * Reads the current menu ids, then returns { statements, price }: the caller runs the statements in its batch (design-v3 6.4 #11).
 * Returns { error } instead when the save would grow the menu count past MAX_MENUS_PER_RESTAURANT
 * (a restaurant already over the cap may still save as long as the count does not grow).
 * New menus go in as one json_each INSERT so a long menu list stays within D1's 50-queries-per-call limit.
 */
export async function updateMenus(db, restaurantId, menuForms, userEmail, now) {
  const rows = (await db.prepare('SELECT id, enabled FROM menu WHERE restaurant_id = ? ORDER BY rowid').bind(restaurantId).all()).results;
  const valid = (menuForms || []).filter((m) => m.name && String(m.name).trim() !== '');
  const current = rows.filter((r) => r.enabled === 1).length;
  if (valid.length > MAX_MENUS_PER_RESTAURANT && valid.length > current) return { error: MENU_LIMIT_MESSAGE };
  const row = (m) => [String(m.name), validPrice(m.price), m.is_signature === true ? 1 : 0];
  const statements = rows.map((r, i) =>
    valid[i]
      ? db.prepare('UPDATE menu SET name = ?, price = ?, is_signature = ?, enabled = 1, updated_at = ? WHERE id = ?').bind(...row(valid[i]), now, r.id)
      : db.prepare('UPDATE menu SET enabled = 0, is_signature = 0, updated_at = ? WHERE id = ?').bind(now, r.id),
  );
  const added = valid.slice(rows.length).map((m) => [randomUUID(), ...row(m)]);
  if (added.length) {
    // json_each keeps array order, so new rows get rowids in form order.
    statements.push(
      db
        .prepare(
          `INSERT INTO menu (id, restaurant_id, name, price, is_signature, enabled, created_by, created_at, updated_at)
           SELECT value ->> 0, ?, value ->> 1, value ->> 2, value ->> 3, 1, ?, ?, ? FROM json_each(?) ORDER BY key`,
        )
        .bind(restaurantId, userEmail || 'SYSTEM', now, now, JSON.stringify(added)),
    );
  }
  return { statements, price: calculateAveragePrice(valid) };
}
