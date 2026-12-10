import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inlineParams, loadSnapshot, parseArgs, parseBool, parseCsv, parseKstDate, parsePrice, planSeed, seed, SNAPSHOT_TABLES, splitDepartment, sqlLiteral, toDepartment, unescapeText } from '../scripts/seed.js';
import { makeDb } from './helpers.js';

test('parseKstDate: KST → UTC, 오전/오후 12시', () => {
  assert.equal(parseKstDate('2026. 7. 29 오후 5:12:40'), '2026-07-29T08:12:40.000Z');
  assert.equal(parseKstDate('2026. 1. 2 오후 12:00:00'), '2026-01-02T03:00:00.000Z');
  assert.equal(parseKstDate('2026. 1. 2 오전 12:30:00'), '2026-01-01T15:30:00.000Z');
  assert.throws(() => parseKstDate('2026-01-02'));
});

test('parsePrice, parseBool, unescapeText', () => {
  assert.equal(parsePrice('₩11,000.00'), 11000);
  assert.equal(parsePrice('₩0.00'), 0);
  assert.equal(parseBool('TRUE'), 1);
  assert.equal(parseBool('FALSE'), 0);
  assert.equal(unescapeText('a\\nb\\tc'), 'a\nb\tc');
});

test('parseCsv: quoted commas, escaped quotes, newlines, BOM', () => {
  const rows = parseCsv('﻿id,comment,price\r\n1,"a, ""b""\nc","₩1,000.00"\n2,plain,₩0.00\n');
  assert.deepEqual(rows, [
    { id: '1', comment: 'a, "b"\nc', price: '₩1,000.00' },
    { id: '2', comment: 'plain', price: '₩0.00' },
  ]);
});

test('toDepartment', () => {
  assert.deepEqual(toDepartment('콘텐츠 운영본부', 'FAST팀'), { department: '콘텐츠운영본부', team: 'FAST' });
  assert.deepEqual(toDepartment('임원', ''), { department: '임원', team: '' });
  assert.deepEqual(toDepartment('', ''), { department: null, team: '' });
  assert.deepEqual(toDepartment('', '디자인팀'), { department: '디자인', team: '' });
  assert.deepEqual(splitDepartment('가본부/나팀', 'Guest'), { department: '가본부', team: '나팀' });
  assert.deepEqual(splitDepartment('가본부', 'Guest'), { department: '가본부', team: '' });
  assert.deepEqual(splitDepartment('', 'Guest'), { department: 'Guest', team: '' });
});

function seedDir() {
  const dir = mkdtempSync(join(tmpdir(), 'llm-seed-'));
  const w = (name, body) => writeFileSync(join(dir, name), body);
  const d = '2026. 7. 29 오후 5:12:40';
  w('slack-x-members.csv', `username,email,부서,팀,status,slack_id,fullname\n가나,A@Example.com,개발 본부,웹팀,MEMBER,U1,가나\n다라,b@example.com,개발 본부,,ADMIN,U2,다라\n`);
  w('X - guest.csv', `id,name,email,department,created_at\ng1,게스트,g@example.com,개발본부/웹,${d}\n`);
  w('X - admin.csv', `id,email,created_at\nx,b@example.com,${d}\n`);
  w('X - restaurant.csv', `id,name,category,tag,signature_menu,rate,like_count,review_count,location,price,enabled,created_by,created_at,updated_at\nr1,식당,한식,"a,b",국밥,4,1,1,어딘가,"₩9,000.00",TRUE,SYSTEM,${d},${d}\n`);
  w('X - menu.csv', `id,restaurant_id,name,price,is_signature,enabled,created_by,created_at,updated_at\nm1,r1,국밥,"₩9,000.00",TRUE,TRUE,a@example.com,${d},${d}\nm2,nope,고아,₩0.00,FALSE,TRUE,SYSTEM,${d},${d}\n`);
  w('X - review.csv', `id,restaurant_id,rate,comment,user_name,user_email,enabled,created_at,updated_at\nv1,r1,4,"줄\\n바꿈",닉,A@example.com,TRUE,${d},${d}\n`);
  w('X - like.csv', `id,restaurant_id,user_email,enabled,created_at,updated_at\nl1,r1,a@example.com,TRUE,${d},${d}\nl2,gone,a@example.com,TRUE,${d},${d}\n`);
  w('X - tutorial.csv', `id,email,feature,dismissed,created_at,updated_at\nt1,a@example.com,halloffame_v140,TRUE,${d},${d}\n`);
  w('X - excluded.csv', `id,email,created_at\ne1,b@example.com,${d}\n`);
  return dir;
}

