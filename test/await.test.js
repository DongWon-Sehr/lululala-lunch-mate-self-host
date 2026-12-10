// design-v3 4.3: after the move to async D1, a missing `await` turns a row into a Promise, which is always truthy —
// `if (!target)` would silently pass and permission checks would break. This scans src/ for calls to anything that returns a
// Promise and requires `await` (or `return` / an arrow body, which hand the Promise to an awaiting caller) in the same statement.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const SRC = new URL('../src/', import.meta.url);
const files = readdirSync(SRC, { recursive: true })
  .filter((f) => f.endsWith('.js') && !f.startsWith('generated'))
  .map((f) => ({ name: f, text: readFileSync(new URL(f, SRC), 'utf8') }));

// Promise-returning helpers that are not declared `async` (arrow functions returning a D1 call).
const PROMISE_HELPERS = ['getUser', 'currentUser', 'disableExpiredGuests', 'purgeExpiredSessions'];
const asyncNames = (text) => [...text.matchAll(/async function (\w+)|(?:const|let) (\w+) = async\b/g)].map((m) => m[1] || m[2]);

/** Returns the offending `file: line` list for calls to `names` (or D1 .first/.all/.run/.batch) without await/return. */
export function findMissingAwait(sources, names) {
  const call = new RegExp(`(?<![\\w.])(?:${names.join('|')})\\(|\\.(?:first|all|run|batch)\\(`, 'g');
  const bad = [];
  for (const { name, text } of sources) {
    // Blank out comments and string/template contents (same length, newlines kept) so SQL and prose cannot fake statement bounds.
    const code = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/g, (c) => c.replace(/[^\n]/g, ' '));
    for (const m of code.matchAll(call)) {
      const before = code.slice(0, m.index);
      if (/function \w*\s*$/.test(before)) continue; // the definition itself
      if (/\.(?:all|run)\($/.test(m[0]) && /\b(?:raw|s|stmt)$/.test(before)) continue; // node:sqlite inside the test shim
      const statement = before.slice(Math.max(before.lastIndexOf(';'), before.lastIndexOf('{'), before.lastIndexOf('}')) + 1);
      if (!/\b(?:await|return)\b|=>/.test(statement)) bad.push(`${name}:${before.split('\n').length}: ${statement.trim().slice(-60)}${m[0]}`);
    }
  }
  return bad;
}

test('every Promise-returning call in src/ is awaited (static check)', () => {
  const names = [...new Set([...files.flatMap((f) => asyncNames(f.text)), ...PROMISE_HELPERS])];
  assert.ok(names.includes('loadUserBySessionToken') && names.includes('resolveOrg') && names.includes('apiAdminSetUserStatus'), 'async names found');
  assert.deepEqual(findMissingAwait(files, names), []);
});

test('the static check catches the bugs it is for', () => {
  const names = ['getUser', 'resolveOrg', 'currentUser'];
  const src = (text) => [{ name: 'x.js', text }];
  assert.equal(findMissingAwait(src('const target = getUser(db, id);\nif (!target) return fail();'), names).length, 1);
  assert.equal(findMissingAwait(src('if (!currentUser(app, request)) return x;'), names).length, 1);
  assert.equal(findMissingAwait(src("const row = db.prepare('SELECT 1').bind(1).first();"), names).length, 1);
  assert.equal(findMissingAwait(src("db.prepare('UPDATE x SET y = 1').run();"), names).length, 1);
  assert.equal(findMissingAwait(src('const plan = resolveOrg(db, input);'), names).length, 1);
  assert.deepEqual(findMissingAwait(src('const target = await getUser(db, id);\nreturn resolveOrg(db, x);\nawait db\n  .prepare(s)\n  .run();'), names), []);
});
