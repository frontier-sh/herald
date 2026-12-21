/**
 * Tests for paging the public changelog: how many updates (releases plus
 * standalone entries, newest first) a page of the changelog, embed, embed.json
 * and feed shows, and how `?before=` cursors walk the rest.
 *
 * The pick happens in SQL, so these run the real queries against SQLite with
 * every migration applied (createD1 in test/support/worker-env.ts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PUBLIC_ITEM_LIMIT,
  MAX_PUBLIC_ITEM_LIMIT,
  PUBLIC_ITEM_LIMIT_SETTING,
  fetchChangelogData,
  fetchReleasePageData,
  formatCursor,
  parseCursor,
  parseItemLimit,
  type PageCursor,
} from '../src/services/changelog-data.ts';
import { platformFilterRow, platformSlug } from '../src/services/platforms.ts';
import { effectiveEntryDate, effectiveReleaseDate, parseStoredDate } from '../src/services/datetime.ts';
import { createD1 } from './support/worker-env.ts';

type Sql = ReturnType<typeof createD1>['sqlite'];

function setup() {
  const d1 = createD1();
  const db = d1 as unknown as D1Database;
  const sql = d1.sqlite;
  sql.exec("INSERT INTO apps (id, slug, name, is_default) VALUES (2, 'other', 'Other', 0)");
  return { db, sql };
}

let nextId = 1000;
function addEntry(sql: Sql, o: { id?: number; app?: number; status?: string; created?: string; date?: string | null } = {}): number {
  const id = o.id ?? nextId++;
  sql
    .prepare(
      `INSERT INTO entries (id, app_id, title, content, status, created_at, published_at, entry_date)
       VALUES (?, ?, ?, 'c', ?, ?, ?, ?)`,
    )
    .run(id, o.app ?? 1, `E${id}`, o.status ?? 'published', o.created ?? '2026-01-01 00:00:00', null, o.date ?? null);
  return id;
}

/** The app's platform with this name, added at the end of its list on first use. */
function platformIdFor(sql: Sql, app: number, name: string): number {
  const slug = platformSlug(name);
  const found = sql.prepare('SELECT id FROM platforms WHERE app_id = ? AND slug = ?').get(app, slug) as { id: number } | undefined;
  if (found) return found.id;
  const row = sql
    .prepare(
      `INSERT INTO platforms (app_id, name, slug, sort_order)
       VALUES (?, ?, ?, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM platforms WHERE app_id = ?)) RETURNING id`,
    )
    .get(app, name, slug, app) as { id: number };
  return row.id;
}

