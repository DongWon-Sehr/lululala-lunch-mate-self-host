// 오늘 뭐먹지? 원판(web/javascript.html 의 #wheel 블록)을 브라우저 없이 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const js = fs.readFileSync(new URL('../web/javascript.html', import.meta.url), 'utf8');
const block = js.slice(js.indexOf('// #wheel:'), js.indexOf('// #/wheel'));
const { wheelIndexAt, wheelColorIndex, wheelFontSize, wheelRockBack, wheelPinStep } = vm.runInNewContext(
  block + '; ({ wheelIndexAt, wheelColorIndex, wheelFontSize, wheelRockBack, wheelPinStep })'
);

test('wheelIndexAt: the slice whose middle is under the top pointer wins, for any number of extra turns', () => {
  for (const n of [1, 2, 3, 8, 20, 100]) {
    const step = (2 * Math.PI) / n;
    for (let k = 0; k < n; k++) {
      const rot = 1.5 * Math.PI - (k + 0.5) * step; // rotate slice k's middle to the pointer
      for (const turns of [-3, 0, 1, 6, 40]) assert.equal(wheelIndexAt(rot + turns * 2 * Math.PI, n), k, `n=${n} k=${k} turns=${turns}`);
    }
  }
  assert.equal(wheelIndexAt(0, 4), 3); // unrotated: the pointer (270°) sits at the start of slice 3
});

test('wheelColorIndex: neighbours (including last–first) never share a colour', () => {
  for (let n = 2; n <= 40; n++) {
    for (let i = 0; i < n; i++) assert.notEqual(wheelColorIndex(i, n), wheelColorIndex((i + 1) % n, n), `n=${n} i=${i}`);
  }
});

test('wheelFontSize: shrinks with more slices, then drops labels when too thin', () => {
  assert.equal(wheelFontSize(3), 15);
  assert.equal(wheelFontSize(20), 15);
  assert.ok(wheelFontSize(40) < 15 && wheelFontSize(40) >= 9);
  assert.equal(wheelFontSize(200), 0);
});

test('wheelRockBack: rocking off the peg never changes the slice under the pointer', () => {
  for (const n of [2, 3, 8, 20, 60]) {
    for (let i = 0; i < 2000; i++) {
      const rot = Math.random() * 40;
      const back = wheelRockBack(rot, n);
      assert.ok(back <= rot && rot - back < 0.121);
      assert.equal(wheelIndexAt(back, n), wheelIndexAt(rot, n), `n=${n} rot=${rot}`);
    }
  }
});

// Spin like the app's spinWheel (easeOutCubic 5.2s, then 0.38s rock off the peg) and record the pin angle per frame.
const simulate = (n, fps, total = 5.5 * 2 * Math.PI) => {
  const T = 5.2, R = 0.38, back = wheelRockBack(total, n), out = [];
  let pin = { deg: 0, vel: 0 }, prev = 0;
  for (let f = 1; f / fps < T + 1.5; f++) {
    const t = f / fps;
    const r = t < T ? total * (1 - Math.pow(1 - t / T, 3)) : total + (back - total) * (0.5 - Math.cos(Math.PI * Math.min(1, (t - T) / R)) / 2);
    pin = wheelPinStep(pin, prev, r, 1 / fps, n);
    prev = r;
    out.push([t, pin.deg]);
  }
  return out;
};
const stats = (out, a, b) => {
  const s = out.filter(([t]) => t >= a && t < b).map((x) => x[1]);
  const mean = s.reduce((p, c) => p + c, 0) / s.length;
  return { mean, sd: Math.sqrt(s.reduce((p, c) => p + (c - mean) ** 2, 0) / s.length), min: Math.min(...s), max: Math.max(...s) };
};

test('wheelPinStep: fast = held back with small chatter, slow = big swings, then settles; frame-rate independent', () => {
  const run = simulate(20, 60);
  const fast = stats(run, 0.3, 1.5);
  assert.ok(fast.mean > 15 && fast.sd < 8, JSON.stringify(fast));
  const slow = stats(run, 3, 4.5);
  assert.ok(slow.max > 18 && slow.min < -5, JSON.stringify(slow)); // pushed far, swings past centre
  for (let i = 0; i < 30; i++) assert.ok(Math.abs(simulate(20, 60, 30 + Math.random() * 7).at(-1)[1]) < 0.5); // settles wherever it stops
  const hi = simulate(20, 144);
  for (const [a, b] of [[0.3, 1.5], [3, 4.5]]) assert.ok(Math.abs(stats(hi, a, b).mean - stats(run, a, b).mean) < 3);
  for (const [, d] of [...run, ...hi]) assert.ok(d <= 30 && d >= -12);
});

test('wheelTagMatches: tags containing the term (# and spaces ignored), counted with same-name category, most first, max 5', () => {
  const { wheelTagMatches } = vm.runInNewContext(block + '; ({ wheelTagMatches })');
  const rs = [
    { category: '양식', tags: ['배달', '버거'] },
    { category: '양식', tags: ['버거', '패스트푸드'] },
    { category: '한식', tags: ['밖밥'] },
    { category: '버거', tags: [] },
    { category: '일식' },
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(wheelTagMatches(rs, '# 버 거'))), [{ tag: '버거', count: 3 }]);
  assert.deepEqual(JSON.parse(JSON.stringify(wheelTagMatches(rs, '밥'))), [{ tag: '밖밥', count: 1 }]);
  assert.equal(wheelTagMatches(rs, ' # ').length, 0);
  assert.equal(wheelTagMatches(rs, '없음').length, 0);
  const many = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'].map((t) => ({ tags: [t] }));
  assert.equal(wheelTagMatches(many, 'a').length, 5);
});
