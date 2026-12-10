// 식당 리스트의 순번·범위 표시(web/javascript.html 의 #list-range 블록)를 브라우저 없이 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const js = fs.readFileSync(new URL('../web/javascript.html', import.meta.url), 'utf8');
const block = js.slice(js.indexOf('// #list-range:'), js.indexOf('// #/list-range'));
const { listRowNumber, listRangeLabel } = vm.runInNewContext(block + '; ({ listRowNumber, listRangeLabel })');

test('row numbers continue across pages', () => {
  assert.equal(listRowNumber(1, 30, 0), 1);
  assert.equal(listRowNumber(2, 30, 0), 31);
  assert.equal(listRowNumber(3, 10, 9), 30);
});

test('range label: first, middle, last partial page, zero, thousands', () => {
  assert.equal(listRangeLabel(1, 30, 88), '1–30 / 88개');
  assert.equal(listRangeLabel(2, 30, 88), '31–60 / 88개');
  assert.equal(listRangeLabel(3, 30, 88), '61–88 / 88개');
  assert.equal(listRangeLabel(1, 30, 0), '0개');
  assert.equal(listRangeLabel(1, 30, 1124), '1–30 / 1,124개');
  assert.equal(listRangeLabel(38, 30, 1124), '1,111–1,124 / 1,124개');
});
