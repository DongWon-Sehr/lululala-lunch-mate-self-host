// CSV → D1 (design 7, design-v3 8). Usage: see USAGE below.
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDateString } from '../src/auth/session.js';
import { ORG_JOIN } from '../src/services/org.js';
import { openSqlite, tx } from './sqlite.js';

/** RFC4180-ish: quoted fields may hold commas, quotes ("") and newlines. Returns array of row objects. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  text = text.replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  const [header, ...body] = rows.filter((r) => r.some((v) => v !== ''));
  return body.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

const KST_RE = /^(\d{4})\. (\d{1,2})\. (\d{1,2}) (오전|오후) (\d{1,2}):(\d{2}):(\d{2})$/;

/** `2026. 7. 29 오후 5:12:40` (KST) → UTC ISO string. */
export function parseKstDate(s) {
  const m = String(s).trim().match(KST_RE);
  if (!m) throw new Error(`날짜 형식 오류: "${s}"`);
  let h = Number(m[5]) % 12;
  if (m[4] === '오후') h += 12;
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], h - 9, +m[6], +m[7])).toISOString();
}

export const parsePrice = (s) => Math.round(Number(String(s).replace(/[₩,]/g, '')) || 0);
export const parseBool = (s) => (String(s).trim().toUpperCase() === 'TRUE' ? 1 : 0);
export const unescapeText = (s) => String(s).replace(/\\n/g, '\n').replace(/\\t/g, '\t');
export const normEmail = (s) => String(s ?? '').trim().toLowerCase();
// created_by keeps the SYSTEM sentinel as-is; only email values are lowercased.
const normActor = (s) => (String(s).includes('@') ? normEmail(s) : String(s).trim() || 'SYSTEM');

/** members `부서`·`팀` → { department: '콘텐츠운영본부', team: 'FAST' } (→ departments / teams rows; null = 미지정). */
export function toDepartment(dept, team) {
  const d = String(dept ?? '').replace(/\s/g, '');
  const t = String(team ?? '').trim().replace(/팀$/, '');
  // No department: the team stands in for it, as the joined string did before the split.
  if (!d) return { department: t || null, team: '' };
  return { department: d, team: t };
}

/** guest `department` (`본부/팀` or `본부`) → split at the first `/`. */
export const splitDepartment = (value, fallback) => {
  const s = String(value ?? '').trim();
  if (!s) return { department: fallback, team: '' };
  const i = s.indexOf('/');
  return i < 0 ? { department: s, team: '' } : { department: s.slice(0, i), team: s.slice(i + 1) };
};

/** Finds or creates a department by name (new ones go last). The app does the same in SQL (src/services/org.js orgWrites). */
function ensureDepartment(db, name) {
  const found = db.prepare('SELECT id FROM departments WHERE name = ?').get(name);
  if (found) return found.id;
  const next = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM departments').get().n;
  return Number(db.prepare('INSERT INTO departments (name, sort_order) VALUES (?, ?)').run(name, next).lastInsertRowid);
}

function ensureTeam(db, departmentId, name) {
  const found = db.prepare('SELECT id FROM teams WHERE department_id = ? AND name = ?').get(departmentId, name);
  if (found) return found.id;
  // New teams go last in their department (teams.sort_order, migration 0002).
  const next = db.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS n FROM teams WHERE department_id = ?').get(departmentId).n;
  return Number(db.prepare('INSERT INTO teams (department_id, name, sort_order) VALUES (?, ?, ?)').run(departmentId, name, next).lastInsertRowid);
}

const findFile = (files, suffix) => files.find((f) => f.endsWith(suffix));

/**
 * departmentOrder: initial departments.sort_order for new departments (env DEPARTMENT_ORDER); the rest follow by name.
 * devOrgs: initial "개발 조직" flags (env DEV_ORGS), entries `부서` or `부서/팀`. Default run flags only departments/teams
 * created in this run; force resets every flag to 0 and re-applies the list. Unknown names are warned about.
 * Default run only adds what is missing (existing users are skipped untouched). force (-f) re-applies the CSV to existing
 * users, departments' order, admin.csv and excluded — but never lowers ADMIN+, revives DISABLED/REJECTED/DELETED, or touches
 * photo/login/sessions. Legacy data (restaurant…tutorial) is loaded only into an empty DB in both modes.
 */