test('seed: conversions, orphans skipped, idempotent', () => {
  const db = makeDb();
  const dir = seedDir();
  const counts = seed(db, dir);
  assert.deepEqual(
    { users: counts.users, admins: counts.admins, restaurant: counts.restaurant, menu: counts.menu, review: counts.review, likes: counts.likes, tutorial: counts.tutorial, excluded: counts.excluded },
    { users: 3, admins: 1, restaurant: 1, menu: 1, review: 1, likes: 1, tutorial: 1, excluded: 1 },
  );
  const a = db.prepare(`SELECT * FROM users WHERE email = 'a@example.com'`).get();
  const org = (where) => ({ ...db.prepare(`SELECT d.name AS d, t.name AS t FROM users u LEFT JOIN departments d ON d.id = u.department_id LEFT JOIN teams t ON t.id = u.team_id WHERE ${where}`).get() });
  assert.deepEqual(org(`u.email = 'a@example.com'`), { d: '개발본부', t: '웹' });
  assert.deepEqual(org(`u.id = 'g1'`), { d: '개발본부', t: '웹' }); // guest `본부/팀` split at the first `/`
  assert.deepEqual([counts.departments, counts.teams], [1, 1]); // shared by member and guest
  assert.equal(a.status, 'APPROVED');
  assert.deepEqual({ ...db.prepare(`SELECT role, expires_on FROM users WHERE id = 'g1'`).get() }, { role: 'GUEST', expires_on: null });
  assert.equal(db.prepare(`SELECT comment FROM review`).get().comment, '줄\n바꿈');
  assert.equal(db.prepare(`SELECT price FROM restaurant`).get().price, 9000);

  assert.deepEqual({ ...counts.userRows }, { inserted: 3, skipped: 0, overwritten: 0 });

  // Legacy data is not inserted twice (both modes).
  const again = seed(db, dir);
  assert.equal(again.restaurant, 1);
  assert.equal(again.menu, 1);
  assert.equal(seed(db, dir, [], { force: true }).review, 1);
});

test('seed: someone who logged in before the first seed keeps their account and tutorial rows', () => {
  const db = makeDb();
  db.prepare(`INSERT INTO users (id, email, name, role, status, created_at, updated_at) VALUES ('u0', 'a@example.com', '먼저', 'SUPER_ADMIN', 'APPROVED', 'x', 'x')`).run();
  db.prepare(`INSERT INTO tutorial (id, email, feature, dismissed, created_at, updated_at) VALUES ('app-t', 'a@example.com', 'halloffame_v140', 0, 'x', 'x')`).run();
  const counts = seed(db, seedDir());
  assert.deepEqual({ ...counts.userRows }, { inserted: 2, skipped: 1, overwritten: 0 });
  assert.deepEqual({ ...db.prepare(`SELECT id, name, role, status FROM users WHERE email = 'a@example.com'`).get() }, { id: 'u0', name: '먼저', role: 'SUPER_ADMIN', status: 'APPROVED' });
  assert.deepEqual(db.prepare(`SELECT id, dismissed FROM tutorial`).all().map((r) => ({ ...r })), [{ id: 'app-t', dismissed: 0 }]); // CSV row t1 conflicts → existing kept
  assert.deepEqual([counts.restaurant, counts.review, counts.likes, counts.tutorial], [1, 1, 1, 1]);
});

test('seed: guest expires_on column (optional, real dates only)', () => {
  const db = makeDb();
  const dir = seedDir();
  const d = '2026. 7. 29 오후 5:12:40';
  writeFileSync(join(dir, 'X - guest.csv'), `id,name,email,department,created_at,expires_on\ng1,게스트,g@example.com,개발본부/웹,${d},2027-06-30\ng2,게스트2,g2@example.com,,${d},\n`);
  seed(db, dir);
  const exp = (id) => db.prepare(`SELECT expires_on FROM users WHERE id = ?`).get(id).expires_on;
  assert.deepEqual([exp('g1'), exp('g2')], ['2027-06-30', null]);
  // A non-existent date fails the whole seed and names the row, not the person.
  writeFileSync(join(dir, 'X - guest.csv'), `id,name,email,department,created_at,expires_on\ng1,게스트,g@example.com,,${d},\ng2,게스트2,g2@example.com,,${d},2027-06-31\n`);
  assert.throws(() => seed(db, dir, [], { force: true }), (e) => /guest\.csv 3행/.test(e.message) && !e.message.includes('example.com'));
  assert.equal(exp('g1'), '2027-06-30'); // rolled back
  // Missing column → NULL.
  const fresh = makeDb();
  seed(fresh, seedDir());
  assert.equal(fresh.prepare(`SELECT expires_on FROM users WHERE id = 'g1'`).get().expires_on, null);
});

