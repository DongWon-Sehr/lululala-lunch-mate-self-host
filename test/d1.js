// D1-shaped wrapper over a node:sqlite DatabaseSync (design-v3 4.6), test only. Mirrors the parts of the D1 API the app uses:
// prepare().bind().first()/all()/run(), batch() (one transaction), undefined binds rejected. raw.prepare is looked up per call
// so a test can stub it. Real D1 differences (error text, limits) are covered by the wrangler pages dev smoke test.
const plain = (row) => (row ? { ...row } : row);

export function d1(raw) {
  const statement = (sql, params = []) => ({
    sql,
    params,
    bind(...args) {
      if (args.some((a) => a === undefined)) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
      return statement(sql, args);
    },
    exec() {
      const s = raw.prepare(sql);
      if (s.columns().length) return { success: true, results: s.all(...params).map(plain), meta: { changes: 0 } };
      const r = s.run(...params);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    async first(col) {
      const row = plain(raw.prepare(sql).get(...params)) ?? null;
      return col && row ? row[col] : row;
    },
    async all() {
      return this.exec();
    },
    async run() {
      return this.exec();
    },
  });
  return {
    raw,
    prepare: (sql) => statement(sql),
    async batch(statements) {
      raw.exec('BEGIN');
      try {
        const out = statements.map((s) => s.exec());
        raw.exec('COMMIT');
        return out;
      } catch (err) {
        raw.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(sql) {
      raw.exec(sql);
    },
  };
}
