// The published content of one app's public changelog: what the changelog
// page, the embed widget, embed.json and the RSS feed all render.

import type { EntryMedia, EntryWithSection, Release } from '../db/schema';
import type { ReleaseWithEntries } from './releases';
import { resolveThemeId } from './themes';
import { platformChoices, type PlatformChoice, type PlatformRow } from './platforms';

export type { ReleaseWithEntries };

type EntryRow = Omit<EntryWithSection, 'media'>;
type ReleaseEntryRow = EntryRow & { _release_id: number };
type MediaRow = EntryMedia & { entry_id: number };

// ─── How much history a public page shows ───────────────

/**
 * App setting: how many updates (releases plus standalone entries, newest
 * first) the changelog, embed, embed.json and RSS feed show.
 */
export const PUBLIC_ITEM_LIMIT_SETTING = 'public_item_limit';

/**
 * Default number of updates shown. A render reads and ships only this much,
 * however long the history grows, so page weight, render CPU and D1 rows read
 * stay flat.
 */
export const DEFAULT_PUBLIC_ITEM_LIMIT = 100;

/** The most an app can be set to show. */
export const MAX_PUBLIC_ITEM_LIMIT = 500;

/**
 * The limit a stored or submitted value means: a whole number clamped to
 * 1..MAX_PUBLIC_ITEM_LIMIT, or the default when it is missing or not a number.
 * Mirrors ITEM_LIMIT_SQL, which applies the same rule inside the query.
 */
export function parseItemLimit(raw: string | null | undefined): number {
  const value = raw ?? '';
  if (!/^\d+$/.test(value)) return DEFAULT_PUBLIC_ITEM_LIMIT;
  return Math.min(Math.max(Number(value), 1), MAX_PUBLIC_ITEM_LIMIT);
}

/**
 * The app's item limit, computed in SQL so the page needs no separate settings
 * read before its batch. `?1` is the app id.
 */
const ITEM_LIMIT_SQL = `COALESCE(
  (SELECT MIN(MAX(CAST(value AS INTEGER), 1), ${MAX_PUBLIC_ITEM_LIMIT})
   FROM app_settings
   WHERE app_id = ?1 AND key = '${PUBLIC_ITEM_LIMIT_SETTING}'
     AND value GLOB '[0-9]*' AND value NOT GLOB '*[^0-9]*'),
  ${DEFAULT_PUBLIC_ITEM_LIMIT})`;

// ─── Pages of updates ───────────────────────────────────
//
// Public pages list updates — published releases and standalone entries
// together — newest first by the date the page shows: release_date /
// entry_date, else published_at, else created_at. Dates are stored in mixed
// formats (some with a UTC offset), so they are compared through datetime(),
// which normalises to UTC the way parseStoredDate() does. A date it can't read
// is NULL and sorts after every dated update. Equal dates go to the higher id,
// then releases before entries.
//
// Pages are keyset-paginated: a page is the `limit` updates that come after a
// cursor, the last update of the page before. That keeps every page one
// bounded read however deep it is, and keeps a page's contents put when new
// updates are published, so older pages can sit in the cache without a purge.

/** Where a page starts: just after this update in the public order. */
export interface PageCursor {
  /** The update's datetime() value ('YYYY-MM-DD HH:MM:SS'), or '' when unreadable. */
  shownAt: string;
  kind: 'release' | 'entry';
  id: number;
}

// Bound as ?2..?4. The first page uses a cursor after everything: '~' sorts
// after any datetime() value.
const FIRST_PAGE: PageCursor = { shownAt: '~', kind: 'entry', id: 0 };

/**
 * A cursor as it appears in a page URL (`?before=`): the date as 14 digits
 * (empty when unreadable), `r` or `e`, and the id — e.g. `20260304120000r123`.
 */
export function formatCursor(cursor: PageCursor): string {
  return `${cursor.shownAt.replace(/\D/g, '')}${cursor.kind === 'release' ? 'r' : 'e'}${cursor.id}`;
}

/** The cursor a `?before=` value names, or null when it isn't one. */
export function parseCursor(raw: string | null | undefined): PageCursor | null {
  const m = /^(?:(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2}))?([re])([1-9]\d{0,14})$/.exec(raw ?? '');
  if (!m) return null;
  const [, y, mo, d, h, mi, sec, kind, id] = m;
  return {
    shownAt: y ? `${y}-${mo}-${d} ${h}:${mi}:${sec}` : '',
    kind: kind === 'r' ? 'release' : 'entry',
    id: Number(id),
  };
}