export function seed(db, seedDir, departmentOrder = [], { force = false, devOrgs = [] } = {}) {
  const files = readdirSync(seedDir);
  const read = (suffix, required = true) => {
    const f = typeof suffix === 'string' ? findFile(files, suffix) : files.find((x) => suffix.test(x));
    if (!f) {
      if (required) throw new Error(`시드 파일 없음: ${suffix}`);
      return [];
    }
    return parseCsv(readFileSync(join(seedDir, f), 'utf8'));
  };
  const now = new Date().toISOString();
  const users = { inserted: 0, skipped: 0, overwritten: 0 };

  tx(db, () => {
    const idsOf = (table) => new Set(db.prepare(`SELECT id FROM ${table}`).all().map((r) => r.id));
    const oldDepartments = idsOf('departments');
    const oldTeams = idsOf('teams');
    // --- departments / teams: new names get sort_order after existing ones (configured order first, then 가나다순) ---
    const members = read(/^slack-.*-members\.csv$/).filter((m) => normEmail(m.email)).map((m) => ({ m, org: toDepartment(m['부서'], m['팀']) }));
    const guests = read(' - guest.csv').map((g, i) => {
      // Optional expires_on: blank/missing = no end date; anything else must be a real YYYY-MM-DD (fail the whole seed, not skip).
      const expires = String(g.expires_on ?? '').trim();
      if (expires && !isDateString(expires)) throw new Error(`guest.csv ${i + 2}행: expires_on 은 실제 날짜 YYYY-MM-DD 여야 합니다 (${expires})`);
      return { g, org: splitDepartment(g.department, null), expires_on: expires || null };
    });
    const names = [...new Set([...members, ...guests].map((x) => x.org.department).filter(Boolean))];
    const rank = (n) => (departmentOrder.indexOf(n) < 0 ? Infinity : departmentOrder.indexOf(n));
    names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b, 'ko')).forEach((n) => ensureDepartment(db, n));
    if (force) {
      // Re-apply the CSV order: CSV departments first (configured order, then 가나다순), app-only departments after in their current order.
      const rest = db.prepare('SELECT name FROM departments ORDER BY sort_order, id').all().map((d) => d.name).filter((n) => !names.includes(n));
      const setOrder = db.prepare('UPDATE departments SET sort_order = ? WHERE name = ?');
      [...names, ...rest].forEach((n, i) => setOrder.run(i + 1, n));
    }
    // New teams in 가나다순 per department (the order the screen used before teams.sort_order); users below reuse them.
    [...members, ...guests].map((x) => x.org).filter((o) => o.department && o.team)
      .sort((a, b) => a.team.localeCompare(b.team, 'ko'))
      .forEach((o) => ensureTeam(db, ensureDepartment(db, o.department), o.team));
    const orgIds = ({ department, team }) => {
      if (!department) return { department_id: null, team_id: null };
      const department_id = ensureDepartment(db, department);
      return { department_id, team_id: team ? ensureTeam(db, department_id, team) : null };
    };

    // --- users: default = insert new emails only; force = overwrite existing from the CSV (with the guards below) ---
    const inserted = new Set();
    const upsert = (u) => {
      const existing = db.prepare('SELECT id, slack_id FROM users WHERE email = ?').get(u.email);
      if (!existing) {
        db.prepare(
          `INSERT INTO users (id, email, name, department_id, team_id, role, status, slack_id, expires_on, approved_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?)`,
        ).run(u.id ?? randomUUID(), u.email, u.name, u.department_id, u.team_id, u.role, u.slack_id ?? null, u.expires_on ?? null, now, u.created_at ?? now, now);
        inserted.add(u.email);
        users.inserted++;
        return;
      }
      if (!force || inserted.has(u.email)) { users.skipped++; return; }
      // Guards: ADMIN+ keep their role (and end date), only PENDING is approved, a non-guest has no end date.
      db.prepare(
        `UPDATE users SET name = ?, department_id = ?, team_id = ?, slack_id = ?,
           expires_on = CASE WHEN role IN ('MEMBER','GUEST') THEN (CASE WHEN ? = 'GUEST' THEN ? ELSE NULL END) ELSE expires_on END,
           role = CASE WHEN role IN ('MEMBER','GUEST') THEN ? ELSE role END,
           status = CASE status WHEN 'PENDING' THEN 'APPROVED' ELSE status END,
           approved_at = CASE status WHEN 'PENDING' THEN ? ELSE approved_at END, updated_at = ?
         WHERE id = ?`,
      ).run(u.name, u.department_id, u.team_id, 'slack_id' in u ? u.slack_id : existing.slack_id, u.role, u.expires_on ?? null, u.role, now, now, existing.id);
      users.overwritten++;
    };
    for (const { m, org } of members) {
      upsert({ email: normEmail(m.email), name: m.username.trim(), ...orgIds(org), slack_id: m.slack_id || null, role: 'MEMBER' });
    }
    for (const { g, org, expires_on } of guests) {
      upsert({ id: g.id, email: normEmail(g.email), name: g.name.trim(), ...orgIds(org), role: 'GUEST', expires_on, created_at: parseKstDate(g.created_at) });
    }
    // DEV_ORGS (after the user loop, which creates the teams): default flags only rows new in this run; force re-applies all.
    if (force) {
      db.prepare('UPDATE departments SET is_dev = 0').run();
      db.prepare('UPDATE teams SET is_dev = 0').run();
    }
    for (const entry of devOrgs) {
      const [deptName, teamName] = entry.split('/');
      const d = db.prepare('SELECT id FROM departments WHERE name = ?').get(deptName);
      const t = d && teamName ? db.prepare('SELECT id FROM teams WHERE department_id = ? AND name = ?').get(d.id, teamName) : null;
      if (!d || (teamName && !t)) {
        console.warn(`[seed] DEV_ORGS 항목이 부서·팀 목록에 없음: ${entry}`);
        continue;
      }
      if (t) { if (force || !oldTeams.has(t.id)) db.prepare('UPDATE teams SET is_dev = 1 WHERE id = ?').run(t.id); }
      else if (force || !oldDepartments.has(d.id)) db.prepare('UPDATE departments SET is_dev = 1 WHERE id = ?').run(d.id);
    }
    // admin.csv: default promotes only users created in this run; force promotes any MEMBER/GUEST listed (never demotes).
    for (const a of read(' - admin.csv')) {
      const email = normEmail(a.email);
      if (!db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) {
        console.warn(`[seed] admin.csv 이메일이 사용자 목록에 없음: ${a.email}`);
        continue;
      }
      if (force || inserted.has(email)) {
        db.prepare(`UPDATE users SET role = 'ADMIN', expires_on = NULL, updated_at = ? WHERE email = ? AND role IN ('MEMBER','GUEST')`).run(now, email);
      }
    }
    // excluded: default adds missing emails; force replaces the list with the CSV.
    if (force) db.prepare('DELETE FROM excluded').run();
    const insExcluded = db.prepare(`INSERT OR IGNORE INTO excluded (id, email, created_at) VALUES (?, ?, ?)`);
    for (const e of read(' - excluded.csv')) insExcluded.run(e.id, normEmail(e.email), parseKstDate(e.created_at));

    // --- legacy data: only into an empty DB ---
    if (db.prepare('SELECT COUNT(*) AS n FROM restaurant').get().n > 0) {
      console.log('[seed] restaurant 테이블에 데이터가 있어 레거시 데이터는 건너뜀');
      return;
    }
    const ids = new Set();
    const insRestaurant = db.prepare(
      `INSERT INTO restaurant (id, name, category, tag, signature_menu, price, location, enabled, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of read(' - restaurant.csv')) {
      insRestaurant.run(
        r.id, unescapeText(r.name), unescapeText(r.category) || '기타', unescapeText(r.tag), unescapeText(r.signature_menu),
        parsePrice(r.price), r.location, parseBool(r.enabled), normActor(r.created_by), parseKstDate(r.created_at), parseKstDate(r.updated_at),
      );
      ids.add(r.id);
    }
    const orphan = (table, row) => {
      if (ids.has(row.restaurant_id)) return false;
      console.warn(`[seed] ${table} ${row.id}: 없는 식당(${row.restaurant_id}) 참조, 건너뜀`);
      return true;
    };
    const insMenu = db.prepare(
      `INSERT INTO menu (id, restaurant_id, name, price, is_signature, enabled, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const m of read(' - menu.csv')) {
      if (orphan('menu', m)) continue;
      insMenu.run(m.id, m.restaurant_id, unescapeText(m.name), parsePrice(m.price), parseBool(m.is_signature), parseBool(m.enabled),
        normActor(m.created_by), parseKstDate(m.created_at), parseKstDate(m.updated_at));
    }
    const insReview = db.prepare(
      `INSERT INTO review (id, restaurant_id, rate, comment, user_name, user_email, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const v of read(' - review.csv')) {
      if (orphan('review', v)) continue;
      insReview.run(v.id, v.restaurant_id, parseInt(v.rate), unescapeText(v.comment), unescapeText(v.user_name), normEmail(v.user_email),
        parseBool(v.enabled), parseKstDate(v.created_at), parseKstDate(v.updated_at));
    }
    const insLike = db.prepare(`INSERT INTO likes (id, restaurant_id, user_email, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const l of read(' - like.csv')) {
      if (orphan('like', l)) continue;
      insLike.run(l.id, l.restaurant_id, normEmail(l.user_email), parseBool(l.enabled), parseKstDate(l.created_at), parseKstDate(l.updated_at));
    }
    // Someone who logged in before the first seed may already have tutorial rows (no restaurant yet, so no menu/review/likes): keep theirs.
    const insTutorial = db.prepare(`INSERT INTO tutorial (id, email, feature, dismissed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
    for (const t of read(' - tutorial.csv')) {
      insTutorial.run(t.id, normEmail(t.email), t.feature, parseBool(t.dismissed), parseKstDate(t.created_at), parseKstDate(t.updated_at));
    }
  });

  const counts = {};
  for (const t of ['users', 'departments', 'teams', 'restaurant', 'menu', 'review', 'likes', 'tutorial', 'excluded']) {
    counts[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  }
  counts.devUsers = db.prepare(`SELECT COUNT(*) AS n FROM users u ${ORG_JOIN} WHERE d.is_dev = 1 OR t.is_dev = 1`).get().n;
  counts.admins = db.prepare(`SELECT COUNT(*) AS n FROM users WHERE role IN ('ADMIN','SUPER_ADMIN')`).get().n;
  counts.restaurantEnabled = db.prepare('SELECT COUNT(*) AS n FROM restaurant WHERE enabled = 1').get().n;
  counts.reviewEnabled = db.prepare('SELECT COUNT(*) AS n FROM review WHERE enabled = 1').get().n;
  counts.userRows = users;
  return counts;
}

export const USAGE = 'Usage: node scripts/seed.js [--remote] [-f|--force] [--dry-run] [seedDir=./seed]   (npm run seed -- --remote --dry-run)';

/** argv after the script name → { remote, force, dryRun, seedDir }; throws on an unknown option or extra argument. */
export function parseArgs(argv) {
  const out = { remote: false, force: false, dryRun: false, seedDir: './seed' };
  const dirs = [];
  for (const a of argv) {
    if (a === '-f' || a === '--force') out.force = true;
    else if (a === '--remote') out.remote = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a.startsWith('-')) throw new Error(`알 수 없는 옵션: ${a}`);
    else dirs.push(a);
  }
  if (dirs.length > 1) throw new Error(`인자가 너무 많습니다: ${dirs.join(' ')}`);
  if (dirs.length) out.seedDir = dirs[0];
  return out;
}

// --- 방식 B (design-v3 8장): D1 snapshot → in-memory SQLite → seed() → recorded writes → wrangler d1 execute --file ---

export const DB_NAME = 'lululala-lunchmate';
/** Every table seed() reads or counts. Parents first so the snapshot loads in foreign-key order. */
export const SNAPSHOT_TABLES = ['departments', 'teams', 'users', 'excluded', 'restaurant', 'menu', 'review', 'likes', 'tutorial'];
const MAX_STATEMENT = 100 * 1024; // D1 statement size limit

/** In-memory SQLite holding the snapshot rows ({ table: rows[] }). */
export function loadSnapshot(snapshot) {
  const db = openSqlite(':memory:');
  tx(db, () => {
    db.exec('PRAGMA defer_foreign_keys = ON'); // users.approved_by points at users
    for (const t of SNAPSHOT_TABLES) {
      for (const row of snapshot[t] ?? []) {
        const cols = Object.keys(row);
        db.prepare(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => row[c]));
      }
    }
  });
  return db;
}

/** Wraps a DatabaseSync so every prepare().run() (the writes) is appended to `log` as [sql, params]. Reads and exec (BEGIN/COMMIT) are not. */
export function recording(db, log) {
  return {
    exec: (sql) => db.exec(sql),
    prepare(sql) {
      const st = db.prepare(sql);
      return { get: (...a) => st.get(...a), all: (...a) => st.all(...a), run: (...a) => (log.push([sql, a]), st.run(...a)) };
    },
  };
}

/** SQL literal for a bound value: text quoted with '' doubled, NULL, integers/reals as-is. */
export function sqlLiteral(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' || typeof v === 'bigint') {
    if (!Number.isFinite(Number(v))) throw new Error(`숫자가 아님: ${v}`);
    return String(v);
  }
  return `'${String(v).replaceAll("'", "''")}'`;
}

/** Replaces each `?` outside quotes with the next literal. */
export function inlineParams(sql, params) {
  let i = 0;
  const out = sql.replace(/'(?:[^']|'')*'|\?/g, (m) => (m === '?' ? sqlLiteral(params[i++]) : m));
  if (i !== params.length) throw new Error(`인자 수 불일치(${i}/${params.length}): ${sql.slice(0, 60)}`);
  return out;
}

/** Recorded writes → one SQL file body for `wrangler d1 execute --file` (no BEGIN/COMMIT, foreign keys deferred). */
export function toSqlFile(log) {
  const lines = log.map(([sql, params]) => `${inlineParams(sql.trim().replace(/\s+\n\s*/g, ' '), params)};`);
  const big = lines.find((l) => Buffer.byteLength(l) > MAX_STATEMENT);
  if (big) throw new Error(`문장이 100 KB 를 넘습니다: ${big.slice(0, 60)}`);
  return ['PRAGMA defer_foreign_keys = true;', ...lines].join('\n') + '\n';
}

/** Runs seed() on the snapshot and returns { counts, userRows, sql, statements }. */
export function planSeed(snapshot, seedDir, departmentOrder, options) {
  const log = [];
  const { userRows, ...counts } = seed(recording(loadSnapshot(snapshot), log), seedDir, departmentOrder, options);
  return { counts, userRows, statements: log.length, sql: log.length ? toSqlFile(log) : '' };
}

if (import.meta.main) {
  const { spawnSync } = await import('node:child_process');
  const { createHash } = await import('node:crypto');
  const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { createInterface } = await import('node:readline/promises');
  const { fileURLToPath } = await import('node:url');
  const root = new URL('..', import.meta.url);
  const fail = (msg, code = 1) => {
    console.error(msg);
    process.exit(code);
  };

  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    fail(`${e.message}\n${USAGE}`, 2);
  }
  if (!existsSync(args.seedDir)) fail(`시드 폴더 없음: ${args.seedDir}`);
  const where = args.remote ? '--remote' : '--local';
  const wrangler = (...a) => {
    const r = spawnSync(fileURLToPath(new URL('node_modules/.bin/wrangler', root)), a, { cwd: root, encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
    return { ok: r.status === 0, out: r.stdout ?? '', err: `${r.stderr ?? ''}${r.error?.message ?? ''}` };
  };
  const ask = async (q) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return (await rl.question(q)).trim();
    } finally {
      rl.close();
    }
  };

  // 1-2. target and account (two Cloudflare accounts are in use: check by eye here).
  console.log(`[seed] 대상: ${args.remote ? `운영 D1 ${DB_NAME} (remote)` : `로컬 D1 ${DB_NAME} (.wrangler/state, npm run dev 가 쓰는 것)`}`);
  console.log(`[seed] 모드: ${args.force ? '덮어쓰기(-f)' : '기본(없는 것만 추가)'}${args.dryRun ? ', dry-run(보내지 않음)' : ''}`);
  if (args.remote) {
    const who = wrangler('whoami');
    console.log(who.out.trim() || who.err.trim());
    if (process.env.CLOUDFLARE_ACCOUNT_ID) console.log(`[seed] CLOUDFLARE_ACCOUNT_ID=${process.env.CLOUDFLARE_ACCOUNT_ID}`);
    if (!who.ok) fail('[seed] wrangler 로그인 확인 실패. npx wrangler login 후 다시 실행하세요.');
  }

  // 3. snapshot (execute, not export: same command locally and remotely, and export blocks the database while it runs).
  const readSnapshot = () => {
    const snap = {};
    for (const t of SNAPSHOT_TABLES) {
      const r = wrangler('d1', 'execute', DB_NAME, where, '--json', '--command', `SELECT * FROM ${t} ORDER BY rowid`);
      if (!r.ok) {
        const msg = `${r.out}${r.err}`;
        if (/no such table/i.test(msg)) fail(`[seed] ${t} 테이블이 없습니다. 먼저 마이그레이션하세요(${args.remote ? '배포 워크플로' : 'npm run dev 또는 npx wrangler d1 migrations apply lululala-lunchmate --local'}).`);
        fail(`[seed] ${t} 조회 실패(다른 계정에 로그인돼 있으면 DB 를 찾지 못합니다):\n${msg.trim().slice(0, 500)}`);
      }
      snap[t] = JSON.parse(r.out)[0].results;
    }
    return snap;
  };
  const hash = (snap) => createHash('sha256').update(JSON.stringify(snap)).digest('hex');
  const snapshot = readSnapshot();

  // 4-6. plan on the in-memory copy, summary.
  const list = (v) => (v || '').split(',').map((x) => x.replace(/\s/g, '')).filter(Boolean);
  let plan;
  try {
    plan = planSeed(snapshot, args.seedDir, list(process.env.DEPARTMENT_ORDER), { force: args.force, devOrgs: list(process.env.DEV_ORGS) });
  } catch (e) {
    fail(`[seed] 실패(아무것도 보내지 않음): ${e.message}`);
  }
  const summary = () => {
    console.log(plan.counts);
    console.log(`[seed] 사용자 신규 ${plan.userRows.inserted} / 건너뜀 ${plan.userRows.skipped} / 덮어씀 ${plan.userRows.overwritten}, 보낼 문장 ${plan.statements}개`);
  };
  summary();
  if (args.dryRun) process.exit(0);
  if (!plan.statements) {
    console.log('[seed] 바꿀 것이 없습니다.');
    process.exit(0);
  }

  // 7. confirm (remote only).
  if (args.remote && !args.force && !/^y(es)?$/i.test(await ask(`운영 D1 에 문장 ${plan.statements}개를 적용합니다. 계속할까요? (y/N) `))) fail('[seed] 취소');
  if (args.remote && args.force && (await ask(`운영 D1 을 CSV 로 덮어씁니다(-f). 계속하려면 DB 이름 ${DB_NAME} 를 입력하세요: `)) !== DB_NAME) fail('[seed] 취소');

  // 8. race check: the plan is only valid for the state it was computed on.
  if (hash(readSnapshot()) !== hash(snapshot)) fail('[seed] 그사이 D1 데이터가 바뀌었습니다. 다시 실행하세요.');

  // 9. backup before an overwrite (personal data: kept only under data/, which is gitignored).
  const startedAt = new Date().toISOString();
  if (args.force) {
    mkdirSync(new URL('data/backups/', root), { recursive: true });
    const out = `data/backups/d1-before-seed-${startedAt.replace(/[:.]/g, '-')}.sql`;
    const r = wrangler('d1', 'export', DB_NAME, where, '--output', out);
    if (!r.ok) fail(`[seed] 백업 실패(아무것도 보내지 않음):\n${(r.out + r.err).trim().slice(0, 500)}`);
    console.log(`[seed] 백업: ${out}`);
  }

  // 10. apply; the temp file holds personal data, so it is removed whatever happens.
  const dir = mkdtempSync(join(tmpdir(), 'llm-seed-'));
  try {
    const file = join(dir, 'seed.sql');
    writeFileSync(file, plan.sql, { mode: 0o600 });
    const r = wrangler('d1', 'execute', DB_NAME, where, '--file', file, '--yes');
    if (!r.ok) {
      console.error((r.out + r.err).trim().slice(-1000));
      fail(`[seed] 적용 실패. 같은 명령을 다시 실행하면 새 스냅샷에서 다시 계산합니다.${args.remote ? `\n되돌리기: npx wrangler d1 time-travel restore ${DB_NAME} --timestamp=${startedAt}` : ''}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 11. result.
  console.log('[seed] 적용 완료');
  summary();
  if (args.remote) console.log(`[seed] 되돌리기: npx wrangler d1 time-travel info ${DB_NAME} → restore ${DB_NAME} --timestamp=${startedAt}`);
}
