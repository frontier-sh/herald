/**
 * A D1Database stand-in over node:sqlite with every migration applied, for
 * tests that need the real SQL to run: what a query picks, not just how many
 * statements it sends. Covers the parts of the D1 API the services use.
 */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const MIGRATIONS = join(import.meta.dirname, '..', '..', 'migrations');

export function sqliteD1(): { db: D1Database; sql: DatabaseSync } {
  const sql = new DatabaseSync(':memory:');
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    sql.exec(readFileSync(join(MIGRATIONS, file), 'utf8'));
  }
  const statement = (query: string, args: SQLInputValue[] = []) => ({
    bind: (...next: unknown[]) => statement(query, next as SQLInputValue[]),
    all: async () => ({ results: sql.prepare(query).all(...args), success: true, meta: {} }),
    first: async () => sql.prepare(query).get(...args) ?? null,
    run: async () => {
      const r = sql.prepare(query).run(...args);
      return { success: true, results: [], meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    raw: async () => sql.prepare(query).all(...args).map((row) => Object.values(row as object)),
  });
  type Stmt = ReturnType<typeof statement>;
  const db = {
    prepare: (query: string) => statement(query),
    batch: async (stmts: Stmt[]) => {
      sql.exec('BEGIN');
      try {
        const out = [];
        for (const s of stmts) out.push(await s.all());
        sql.exec('COMMIT');
        return out;
      } catch (err) {
        sql.exec('ROLLBACK');
        throw err;
      }
    },
    exec: async (query: string) => {
      sql.exec(query);
      return { count: 0, duration: 0 };
    },
  };
  return { db: db as unknown as D1Database, sql };
}