// Each walk below runs over an index from migration 0014 (the expressions
// match it exactly), bounded above by the cursor, so a page reads roughly as
// many rows as it shows:
// - release_candidates / undated_releases: the next `limit + 1` releases.
// - entry_candidates: the next `limit + 1` standalone entries, no older than
//   the oldest of those releases when there are that many. Without that bound
//   an app whose entries nearly all sit in releases (the common case for
//   GitHub-driven changelogs) would walk its whole history looking for
//   standalone ones that could never make the page.
// - undated_entries: standalone entries with an unreadable date, which can
//   only make the page when there is no such bound.
// page_plus is the page and the update after it (whether there's a next
// page); picked is the page itself.
//
// A standalone entry is a published entry in no published release of the app,
// matching how the page has always split them. CROSS JOIN keeps SQLite driving
// that check from release_entries(entry_id) rather than scanning every release
// per entry.
const RELEASE_SHOWN_AT = 'datetime(COALESCE(release_date, published_at, created_at))';
const ENTRY_SHOWN_AT = 'datetime(COALESCE(e.entry_date, e.published_at, e.created_at))';
const STANDALONE = `e.app_id = ?1 AND e.status = 'published'
      AND NOT EXISTS (
        SELECT 1 FROM release_entries re CROSS JOIN releases r ON r.id = re.release_id
        WHERE re.entry_id = e.id AND r.app_id = ?1 AND r.status = 'published')`;
const PAGE_SIZE_PLUS_ONE = `(${ITEM_LIMIT_SQL} + 1)`;
// After the cursor (?2 date, ?3 kind, ?4 id) in the public order, for an
// update of the given kind whose date is at most the cursor's.
const AFTER_CURSOR = (shownAt: string, id: string, kind: string) =>
  `(${shownAt} < ?2 OR ${id} < ?4 OR (${id} = ?4 AND '${kind}' < ?3))`;
const ORDER = `COALESCE(shown_at, '') DESC, id DESC, kind DESC`;

/**
 * The page pick, unfiltered (`platformLabels` 0) or filtered to releases whose
 * platform is one of `platformLabels` labels, bound as ?5 onwards (labels that
 * share a slug, see platformChoices). Filtering happens here, inside the walk,
 * so a filtered page is still `limit` updates long and its cursor still points
 * at the right next page. Under a platform, standalone entries belong to no
 * release and so to no platform: the entry walks are switched off.
 *
 * With one label (the usual case) the release walks run over
 * idx_releases_platform_order from migration 0015 instead of 0014's index.
 */
function pickedSql(platformLabels: number): string {
  const filtered = platformLabels > 0;
  const placeholders = Array.from({ length: platformLabels }, (_, i) => `?${i + 5}`).join(', ');
  const releaseFilter = filtered ? `AND platform IN (${placeholders})` : '';
  const entryFilter = filtered ? 'AND 0' : '';
  return `
  release_candidates AS (
    SELECT id, ${RELEASE_SHOWN_AT} AS shown_at
    FROM releases
    WHERE app_id = ?1 AND status = 'published' ${releaseFilter}
      AND ${RELEASE_SHOWN_AT} <= ?2
      AND ${AFTER_CURSOR(RELEASE_SHOWN_AT, 'id', 'release')}
    ORDER BY shown_at DESC, id DESC
    LIMIT ${PAGE_SIZE_PLUS_ONE}),
  undated_releases AS (
    SELECT id, NULL AS shown_at
    FROM releases
    WHERE app_id = ?1 AND status = 'published' ${releaseFilter} AND ${RELEASE_SHOWN_AT} IS NULL
      AND ${AFTER_CURSOR("''", 'id', 'release')}
    ORDER BY id DESC
    LIMIT ${PAGE_SIZE_PLUS_ONE}),
  entry_cutoff AS (
    SELECT CASE WHEN COUNT(*) >= ${PAGE_SIZE_PLUS_ONE} THEN MIN(shown_at) END AS shown_at
    FROM release_candidates),
  entry_candidates AS (
    SELECT e.id, ${ENTRY_SHOWN_AT} AS shown_at
    FROM entries e
    WHERE ${ENTRY_SHOWN_AT} >= COALESCE((SELECT shown_at FROM entry_cutoff), '') ${entryFilter}
      AND ${ENTRY_SHOWN_AT} <= ?2
      AND ${AFTER_CURSOR(ENTRY_SHOWN_AT, 'e.id', 'entry')}
      AND ${STANDALONE}
    ORDER BY shown_at DESC, e.id DESC
    LIMIT ${PAGE_SIZE_PLUS_ONE}),
  undated_entries AS (
    SELECT e.id, NULL AS shown_at
    FROM entries e
    WHERE ${ENTRY_SHOWN_AT} IS NULL AND (SELECT shown_at FROM entry_cutoff) IS NULL ${entryFilter}
      AND ${AFTER_CURSOR("''", 'e.id', 'entry')}
      AND ${STANDALONE}
    ORDER BY e.id DESC
    LIMIT ${PAGE_SIZE_PLUS_ONE}),
  page_plus AS MATERIALIZED (
    SELECT kind, id, shown_at FROM (
      SELECT 'release' AS kind, id, shown_at FROM release_candidates
      UNION ALL
      SELECT 'release' AS kind, id, shown_at FROM undated_releases
      UNION ALL
      SELECT 'entry' AS kind, id, shown_at FROM entry_candidates
      UNION ALL
      SELECT 'entry' AS kind, id, shown_at FROM undated_entries)
    ORDER BY ${ORDER}
    LIMIT ${PAGE_SIZE_PLUS_ONE}),
  picked AS (
    SELECT kind, id, shown_at FROM page_plus ORDER BY ${ORDER} LIMIT ${ITEM_LIMIT_SQL}),
  picked_releases AS (SELECT id FROM picked WHERE kind = 'release'),
  picked_standalone AS (SELECT id FROM picked WHERE kind = 'entry')`;
}

