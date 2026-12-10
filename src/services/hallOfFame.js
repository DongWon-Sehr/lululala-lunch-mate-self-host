import { photoUrlOf } from '../avatar.js';
import { ORG_COLUMNS, ORG_JOIN, joinDept } from './org.js';
import { ok } from './util.js';

// Bayesian shrinkage constant: ratings converge to the global mean under this many reviews
const BAYESIAN_M = 5;
const MIN_REVIEWS_FOR_RESTAURANT_STATS = 3;

export async function apiGetHallOfFame({ db }) {
  const all = async (sql) => (await db.prepare(sql).all()).results;
  const allRestaurants = await all('SELECT id, name, category, enabled, created_by FROM restaurant ORDER BY rowid');
  const restaurants = allRestaurants.filter((r) => r.enabled === 1);
  const deletedRestaurants = allRestaurants.filter((r) => r.enabled !== 1);
  const menus = await all('SELECT created_by FROM menu WHERE enabled = 1');
  const reviews = await all('SELECT restaurant_id, rate, user_email, created_at FROM review WHERE enabled = 1');
  const likes = await all('SELECT user_email FROM likes WHERE enabled = 1');

  // --- Per-user contribution aggregation (SYSTEM and blank authors excluded) ---
  const contrib = {};
  const touch = (email) => {
    const key = String(email ?? '').trim().toLowerCase();
    if (!key || key === 'system') return null;
    contrib[key] ??= { email: key, restaurantCount: 0, menuCount: 0, reviewCount: 0, likeCount: 0, ratingSum: 0 };
    return contrib[key];
  };
  restaurants.forEach((r) => { const c = touch(r.created_by); if (c) c.restaurantCount++; });
  menus.forEach((m) => { const c = touch(m.created_by); if (c) c.menuCount++; });
  reviews.forEach((rv) => {
    const c = touch(rv.user_email);
    if (c) {
      c.reviewCount++;
      c.ratingSum += Number(rv.rate) || 0;
    }
  });
  likes.forEach((l) => { const c = touch(l.user_email); if (c) c.likeCount++; });

  // Names come from users in any status (incl. DELETED) so past contributors keep their place; unknown emails get none.
  const people = Object.fromEntries((await all(`SELECT u.id, u.email, u.name, u.role, u.status, u.photo_url, ${ORG_COLUMNS} FROM users u ${ORG_JOIN}`)).map((u) => [u.email, u]));
  const users = Object.values(contrib).map((c) => ({
    email: c.email,
    ...(people[c.email] && {
      name: people[c.email].name,
      department: joinDept(people[c.email]),
      isGuest: people[c.email].role === 'GUEST',
      inactive: people[c.email].status !== 'APPROVED',
      thumbnailPhotoUrl: photoUrlOf(people[c.email]),
    }),
    restaurantCount: c.restaurantCount,
    menuCount: c.menuCount,
    reviewCount: c.reviewCount,
    likeCount: c.likeCount,
    avgRateGiven: c.reviewCount > 0 ? c.ratingSum / c.reviewCount : null,
    score: c.restaurantCount * 10 + c.reviewCount * 5 + c.menuCount * 2 + c.likeCount * 0.5,
  }));
  users.sort(
    (a, b) =>
      b.score - a.score ||
      b.restaurantCount - a.restaurantCount ||
      b.reviewCount - a.reviewCount ||
      a.email.localeCompare(b.email),
  );

  // --- Restaurant rating stats with Bayesian shrinkage toward global mean/variance ---
  const ratesByRestaurant = {};
  let globalSum = 0;
  reviews.forEach((rv) => {
    const rate = Number(rv.rate) || 0;
    (ratesByRestaurant[rv.restaurant_id] ??= []).push(rate);
    globalSum += rate;
  });
  const globalCount = reviews.length;
  const globalMean = globalCount > 0 ? globalSum / globalCount : 0;
  const globalVariance =
    globalCount > 0 ? reviews.reduce((s, rv) => s + ((Number(rv.rate) || 0) - globalMean) ** 2, 0) / globalCount : 0;

  const m = BAYESIAN_M;
  const buildStats = (list) =>
    list
      .map((r) => {
        const rates = ratesByRestaurant[r.id] || [];
        const v = rates.length;
        if (v < MIN_REVIEWS_FOR_RESTAURANT_STATS) return null;
        const mean = rates.reduce((s, x) => s + x, 0) / v;
        const variance = rates.reduce((s, x) => s + (x - mean) * (x - mean), 0) / v;
        return {
          id: r.id,
          name: r.name,
          category: r.category,
          reviewCount: v,
          avgRate: mean,
          weightedRate: (v / (v + m)) * mean + (m / (v + m)) * globalMean,
          weightedStdDev: Math.sqrt((v / (v + m)) * variance + (m / (v + m)) * globalVariance),
        };
      })
      .filter(Boolean);

  const restaurantStats = buildStats(restaurants);
  const topRated = [...restaurantStats].sort((a, b) => b.weightedRate - a.weightedRate || b.reviewCount - a.reviewCount).slice(0, 3);
  const controversial = [...restaurantStats].sort((a, b) => b.weightedStdDev - a.weightedStdDev || b.reviewCount - a.reviewCount).slice(0, 3);
  const memories = buildStats(deletedRestaurants)
    .sort((a, b) => b.weightedRate - a.weightedRate || b.reviewCount - a.reviewCount)
    .slice(0, 3);

  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const recentCounts = {};
  reviews.forEach((rv) => {
    const created = new Date(rv.created_at).getTime();
    if (!isNaN(created) && created >= cutoff) recentCounts[rv.restaurant_id] = (recentCounts[rv.restaurant_id] || 0) + 1;
  });
  const trending = restaurants
    .map((r) => (recentCounts[r.id] ? { id: r.id, name: r.name, category: r.category, recentReviewCount: recentCounts[r.id] } : null))
    .filter(Boolean)
    .sort((a, b) => b.recentReviewCount - a.recentReviewCount)
    .slice(0, 3);

  return ok({ users, globalMeanRate: globalMean, topRated, controversial, memories, trending }, null);
}
