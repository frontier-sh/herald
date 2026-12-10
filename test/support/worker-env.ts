/**
 * Just enough of the Workers runtime to drive the API router and the queue
 * handler from `node --test`:
 *
 * - D1 backed by node:sqlite, with every migration in migrations/ applied, so
 *   queries run against the real schema;
 * - an in-memory R2 bucket;
 * - an Images binding that is "unavailable" (uploads are stored unoptimised,
 *   as in local dev);
 * - a no-op edge cache and an ExecutionContext that collects waitUntil work.
 */
import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { createApiKey } from '../../src/services/api-keys.ts';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations/', import.meta.url));

type Row = Record<string, unknown>;

function toSqlValue(value: unknown): unknown {
  // D1 refuses undefined; mirror that so tests catch the same bugs it would.
  if (value === undefined) throw new TypeError('D1_TYPE_ERROR: Type undefined is not supported');
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value;
}

const plain = (row: unknown): Row => ({ ...(row as Row) });

class FakeStatement {
  private readonly db: DatabaseSync;
  readonly sql: string;
  private readonly params: unknown[];

  constructor(db: DatabaseSync, sql: string, params: unknown[] = []) {
    this.db = db;
    this.sql = sql;
    this.params = params;
  }

  bind(...params: unknown[]): FakeStatement {
    return new FakeStatement(this.db, this.sql, params.map(toSqlValue));
  }

  private stmt() {
    return this.db.prepare(this.sql);
  }

  async first<T = Row>(column?: string): Promise<T | null> {
    const row = this.stmt().get(...(this.params as never[]));
    if (!row) return null;
    return (column ? (row as Row)[column] : plain(row)) as T;
  }

  async all<T = Row>() {
    const results = this.stmt().all(...(this.params as never[])).map(plain) as T[];
    return { results, success: true, meta: { changes: 0, last_row_id: 0, duration: 0 } };
  }

  async run() {
    const info = this.stmt().run(...(this.params as never[]));
    return {
      results: [],
      success: true,
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid), duration: 0 },
    };
  }

  /** Synchronous form used inside batch(). */
  execute() {
    const returnsRows = /^\s*(select|with)\b|\breturning\b/i.test(this.sql);
    if (returnsRows) {
      const results = this.stmt().all(...(this.params as never[])).map(plain);
      return { results, success: true, meta: { changes: 0, last_row_id: 0, duration: 0 } };
    }
    const info = this.stmt().run(...(this.params as never[]));
    return {
      results: [],
      success: true,
      meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid), duration: 0 },
    };
  }
}

export interface TestD1 {
  prepare(sql: string): FakeStatement;
  batch(statements: FakeStatement[]): Promise<ReturnType<FakeStatement['execute']>[]>;
  exec(sql: string): Promise<void>;
  sqlite: DatabaseSync;
}

/** A fresh, fully migrated database. */
export function createD1(): TestD1 {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(MIGRATIONS_DIR + file, 'utf8'));
  }
  return {
    sqlite,
    prepare: (sql) => new FakeStatement(sqlite, sql),
    async batch(statements) {
      // Atomic, like D1: all or nothing.
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((s) => s.execute());
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(sql) {
      sqlite.exec(sql);
    },
  };
}

interface StoredObject {
  body: Uint8Array;
  httpMetadata: { contentType?: string };
  customMetadata?: Record<string, string>;
}

/** In-memory R2 bucket with the calls the image code makes. */
export class FakeR2 {
  readonly objects = new Map<string, StoredObject>();

  async put(
    key: string,
    value: ArrayBuffer | Uint8Array | string,
    options: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> } = {},
  ) {
    const body =
      typeof value === 'string'
        ? new TextEncoder().encode(value)
        : value instanceof Uint8Array
          ? value
          : new Uint8Array(value);
    this.objects.set(key, {
      body,
      httpMetadata: options.httpMetadata ?? {},
      customMetadata: options.customMetadata,
    });
    return { key };
  }

  async head(key: string) {
    const o = this.objects.get(key);
    if (!o) return null;
    return {
      key,
      size: o.body.byteLength,
      httpMetadata: o.httpMetadata,
      customMetadata: o.customMetadata ?? {},
      httpEtag: `"${key}"`,
    };
  }

  async get(key: string) {
    const head = await this.head(key);
    if (!head) return null;
    const bytes = this.objects.get(key)!.body;
    return { ...head, body: new Blob([bytes]).stream(), arrayBuffer: async () => bytes.slice().buffer };
  }

  async delete(key: string) {
    this.objects.delete(key);
  }
}

/** Images binding that isn't there, so uploads are stored as sent. */
const unavailableImages = {
  input() {
    throw new Error('Images binding unavailable in tests');
  },
  info() {
    throw new Error('Images binding unavailable in tests');
  },
};

// The cache-purge middleware talks to the Workers edge cache.
(globalThis as Record<string, unknown>).caches ??= {
  default: { match: async () => undefined, put: async () => {}, delete: async () => false },
};

export interface TestEnv {
  DB: TestD1;
  IMAGE_STORE: FakeR2;
  IMAGES: typeof unavailableImages;
  CHANGELOG_QUEUE: { sent: unknown[]; send(message: unknown): Promise<void> };
  AI: { run(model: string, request: unknown): Promise<unknown> };
  BASE_URL: string;
}

export function createEnv(): TestEnv {
  const sent: unknown[] = [];
  return {
    DB: createD1(),
    IMAGE_STORE: new FakeR2(),
    IMAGES: unavailableImages,
    CHANGELOG_QUEUE: {
      sent,
      async send(message) {
        sent.push(message);
      },
    },
    AI: {
      async run() {
        throw new Error('No AI response configured for this test');
      },
    },
    BASE_URL: '',
  };
}

/** Add a second (non-default) app and return its id. */
export async function createApp(env: TestEnv, slug: string): Promise<number> {
  const row = await env.DB.prepare('INSERT INTO apps (slug, name) VALUES (?, ?) RETURNING id')
    .bind(slug, slug)
    .first<{ id: number }>();
  return row!.id;
}

/** A fresh API key for an app. */
export async function apiKeyFor(env: TestEnv, appId: number): Promise<string> {
  const { key } = await createApiKey(env.DB as unknown as D1Database, appId, `test-${appId}`);
  return key;
}

export const ORIGIN = 'https://herald.test';

/**
 * Call the API router the way index.ts mounts it (under /api) and wait for any
 * waitUntil work, so the database is settled when the test reads it.
 */
export async function callApi(
  env: TestEnv,
  method: string,
  path: string,
  options: { key?: string; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: any }> {
  const { default: api } = await import('../../src/routes/api.ts');
  const app = new Hono();
  app.route('/api', api);

  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.key) headers.Authorization = `Bearer ${options.key}`;
  let body = options.body;
  if (options.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.json);
  }

  const pending: Promise<unknown>[] = [];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(Promise.resolve(p).catch(() => {})),
    passThroughOnException: () => {},
    props: {},
  };
  const res = await app.request(`${ORIGIN}${path}`, { method, headers, body }, env, ctx as never);
  await Promise.all(pending);
  const text = await res.text();
  let parsed: unknown = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: res.status, body: parsed };
}