/**
 * Each platform label of the app's published releases, with its newest
 * release (see platformChoices). Runs over idx_releases_platform_order alone.
 */
const PLATFORM_ROWS_SQL = `
  SELECT platform, MAX(shown_at) AS latest, MAX(id) AS latest_id
  FROM (
    SELECT platform, ${RELEASE_SHOWN_AT} AS shown_at, id
    FROM releases
    WHERE app_id = ?1 AND status = 'published' AND platform IS NOT NULL)
  GROUP BY platform`;

/** The platforms of an app's published releases, newest first. */
export async function readPlatformChoices(db: D1Database, appId: number): Promise<PlatformChoice[]> {
  const rows = await db.prepare(PLATFORM_ROWS_SQL).bind(appId).all<PlatformRow>();
  return platformChoices(rows.results);
}

/** The rows one changelog render needs, as read from D1. */
export interface ChangelogRows {
  settings: { key: string; value: string | null }[];
  /** The published releases among the newest updates, newest created first. */
  releases: Release[];
  /** Entries of those releases, grouped by release and in release order. */
  releaseEntries: ReleaseEntryRow[];
  /** The standalone entries among the newest updates, newest created first. */
  standaloneEntries: EntryRow[];
  /** Media of every entry above, by entry and in display order. */
  media: MediaRow[];
  /** The page in public order, plus the first update of the next page if any. */
  order: { kind: 'release' | 'entry'; id: number; shown_at: string | null }[];
  /** Each platform label of the app's published releases (see platformChoices). */
  platforms: PlatformRow[];
}

/**
 * Read what a changelog render needs in one D1 round trip.
 *
 * A cache miss in a data centre far from the database pays the full round-trip
 * time for every sequential query, so this is a single batch rather than one
 * query per release. Only one page of updates (the app's item limit) is read:
 * the first, or the one after `cursor`.
 */
