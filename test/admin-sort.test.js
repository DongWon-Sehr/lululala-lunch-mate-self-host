// 관리자 전체 사용자 표 정렬(web/javascript.html 의 #admin-sort 블록)과 공통 정렬 토글(web/AppSortHeader.html)을 브라우저 없이 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const js = fs.readFileSync(new URL('../web/javascript.html', import.meta.url), 'utf8');
const block = js.slice(js.indexOf('// #admin-sort:'), js.indexOf('// #/admin-sort'));
const { sortAdminUsers, approvalQueue } = vm.runInNewContext(block + '; ({ sortAdminUsers, approvalQueue })');
const comp = fs.readFileSync(new URL('../web/AppSortHeader.html', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
const ctx = {};
ctx.window = ctx;
vm.runInNewContext(comp, ctx);

const U = [
  { name: '다', email: 'c@example.com', dept: '나본부', team: '팀B', role: 'MEMBER', status: 'APPROVED', expires_on: null },
  { name: '가', email: 'a@example.com', dept: '가본부', team: null, role: 'SUPER_ADMIN', status: 'APPROVED', expires_on: null },
  { name: '나', email: 'b@example.com', dept: null, team: null, role: 'GUEST', status: 'DISABLED', expires_on: '2027-01-01' },
  { name: '라', email: 'd@example.com', dept: '나본부', team: '팀A', role: 'GUEST', status: 'PENDING', expires_on: '2026-12-31' },
];
const ORDER = ['나본부', '가본부']; // org order, not 가나다
const names = (key, dir) => Array.from(sortAdminUsers(U, { key, dir }, ORDER), (u) => u.name).join('');

test('default (no dir) keeps the server order', () => {
  assert.equal(names('name', null), '다가나라');
  assert.equal(sortAdminUsers(U, { key: null, dir: null }, ORDER), U);
});

test('strings, org order, team after department, role rank, status order, dates', () => {
  assert.equal(names('name', 'asc'), '가나다라');
  assert.equal(names('name', 'desc'), '라다나가');
  assert.equal(names('email', 'asc'), '가나다라');
  assert.equal(names('dept', 'asc'), '다라가나'); // 나본부(다,라 by name) → 가본부 → empty last
  assert.equal(names('dept', 'desc'), '가다라나'); // empty still last; ties by name
  assert.equal(names('team', 'asc'), '라다가나'); // 나본부/팀A, 나본부/팀B, then no team (by name)
  assert.equal(names('role', 'asc'), '나라다가'); // GUEST(나,라) < MEMBER < SUPER_ADMIN
  assert.equal(names('role', 'desc'), '가다나라');
  assert.equal(names('status', 'asc'), '라가다나'); // PENDING, APPROVED(가,다), DISABLED
  assert.equal(names('expires_on', 'asc'), '라나가다'); // dates, then empties by name
  assert.equal(names('expires_on', 'desc'), '나라가다');
});

test('AppSortHeader: cycle desc → asc → default, icons, aria-sort, small API', () => {
  const { appNextSort: next, appSortIcon: icon, appAriaSort: aria, AppSortHeader } = ctx;
  let s = { key: null, dir: null };
  s = next(s, 'name'); assert.deepEqual({ ...s }, { key: 'name', dir: 'desc' });
  s = next(s, 'name'); assert.deepEqual({ ...s }, { key: 'name', dir: 'asc' });
  s = next(s, 'name'); assert.deepEqual({ ...s }, { key: 'name', dir: null });
  s = next(s, 'name'); assert.equal(s.dir, 'desc');
  assert.deepEqual({ ...next({ key: 'name', dir: 'asc' }, 'email') }, { key: 'email', dir: 'desc' });
  assert.equal(icon({ key: 'name', dir: 'desc' }, 'name'), 'ph ph-caret-down');
  assert.equal(icon({ key: 'name', dir: 'asc' }, 'name'), 'ph ph-caret-up');
  assert.equal(icon({ key: 'name', dir: 'asc' }, 'email'), 'ph ph-arrows-down-up text-gray-400');
  assert.equal(aria({ key: 'name', dir: 'desc' }, 'name'), 'descending');
  assert.equal(aria({ key: 'name', dir: null }, 'name'), 'none');
  assert.deepEqual(Object.keys(AppSortHeader.props).sort(), ['label', 'modelValue', 'sortKey']);
  assert.match(AppSortHeader.template, /<button type="button"/);
  assert.match(AppSortHeader.template, /<slot>/);
});

test('approval queue: PENDING only by default; with rejected, PENDING first then newest', () => {
  const users = [
    { name: 'r-old', status: 'REJECTED', created_at: '2026-01-01T00:00:00Z' },
    { name: 'p-old', status: 'PENDING', created_at: '2026-02-01T00:00:00Z' },
    { name: 'ok', status: 'APPROVED', created_at: '2026-06-01T00:00:00Z' },
    { name: 'r-new', status: 'REJECTED', created_at: '2026-05-01T00:00:00Z' },
    { name: 'p-new', status: 'PENDING', created_at: '2026-04-01T00:00:00Z' },
    { name: 'off', status: 'DISABLED', created_at: '2026-07-01T00:00:00Z' },
  ];
  const names = (inc) => Array.from(approvalQueue(users, inc), (u) => u.name).join(',');
  assert.equal(names(false), 'p-new,p-old');
  assert.equal(names(true), 'p-new,p-old,r-new,r-old');
});
