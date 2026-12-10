import { randomUUID } from 'node:crypto';
import { nowIso } from '../db.js';
import { ok } from './util.js';

export async function apiGetUserLikes({ db, user }) {
  const ids = (await db.prepare('SELECT restaurant_id FROM likes WHERE user_email = ? AND enabled = 1').bind(user.email).all()).results.map((r) => r.restaurant_id);
  return ok(ids, null);
}

export async function apiToggleLike({ db, user }, restaurantId) {
  const id = String(restaurantId ?? '');
  const now = nowIso();
  const row = await db.prepare('SELECT id, enabled FROM likes WHERE restaurant_id = ? AND user_email = ?').bind(id, user.email).first();
  const liked = !(row && row.enabled === 1);
  if (row) await db.prepare('UPDATE likes SET enabled = ?, updated_at = ? WHERE id = ?').bind(liked ? 1 : 0, now, row.id).run();
  else await db.prepare('INSERT INTO likes (id, restaurant_id, user_email, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)').bind(randomUUID(), id, user.email, now, now).run();
  return ok({ liked }, liked ? '찜했습니다.' : '찜을 해제했습니다.');
}
