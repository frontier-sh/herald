/**
 * Tests for reading and assembling a public changelog.
 *
 * Run with: npm test  (node --test, native TypeScript — no extra deps).
 *
 * Public pages are rendered on a cache miss in whichever data centre the reader
 * hit, often far from the D1 primary, where every sequential query costs a full
 * round trip. So a render must read D1 in exactly one batch, however many
 * releases the app has, and assemble the same shape the per-release queries
 * used to produce.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assembleChangelog,
  fetchChangelogData,
  fetchReleasePageData,
  type ChangelogRows,
} from '../src/services/changelog-data.ts';

/** A D1 stand-in that records every call and answers batches from `results`. */
function fakeD1(results: unknown[][]) {
  const calls = { batch: 0, run: 0, statements: 0, binds: [] as unknown[][] };
  const statement = (sql: string) => {
    const s = {
      sql,
      bind: (...args: unknown[]) => {
        calls.binds.push(args);
        return s;
      },
      all: async () => {
        calls.run++;
        return { results: [] };
      },
      first: async () => {
        calls.run++;
        return null;
      },
    };
    return s;
  };
  const db = {
    prepare: (sql: string) => statement(sql),
    batch: async (stmts: unknown[]) => {
      calls.batch++;
      calls.statements += stmts.length;
      return stmts.map((_, i) => ({ results: results[i] ?? [] }));
    },
  };
  return { db: db as unknown as D1Database, calls };
}

const release = (id: number, version: string, created_at: string, published_at: string | null = null) => ({
  id,
  app_id: 1,
  version,
  title: '',
  summary: '',
  status: 'published',
  published_at,
  release_date: null,
  created_at,
  updated_at: created_at,
  publish_notify_pending: 0,
  platform: null,
});

const entry = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  app_id: 1,
  title: `E${id}`,
  content: '',
  category: 'added',
  status: 'published',
  section_id: null,
  section_name: null,
  created_at: '2026-01-01 00:00:00',
  ...extra,
});

function rows(): ChangelogRows {
  return {
    settings: [
      { key: 'project_name', value: 'Rivets' },
      { key: 'logo_image_key', value: '_app1_logo.webp' },
      { key: 'project_description', value: null },
    ],
    releases: [
      release(11, 'v1.1.24', '2026-12-11 00:00:00', null),
      release(10, 'v1.1.25', '2026-12-10 00:00:00', '2026-12-12 00:00:00'),
    ],
    releaseEntries: [
      { ...entry(1), _release_id: 10 },
      { ...entry(3), _release_id: 10 },
      { ...entry(2, { status: 'draft' }), _release_id: 11 },
    ],
    standaloneEntries: [entry(4)],
    media: [
      { entry_id: 1, url: '/images/a.webp', alt: 'a', caption: null, width: 10, height: 10 },
      { entry_id: 1, url: '/images/b.webp', alt: 'b', caption: null, width: null, height: null },
      { entry_id: 4, url: '/images/c.webp', alt: 'c', caption: 'c', width: null, height: null },
    ],
    order: [],
    platforms: [],
  } as unknown as ChangelogRows;
}

test('a changelog render reads D1 in one batch, whatever the release count', async () => {
  const { db, calls } = fakeD1([]);
  await fetchChangelogData(db, 1);
  assert.equal(calls.batch, 1);
  assert.equal(calls.run, 0, 'no queries outside the batch');
  assert.equal(calls.statements, 7);
  // Every statement is scoped to the app (?1); the rest is the page cursor.
  for (const args of calls.binds) assert.equal(args[0], 1);
});

