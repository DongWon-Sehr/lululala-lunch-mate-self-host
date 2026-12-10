import { randomUUID } from 'node:crypto';
import { nowIso } from '../db.js';
import { hasRole } from '../auth/session.js';
import { ok, thrown } from './util.js';

const badRate = (rate) => !rate || isNaN(rate) || rate < 1 || rate > 5;

// Reviews are signed with a nickname: the author's email goes out only to the author (policy 3.3).
// The frontend's own-review checks (review.user_email === currentUser.email) keep working; admins delete via isAdmin.
export async function apiGetAllReviews({ db, user }) {
  const reviewCountMap = {};
  const reviews = (await db.prepare('SELECT * FROM review WHERE enabled = 1 ORDER BY created_at DESC').all()).results.map((r) => {
    reviewCountMap[r.restaurant_id] = (reviewCountMap[r.restaurant_id] || 0) + 1;
    return { ...r, user_email: r.user_email === user.email ? r.user_email : '', enabled: true };
  });
  return ok({ reviews, reviewCountMap }, null);
}

export async function apiAddReview({ db, user }, form) {
  if (!form || badRate(form.rate)) return thrown('별점 오류');
  if (!form.restaurant_id || !form.user_name || !form.comment) return thrown('필수 정보 누락');
  const review = {
    id: randomUUID(),
    restaurant_id: String(form.restaurant_id),
    rate: parseInt(form.rate),
    comment: String(form.comment),
    user_name: String(form.user_name),
    user_email: user.email,
    created_at: nowIso(),
  };
  review.updated_at = review.created_at;
  await db
    .prepare(
      `INSERT INTO review (id, restaurant_id, rate, comment, user_name, user_email, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .bind(review.id, review.restaurant_id, review.rate, review.comment, review.user_name, review.user_email, review.created_at, review.updated_at)
    .run();
  return ok(review, '리뷰 등록 완료');
}

// Only the author may edit; admins get no exception (legacy rule).
export async function apiUpdateReview({ db, user }, form) {
  if (!form?.id) return thrown('리뷰 ID 없음');
  if (badRate(form.rate)) return thrown('별점 오류');
  if (!form.comment) return thrown('코멘트 누락');
  const row = await db.prepare('SELECT * FROM review WHERE id = ?').bind(String(form.id)).first();
  if (!row) return thrown('리뷰 없음');
  if (row.user_email !== user.email) return thrown('권한 없음: 본인이 작성한 리뷰만 수정할 수 있습니다.');
  const now = nowIso();
  await db.prepare('UPDATE review SET rate = ?, comment = ?, updated_at = ? WHERE id = ?').bind(parseInt(form.rate), String(form.comment), now, row.id).run();
  return ok(
    {
      id: row.id,
      restaurant_id: row.restaurant_id,
      rate: parseInt(form.rate),
      comment: String(form.comment),
      user_name: row.user_name,
      user_email: row.user_email,
      updated_at: now,
    },
    '리뷰 수정 완료',
  );
}

export async function apiDeleteReview({ db, user }, id) {
  const row = await db.prepare('SELECT user_email FROM review WHERE id = ?').bind(String(id ?? '')).first();
  if (!row) return thrown('리뷰 없음');
  if (!hasRole(user, 'ADMIN') && row.user_email !== user.email) {
    return thrown('권한 없음: 본인이 작성한 리뷰만 삭제할 수 있습니다.');
  }
  await db.prepare('UPDATE review SET enabled = 0, updated_at = ? WHERE id = ?').bind(nowIso(), String(id)).run();
  return ok(null, '삭제됨');
}
