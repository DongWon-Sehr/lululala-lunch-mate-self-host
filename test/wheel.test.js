// 오늘 뭐먹지? 원판(web/javascript.html 의 #wheel 블록)을 브라우저 없이 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const js = fs.readFileSync(new URL('../web/javascript.html', import.meta.url), 'utf8');
const block = js.slice(js.indexOf('// #wheel:'), js.indexOf('// #/wheel'));
const { wheelIndexAt, wheelColorIndex, wheelFontSize, wheelRockBack, wheelPinStep, wheelPegHit, WHEEL_PEG_RING, wheelPegRadius } = vm.runInNewContext(
  block + '; ({ wheelIndexAt, wheelColorIndex, wheelFontSize, wheelRockBack, wheelPinStep, wheelPegHit, WHEEL_PEG_RING, wheelPegRadius })'
);
// 화면 폭 W(px) 원판의 핀·못 위치: 레이아웃(ViewWheel.html)대로 핀 축은 원판 상자 위 14px, 원판은 위 36px 부터 W-16 크기
const geomFor = (W, n) => { const s = (W - 16) / 400; return { dy: 22 + 200 * s, R: WHEEL_PEG_RING * s, r: wheelPegRadius(n) * s + 0.6 }; };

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

test('wheelPegHit: contact starts only when the drawn peg actually meets the pin (a few px), not far away', () => {
  for (const W of [400, 330]) {
    const G = geomFor(W, 8);
    const touchPx = [...Array(400).keys()].map((i) => i * 0.1).find((px) => wheelPegHit(0, px / G.R, G).pen > 0 && wheelPegHit(0, (px + 0.1) / G.R, G).pen <= 0);
    assert.ok(touchPx > 2 && touchPx < 7, `W=${W} touch at ${touchPx}px`); // 전에는 약 21px 앞에서 밀기 시작
    assert.ok(wheelPegHit(0, 0, G).pen > 0); // 바로 밑이면 닿는다
    assert.ok(wheelPegHit(30, 0, G).pen <= 0); // 30도 젖히면 끝이 못 위로 넘어간다
  }
});

test('wheelRockBack: a pin held by a peg rocks the wheel until it can rest; a free pin does not move it', () => {
  const G = geomFor(400, 8), n = 8, step = (2 * Math.PI) / n;
  const at = (gPx) => 1.5 * Math.PI - (gPx / G.R) - 3 * step; // 포인터 왼쪽 gPx 에 못이 있는 회전
  assert.equal(wheelRockBack(at(40), n, G, 0), at(40)); // 못이 멀다
  assert.equal(wheelRockBack(at(40), n, null, 12), at(40)); // 기하 없음
  const back = wheelRockBack(at(-6), n, G, 18); // 못이 포인터를 6px 넘었는데 핀이 아직 걸려 있다 → 뒤로
  assert.ok(back < at(-6));
  assert.notEqual(wheelIndexAt(back, n), wheelIndexAt(at(-6), n)); // 앞 칸으로 돌아간다
  const g = 1.5 * Math.PI - back - Math.floor((1.5 * Math.PI - back) / step) * step;
  assert.ok(g > 0 && wheelPegHit(0, g, G).pen <= 0); // 쉬는 핀 왼쪽, 닿지 않음
});

// Spin like the app's spinWheel (easeOutCubic 5.2s, then rock decided from the pin at the stop) and record the pin angle per frame.
const simulate = (n, fps, total = 5.5 * 2 * Math.PI, G = geomFor(400, n)) => {
  const T = 5.2, R = 0.38, out = [];
  let pin = { deg: 0, vel: 0 }, prev = 0, back = null, rockS = 0;
  for (let f = 1; f / fps < T + 1.5; f++) {
    const t = f / fps;
    let r;
    if (t < T) r = total * (1 - Math.pow(1 - t / T, 3));
    else {
      if (back === null) { back = wheelRockBack(total, n, G, pin.deg); rockS = back === total ? 0 : R; }
      r = total + (back - total) * (0.5 - Math.cos(Math.PI * (rockS ? Math.min(1, (t - T) / rockS) : 1)) / 2);
    }
    pin = wheelPinStep(pin, prev, r, 1 / fps, n, G);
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

test('wheelPinStep: fast = held back with small chatter, slow = big swings, then settles; frame-rate and screen independent', () => {
  for (const W of [400, 330]) {
    const run = simulate(20, 60, undefined, geomFor(W, 20));
    const fast = stats(run, 0.3, 1.5);
    assert.ok(fast.mean > 15 && fast.sd < 8, JSON.stringify(fast));
    const slow = stats(run, 3, 4.5);
    assert.ok(slow.max > 18 && slow.min < -5, JSON.stringify(slow)); // pushed far, swings past centre
    const hi = simulate(20, 144, undefined, geomFor(W, 20));
    for (const [a, b] of [[0.3, 1.5], [3, 4.5]]) assert.ok(Math.abs(stats(hi, a, b).mean - stats(run, a, b).mean) < 3);
    for (const [, d] of [...run, ...hi]) assert.ok(d <= 30 && d >= -12);
  }
  for (let i = 0; i < 60; i++) {
    const n = [2, 3, 8, 20, 40][i % 5];
    assert.ok(Math.abs(simulate(n, 60, 30 + Math.random() * 7).at(-1)[1]) < 1, `n=${n}`); // settles wherever it stops
  }
});

test('wheelPinStep: no geometry = no contact (pin just springs back)', () => {
  let pin = { deg: 20, vel: 0 };
  for (let i = 0; i < 120; i++) pin = wheelPinStep(pin, i * 0.1, (i + 1) * 0.1, 1 / 60, 8, null);
  assert.ok(Math.abs(pin.deg) < 0.5);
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