test('seed re-run: default skips existing users; -f overwrites from the CSV with guards', () => {
  const db = makeDb();
  const dir = seedDir();
  const d = '2026. 7. 29 오후 5:12:40';
  writeFileSync(join(dir, 'X - guest.csv'), `id,name,email,department,created_at,expires_on\ng1,게스트,g@example.com,개발본부/웹,${d},2027-06-30\n`);
  seed(db, dir);
  const user = (email) => ({ ...db.prepare(`SELECT u.name, u.role, u.status, u.expires_on, d.name AS dept FROM users u LEFT JOIN departments d ON d.id = u.department_id WHERE email = ?`).get(email) });
  // App-side changes: rename, move department, change end date, disable, promote, drop from excluded.
  const other = db.prepare(`INSERT INTO departments (name, sort_order) VALUES ('앱부서', 9) RETURNING id`).get().id;
  db.prepare(`UPDATE users SET name = '바뀜', department_id = ? WHERE email = 'a@example.com'`).run(other);
  db.prepare(`UPDATE users SET expires_on = '2030-01-01' WHERE id = 'g1'`).run();
  db.prepare(`UPDATE users SET status = 'DISABLED' WHERE email = 'a@example.com'`).run();
  db.prepare(`DELETE FROM excluded`).run();
  writeFileSync(join(dir, 'slack-x-members.csv'), `username,email,부서,팀,status,slack_id,fullname\n가나,A@Example.com,개발 본부,웹팀,MEMBER,U1,가나\n다라,b@example.com,개발 본부,,ADMIN,U2,다라\n신입,new@example.com,새 본부,,MEMBER,U3,신입\n`);
  writeFileSync(join(dir, 'X - guest.csv'), `id,name,email,department,created_at,expires_on\ng1,게스트,g@example.com,개발본부/웹,${d},\n`);

  const def = seed(db, dir);
  assert.deepEqual({ ...def.userRows }, { inserted: 1, skipped: 3, overwritten: 0 });
  assert.deepEqual(user('a@example.com'), { name: '바뀜', role: 'MEMBER', status: 'DISABLED', expires_on: null, dept: '앱부서' });
  assert.equal(user('g@example.com').expires_on, '2030-01-01');
  assert.equal(user('new@example.com').dept, '새본부');
  assert.equal(def.excluded, 1); // missing CSV entry added back

  const forced = seed(db, dir, [], { force: true });
  assert.deepEqual({ ...forced.userRows }, { inserted: 0, skipped: 0, overwritten: 4 });
  assert.deepEqual(user('a@example.com'), { name: '가나', role: 'MEMBER', status: 'DISABLED', expires_on: null, dept: '개발본부' }); // DISABLED kept
  assert.equal(user('g@example.com').expires_on, null); // blank CSV value → NULL under -f
  assert.equal(user('b@example.com').role, 'ADMIN'); // ADMIN kept
  assert.deepEqual(db.prepare('SELECT name FROM departments ORDER BY sort_order').all().map((r) => r.name), ['개발본부', '새본부', '앱부서']);
});

test('seed DEV_ORGS: 부서 / 부서/팀 entries, unknown names warned; default keeps existing flags, -f re-applies', (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const db = makeDb();
  const dir = seedDir();
  const flags = () => ({
    dept: db.prepare(`SELECT is_dev FROM departments WHERE name = '개발본부'`).get().is_dev,
    team: db.prepare(`SELECT is_dev FROM teams WHERE name = '웹'`).get().is_dev,
  });
  const r = seed(db, dir, [], { devOrgs: ['개발본부/웹', '없는본부', '개발본부/없는팀'] });
  assert.deepEqual(flags(), { dept: 0, team: 1 });
  assert.equal(r.devUsers, 2); // 가나 + guest on 웹; 다라 (no team) is not
  assert.deepEqual(warn.mock.calls.map((c) => c.arguments[0]).filter((m) => m.includes('DEV_ORGS')),
    ['[seed] DEV_ORGS 항목이 부서·팀 목록에 없음: 없는본부', '[seed] DEV_ORGS 항목이 부서·팀 목록에 없음: 개발본부/없는팀']);

  seed(db, dir, [], { devOrgs: ['개발본부'] }); // default run: existing department untouched
  assert.deepEqual(flags(), { dept: 0, team: 1 });
  const forced = seed(db, dir, [], { force: true, devOrgs: ['개발본부'] }); // -f: reset all, then re-apply
  assert.deepEqual(flags(), { dept: 1, team: 0 });
  assert.equal(forced.devUsers, 3);
  seed(db, dir, [], { force: true }); // -f without DEV_ORGS → all 0
  assert.deepEqual(flags(), { dept: 0, team: 0 });
});

