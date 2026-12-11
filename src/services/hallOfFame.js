import { photoUrlOf } from '../avatar.js';
import { ORG_COLUMNS, ORG_JOIN, isRosterHidden, joinDept } from './org.js';
import { ok } from './util.js';

// Bayesian shrinkage constant: ratings converge to the global mean under this many reviews
const BAYESIAN_M = 5;
const MIN_REVIEWS_FOR_RESTAURANT_STATS = 3;

// 둘러보기용 가림(카톡 캡처의 랜덤 이름처럼): 요청마다 새로 섞은 "형용사 동물" 별명과 동물 이모지.
const NICK_ADJ = ['배고픈', '출출한', '든든한', '맛잘알', '미식가', '단골', '국물파', '면치기', '바삭한', '매콤한', '달달한', '고소한', '쫄깃한', '새콤한', '야무진', '느긋한'];
const NICK_ANIMAL = [['판다', '🐼'], ['고양이', '🐱'], ['강아지', '🐶'], ['토끼', '🐰'], ['여우', '🦊'], ['곰', '🐻'], ['코알라', '🐨'], ['호랑이', '🐯'], ['사자', '🦁'], ['펭귄', '🐧'], ['햄스터', '🐹'], ['개구리', '🐸'], ['수달', '🦦'], ['부엉이', '🦉'], ['고래', '🐳'], ['문어', '🐙'], ['병아리', '🐥'], ['오리', '🦆'], ['양', '🐑'], ['돼지', '🐷'], ['너구리', '🦝'], ['알파카', '🦙'], ['다람쥐', '🐿️'], ['돌고래', '🐬']];
const shuffle = (a) => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
/** 이메일·이름·부서·사진·게스트/탈퇴 표시를 빼고 서로 다른 랜덤 별명을 붙인다. 순위·집계 숫자는 그대로. */
export function maskHallOfFameUsers(users) {
  const combos = shuffle(NICK_ANIMAL.flatMap((an, i) => NICK_ADJ.map((adj, j) => [j, i])));
  return users.map((u, k) => {
    const [j, i] = combos[k % combos.length];
    const lap = Math.floor(k / combos.length); // 384명 넘으면 번호를 붙여 구분
    return {
      email: `anon-${k}`,
      name: `${NICK_ADJ[j]} ${NICK_ANIMAL[i][0]}${lap ? ` ${lap + 1}` : ''}`,
      avatar: NICK_ANIMAL[i][1],
      restaurantCount: u.restaurantCount,
      menuCount: u.menuCount,
      reviewCount: u.reviewCount,
      likeCount: u.likeCount,
      avgRateGiven: u.avgRateGiven,
      score: u.score,
    };
  });
}

export async function apiGetHallOfFame({ db, user }) {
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
    score: c.restaurantCount * 10 + c.reviewCount * 5 + c.menuCount + c.likeCount * 0.5,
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

  // 둘러보기·부서 없는 사용자: 이름 없는(알 수 없는) 기여자는 빼고 가린다
  const shown = isRosterHidden(user) ? maskHallOfFameUsers(users.filter((u) => u.name)) : users;
  return ok({ users: shown, globalMeanRate: globalMean, topRated, controversial, memories, trending }, null);
}
