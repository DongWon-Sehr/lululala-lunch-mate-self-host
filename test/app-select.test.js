// web/AppSelect.html·AppMenu.html 의 키 처리·위치 계산(순수 함수)과 관리 메뉴 항목 구성을 브라우저 없이 vm 에서 확인한다. DOM 동작은 브라우저 확인 항목.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const script = (name) => fs.readFileSync(new URL(`../web/${name}`, import.meta.url), 'utf8').match(/<script>([\s\S]*?)<\/script>/)[1];
const ctx = {};
ctx.window = ctx;
vm.runInNewContext(script('AppSelect.html'), ctx);
vm.runInNewContext(script('AppMenu.html'), ctx);
const { appPopupKey: key, appPopupPlace: place, AppSelect, AppMenu } = ctx;

test('component shape: small API only', () => {
  assert.deepEqual(Object.keys(AppSelect.props).sort(), ['align', 'disabled', 'modelValue', 'options', 'placeholder', 'size']);
  assert.match(AppSelect.template, /<Teleport to="body">/);
  assert.match(AppSelect.template, /role="listbox"/);
  assert.match(AppSelect.template, /aria-haspopup="listbox"/);
});

test('keys: open, move within bounds, select, escape, tab', () => {
  for (const k of ['Enter', ' ', 'ArrowDown', 'ArrowUp']) assert.equal(key(k, false, 1, 4).open, true);
  assert.equal(key('a', false, 1, 4).open, false);
  assert.equal(key('ArrowDown', true, 1, 4).active, 2);
  assert.equal(key('ArrowDown', true, 3, 4).active, 3);
  assert.equal(key('ArrowUp', true, 0, 4).active, 0);
  assert.equal(key('End', true, 0, 4).active, 3);
  assert.equal(key('Home', true, 3, 4).active, 0);
  assert.deepEqual({ ...key('Enter', true, 2, 4) }, { open: false, active: 2, select: true, handled: true });
  assert.deepEqual({ ...key('Escape', true, 2, 4) }, { open: false, active: 2, handled: true });
  const tab = key('Tab', true, 2, 4);
  assert.equal(tab.open, false);
  assert.equal(tab.handled, undefined); // focus moves on normally
});

test('place: below by default, flips up when short below, clamps to viewport', () => {
  const rect = (top, left, w = 80, h = 40) => ({ top, left, width: w, height: h, bottom: top + h, right: left + w });
  assert.deepEqual({ ...place(rect(100, 50), 120, 160, 390, 800, 'left') }, { top: 144, left: 50, up: false });
  const up = place(rect(700, 50), 120, 160, 390, 800, 'left');
  assert.deepEqual([up.up, up.top], [true, 536]);
  assert.equal(place(rect(100, 300), 120, 160, 390, 800, 'center').left, 262); // 340-60=280 → clamp 390-8-120
  assert.equal(place(rect(100, 0, 40), 120, 160, 390, 800, 'center').left, 8);
  assert.equal(place(rect(100, 150), 120, 160, 390, 800, 'center').left, 130);
});

test('place: right align opens leftward from the button right edge, clamped', () => {
  const r = { top: 100, left: 340, width: 40, height: 40, bottom: 140, right: 380 };
  assert.equal(place(r, 128, 160, 390, 800, 'right').left, 252);
  assert.equal(place({ ...r, left: 20, right: 60 }, 128, 160, 390, 800, 'right').left, 8);
});

test('AppMenu shape: menu roles, kebab icon, small API', () => {
  assert.deepEqual(Object.keys(AppMenu.props).sort(), ['items', 'label']);
  for (const re of [/role="menu"/, /role="menuitem"/, /aria-haspopup="menu"/, /ph-dots-three-vertical/, /<Teleport to="body">/]) assert.match(AppMenu.template, re);
});

test('admin row actions follow status and permission flags', () => {
  const js = fs.readFileSync(new URL('../web/javascript.html', import.meta.url), 'utf8');
  const start = js.indexOf('const adminUserActions = ');
  const actions = vm.runInNewContext(js.slice(start, js.indexOf('\n      };', start) + 9) + '; adminUserActions');
  const keys = (u) => Array.from(actions(u), (a) => a.key + (a.key === 'approve' ? ':' + a.label : ''));
  assert.deepEqual(keys({ editable: true, manageable: true, status: 'APPROVED' }), ['edit', 'disable', 'delete']);
  assert.deepEqual(keys({ editable: true, manageable: true, status: 'PENDING' }), ['edit', 'approve:승인', 'delete']);
  assert.deepEqual(keys({ editable: true, manageable: true, status: 'DISABLED' }), ['edit', 'approve:다시 승인', 'delete']);
  assert.deepEqual(keys({ editable: true, manageable: false, status: 'APPROVED' }), ['edit']); // self
  assert.deepEqual(keys({ editable: false, manageable: false, status: 'APPROVED' }), []); // higher role / env: no kebab
  assert.equal(actions({ editable: true, manageable: true, status: 'APPROVED' }).at(-1).danger, true);
});

test('AppCombobox: filter, "새로 추가" decision, Enter outcome, shape', () => {
  vm.runInNewContext(script('AppCombobox.html'), ctx);
  const { appComboItems: items, appComboRows: rows, appComboEnter: enter, AppCombobox } = ctx;
  const opts = items(['콘텐츠운영본부', '경영지원본부', 'Dev Team']);
  const labels = (r) => Array.from(r, (o) => (o.create ? '+' : '') + o.label);
  assert.deepEqual(labels(rows(opts, '', true)), ['콘텐츠운영본부', '경영지원본부', 'Dev Team']);
  assert.deepEqual(labels(rows(opts, '운영', true)), ['콘텐츠운영본부', '+운영']);
  assert.deepEqual(labels(rows(opts, 'devteam', true)), ['Dev Team']); // case/space-insensitive exact → no create
  assert.deepEqual(labels(rows(opts, ' 새부서 ', true)), ['+새부서']);
  assert.deepEqual(labels(rows(opts, '새부서', false)), []);
  // object options match label, sub and value
  const people = items([{ value: 'a@x.com', label: '가', sub: '본부 · a@x.com' }]);
  assert.deepEqual(labels(rows(people, 'a@x', false)), ['가']);
  assert.deepEqual(labels(rows(people, '본부', false)), ['가']);
  // Enter: empty clears, open list commits the active row, closed list opens
  const r = rows(opts, '경영', true);
  assert.deepEqual({ ...enter('', true, r, 0) }, { commit: '' });
  assert.deepEqual({ ...enter('경영', true, r, 0) }, { commit: '경영지원본부' });
  assert.deepEqual({ ...enter('경영', false, r, 0) }, { open: true });
  assert.deepEqual(Object.keys(AppCombobox.props).sort(), ['allowCreate', 'disabled', 'maxlength', 'modelValue', 'options', 'placeholder']);
  for (const re of [/role="combobox"/, /aria-autocomplete="list"/, /role="listbox"/, /role="option"/, /aria-activedescendant/, /ph-plus/, /<Teleport to="body">/]) assert.match(AppCombobox.template, re);
});
