// web/department-order.html 의 부서 정렬(순서는 apiGetAllUsers 의 deptOrder = departments.sort_order)을 브라우저 없이 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const raw = fs.readFileSync(new URL('../web/department-order.html', import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
const ctx = {};
ctx.window = ctx;
vm.runInNewContext(raw, ctx);
const sorted = (order, list) => Array.from([...list].sort(ctx.makeDepartmentCompare(order)));

const DEPTS = ['다본부/나팀', 'Not Assigned', '나본부/B', '가본부', 'Guest', '나본부', '다본부', '나본부/A', '라본부/팀'];

test('ordered departments first, direct before teams, unordered after, non-org last', () => {
  assert.deepEqual(sorted(['나 본부', '다본부'], DEPTS),
    ['나본부', '나본부/A', '나본부/B', '다본부', '다본부/나팀', '가본부', '라본부/팀', 'Guest', 'Not Assigned']);
});

test('no order: 가나다순 with non-org values last', () => {
  assert.deepEqual(sorted([], DEPTS),
    ['가본부', '나본부', '나본부/A', '나본부/B', '다본부', '다본부/나팀', '라본부/팀', 'Guest', 'Not Assigned']);
});

test('order comes from the users list (deptOrder), one entry per department', () => {
  const users = [
    { department: '다본부/x', deptOrder: 1 }, { department: '가본부', deptOrder: 2 }, { department: '다본부', deptOrder: 1 },
    { department: 'Not Assigned', deptOrder: null },
  ];
  assert.deepEqual(Array.from(ctx.departmentOrderOf(users)), ['다본부', '가본부']);
});

test('teams inside a department follow teamOrder (teams.sort_order); teams without one fall back to 가나다순 after', () => {
  const users = [{ department: '나본부/B', teamOrder: 1 }, { department: '나본부/A', teamOrder: 2 }, { department: '나본부', teamOrder: null }];
  const teamOrder = ctx.teamOrderOf(users);
  assert.deepEqual(Array.from([...['나본부/A', '나본부/C', '나본부', '나본부/B']].sort(ctx.makeDepartmentCompare(['나본부'], teamOrder))),
    ['나본부', '나본부/B', '나본부/A', '나본부/C']);
});
