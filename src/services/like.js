import { randomUUID } from 'node:crypto';
import { nowIso } from '../db.js';
import { ok } from './util.js';

export function apiGetUserLikes({ db, user }) {
  const ids = db.prepare('SELECT restaurant_id FROM likes WHERE user_email = ? AND enabled = 1').all(user.email).map((r) => r.restaurant_id);
  return ok(ids, null);
}

export function apiToggleLike({ db, user }, restaurantId) {
  const id = String(restaurantId ?? '');
  const now = nowIso();
  const row = db.prepare('SELECT id, enabled FROM likes WHERE restaurant_id = ? AND user_email = ?').get(id, user.email);
  const liked = !(row && row.enabled === 1);
  if (row) db.prepare('UPDATE likes SET enabled = ?, updated_at = ? WHERE id = ?').run(liked ? 1 : 0, now, row.id);
  else db.prepare('INSERT INTO likes (id, restaurant_id, user_email, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)').run(randomUUID(), id, user.email, now, now);
  return ok({ liked }, liked ? '찜했습니다.' : '찜을 해제했습니다.');
}
