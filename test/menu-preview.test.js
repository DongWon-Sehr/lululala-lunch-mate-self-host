// 식당 모달 메뉴 보기의 접기(web/javascript.html 의 #menu-preview 블록)를 브라우저 없이 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const js = fs.readFileSync(new URL('../web/javascript.html', import.meta.url), 'utf8');
const block = js.slice(js.indexOf('// #menu-preview:'), js.indexOf('// #/menu-preview'));
const menuPreview = vm.runInNewContext(block + '; menuPreview');
const menus = (n) => Array.from({ length: n }, (_, i) => i + 1);

test('collapsed: first 3 shown, rest counted for 더보기 (0, 3, 4, 15 menus)', () => {
  for (const [n, shown, hidden] of [[0, 0, 0], [3, 3, 0], [4, 3, 1], [15, 3, 12]]) {
    const v = menuPreview(menus(n), false);
    assert.deepEqual([v.shown.length, v.hidden], [shown, hidden], `${n} menus`);
  }
  assert.deepEqual([...menuPreview(menus(15), false).shown], [1, 2, 3]);
});

test('expanded: every menu shown, hidden count kept for the button', () => {
  for (const n of [0, 3, 4, 15]) assert.equal(menuPreview(menus(n), true).shown.length, n);
  assert.equal(menuPreview(menus(15), true).hidden, 12);
});