test('a platform page reads its labels first, then filters inside the one batch', async () => {
  const { db, calls } = fakeD1([]);
  const platformRows = [
    { platform: 'Mac', latest: '2026-03-02 00:00:00', latest_id: 4 },
    { platform: 'mac', latest: '2026-03-01 00:00:00', latest_id: 2 },
    { platform: 'Web', latest: '2026-03-03 00:00:00', latest_id: 5 },
  ];
  // The label lookup runs outside the batch: one small indexed query.
  (db as any).prepare = ((prepare) => (sql: string) => {
    const s = prepare(sql);
    return { ...s, bind: (...args: unknown[]) => ({ ...s.bind(...args), all: async () => { calls.run++; return { results: platformRows }; } }) };
  })((db as any).prepare);
  const data = await fetchChangelogData(db, 1, null, 'mac');
  assert.ok(data);
  assert.equal(calls.run, 1);
  assert.equal(calls.batch, 1);
  // The page pick is bound to both labels that make the `mac` slug.
  assert.ok(calls.binds.some((args) => args.length === 6 && args.includes('Mac') && args.includes('mac')));

  calls.batch = 0;
  assert.equal(await fetchChangelogData(db, 1, null, 'iphone'), null);
  assert.equal(calls.batch, 0, 'an unknown platform costs no render');
});

test('a release permalink render reads D1 in one batch', async () => {
  const { db, calls } = fakeD1([[release(10, 'v1.1.25', '2026-12-10 00:00:00')], [entry(1)], [], []]);
  const { release: r, settings } = await fetchReleasePageData(db, 2, 'v1.1.25');
  assert.equal(calls.batch, 1);
  assert.equal(calls.run, 0);
  assert.equal(r?.version, 'v1.1.25');
  assert.deepEqual(r?.entries.map((e) => [e.id, e.media]), [[1, []]]);
  assert.deepEqual(settings, {});
  for (const args of calls.binds) assert.ok(args.includes(2));
});

test('an unknown release version comes back as null', async () => {
  const { db } = fakeD1([[], [], [], [{ key: 'project_name', value: 'X' }]]);
  const { release: r, settings } = await fetchReleasePageData(db, 1, 'nope');
  assert.equal(r, null);
  assert.equal(settings.project_name, 'X');
});

test('entries are grouped under their release, in release order', () => {
  const data = assembleChangelog(rows());
  const byVersion = Object.fromEntries(data.releases.map((r) => [r.version, r.entries.map((e) => e.id)]));
  assert.deepEqual(byVersion, { 'v1.1.25': [1, 3], 'v1.1.24': [2] });
  // The helper column never leaks into the rendered entry.
  assert.ok(data.releases.every((r) => r.entries.every((e) => !('_release_id' in e))));
});

test('releases are newest first by publish date, falling back to creation', () => {
  // D1 returns them newest-created first: v1.1.24 (created 12-11), then
  // v1.1.25 (created 12-10). v1.1.25 was published 12-12, so it leads.
  const data = assembleChangelog(rows());
  assert.deepEqual(data.releases.map((r) => r.version), ['v1.1.25', 'v1.1.24']);
});

test('media is attached to each entry in display order', () => {
  const data = assembleChangelog(rows());
  const e1 = data.releases.flatMap((r) => r.entries).find((e) => e.id === 1)!;
  assert.deepEqual(e1.media.map((m) => m.url), ['/images/a.webp', '/images/b.webp']);
  assert.ok(e1.media.every((m) => !('entry_id' in m)));
  assert.deepEqual(data.standaloneEntries[0].media.map((m) => m.url), ['/images/c.webp']);
  const e3 = data.releases.flatMap((r) => r.entries).find((e) => e.id === 3)!;
  assert.deepEqual(e3.media, []);
});

test('settings map onto the rendered fields with their defaults', () => {
  const data = assembleChangelog(rows());
  assert.equal(data.projectName, 'Rivets');
  assert.equal(data.projectDescription, '');
  assert.equal(data.logoUrl, '/images/_app1_logo.webp');
  assert.equal(data.faviconUrl, null);
  assert.equal(data.entryGrouping, 'category');
  assert.equal(data.timezone, 'UTC');
});