export async function readChangelogRows(
  db: D1Database,
  appId: number,
  cursor: PageCursor | null = null,
  platformLabels: string[] = [],
): Promise<ChangelogRows> {
  const { shownAt, kind, id } = cursor ?? FIRST_PAGE;
  const binds = [appId, shownAt, kind, id, ...platformLabels] as const;
  const PICKED = pickedSql(platformLabels.length);
  const [settings, platforms, releases, releaseEntries, standaloneEntries, media, order] = await db.batch<any>([
    db.prepare('SELECT key, value FROM app_settings WHERE app_id = ?1').bind(appId),
    db.prepare(PLATFORM_ROWS_SQL).bind(appId),
    db
      .prepare(
        `WITH ${PICKED}
         SELECT * FROM releases WHERE id IN (SELECT id FROM picked_releases)
         ORDER BY created_at DESC, id DESC`,
      )
      .bind(...binds),
    // Same rows and order as getRelease, for every picked release at once.
    // CROSS JOIN fixes the join order: left to choose, SQLite walks every entry
    // of the app and probes each picked release for it, which at 10k entries
    // reads millions of rows to return a few thousand.
    db
      .prepare(
        `WITH ${PICKED}
         SELECT re.release_id AS _release_id, e.*, s.name AS section_name
         FROM picked_releases p
         CROSS JOIN release_entries re ON re.release_id = p.id
         CROSS JOIN entries e ON e.id = re.entry_id
         LEFT JOIN sections s ON e.section_id = s.id AND s.app_id = e.app_id
         WHERE e.app_id = ?1
         ORDER BY re.release_id, re.sort_order ASC`,
      )
      .bind(...binds),
    db
      .prepare(
        `WITH ${PICKED}
         SELECT e.*, s.name AS section_name
         FROM entries e
         LEFT JOIN sections s ON e.section_id = s.id AND s.app_id = e.app_id
         WHERE e.id IN (SELECT id FROM picked_standalone)
         ORDER BY e.created_at DESC, e.id DESC`,
      )
      .bind(...binds),
    // Media for both sets of entries above.
    db
      .prepare(
        `WITH ${PICKED}
         , shown(id) AS (
           SELECT re.entry_id FROM picked_releases p
           CROSS JOIN release_entries re ON re.release_id = p.id
           UNION
           SELECT id FROM picked_standalone)
         SELECT m.entry_id, m.url, m.alt, m.caption, m.width, m.height
         FROM shown CROSS JOIN entry_media m ON m.entry_id = shown.id
         ORDER BY m.entry_id, m.position`,
      )
      .bind(...binds),
    db
      .prepare(`WITH ${PICKED} SELECT kind, id, shown_at FROM page_plus ORDER BY ${ORDER}`)
      .bind(...binds),
  ]);
  return {
    settings: settings.results,
    releases: releases.results,
    releaseEntries: releaseEntries.results,
    standaloneEntries: standaloneEntries.results,
    media: media.results,
    order: order.results,
    platforms: platforms.results,
  };
}

/** Attach each entry's media from rows ordered by entry and position. */
function mediaAttacher(media: MediaRow[]): (e: EntryRow) => EntryWithSection {
  const byEntry = new Map<number, EntryMedia[]>();
  for (const { entry_id, ...m } of media) {
    let list = byEntry.get(entry_id);
    if (!list) byEntry.set(entry_id, (list = []));
    list.push(m);
  }
  return (e) => ({ ...e, media: byEntry.get(e.id) ?? [] });
}

function settingsMap(rows: { key: string; value: string | null }[]): Record<string, string> {
  const settings: Record<string, string> = {};
  for (const row of rows) settings[row.key] = row.value ?? '';
  return settings;
}

/**
 * Turn the rows into the shape the public views render. Pure; no I/O.
 * `platform` is the slug the page is filtered to, if any.
 */
export function assembleChangelog(rows: ChangelogRows, platform: string | null = null) {
  const settings = settingsMap(rows.settings);
  const projectName = settings['project_name'] || 'Changelog';
  const projectDescription = settings['project_description'] || '';

  const withMedia = mediaAttacher(rows.media);

  const entriesByRelease = new Map<number, EntryWithSection[]>();
  for (const { _release_id, ...entry } of rows.releaseEntries) {
    let list = entriesByRelease.get(_release_id);
    if (!list) entriesByRelease.set(_release_id, (list = []));
    list.push(withMedia(entry));
  }

  const releases: ReleaseWithEntries[] = rows.releases.map((r) => ({
    ...r,
    entries: entriesByRelease.get(r.id) ?? [],
  }));

  releases.sort((a, b) => {
    const dateA = a.published_at || a.created_at;
    const dateB = b.published_at || b.created_at;
    return new Date(dateB).getTime() - new Date(dateA).getTime();
  });

  const standaloneEntries: EntryWithSection[] = rows.standaloneEntries.map(withMedia);

  // The batch read one update past the page; if it's there, the next page
  // starts after this page's last update.
  const pageSize = parseItemLimit(settings[PUBLIC_ITEM_LIMIT_SETTING]);
  const last = rows.order.length > pageSize ? rows.order[pageSize - 1] : null;
  const nextCursor = last ? formatCursor({ shownAt: last.shown_at ?? '', kind: last.kind, id: last.id }) : null;

  const logoKey = settings['logo_image_key'] || '';
  const faviconKey = settings['favicon_image_key'] || '';
  const logoUrl = logoKey ? `/images/${logoKey}` : null;
  const faviconUrl = faviconKey ? `/images/${faviconKey}` : null;
  const entryGrouping = (settings['entry_grouping'] as 'category' | 'section') || 'category';

  const theme = resolveThemeId(settings['theme']);
  const primaryColor = settings['primary_color'] || '';
  const timezone = settings['timezone'] || 'UTC';
  const dateGrouping = (settings['date_grouping'] as 'day' | 'month') || 'day';
  const showTitle = settings['show_title'] !== 'false';
  const showDescription = settings['show_description'] !== 'false';
  const hideAttribution = settings['hide_attribution'] === 'true';

  // Every platform of the app, for the filter row (shown from two up) and
  // the one this page is filtered to.
  const platforms = platformChoices(rows.platforms ?? []);
  const activePlatform = platform ? platforms.find((p) => p.slug === platform) ?? null : null;

  return { platforms, activePlatform, projectName, projectDescription, releases, standaloneEntries, nextCursor, logoUrl, faviconUrl, entryGrouping, theme, primaryColor, timezone, dateGrouping, showTitle, showDescription, hideAttribution };
}

