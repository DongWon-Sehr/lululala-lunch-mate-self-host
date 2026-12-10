// web/department-order.html 의 부서 정렬과 DEPARTMENT_ORDER 주입(server.js) 을 브라우저 없이 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { assembleIndex, scriptJson } from '../server.js';
import { loadEnv } from '../src/env.js';

const webDir = new URL('../web/', import.meta.url);
const raw = fs.readFileSync(new URL('department-order.html', webDir), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
const load = (order) => {
  const ctx = {};
  ctx.window = ctx;
  vm.runInNewContext(raw.replace(/<\?!=\s*DEPARTMENT_ORDER\s*\?>/, scriptJson(order)), ctx);
  return ctx;
};
const sorted = (order, list) => [...list].sort(load(order).compareDepartments);

const DEPTS = ['다본부/나팀', 'Not Assigned', '나본부/B', '가본부', 'Guest', '나본부', '다본부', '나본부/A', '라본부/팀'];

test('configured HQ order, direct first then teams, unknown HQs after, non-org last', () => {
  assert.deepEqual(sorted(['나 본부', '다본부'], DEPTS),
    ['나본부', '나본부/A', '나본부/B', '다본부', '다본부/나팀', '가본부', '라본부/팀', 'Guest', 'Not Assigned']);
});

test('empty setting: 가나다순 with non-org values last', () => {
  assert.deepEqual(sorted([], DEPTS),
    ['가본부', '나본부', '나본부/A', '나본부/B', '다본부', '다본부/나팀', '라본부/팀', 'Guest', 'Not Assigned']);
});

test('whitespace ignored on both sides', () => {
  assert.deepEqual(sorted(['나본부', '가본부'], ['가 본부', '나본부']), ['나본부', '가 본부']);
});

test('DEPARTMENT_ORDER env parsed and injected safely into the page', () => {
  assert.deepEqual(loadEnv({ DEPARTMENT_ORDER: ' 임원, 경영 지원본부 ,,' }).departmentOrder, ['임원', '경영지원본부']);
  assert.deepEqual(loadEnv({}).departmentOrder, []);
  const evil = ['</script><script>alert(1)</script>', '"\'', '<!--', 'a\u2028b'];
  const html = assembleIndex(fileURLToPath(webDir), evil);
  const line = html.match(/window\.DEPARTMENT_ORDER = (.*);/)[1];
  assert.ok(!/[<>\u2028]/.test(line));
  assert.deepEqual(JSON.parse(line), evil);
  assert.equal(html.split('</script>').length, html.split('<script').length); // no extra closing tag
  assert.match(assembleIndex(fileURLToPath(webDir)), /window\.DEPARTMENT_ORDER = \[\];/);
});
