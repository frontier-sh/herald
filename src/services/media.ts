// Entry media: the ordered images attached to an entry (migration 0013).
//
// Media lives in its own table rather than in `content`, so the AI rewrite and
// the section/format code never see it. Only images this Herald serves can be
// attached: content images uploaded through `POST /api/images` or the admin
// editor, by the same app.

import type { EntryMedia } from '../db/schema';
import { getImageInfo, isContentImageKey } from './images';

/** Most images one entry can carry. */
export const MAX_ENTRY_MEDIA = 6;
const MAX_ALT_LENGTH = 1000;
const MAX_CAPTION_LENGTH = 1000;

/** One item of the `media` array accepted by the entry endpoints. */
export interface MediaInput {
  url: string;
  alt: string;
  caption: string | null;
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Shape-check a `media` payload: an array of at most MAX_ENTRY_MEDIA objects,
 * each with a string `url` and `alt` and an optional string `caption`. `null`
 * is an empty list. Says nothing yet about whether the URLs are acceptable —
 * that's resolveMedia().
 */
export function parseMediaInput(raw: unknown, field = 'media'): ParseResult<MediaInput[]> {
  if (raw === null) return { ok: true, value: [] };
  if (!Array.isArray(raw)) return { ok: false, error: `${field} must be an array` };
  if (raw.length > MAX_ENTRY_MEDIA) {
    return { ok: false, error: `${field} can hold at most ${MAX_ENTRY_MEDIA} images` };
  }
  const items: MediaInput[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as Record<string, unknown> | null;
    const at = `${field}[${i}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `${at} must be an object` };
    }
    if (typeof item.url !== 'string' || !item.url.trim()) {
      return { ok: false, error: `${at}.url is required` };
    }
    if (typeof item.alt !== 'string') {
      return { ok: false, error: `${at}.alt is required (use "" for a purely decorative image)` };
    }
    if (item.alt.length > MAX_ALT_LENGTH) {
      return { ok: false, error: `${at}.alt is longer than ${MAX_ALT_LENGTH} characters` };
    }
    let caption: string | null = null;
    if (item.caption !== undefined && item.caption !== null) {
      if (typeof item.caption !== 'string') {
        return { ok: false, error: `${at}.caption must be a string` };
      }
      if (item.caption.length > MAX_CAPTION_LENGTH) {
        return { ok: false, error: `${at}.caption is longer than ${MAX_CAPTION_LENGTH} characters` };
      }
      caption = item.caption.trim() || null;
    }
    items.push({ url: item.url.trim(), alt: item.alt.trim(), caption });
  }
  return { ok: true, value: items };
}

/**
 * The content-image key a media URL points at, or null when it isn't one of
 * this Herald's content images. Accepts the site-relative form (`/images/<key>`)
 * and absolute URLs on one of `origins`; brand images, other hosts, query
 * strings and fragments are all refused.
 */
export function contentImageKeyFromUrl(url: string, origins: string[]): string | null {
  let path: string;
  if (url.startsWith('/') && !url.startsWith('//')) {
    path = url;
  } else {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const allowed = new Set(origins.filter(Boolean).map((o) => normalizeOrigin(o)));
    if (!allowed.has(parsed.origin)) return null;
    if (parsed.search || parsed.hash || parsed.username || parsed.password) return null;
    path = parsed.pathname;
  }
  const match = /^\/images\/([^/?#]+)$/.exec(path);
  if (!match) return null;
  return isContentImageKey(match[1]) ? match[1] : null;
}

function normalizeOrigin(origin: string): string {
  try {
    return new URL(origin).origin;
  } catch {
    return origin.replace(/\/+$/, '');
  }
}

/** Record that an app uploaded a content image, so its entries may use it. */
export async function recordAppImage(db: D1Database, appId: number, key: string): Promise<void> {
  await db
    .prepare('INSERT OR IGNORE INTO app_images (app_id, key) VALUES (?, ?)')
    .bind(appId, key)
    .run();
}

/**
 * An app may attach an image it uploaded itself. Images uploaded before
 * ownership was recorded have no owner at all and stay usable by every app;
 * an image owned only by other apps is refused.
 */
async function appMayUseImage(db: D1Database, appId: number, key: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT
         EXISTS(SELECT 1 FROM app_images WHERE app_id = ? AND key = ?) AS own,
         EXISTS(SELECT 1 FROM app_images WHERE key = ?) AS any_owner`,
    )
    .bind(appId, key, key)
    .first<{ own: number; any_owner: number }>();
  return !!row?.own || !row?.any_owner;
}

/**
 * Turn validated input into storable media: every URL must be one of this
 * Herald's content images, uploaded by this app, and still present in the
 * bucket. The stored URL is the site-relative `/images/<key>` form, with the
 * image's pixel size when known.
 */
export async function resolveMedia(
  db: D1Database,
  bucket: R2Bucket,
  appId: number,
  items: MediaInput[],
  origins: string[],
  field = 'media',
): Promise<ParseResult<EntryMedia[]>> {
  const media: EntryMedia[] = [];
  for (let i = 0; i < items.length; i++) {
    const at = `${field}[${i}].url`;
    const key = contentImageKeyFromUrl(items[i].url, origins);
    if (!key) {
      return {
        ok: false,
        error: `${at} must be an image uploaded to this Herald (POST /api/images)`,
      };
    }
    if (!(await appMayUseImage(db, appId, key))) {
      return { ok: false, error: `${at} was not uploaded by this app` };
    }
    const info = await getImageInfo(bucket, key);
    if (!info) return { ok: false, error: `${at} does not exist` };
    media.push({
      url: `/images/${key}`,
      alt: items[i].alt,
      caption: items[i].caption,
      width: info.width,
      height: info.height,
    });
  }
  return { ok: true, value: media };
}

/** Parse then resolve in one step — what the API handlers call. */
export async function mediaFromPayload(
  db: D1Database,
  bucket: R2Bucket,
  appId: number,
  raw: unknown,
  origins: string[],
  field = 'media',
): Promise<ParseResult<EntryMedia[]>> {
  const parsed = parseMediaInput(raw, field);
  if (!parsed.ok) return parsed;
  return resolveMedia(db, bucket, appId, parsed.value, origins, field);
}

/** Replace an entry's media with `media`, in order. */
export async function setEntryMedia(
  db: D1Database,
  entryId: number,
  media: EntryMedia[],
): Promise<void> {
  const statements = [db.prepare('DELETE FROM entry_media WHERE entry_id = ?').bind(entryId)];
  media.forEach((m, position) => {
    statements.push(
      db
        .prepare(
          `INSERT INTO entry_media (entry_id, position, url, alt, caption, width, height)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(entryId, position, m.url, m.alt, m.caption, m.width, m.height),
    );
  });
  await db.batch(statements);
}

// D1 caps bound parameters per statement at 100.
const ID_CHUNK = 90;

/** Media for each of `entryIds`, in display order. Ids without media are absent. */
export async function getMediaForEntries(
  db: D1Database,
  entryIds: number[],
): Promise<Map<number, EntryMedia[]>> {
  const byEntry = new Map<number, EntryMedia[]>();
  const ids = [...new Set(entryIds)];
  for (let start = 0; start < ids.length; start += ID_CHUNK) {
    const chunk = ids.slice(start, start + ID_CHUNK);
    const rows = await db
      .prepare(
        `SELECT entry_id, url, alt, caption, width, height FROM entry_media
         WHERE entry_id IN (${chunk.map(() => '?').join(', ')})
         ORDER BY entry_id, position`,
      )
      .bind(...chunk)
      .all<EntryMedia & { entry_id: number }>();
    for (const { entry_id, ...m } of rows.results) {
      let list = byEntry.get(entry_id);
      if (!list) byEntry.set(entry_id, (list = []));
      list.push(m);
    }
  }
  return byEntry;
}

/** Each entry with its `media` list attached (empty when it has none). */
export async function attachMedia<T extends { id: number }>(
  db: D1Database,
  entries: T[],
): Promise<(T & { media: EntryMedia[] })[]> {
  if (entries.length === 0) return [];
  const byEntry = await getMediaForEntries(
    db,
    entries.map((e) => e.id),
  );
  return entries.map((e) => ({ ...e, media: byEntry.get(e.id) ?? [] }));
}

/** A stored (site-relative) media URL as an absolute one on `origin`. */
export function absoluteMediaUrl(url: string, origin: string): string {
  if (!url.startsWith('/') || url.startsWith('//')) return url;
  return `${origin.replace(/\/+$/, '')}${url}`;
}

/** The media list with absolute URLs, for anything served off-site. */
export function absoluteMedia(media: EntryMedia[], origin: string): EntryMedia[] {
  return media.map((m) => ({ ...m, url: absoluteMediaUrl(m.url, origin) }));
}

/** An entry whose media URLs are absolute on `origin`. */
export function withAbsoluteMedia<T extends { media?: EntryMedia[] }>(entry: T, origin: string): T {
  return entry.media ? { ...entry, media: absoluteMedia(entry.media, origin) } : entry;
}

/**
 * Rebuild an entry's media from the admin form's parallel `media_url`,
 * `media_alt` and `media_caption` fields. The form can only reorder, remove
 * and re-label images already on the entry, so any URL not in `existing` is
 * dropped, as is a repeat. Pixel sizes carry over from `existing`.
 */
export function mediaFromAdminForm(
  existing: EntryMedia[],
  urls: string[],
  alts: string[],
  captions: string[],
): EntryMedia[] {
  const byUrl = new Map(existing.map((m) => [m.url, m]));
  const seen = new Set<string>();
  const media: EntryMedia[] = [];
  urls.forEach((url, i) => {
    const current = byUrl.get(url);
    if (!current || seen.has(url)) return;
    seen.add(url);
    media.push({
      ...current,
      alt: (alts[i] ?? current.alt).trim().slice(0, MAX_ALT_LENGTH),
      caption: (captions[i] ?? '').trim().slice(0, MAX_CAPTION_LENGTH) || null,
    });
  });
  return media.slice(0, MAX_ENTRY_MEDIA);
}
