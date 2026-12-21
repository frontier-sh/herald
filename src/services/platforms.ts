// Platforms: the products one app ships (`Web`, `Mac`, `iPhone & iPad`), so
// readers can filter the public changelog by the one they use.
//
// Each app keeps its own list (the `platforms` table, migration 0015), managed
// under Platforms in the admin or through /api/platforms, and a release names
// one of them. The platform belongs to the release, not the entry: one change
// is one entry that can sit in several releases (web first, then Mac, then
// iPhone). URLs (`?platform=iphone-ipad`) use the slug platformSlug() derives
// from the name, stored beside it and unique per app.
//
// No imports, so the cache module can use it and it stays testable under
// `node --test`; the store functions take the database as an argument.

/** The longest platform name. */
export const MAX_PLATFORM_LENGTH = 40;

/**
 * The URL value of a platform name: lowercased, every run of characters
 * other than a-z and 0-9 turned into one `-`, and trimmed of `-` at both ends.
 * `iPhone & iPad` → `iphone-ipad`.
 */
export function platformSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * A submitted platform name, as it will be stored: trimmed. Refuses anything
 * that isn't a string, is empty, longer than MAX_PLATFORM_LENGTH, or has no
 * letter or digit to make a URL from.
 */
export function parsePlatformName(raw: unknown, field = 'name'): Parsed<string> {
  if (typeof raw !== 'string') return { ok: false, error: `${field} must be a string` };
  const value = raw.trim();
  if (!value) return { ok: false, error: `${field} is required` };
  if (value.length > MAX_PLATFORM_LENGTH) {
    return { ok: false, error: `${field} must be at most ${MAX_PLATFORM_LENGTH} characters` };
  }
  if (!platformSlug(value)) return { ok: false, error: `${field} must contain a letter or digit` };
  return { ok: true, value };
}

/** A platform as the public pages see it. */
export interface PlatformChoice {
  label: string;
  slug: string;
}

/** Platforms it takes before the public page offers a filter row. */
export const MIN_PLATFORMS_FOR_FILTER = 2;

/**
 * The platforms the public page's filter row offers after its "All": every
 * one of them from MIN_PLATFORMS_FOR_FILTER up, else none. One platform is
 * nothing to choose between, so apps that don't use platforms (or use one)
 * look exactly as they did before platforms existed.
 */
export function platformFilterRow<T extends Pick<PlatformChoice, 'slug'>>(platforms: T[]): T[] {
  return platforms.length >= MIN_PLATFORMS_FOR_FILTER ? platforms : [];
}

/** The query string that filters a public page to one platform, or ''. */
export function platformQuery(slug: string | null | undefined): string {
  return slug ? `?platform=${encodeURIComponent(slug)}` : '';
}

// ─── The store ──────────────────────────────────────────

