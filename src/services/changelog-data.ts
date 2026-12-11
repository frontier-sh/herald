// The published content of one app's public changelog: what the changelog
// page, the embed widget, embed.json and the RSS feed all render.

import type { EntryMedia, EntryWithSection, Release } from '../db/schema';
import type { ReleaseWithEntries } from './releases';
import { resolveThemeId } from './themes';

export type { ReleaseWithEntries };

type EntryRow = Omit<EntryWithSection, 'media'>;
type ReleaseEntryRow = EntryRow & { _release_id: number };
type MediaRow = EntryMedia & { entry_id: number };

/** The rows one changelog render needs, as read from D1. */
export interface ChangelogRows {
  settings: { key: string; value: string | null }[];
  /** Published releases, newest created first. */
  releases: Release[];
  /** Entries of published releases, grouped by release and in release order. */
  releaseEntries: ReleaseEntryRow[];
  /** Published entries, newest created first. */
  publishedEntries: EntryRow[];
  /** Media of every entry above, by entry and in display order. */
  media: MediaRow[];
}

/**
 * Read everything a changelog render needs in one D1 round trip.
 *
 * A cache miss in a data centre far from the database pays the full round-trip
 * time for every sequential query, so this is a single batch rather than one
 * query per release. It returns the same rows listReleases, getRelease,
 * listEntries and getAllAppSettings would.
 */
export async function readChangelogRows(db: D1Database, appId: number): Promise<ChangelogRows> {
  const [settings, releases, releaseEntries, publishedEntries, media] = await db.batch<any>([
    db.prepare('SELECT key, value FROM app_settings WHERE app_id = ?').bind(appId),
    db
      .prepare(
        `SELECT * FROM releases WHERE app_id = ? AND status = 'published'
         ORDER BY created_at DESC`,
      )
      .bind(appId),
    // Same rows and order as getRelease, for every published release at once.
    db
      .prepare(
        `SELECT re.release_id AS _release_id, e.*, s.name AS section_name
         FROM release_entries re
         INNER JOIN releases r ON r.id = re.release_id
         INNER JOIN entries e ON e.id = re.entry_id
         LEFT JOIN sections s ON e.section_id = s.id AND s.app_id = e.app_id
         WHERE r.app_id = ? AND r.status = 'published' AND e.app_id = ?
         ORDER BY re.release_id, re.sort_order ASC`,
      )
      .bind(appId, appId),
    // Same rows and order as listEntries(db, appId, { status: 'published' }).
    db
      .prepare(
        `SELECT e.*, s.name AS section_name
         FROM entries e
         LEFT JOIN sections s ON e.section_id = s.id AND s.app_id = e.app_id
         WHERE e.app_id = ? AND e.status = 'published'
         ORDER BY e.created_at DESC`,
      )
      .bind(appId),
    // Media for both sets of entries above.
    db
      .prepare(
        `SELECT m.entry_id, m.url, m.alt, m.caption, m.width, m.height
         FROM entry_media m
         WHERE m.entry_id IN (
           SELECT id FROM entries WHERE app_id = ? AND status = 'published'
           UNION
           SELECT re.entry_id FROM release_entries re
           INNER JOIN releases r ON r.id = re.release_id
           WHERE r.app_id = ? AND r.status = 'published'
         )
         ORDER BY m.entry_id, m.position`,
      )
      .bind(appId, appId),
  ]);
  return {
    settings: settings.results,
    releases: releases.results,
    releaseEntries: releaseEntries.results,
    publishedEntries: publishedEntries.results,
    media: media.results,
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

/** Turn the rows into the shape the public views render. Pure; no I/O. */
export function assembleChangelog(rows: ChangelogRows) {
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

  const releaseEntryIds = new Set<number>();
  for (const r of releases) {
    for (const e of r.entries) {
      releaseEntryIds.add(e.id);
    }
  }
  const standaloneEntries: EntryWithSection[] = rows.publishedEntries
    .filter((e) => !releaseEntryIds.has(e.id))
    .map(withMedia);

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

  return { projectName, projectDescription, releases, standaloneEntries, logoUrl, faviconUrl, entryGrouping, theme, primaryColor, timezone, dateGrouping, showTitle, showDescription, hideAttribution };
}

export async function fetchChangelogData(db: D1Database, appId: number) {
  return assembleChangelog(await readChangelogRows(db, appId));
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
