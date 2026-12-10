import { randomUUID } from 'node:crypto';
import { ok } from './util.js';

export function apiGetAllMenus({ db }) {
  const menus = db
    .prepare('SELECT id, restaurant_id, name, price, is_signature FROM menu WHERE enabled = 1 ORDER BY rowid')
    .all()
    .map((m) => ({ ...m, is_signature: m.is_signature === 1 }));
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
 * Caller must run this inside its transaction. Returns the average price.
 */
export function updateMenus(db, restaurantId, menuForms, userEmail, now) {
  const rows = db.prepare('SELECT id FROM menu WHERE restaurant_id = ? ORDER BY rowid').all(restaurantId);
  const valid = (menuForms || []).filter((m) => m.name && String(m.name).trim() !== '');
  const reuse = db.prepare('UPDATE menu SET name = ?, price = ?, is_signature = ?, enabled = 1, updated_at = ? WHERE id = ?');
  const retire = db.prepare('UPDATE menu SET enabled = 0, is_signature = 0, updated_at = ? WHERE id = ?');
  const insert = db.prepare(
    `INSERT INTO menu (id, restaurant_id, name, price, is_signature, enabled, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  );
  for (let i = 0; i < Math.max(rows.length, valid.length); i++) {
    const m = valid[i];
    if (i < rows.length && m) reuse.run(String(m.name), validPrice(m.price), m.is_signature === true ? 1 : 0, now, rows[i].id);
    else if (i < rows.length) retire.run(now, rows[i].id);
    else insert.run(randomUUID(), restaurantId, String(m.name), validPrice(m.price), m.is_signature === true ? 1 : 0, userEmail || 'SYSTEM', now, now);
  }
  return calculateAveragePrice(valid);
}