function addRelease(
  sql: Sql,
  o: { id?: number; app?: number; status?: string; created?: string; date?: string | null; entries?: number[]; platform?: string | null } = {},
): number {
  const id = o.id ?? nextId++;
  const platformId = o.platform ? platformIdFor(sql, o.app ?? 1, o.platform) : null;
  sql
    .prepare(
      `INSERT INTO releases (id, app_id, version, status, created_at, published_at, release_date, platform_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, o.app ?? 1, `v${id}`, o.status ?? 'published', o.created ?? '2026-01-01 00:00:00', null, o.date ?? null, platformId);
  (o.entries ?? []).forEach((entryId, i) =>
    sql.prepare('INSERT INTO release_entries (release_id, entry_id, sort_order) VALUES (?, ?, ?)').run(id, entryId, i),
  );
  return id;
}

function setLimit(sql: Sql, value: string, app = 1) {
  sql
    .prepare('INSERT OR REPLACE INTO app_settings (app_id, key, value) VALUES (?, ?, ?)')
    .run(app, PUBLIC_ITEM_LIMIT_SETTING, value);
}

const day = (n: number) => `2026-03-${String(n).padStart(2, '0')} 12:00:00`;

async function shown(db: D1Database, app = 1) {
  const data = await fetchChangelogData(db, app);
  return {
    releases: data.releases.map((r) => r.id).sort((a, b) => a - b),
    entries: data.standaloneEntries.map((e) => e.id).sort((a, b) => a - b),
    data,
  };
}

test('a stored or submitted limit means a whole number from 1 to the maximum', () => {
  assert.equal(parseItemLimit(undefined), DEFAULT_PUBLIC_ITEM_LIMIT);
  assert.equal(parseItemLimit(null), DEFAULT_PUBLIC_ITEM_LIMIT);
  assert.equal(parseItemLimit(''), DEFAULT_PUBLIC_ITEM_LIMIT);
  assert.equal(parseItemLimit('abc'), DEFAULT_PUBLIC_ITEM_LIMIT);
  assert.equal(parseItemLimit('12.5'), DEFAULT_PUBLIC_ITEM_LIMIT);
  assert.equal(parseItemLimit('-3'), DEFAULT_PUBLIC_ITEM_LIMIT);
  assert.equal(parseItemLimit('0'), 1);
  assert.equal(parseItemLimit('25'), 25);
  assert.equal(parseItemLimit('9999'), MAX_PUBLIC_ITEM_LIMIT);
  assert.ok(DEFAULT_PUBLIC_ITEM_LIMIT >= 1 && DEFAULT_PUBLIC_ITEM_LIMIT <= MAX_PUBLIC_ITEM_LIMIT);
});

test('with no setting, the newest DEFAULT_PUBLIC_ITEM_LIMIT updates are shown', async () => {
  const { db, sql } = setup();
  const ids = Array.from({ length: DEFAULT_PUBLIC_ITEM_LIMIT + 20 }, (_, i) =>
    addEntry(sql, { created: `2026-01-01 00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}` }),
  );
  const { entries } = await shown(db);
  assert.deepEqual(entries, ids.slice(20));
});

test('the limit counts releases and standalone entries together, newest by the date shown', async () => {
  const { db, sql } = setup();
  const old = addEntry(sql, { date: day(1) });
  const inRelease = [addEntry(sql), addEntry(sql), addEntry(sql)];
  // Created first but dated later: the date the page shows decides.
  const r = addRelease(sql, { created: '2025-01-01 00:00:00', date: day(10), entries: inRelease });
  const mid = addEntry(sql, { date: day(5) });
  // 2026-03-09T20:00-08:00 is 03-10 04:00 UTC — newer than the release.
  const offset = addEntry(sql, { date: '2026-03-09T20:00:00-08:00' });
  addRelease(sql, { date: day(2) });
  setLimit(sql, '3');

  const { releases, entries, data } = await shown(db);
  assert.deepEqual(releases, [r]);
  assert.deepEqual(entries, [mid, offset].sort((a, b) => a - b));
  assert.ok(!entries.includes(old));
  // A picked release keeps every entry: the limit counts updates, not entries.
  assert.deepEqual(data.releases[0].entries.map((e) => e.id), inRelease);
});

test('only entries in a published release of the same app leave the standalone list', async () => {
  const { db, sql } = setup();
  const released = addEntry(sql);
  const inDraft = addEntry(sql);
  const inOtherApp = addEntry(sql);
  addRelease(sql, { entries: [released] });
  addRelease(sql, { status: 'draft', entries: [inDraft] });
  addRelease(sql, { app: 2, entries: [inOtherApp] });
  addEntry(sql, { status: 'draft' });
  addEntry(sql, { app: 2 });

  const { entries } = await shown(db);
  assert.deepEqual(entries, [inDraft, inOtherApp]);
});

test('equal dates go to the higher id', async () => {
  const { db, sql } = setup();
  const a = addEntry(sql, { date: day(3) });
  const r = addRelease(sql, { date: day(3) });
  const b = addEntry(sql, { date: day(3) });
  setLimit(sql, '2');
  const { releases, entries } = await shown(db);
  assert.deepEqual({ releases, entries }, { releases: [r], entries: [b] });
  assert.ok(!entries.includes(a));
});

test('a date that cannot be read sorts last but is still shown when there is room', async () => {
  const { db, sql } = setup();
  const garbled = addEntry(sql, { date: 'soon' });
  const dated = addEntry(sql, { date: day(1) });
  const r = addRelease(sql, { date: day(2) });
  setLimit(sql, '3');
  assert.deepEqual(await shown(db).then(({ releases, entries }) => ({ releases, entries })), {
    releases: [r],
    entries: [garbled, dated],
  });
  setLimit(sql, '2');
  assert.deepEqual((await shown(db)).entries, [dated]);
});

test('standalone entries older than the oldest picked release are skipped, newer ones are not', async () => {
  // Most of this app's entries sit in releases, so the standalone pick is
  // bounded by the oldest release that makes the cut.
  const { db, sql } = setup();
  const before = addEntry(sql, { date: day(1) });
  const releases = [3, 4, 5, 6].map((d) => addRelease(sql, { date: day(d), entries: [addEntry(sql), addEntry(sql)] }));
  const between = addEntry(sql, { date: '2026-03-04 18:00:00' });
  const tieWithOldest = addEntry(sql, { date: day(4) });
  setLimit(sql, '4');
  const got = await shown(db);
  // Newest four: releases from 03-06, 03-05, then the 03-04 18:00 entry, then
  // the 03-04 12:00 tie, which goes to the entry's higher id.
  assert.deepEqual(got.releases, releases.slice(2));
  assert.deepEqual(got.entries, [between, tieWithOldest]);
  assert.ok(!got.entries.includes(before));
});

test('a stored value the SQL cannot use falls back the same way the form does', async () => {
  const { db, sql } = setup();
  for (let i = 0; i < 3; i++) addRelease(sql, { date: day(i + 1) });
  for (const [value, expected] of [['0', 1], ['abc', 3], ['2.5', 3], [' 2', 3], ['2', 2]] as const) {
    setLimit(sql, value);
    assert.equal((await shown(db)).releases.length, expected, `value ${JSON.stringify(value)}`);
    assert.equal(Math.min(parseItemLimit(value), 3), expected, `parseItemLimit agrees for ${JSON.stringify(value)}`);
  }
});

test('each app reads its own limit', async () => {
  const { db, sql } = setup();
  for (let i = 0; i < 4; i++) {
    addEntry(sql, { app: 1, date: day(i + 1) });
    addEntry(sql, { app: 2, date: day(i + 1) });
  }
  setLimit(sql, '1', 1);
  setLimit(sql, '3', 2);
  assert.equal((await shown(db, 1)).entries.length, 1);
  assert.equal((await shown(db, 2)).entries.length, 3);
});

test('a release beyond the limit is still served at its own link', async () => {
  const { db, sql } = setup();
  const oldEntry = addEntry(sql);
  const old = addRelease(sql, { date: day(1), entries: [oldEntry] });
  addRelease(sql, { date: day(2) });
  setLimit(sql, '1');
  assert.ok(!(await shown(db)).releases.includes(old));
  const { release } = await fetchReleasePageData(db, 1, `v${old}`);
  assert.equal(release?.id, old);
  assert.deepEqual(release?.entries.map((e) => e.id), [oldEntry]);
});

/** A seeded, varied history: mixed date formats, ties, unreadable dates, drafts, shared entries. */
function seedRandomHistory(sql: Sql, seed = 7) {
  const rnd = (n: number) => {
    // mulberry32: small, seeded, and even in its low bits.
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  const date = () => {
    const h = String(rnd(24)).padStart(2, '0');
    const m = String(rnd(3) * 20).padStart(2, '0');
    switch (rnd(7)) {
      case 0: return null;
      case 1: return `2026-03-0${1 + rnd(3)}T${h}:${m}:00Z`;
      case 2: return `2026-03-0${1 + rnd(3)}T${h}:${m}:00-08:00`;
      case 3: return `2026-03-0${1 + rnd(3)}T${h}:${m}:00.500+05:30`;
      case 4: return `2026-03-0${1 + rnd(3)}`;
      case 5: return rnd(4) === 0 ? 'not a date' : `2026-03-0${1 + rnd(3)} ${h}:${m}:00`;
      default: return `2026-03-0${1 + rnd(3)} ${h}:${m}:00`;
    }
  };
  const created = () => `2026-02-0${1 + rnd(9)} ${String(rnd(24)).padStart(2, '0')}:00:00`;
  const entryIds: number[] = [];
  for (let i = 0; i < 120; i++) entryIds.push(addEntry(sql, { created: created(), date: date(), status: rnd(5) ? 'published' : 'draft' }));
  for (let i = 0; i < 40; i++) {
    const linked = Array.from({ length: rnd(5) }, () => entryIds[rnd(entryIds.length)]);
    addRelease(sql, { created: created(), date: date(), status: rnd(4) ? 'published' : 'draft', entries: [...new Set(linked)] });
  }
}

/**
 * Every update of app 1 in public order, worked out the plain way: all of
 * them, sorted by displayed date (whole seconds, as datetime() keeps;
 * unreadable last), then higher id, then releases before entries.
 */
async function publicOrder(db: D1Database, sql: Sql): Promise<string[]> {
  setLimit(sql, String(MAX_PUBLIC_ITEM_LIMIT));
  const everything = (await shown(db)).data;
  assert.equal(everything.nextCursor, null, 'the test history fits on one maximum page');
  const time = (d: string) => {
    const t = parseStoredDate(d).getTime();
    return Number.isNaN(t) ? -Infinity : Math.floor(t / 1000);
  };
  return [
    ...everything.releases.map((r) => ({ key: `r${r.id}`, id: r.id, kind: 1, t: time(effectiveReleaseDate(r)) })),
    ...everything.standaloneEntries.map((e) => ({ key: `e${e.id}`, id: e.id, kind: 0, t: time(effectiveEntryDate(e)) })),
  ]
    .sort((a, b) => (b.t !== a.t ? b.t - a.t : b.id !== a.id ? b.id - a.id : b.kind - a.kind))
    .map((x) => x.key);
}

/** The updates on one page, as `r<id>` / `e<id>` keys in no particular order. */
const keysOf = (page: { releases: { id: number }[]; standaloneEntries: { id: number }[] }) => [
  ...page.releases.map((r) => `r${r.id}`),
  ...page.standaloneEntries.map((e) => `e${e.id}`),
];

test('the first page matches a straightforward sort of every update, across mixed date formats', async () => {
  const { db, sql } = setup();
  seedRandomHistory(sql);
  const ordered = await publicOrder(db, sql);

  // Enough of every kind for the comparison to mean something.
  assert.ok(ordered.filter((k) => k.startsWith('r')).length >= 20, 'releases');
  assert.ok(ordered.filter((k) => k.startsWith('e')).length >= 40, 'entries');
  const undated = (await shown(db)).data.standaloneEntries.filter((e) => Number.isNaN(parseStoredDate(effectiveEntryDate(e)).getTime()));
  assert.ok(undated.length > 0, 'some unreadable dates');

  for (const limit of [1, 2, 5, 13, 30, 60, 100]) {
    setLimit(sql, String(limit));
    const got = keysOf((await shown(db)).data).sort();
    assert.deepEqual(got, ordered.slice(0, limit).sort(), `limit ${limit}`);
  }
});

// ─── Pages ──────────────────────────────────────────────

test('a cursor survives the round trip through a page URL, and junk is refused', () => {
  const cursors: PageCursor[] = [
    { shownAt: '2026-03-04 12:00:00', kind: 'release', id: 123 },
    { shownAt: '1999-12-31 23:59:59', kind: 'entry', id: 1 },
    { shownAt: '', kind: 'entry', id: 98765 },
  ];
  for (const cursor of cursors) assert.deepEqual(parseCursor(formatCursor(cursor)), cursor);
  assert.equal(formatCursor(cursors[0]), '20260304120000r123');
  assert.equal(formatCursor(cursors[2]), 'e98765');
  for (const junk of ['', 'r', 'x1', 'r0', 'r01', '2026r1', '20260304120000x1', '20260304120000r1;', ' r1', 'r1234567890123456', null, undefined]) {
    assert.equal(parseCursor(junk), null, JSON.stringify(junk));
  }
});

/** Follow `nextCursor` from the first page to the last, collecting every page. */
async function walk(db: D1Database) {
  const pages: string[][] = [];
  let cursor: PageCursor | null = null;
  for (let guard = 0; guard < 1000; guard++) {
    const page = await fetchChangelogData(db, 1, cursor);
    pages.push(keysOf(page));
    if (!page.nextCursor) return pages;
    cursor = parseCursor(page.nextCursor);
    assert.ok(cursor, `cursor ${page.nextCursor} parses`);
  }
  throw new Error('pages never ended');
}

test('following the pages visits every update exactly once, in order', async () => {
  const { db, sql } = setup();
  seedRandomHistory(sql);
  const ordered = await publicOrder(db, sql);

  for (const size of [1, 3, 7, 25, ordered.length - 1, ordered.length]) {
    setLimit(sql, String(size));
    const pages = await walk(db);
    assert.equal(pages.length, Math.ceil(ordered.length / size), `size ${size}: page count`);
    pages.forEach((page, i) => {
      assert.deepEqual(page.sort(), ordered.slice(i * size, (i + 1) * size).sort(), `size ${size}: page ${i + 1}`);
    });
  }
});

test('pages work through a release-heavy history, where most entries sit in releases', async () => {
  const { db, sql } = setup();
  const loose: number[] = [];
  for (let d = 1; d <= 28; d++) {
    addRelease(sql, { date: day(d), entries: [addEntry(sql), addEntry(sql), addEntry(sql)] });
    if (d % 9 === 0) loose.push(addEntry(sql, { date: `2026-03-${String(d).padStart(2, '0')} 06:00:00` }));
  }
  const ordered = await publicOrder(db, sql);
  assert.equal(ordered.length, 28 + loose.length);
  setLimit(sql, '4');
  const pages = await walk(db);
  assert.equal(pages.length, Math.ceil(ordered.length / 4));
  pages.forEach((page, i) => assert.deepEqual(page.sort(), ordered.slice(i * 4, (i + 1) * 4).sort(), `page ${i + 1}`));
});

test('an older page keeps its updates when something new is published', async () => {
  const { db, sql } = setup();
  for (let d = 1; d <= 9; d++) addEntry(sql, { date: day(d) });
  setLimit(sql, '3');
  const first = await fetchChangelogData(db, 1);
  const cursor = parseCursor(first.nextCursor)!;
  const before = keysOf(await fetchChangelogData(db, 1, cursor)).sort();

  addEntry(sql, { date: day(20) });
  addRelease(sql, { date: day(21) });
  assert.deepEqual(keysOf(await fetchChangelogData(db, 1, cursor)).sort(), before);
  // The first page moved on, and its own next page now starts elsewhere.
  assert.notEqual((await fetchChangelogData(db, 1)).nextCursor, first.nextCursor);
});

test('the last page has no next page, and a cursor past the end is an empty page', async () => {
  const { db, sql } = setup();
  const a = addEntry(sql, { date: day(1) });
  addEntry(sql, { date: day(2) });
  setLimit(sql, '2');
  const only = await fetchChangelogData(db, 1);
  assert.equal(only.nextCursor, null);
  const past = await fetchChangelogData(db, 1, { shownAt: '2026-03-01 12:00:00', kind: 'entry', id: a });
  assert.deepEqual(keysOf(past), []);
  assert.equal(past.nextCursor, null);
});

test('releases and entries sharing an id and a date, and undated updates, page in a fixed order', async () => {
  // Releases and entries live in separate tables, so ids can coincide. Order:
  // date, then id, then the release before the entry.
  const { db, sql } = setup();
  for (const id of [5, 6, 7]) {
    addRelease(sql, { id, date: day(3) });
    addEntry(sql, { id, date: day(3) });
  }
  for (const id of [8, 9, 10]) {
    addRelease(sql, { id, date: 'soon' });
    addEntry(sql, { id, date: 'later' });
  }
  const want = ['r7', 'e7', 'r6', 'e6', 'r5', 'e5', 'r10', 'e10', 'r9', 'e9', 'r8', 'e8'];
  assert.deepEqual(await publicOrder(db, sql), want);
  for (const size of [1, 2, 5]) {
    setLimit(sql, String(size));
    const pages = await walk(db);
    pages.forEach((page, i) => assert.deepEqual(page.sort(), want.slice(i * size, (i + 1) * size).sort(), `size ${size}: page ${i + 1}`));
    assert.equal(pages.length, Math.ceil(want.length / size));
  }
});

// ─── Platforms ──────────────────────────────────────────

/** Follow `nextCursor` through one platform's pages, collecting every page. */
async function walkPlatform(db: D1Database, platform: string) {
  const pages: string[][] = [];
  let cursor: PageCursor | null = null;
  for (let guard = 0; guard < 1000; guard++) {
    const page = await fetchChangelogData(db, 1, cursor, platform);
    assert.ok(page, `platform ${platform} is known`);
    pages.push(keysOf(page));
    if (!page.nextCursor) return pages;
    cursor = parseCursor(page.nextCursor);
  }
  throw new Error('pages never ended');
}

test('the platform filter row appears only with two or more platforms', async () => {
  const { db, sql } = setup();
  addEntry(sql, { date: day(1) });
  addRelease(sql, { date: day(2) });
  assert.deepEqual((await shown(db)).data.platforms, []);
  assert.deepEqual(platformFilterRow((await shown(db)).data.platforms), [], 'no platforms, no row');

  addRelease(sql, { date: day(3), platform: 'Mac' });
  // Drafts and other apps don't count.
  addRelease(sql, { date: day(4), platform: 'Web', status: 'draft' });
  addRelease(sql, { app: 2, date: day(4), platform: 'Web' });
  const one = (await shown(db)).data.platforms;
  assert.deepEqual(one.map((p) => p.slug), ['mac']);
  assert.deepEqual(platformFilterRow(one), [], 'one platform, no row');

  addRelease(sql, { date: day(5), platform: 'iPhone & iPad' });
  const two = platformFilterRow((await shown(db)).data.platforms);
  assert.deepEqual(two.map((p) => [p.label, p.slug]), [['Mac', 'mac'], ['iPhone & iPad', 'iphone-ipad']]);
});

test('the filter row follows the managed order, whatever order releases came in', async () => {
  const { db, sql } = setup();
  // Added in this order, so this is their managed order.
  for (const name of ['Web', 'Mac', 'Worker', 'Linux']) platformIdFor(sql, 1, name);
  addRelease(sql, { date: day(1), platform: 'Worker' });
  addRelease(sql, { date: day(2), platform: 'Mac' });
  addRelease(sql, { date: day(4), platform: 'Web' });
  // Linux has only a draft, so readers aren't offered it.
  addRelease(sql, { date: day(6), platform: 'Linux', status: 'draft' });
  assert.deepEqual((await shown(db)).data.platforms.map((p) => p.label), ['Web', 'Mac', 'Worker']);

  // Reordered in the admin: Worker first.
  sql.exec("UPDATE platforms SET sort_order = CASE slug WHEN 'worker' THEN 0 WHEN 'web' THEN 1 WHEN 'mac' THEN 2 ELSE 3 END");
  assert.deepEqual((await shown(db)).data.platforms.map((p) => p.label), ['Worker', 'Web', 'Mac']);

  // Renamed: the label and slug follow.
  sql.exec("UPDATE platforms SET name = 'macOS', slug = 'macos' WHERE slug = 'mac'");
  assert.equal(await fetchChangelogData(db, 1, null, 'mac'), null, 'the old slug is gone');
  const macos = await fetchChangelogData(db, 1, null, 'macos');
  assert.equal(macos?.activePlatform?.label, 'macOS');
  assert.equal(macos?.releases[0].platform, 'macOS');
});

test('a platform filter pages through only that platform, with full pages, across interleaved releases', async () => {
  const { db, sql } = setup();
  const names = ['Web', 'Mac', 'iPhone & iPad', 'Worker'];
  const byPlatform = new Map<string, string[]>();
  // 60 releases cycling unevenly through the platforms, some sharing a date,
  // with standalone entries in between.
  for (let i = 0; i < 60; i++) {
    const platform = names[(i * 7) % 5 === 0 ? 1 : i % names.length];
    const id = addRelease(sql, { date: `2026-03-${String(1 + Math.floor(i / 3)).padStart(2, '0')} 12:00:00`, platform, entries: [addEntry(sql)] });
    const list = byPlatform.get(platform) ?? [];
    list.push(`r${id}`);
    byPlatform.set(platform, list);
    if (i % 4 === 0) addEntry(sql, { date: `2026-03-${String(1 + Math.floor(i / 3)).padStart(2, '0')} 08:00:00` });
  }
  addRelease(sql, { date: day(28), platform: 'Mac', status: 'draft' });
  addRelease(sql, { date: day(28), platform: 'Mac', app: 2 });

  const everything = await publicOrder(db, sql);
  for (const size of [1, 4, 7]) {
    setLimit(sql, String(size));
    for (const [label, ids] of byPlatform) {
      const slug = label === 'iPhone & iPad' ? 'iphone-ipad' : label.toLowerCase();
      // This platform's releases, in public order.
      const want = everything.filter((k) => ids.includes(k));
      const pages = await walkPlatform(db, slug);
      assert.equal(pages.length, Math.ceil(want.length / size), `${slug} size ${size}: page count`);
      pages.forEach((page, i) => {
        assert.deepEqual(page.sort(), want.slice(i * size, (i + 1) * size).sort(), `${slug} size ${size}: page ${i + 1}`);
      });
    }
  }
});

test('under a platform, standalone entries are hidden; under All they show', async () => {
  const { db, sql } = setup();
  const loose = addEntry(sql, { date: day(5) });
  const inRelease = addEntry(sql);
  const mac = addRelease(sql, { date: day(4), platform: 'Mac', entries: [inRelease] });
  addRelease(sql, { date: day(3), platform: 'Web' });
  const all = await fetchChangelogData(db, 1);
  assert.deepEqual(all.standaloneEntries.map((e) => e.id), [loose]);
  assert.equal(all.activePlatform, null);
  const filtered = await fetchChangelogData(db, 1, null, 'mac');
  assert.ok(filtered);
  assert.deepEqual(filtered.standaloneEntries, []);
  assert.deepEqual(filtered.releases.map((r) => r.id), [mac]);
  assert.deepEqual(filtered.releases[0].entries.map((e) => e.id), [inRelease]);
  assert.equal(filtered.activePlatform?.label, 'Mac');
  // The page still knows every platform, for the filter row.
  assert.deepEqual(filtered.platforms.map((p) => p.slug), ['mac', 'web']);
});

test('an unknown platform is null (a 404), and so is one with only drafts or in another app', async () => {
  const { db, sql } = setup();
  addRelease(sql, { date: day(1), platform: 'Mac' });
  addRelease(sql, { date: day(2), platform: 'Web', status: 'draft' });
  addRelease(sql, { app: 2, date: day(2), platform: 'Worker' });
  for (const junk of ['nope', 'web', 'worker', 'Mac', '', 'mac-', "mac' OR 1=1"]) {
    assert.equal(await fetchChangelogData(db, 1, null, junk), null, JSON.stringify(junk));
  }
  assert.ok(await fetchChangelogData(db, 1, null, 'mac'));
  assert.ok(await fetchChangelogData(db, 2, null, 'worker'));
});
