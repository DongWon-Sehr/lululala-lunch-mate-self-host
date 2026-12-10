// CSV → SQLite (design 7). Usage: node scripts/seed.js [seedDir=./seed]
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
  return Number(db.prepare('INSERT INTO teams (department_id, name) VALUES (?, ?)').run(departmentId, name).lastInsertRowid);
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
    const insTutorial = db.prepare(`INSERT INTO tutorial (id, email, feature, dismissed, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`);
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

export const USAGE = 'Usage: node scripts/seed.js [-f|--force] [seedDir=./seed]   (npm run seed -- -f)';

/** argv after the script name → { force, seedDir }; throws on an unknown option or extra argument. */
export function parseArgs(argv) {
  const out = { force: false, seedDir: './seed' };
  const dirs = [];
  for (const a of argv) {
    if (a === '-f' || a === '--force') out.force = true;
    else if (a.startsWith('-')) throw new Error(`알 수 없는 옵션: ${a}`);
    else dirs.push(a);
  }
  if (dirs.length > 1) throw new Error(`인자가 너무 많습니다: ${dirs.join(' ')}`);
  if (dirs.length) out.seedDir = dirs[0];
  return out;
}

if (import.meta.main) {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n${USAGE}`);
    process.exit(2);
  }
  const db = openSqlite(process.env.DB_PATH || './data/app.db');
  const list = (v) => (v || '').split(',').map((s) => s.replace(/\s/g, '')).filter(Boolean);
  const { userRows, ...counts } = seed(db, args.seedDir, list(process.env.DEPARTMENT_ORDER), { force: args.force, devOrgs: list(process.env.DEV_ORGS) });
  console.log(counts);
  console.log(`[seed] ${args.force ? '덮어쓰기(-f)' : '기본(없는 것만 추가)'}: 사용자 신규 ${userRows.inserted} / 건너뜀 ${userRows.skipped} / 덮어씀 ${userRows.overwritten}`);
}