export type ChangelogData = ReturnType<typeof assembleChangelog>;

/**
 * One page of an app's public changelog: the first, or the one after `cursor`,
 * of every update or (`platform`, a slug) of one platform's releases. Null
 * when the app has no published release on that platform, which the routes
 * answer with a 404.
 *
 * Unfiltered, this is the single batch readChangelogRows describes. Filtered,
 * the slug first has to be turned into the stored labels it stands for
 * (labels are stored as typed, and SQL can't derive a slug), which costs one
 * small indexed query before the batch. That is paid only on a cache miss of
 * a filtered page, and it means an unknown slug costs one query, not a render.
 */
export async function fetchChangelogData(db: D1Database, appId: number, cursor?: PageCursor | null): Promise<ChangelogData>;
export async function fetchChangelogData(
  db: D1Database,
  appId: number,
  cursor: PageCursor | null,
  platform: string | null,
): Promise<ChangelogData | null>;
export async function fetchChangelogData(
  db: D1Database,
  appId: number,
  cursor: PageCursor | null = null,
  platform: string | null = null,
): Promise<ChangelogData | null> {
  if (platform === null) return assembleChangelog(await readChangelogRows(db, appId, cursor));
  const choice = (await readPlatformChoices(db, appId)).find((p) => p.slug === platform);
  if (!choice) return null;
  return assembleChangelog(await readChangelogRows(db, appId, cursor, choice.labels), platform);
}

/**
 * One release with its entries and media, plus the app's settings, for the
 * release permalink page — in one D1 round trip, for the same reason as
 * readChangelogRows. Returns the release whatever its status; the caller
 * decides whether to show it. Same rows as getReleaseByVersion + getRelease.
 */
export async function fetchReleasePageData(
  db: D1Database,
  appId: number,
  version: string,
): Promise<{ release: ReleaseWithEntries | null; settings: Record<string, string> }> {
  const [release, entries, media, settings] = await db.batch<any>([
    db.prepare('SELECT * FROM releases WHERE app_id = ? AND version = ?').bind(appId, version),
    db
      .prepare(
        `SELECT e.*, s.name AS section_name
         FROM release_entries re
         INNER JOIN releases r ON r.id = re.release_id
         INNER JOIN entries e ON e.id = re.entry_id
         LEFT JOIN sections s ON e.section_id = s.id AND s.app_id = e.app_id
         WHERE r.app_id = ? AND r.version = ? AND e.app_id = ?
         ORDER BY re.sort_order ASC`,
      )
      .bind(appId, version, appId),
    db
      .prepare(
        `SELECT m.entry_id, m.url, m.alt, m.caption, m.width, m.height
         FROM entry_media m
         WHERE m.entry_id IN (
           SELECT re.entry_id FROM release_entries re
           INNER JOIN releases r ON r.id = re.release_id
           WHERE r.app_id = ? AND r.version = ?
         )
         ORDER BY m.entry_id, m.position`,
      )
      .bind(appId, version),
    db.prepare('SELECT key, value FROM app_settings WHERE app_id = ?').bind(appId),
  ]);
  const row = (release.results as Release[])[0];
  const withMedia = mediaAttacher(media.results);
  return {
    release: row ? { ...row, entries: (entries.results as EntryRow[]).map(withMedia) } : null,
    settings: settingsMap(settings.results),
  };
}
