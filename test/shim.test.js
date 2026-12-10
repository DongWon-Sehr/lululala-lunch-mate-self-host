// web/gas-shim.html 과 formatReviewComment 를 브라우저 없이 vm 에서 확인한다.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const webDir = new URL('../web/', import.meta.url);
const read = (name) => fs.readFileSync(new URL(name, webDir), 'utf8');

const loadShim = (respond) => {
  const calls = [];
  const ctx = {
    location: { href: '/' },
    fetch: async (url, init) => {
      calls.push({ url, init, body: JSON.parse(init.body) });
      const { status = 200, json = { success: true, data: null } } = respond(url) || {};
      return { status, ok: status >= 200 && status < 300, json: async () => json };
    },
  };
  ctx.window = ctx;
  const src = read('gas-shim.html').match(/<script>([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(src, ctx);
  return { ctx, calls };
};

const settle = (start) =>
  new Promise((resolve) => start((v) => resolve({ ok: v }), (e) => resolve({ fail: e })));

test('handler chain sends name and positional args', async () => {
  const { ctx, calls } = loadShim(() => ({ json: { success: true, data: 7 } }));
  const r = await settle((ok, fail) =>
    ctx.google.script.run.withSuccessHandler(ok).withFailureHandler(fail).apiAdminSetUserStatus('u1', 'APPROVED'),
  );
  assert.deepEqual(r.ok, { success: true, data: 7 });
  assert.equal(calls[0].url, '/api/rpc/apiAdminSetUserStatus');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(calls[0].body, { args: ['u1', 'APPROVED'] });
});

test('dynamic call [apiFunc](payload) and handler order', async () => {
  const { ctx, calls } = loadShim(() => ({}));
  const apiFunc = 'apiAddRestaurant';
  await settle((ok, fail) => ctx.google.script.run.withFailureHandler(fail).withSuccessHandler(ok)[apiFunc]({ name: 'A' }));
  assert.equal(calls[0].url, '/api/rpc/apiAddRestaurant');
  assert.deepEqual(calls[0].body, { args: [{ name: 'A' }] });
});

test('no-arg call sends empty args; runner without handlers does not throw', async () => {
  const { ctx, calls } = loadShim(() => ({}));
  ctx.google.script.run.withFailureHandler(() => {}).apiDismissTutorial('x');
  await settle((ok) => ctx.google.script.run.withSuccessHandler(ok).apiGetCurrentUser());
  assert.deepEqual(calls[1].body, { args: [] });
});

test('401 redirects to /login and calls failure handler', async () => {
  const { ctx } = loadShim(() => ({ status: 401, json: { success: false } }));
  const r = await settle((ok, fail) => ctx.google.script.run.withSuccessHandler(ok).withFailureHandler(fail).apiGetRestaurants());
  assert.equal(ctx.location.href, '/login');
  assert.match(r.fail.message, /HTTP 401/);
});

test('non-2xx and network errors call failure handler', async () => {
  const { ctx } = loadShim(() => ({ status: 403 }));
  const r = await settle((ok, fail) => ctx.google.script.run.withSuccessHandler(ok).withFailureHandler(fail).apiSaveAdminEmails([]));
  assert.match(r.fail.message, /HTTP 403/);
  assert.equal(ctx.location.href, '/');

  const { ctx: ctx2 } = loadShim(() => { throw new Error('offline'); });
  const r2 = await settle((ok, fail) => ctx2.google.script.run.withSuccessHandler(ok).withFailureHandler(fail).apiGetAllMenus());
  assert.equal(r2.fail.message, 'offline');
});

const formatReviewComment = (() => {
  const js = read('javascript.html');
  const start = js.indexOf('const formatReviewComment = ');
  const end = js.indexOf('return formatted.replace(/\\n/g, "<br>");', start);
  assert.ok(start > 0 && end > start, 'formatReviewComment not found');
  return vm.runInNewContext(js.slice(start, js.indexOf('};', end) + 2) + '; formatReviewComment');
})();

test('formatReviewComment escapes HTML (stored XSS)', () => {
  const out = formatReviewComment('<img src=x onerror="alert(1)"> \'q\' & ok');
  assert.ok(!out.includes('<img'));
  assert.equal(out, '&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &#39;q&#39; &amp; ok');
  assert.ok(!formatReviewComment('<script>x</script>').includes('<script'));
});

test('formatReviewComment still links URLs, including & in query', () => {
  const out = formatReviewComment('맛집 https://example.com/a?x=1&y=2\n둘째 줄');
  assert.equal(
    out,
    '맛집 <a href="https://example.com/a?x=1&amp;y=2" target="_blank" class="text-blue-500 hover:text-blue-700 hover:underline">https://example.com/a?x=1&amp;y=2</a><br>둘째 줄',
  );
  // a quote right after a URL must not break out of the href attribute
  const q = formatReviewComment('https://example.com/"onmouseover="alert(1)');
  assert.ok(!/href="[^"]*"onmouseover/.test(q));
  assert.equal(formatReviewComment(''), '');
});

test('formatReviewComment keeps &quot; out of a quoted URL', () => {
  assert.equal(
    formatReviewComment('"https://example.com/a?x=1&y=2" 추천'),
    '&quot;<a href="https://example.com/a?x=1&amp;y=2" target="_blank" class="text-blue-500 hover:text-blue-700 hover:underline">https://example.com/a?x=1&amp;y=2</a>&quot; 추천',
  );
  assert.equal(
    formatReviewComment("'https://example.com/b'"),
    '&#39;<a href="https://example.com/b" target="_blank" class="text-blue-500 hover:text-blue-700 hover:underline">https://example.com/b</a>&#39;',
  );
});