test('seed CLI arguments', () => {
  const base = { remote: false, force: false, dryRun: false, seedDir: './seed' };
  assert.deepEqual({ ...parseArgs([]) }, base);
  assert.deepEqual({ ...parseArgs(['-f', 'x']) }, { ...base, force: true, seedDir: 'x' });
  assert.deepEqual({ ...parseArgs(['--force']) }, { ...base, force: true });
  assert.deepEqual({ ...parseArgs(['--remote', '--dry-run']) }, { ...base, remote: true, dryRun: true });
  assert.throws(() => parseArgs(['--nope']), /알 수 없는 옵션/);
  assert.throws(() => parseArgs(['a', 'b']), /인자가 너무 많습니다/);
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/seed.js', import.meta.url)), '--nope'], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /Usage: node scripts\/seed\.js \[--remote\] \[-f\|--force\] \[--dry-run\]/);
});

test('SQL file: literals (quotes, NULL, newline, numbers), ? inside quotes untouched, arity checked', () => {
  assert.equal(sqlLiteral("O'Brien"), "'O''Brien'");
  assert.equal(sqlLiteral(null), 'NULL');
  assert.equal(sqlLiteral(12), '12');
  assert.equal(sqlLiteral('줄\n바꿈; --x'), "'줄\n바꿈; --x'");
  assert.equal(inlineParams("UPDATE t SET a = ?, b = '?' WHERE c = ?", ['x', 2]), "UPDATE t SET a = 'x', b = '?' WHERE c = 2");
  assert.throws(() => inlineParams('SELECT ?', []), /인자 수/);
  assert.throws(() => sqlLiteral(Infinity), /숫자/);
});

test('method B: seed planned on a snapshot, replayed from the SQL file, gives the same database as seeding directly', () => {
  const dir = seedDir();
  writeFileSync(join(dir, 'X - review.csv'), `id,restaurant_id,rate,comment,user_name,user_email,enabled,created_at,updated_at\nv1,r1,4,"it's ""quoted""; \\n줄",닉,A@example.com,TRUE,2026. 7. 29 오후 5:12:40,2026. 7. 29 오후 5:12:40\n`);
  const dump = (db) => SNAPSHOT_TABLES.map((t) => db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all().map((r) => ({ ...r })));
  const snapshotOf = (db) => Object.fromEntries(SNAPSHOT_TABLES.map((t, i) => [t, dump(db)[i]]));

  for (const force of [false, true]) {
    // A prior state (an app-made department and a renamed user) so re-runs and -f have something to keep or overwrite.
    const direct = makeDb();
    seed(direct, dir);
    direct.prepare(`INSERT INTO departments (name, sort_order) VALUES ('앱부서', 9)`).run();
    direct.prepare(`UPDATE users SET name = '바뀜' WHERE email = 'a@example.com'`).run();
    const snapshot = snapshotOf(direct);
    const replayed = loadSnapshot(snapshot);
    const plan = planSeed(snapshot, dir, [], { force, devOrgs: ['개발본부'] });
    seed(direct, dir, [], { force, devOrgs: ['개발본부'] });
    assert.ok(plan.sql.startsWith('PRAGMA defer_foreign_keys = true;\n'));
    assert.doesNotMatch(plan.sql, /BEGIN|COMMIT|\?/);
    replayed.exec(plan.sql);
    // updated_at/approved_at use the run's clock; compare everything else.
    const strip = (rows) => JSON.stringify(rows, (k, v) => (/_at$/.test(k) ? undefined : v));
    assert.equal(strip(dump(replayed)), strip(dump(direct)), `force=${force}`);
    assert.equal(plan.userRows.skipped + plan.userRows.overwritten, 3);
  }
  // Nothing to do → no statements.
  const db = makeDb();
  seed(db, dir);
  const again = planSeed(snapshotOf(db), dir, [], {});
  assert.ok(again.statements > 0); // excluded is INSERT OR IGNORE: re-sent but harmless
  assert.deepEqual(again.userRows, { inserted: 0, skipped: 3, overwritten: 0 });
});