/** One of an app's platforms. */
export interface Platform {
  id: number;
  app_id: number;
  name: string;
  slug: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

/** A platform with how many releases use it, for the admin list and the API. */
export interface PlatformWithCounts extends Platform {
  release_count: number;
  published_count: number;
}

/** The app's platforms in their managed order. */
export async function listPlatforms(db: D1Database, appId: number): Promise<PlatformWithCounts[]> {
  const result = await db
    .prepare(
      `SELECT p.*,
         (SELECT COUNT(*) FROM releases r WHERE r.app_id = p.app_id AND r.platform_id = p.id) AS release_count,
         (SELECT COUNT(*) FROM releases r
          WHERE r.app_id = p.app_id AND r.status = 'published' AND r.platform_id = p.id) AS published_count
       FROM platforms p
       WHERE p.app_id = ?
       ORDER BY p.sort_order, p.id`,
    )
    .bind(appId)
    .all<PlatformWithCounts>();
  return result.results;
}

export async function getPlatform(db: D1Database, appId: number, id: number): Promise<Platform | null> {
  return (
    (await db
      .prepare('SELECT * FROM platforms WHERE id = ? AND app_id = ?')
      .bind(id, appId)
      .first<Platform>()) ?? null
  );
}

/** The app's platform with this name or slug (`Mac`, `mac`, ` MAC `), if any. */
export async function findPlatform(db: D1Database, appId: number, nameOrSlug: string): Promise<Platform | null> {
  const slug = platformSlug(nameOrSlug);
  if (!slug) return null;
  return (
    (await db
      .prepare('SELECT * FROM platforms WHERE app_id = ? AND slug = ?')
      .bind(appId, slug)
      .first<Platform>()) ?? null
  );
}

async function slugTaken(db: D1Database, appId: number, slug: string, exceptId: number | null): Promise<Platform | null> {
  return (
    (await db
      .prepare('SELECT * FROM platforms WHERE app_id = ? AND slug = ? AND id IS NOT ?')
      .bind(appId, slug, exceptId)
      .first<Platform>()) ?? null
  );
}

const taken = (existing: Platform) =>
  `A platform called "${existing.name}" already exists; names must differ by more than case and punctuation`;

/** Add a platform at the end of the app's list. */
export async function createPlatform(db: D1Database, appId: number, rawName: unknown): Promise<Parsed<Platform>> {
  const name = parsePlatformName(rawName);
  if (!name.ok) return name;
  const slug = platformSlug(name.value);
  const existing = await slugTaken(db, appId, slug, null);
  if (existing) return { ok: false, error: taken(existing) };
  const created = await db
    .prepare(
      `INSERT INTO platforms (app_id, name, slug, sort_order)
       VALUES (?, ?, ?, (SELECT COALESCE(MAX(sort_order), -1) + 1 FROM platforms WHERE app_id = ?))
       RETURNING *`,
    )
    .bind(appId, name.value, slug, appId)
    .first<Platform>();
  return { ok: true, value: created! };
}

/**
 * Rename a platform. Its slug follows the name, so its public URLs move too:
 * the caller purges the old ones. Null when the platform isn't the app's.
 */
export async function renamePlatform(
  db: D1Database,
  appId: number,
  id: number,
  rawName: unknown,
): Promise<Parsed<{ before: Platform; after: Platform }> | null> {
  const before = await getPlatform(db, appId, id);
  if (!before) return null;
  const name = parsePlatformName(rawName);
  if (!name.ok) return name;
  const slug = platformSlug(name.value);
  const existing = await slugTaken(db, appId, slug, id);
  if (existing) return { ok: false, error: taken(existing) };
  const after = await db
    .prepare(
      `UPDATE platforms SET name = ?, slug = ?, updated_at = datetime('now')
       WHERE id = ? AND app_id = ? RETURNING *`,
    )
    .bind(name.value, slug, id, appId)
    .first<Platform>();
  return { ok: true, value: { before, after: after! } };
}

/**
 * Move a platform to `position` (0-based) in the app's list, shifting the
 * others; out-of-range positions clamp to the ends. False when it isn't the app's.
 */
export async function movePlatform(db: D1Database, appId: number, id: number, position: number): Promise<boolean> {
  const ids = (await listPlatforms(db, appId)).map((p) => p.id);
  const from = ids.indexOf(id);
  if (from === -1) return false;
  ids.splice(from, 1);
  ids.splice(Math.max(0, Math.min(Math.trunc(position), ids.length)), 0, id);
  await db.batch(
    ids.map((pid, i) =>
      db.prepare('UPDATE platforms SET sort_order = ? WHERE id = ? AND app_id = ?').bind(i, pid, appId),
    ),
  );
  return true;
}

/** Where a platform sits in the app's list (0-based), or -1. */
export async function platformPosition(db: D1Database, appId: number, id: number): Promise<number> {
  return (await listPlatforms(db, appId)).findIndex((p) => p.id === id);
}

/**
 * Delete a platform. Its releases move to `moveTo` (another of the app's
 * platforms, which merges the two) or are left with no platform. Returns the
 * versions of the releases it had, whose permalinks show its badge, or null
 * when either platform isn't the app's.
 */
export async function deletePlatform(
  db: D1Database,
  appId: number,
  id: number,
  moveTo: number | null = null,
): Promise<{ platform: Platform; versions: string[] } | null> {
  const platform = await getPlatform(db, appId, id);
  if (!platform || moveTo === id) return null;
  if (moveTo !== null && !(await getPlatform(db, appId, moveTo))) return null;
  const versions = await platformReleaseVersions(db, appId, id);
  await db.batch([
    db
      .prepare("UPDATE releases SET platform_id = ?, updated_at = datetime('now') WHERE app_id = ? AND platform_id = ?")
      .bind(moveTo, appId, id),
    db.prepare('DELETE FROM platforms WHERE id = ? AND app_id = ?').bind(id, appId),
  ]);
  return { platform, versions };
}

/** Versions of the app's releases on a platform: the permalinks showing its badge. */
export async function platformReleaseVersions(db: D1Database, appId: number, id: number): Promise<string[]> {
  const rows = await db
    .prepare('SELECT version FROM releases WHERE app_id = ? AND platform_id = ?')
    .bind(appId, id)
    .all<{ version: string }>();
  return rows.results.map((r) => r.version);
}

/**
 * The platform a release payload names: `null` or `""` for none, else the
 * name or slug of one of the app's platforms. Anything else is refused, so
 * releases only ever use the managed list.
 */
export async function resolvePlatformInput(
  db: D1Database,
  appId: number,
  raw: unknown,
  field = 'platform',
): Promise<Parsed<number | null>> {
  if (raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string') return { ok: false, error: `${field} must be a string or null` };
  if (!raw.trim()) return { ok: true, value: null };
  const platform = await findPlatform(db, appId, raw);
  if (!platform) {
    const names = (await listPlatforms(db, appId)).map((p) => p.name);
    const known = names.length ? ` Known platforms: ${names.join(', ')}.` : ' This app has no platforms yet.';
    return {
      ok: false,
      error: `Unknown ${field} "${raw.trim()}". Add it under Platforms in the admin or with POST /api/platforms first.${known}`,
    };
  }
  return { ok: true, value: platform.id };
}
