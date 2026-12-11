import * as admin from './admin.js';
import * as hallOfFame from './hallOfFame.js';
import * as like from './like.js';
import * as menu from './menu.js';
import * as org from './org.js';
import * as restaurant from './restaurant.js';
import * as review from './review.js';
import * as traffic from './traffic.js';
import * as tutorial from './tutorial.js';
import * as user from './user.js';

const pick = (mod) => Object.fromEntries(Object.entries(mod).filter(([k]) => k.startsWith('api')));

/** RPC name → handler(ctx, ...args). */
export const handlers = {
  ...pick(user),
  ...pick(admin),
  ...pick(org),
  ...pick(restaurant),
  ...pick(menu),
  ...pick(review),
  ...pick(like),
  ...pick(tutorial),
  ...pick(hallOfFame),
  ...pick(traffic),
};

/** 둘러보기(VIEWER)가 부를 수 있는 RPC: 식당 리스트·오늘 뭐먹지?·명예의 전당(사람은 가림) 읽기만. 나머지는 모두 거부. */
export const viewerAllowed = new Set(['apiGetCurrentUser', 'apiGetRestaurants', 'apiGetAllMenus', 'apiGetAllReviews', 'apiGetHallOfFame']);

/** Handlers that require role ADMIN or higher (policy 2). */
export const adminOnly = new Set([
  'apiSaveExcludedEmails',
  'apiAdminListUsers',
  'apiAdminListOrg',
  'apiAdminSaveDepartment',
  'apiAdminSaveTeam',
  'apiAdminReorderDepartments',
  'apiAdminReorderTeams',
  'apiAdminDeleteDepartment',
  'apiAdminDeleteTeam',
  'apiAdminSetUserStatus',
  'apiAdminSetUserRole',
  'apiAdminDeleteUser',
  'apiAdminUpdateUser',
  'apiAdminPreapproveUser',
  'apiAdminGetTrafficStats',
]);
