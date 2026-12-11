/**
 * Tests for the public item limit: how many updates (releases plus standalone
 * entries, newest first) the changelog, embed, embed.json and feed show.
 *
 * The pick happens in SQL, so these run the real queries against SQLite with
 * every migration applied (test/support/sqlite-d1.ts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PUBLIC_ITEM_LIMIT,
  MAX_PUBLIC_ITEM_LIMIT,
  PUBLIC_ITEM_LIMIT_SETTING,
  fetchChangelogData,
  fetchReleasePageData,
  parseItemLimit,
} from '../src/services/changelog-data.ts';
import { effectiveEntryDate, effectiveReleaseDate, parseStoredDate } from '../src/services/datetime.ts';
import { sqliteD1 } from './support/sqlite-d1.ts';

type Sql = ReturnType<typeof sqliteD1>['sql'];

function setup() {
  const { db, sql } = sqliteD1();
  sql.exec("INSERT INTO apps (id, slug, name, is_default) VALUES (2, 'other', 'Other', 0)");
  return { db, sql };
}

let nextId = 1000;
function addEntry(sql: Sql, o: { app?: number; status?: string; created?: string; date?: string | null } = {}): number {
  const id = nextId++;
  sql
    .prepare(
      `INSERT INTO entries (id, app_id, title, content, status, created_at, published_at, entry_date)
       VALUES (?, ?, ?, 'c', ?, ?, ?, ?)`,
    )
    .run(id, o.app ?? 1, `E${id}`, o.status ?? 'published', o.created ?? '2026-01-01 00:00:00', null, o.date ?? null);
  return id;
}

function addRelease(
  sql: Sql,
  o: { app?: number; status?: string; created?: string; date?: string | null; entries?: number[] } = {},
): number {
  const id = nextId++;
  sql
    .prepare(
      `INSERT INTO releases (id, app_id, version, status, created_at, published_at, release_date)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(id, o.app ?? 1, `v${id}`, o.status ?? 'published', o.created ?? '2026-01-01 00:00:00', null, o.date ?? null);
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

test('the SQL pick matches a straightforward sort of every update, across mixed date formats', async () => {
  // Many dates, many shapes, some ties and some unreadable: SQL must pick what
  // sorting every update by its displayed date (whole seconds, as datetime()
  // keeps), then by id, would.
  const { db, sql } = setup();
  let seed = 7;
  const rnd = (n: number) => {
    // mulberry32: small, seeded, and even in its low bits.
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (((t ^ (t >>> 14)) >>> 0) % n);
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

  setLimit(sql, String(MAX_PUBLIC_ITEM_LIMIT));
  const everything = (await shown(db)).data;
  const time = (d: string) => {
    const t = parseStoredDate(d).getTime();
    return Number.isNaN(t) ? -Infinity : Math.floor(t / 1000);
  };
  const ordered = [
    ...everything.releases.map((r) => ({ key: `r${r.id}`, id: r.id, t: time(effectiveReleaseDate(r)) })),
    ...everything.standaloneEntries.map((e) => ({ key: `e${e.id}`, id: e.id, t: time(effectiveEntryDate(e)) })),
  ].sort((a, b) => (b.t === a.t ? b.id - a.id : b.t - a.t));

  // Enough of every kind for the comparison to mean something.
  assert.ok(everything.releases.length >= 20, `${everything.releases.length} releases`);
  assert.ok(everything.standaloneEntries.length >= 40, `${everything.standaloneEntries.length} entries`);
  assert.ok(ordered.some((x) => x.t === -Infinity), 'some unreadable dates');

  for (const limit of [1, 2, 5, 13, 30, 60, 100]) {
    setLimit(sql, String(limit));
    const { releases, entries } = await shown(db);
    const got = [...releases.map((id) => `r${id}`), ...entries.map((id) => `e${id}`)].sort();
    const want = ordered.slice(0, limit).map((x) => x.key).sort();
    assert.deepEqual(got, want, `limit ${limit}`);
  }
});
