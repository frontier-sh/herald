import type { Release, ReleaseStatus, EntryWithSection } from '../db/schema';
import { attachMedia } from './media';

export interface ListReleasesFilters {
  status?: ReleaseStatus;
}

export interface CreateReleaseData {
  version: string;
  title?: string;
  summary?: string;
  /** Editable release date (canonical UTC string). */
  release_date?: string;
  /** Platform label, already validated by parsePlatformInput. */
  platform?: string | null;
}

export interface UpdateReleaseData {
  version?: string;
  title?: string;
  summary?: string;
  status?: ReleaseStatus;
  /** Editable release date (canonical UTC string). */
  release_date?: string;
  /** Platform label, already validated by parsePlatformInput; null clears it. */
  platform?: string | null;
}

export interface ReleaseWithEntries extends Release {
  entries: EntryWithSection[];
  entry_count?: number;
}

export async function listReleases(
  db: D1Database,
  appId: number,
  filters?: ListReleasesFilters,
): Promise<(Release & { entry_count: number })[]> {
  const conditions: string[] = ['r.app_id = ?'];
  const params: unknown[] = [appId];

  if (filters?.status) {
    conditions.push('r.status = ?');
    params.push(filters.status);
  }

  let sql = `
    SELECT r.*,
      (SELECT COUNT(*) FROM release_entries re WHERE re.release_id = r.id) AS entry_count
    FROM releases r`;

  sql += ' WHERE ' + conditions.join(' AND ');
  sql += ' ORDER BY r.created_at DESC';

  const result = await db
    .prepare(sql)
    .bind(...params)
    .all<Release & { entry_count: number }>();
  return result.results;
}

/** Versions are unique per app, so the lookup must be app-scoped too. */
export async function getReleaseByVersion(
  db: D1Database,
  appId: number,
  version: string,
): Promise<Release | null> {
  const result = await db
    .prepare('SELECT * FROM releases WHERE app_id = ? AND version = ?')
    .bind(appId, version)
    .first<Release>();
  return result ?? null;
}

/**
 * Entry-driven, so scoping comes from the join rather than a parameter: the
 * release must belong to the same app as the entry.
 */
export async function getReleaseVersionsForEntry(
  db: D1Database,
  entryId: number,
): Promise<string[]> {
  const result = await db
    .prepare(
      `SELECT r.version FROM releases r
       INNER JOIN release_entries re ON re.release_id = r.id
       INNER JOIN entries e ON e.id = re.entry_id
       WHERE re.entry_id = ? AND r.app_id = e.app_id`,
    )
    .bind(entryId)
    .all<{ version: string }>();
  return result.results.map((r) => r.version);
}

export async function appendEntriesToRelease(
  db: D1Database,
  appId: number,
  releaseId: number,
  entryIds: number[],
): Promise<void> {
  if (entryIds.length === 0) return;

  // Both sides must belong to the app, so a release never picks up another
  // app's entries (the SELECT yields no row when either check fails).
  const release = await db
    .prepare('SELECT id FROM releases WHERE id = ? AND app_id = ?')
    .bind(releaseId, appId)
    .first<{ id: number }>();
  if (!release) return;

  const max = await db
    .prepare('SELECT COALESCE(MAX(sort_order), -1) AS max_order FROM release_entries WHERE release_id = ?')
    .bind(releaseId)
    .first<{ max_order: number }>();
  let next = (max?.max_order ?? -1) + 1;

  for (const entryId of entryIds) {
    // The insert re-checks both sides itself, so it can never write a row that
    // pairs a release with an entry from another app.
    await db
      .prepare(
        `INSERT OR IGNORE INTO release_entries (release_id, entry_id, sort_order)
         SELECT r.id, e.id, ? FROM releases r, entries e
         WHERE r.id = ? AND r.app_id = ? AND e.id = ? AND e.app_id = ?`,
      )
      .bind(next, releaseId, appId, entryId, appId)
      .run();
    next += 1;
  }
}

export async function getRelease(
  db: D1Database,
  appId: number,
  id: number,
): Promise<ReleaseWithEntries | null> {
  const release = await db
    .prepare('SELECT * FROM releases WHERE id = ? AND app_id = ?')
    .bind(id, appId)
    .first<Release>();

  if (!release) return null;

  const entries = await db
    .prepare(
      `SELECT e.*, s.name AS section_name FROM entries e
       INNER JOIN release_entries re ON re.entry_id = e.id
       LEFT JOIN sections s ON e.section_id = s.id AND s.app_id = e.app_id
       WHERE re.release_id = ? AND e.app_id = ?
       ORDER BY re.sort_order ASC`,
    )
    .bind(id, appId)
    .all<Omit<EntryWithSection, 'media'>>();

  return { ...release, entries: await attachMedia(db, entries.results) };
}

export async function createRelease(
  db: D1Database,
  appId: number,
  data: CreateReleaseData,
): Promise<Release> {
  const result = await db
    .prepare(
      `INSERT INTO releases (app_id, version, title, summary, release_date, platform)
       VALUES (?, ?, ?, ?, datetime(?), ?)
       RETURNING *`,
    )
    .bind(appId, data.version, data.title ?? '', data.summary ?? '', data.release_date ?? null, data.platform ?? null)
    .first<Release>();
  return result!;
}

export async function updateRelease(
  db: D1Database,
  appId: number,
  id: number,
  data: UpdateReleaseData,
  entryIds?: number[],
): Promise<ReleaseWithEntries | null> {
  // Ownership is settled before anything is written: otherwise an id from
  // another app would still have its release_entries rewritten on the way to the
  // null (404) return below.
  const owned = await db
    .prepare('SELECT id FROM releases WHERE id = ? AND app_id = ?')
    .bind(id, appId)
    .first<{ id: number }>();
  if (!owned) return null;

  const fields: string[] = [];
  const params: unknown[] = [];

  const allowedFields = ['version', 'title', 'summary', 'status', 'release_date', 'platform'] as const;

  for (const field of allowedFields) {
    if (field in data) {
      fields.push(`${field} = ?`);
      params.push(data[field as keyof UpdateReleaseData]);
    }
  }

  if (fields.length > 0) {
    fields.push("updated_at = datetime('now')");
    params.push(id, appId);

    await db
      .prepare(
        `UPDATE releases SET ${fields.join(', ')} WHERE id = ? AND app_id = ?`,
      )
      .bind(...params)
      .run();
  }

  // Sync release_entries if entryIds provided
  if (entryIds !== undefined) {
    // Remove existing entries
    await db
      .prepare(
        'DELETE FROM release_entries WHERE release_id IN (SELECT id FROM releases WHERE id = ? AND app_id = ?)',
      )
      .bind(id, appId)
      .run();

    // Insert new entries — ignoring any id that isn't this app's. Both sides are
    // re-checked in the statement itself, so the row can only ever join a
    // release and an entry that both belong to this app.
    for (let i = 0; i < entryIds.length; i++) {
      await db
        .prepare(
          `INSERT INTO release_entries (release_id, entry_id, sort_order)
           SELECT r.id, e.id, ? FROM releases r, entries e
           WHERE r.id = ? AND r.app_id = ? AND e.id = ? AND e.app_id = ?`,
        )
        .bind(i, id, appId, entryIds[i], appId)
        .run();
    }
  }

  return getRelease(db, appId, id);
}

/**
 * Every platform label the app's releases use, drafts included, most recently
 * used first: the admin editor's suggestions, so people pick an existing
 * label rather than type a near-duplicate.
 */
export async function listPlatformLabels(db: D1Database, appId: number): Promise<string[]> {
  const result = await db
    .prepare(
      `SELECT platform FROM releases
       WHERE app_id = ? AND platform IS NOT NULL
       GROUP BY platform
       ORDER BY MAX(COALESCE(release_date, published_at, created_at)) DESC, platform`,
    )
    .bind(appId)
    .all<{ platform: string }>();
  return result.results.map((r) => r.platform);
}

export async function deleteRelease(
  db: D1Database,
  appId: number,
  id: number,
): Promise<boolean> {
  const result = await db
    .prepare('DELETE FROM releases WHERE id = ? AND app_id = ?')
    .bind(id, appId)
    .run();
  return result.meta.changes > 0;
}

export async function publishRelease(
  db: D1Database,
  appId: number,
  id: number,
): Promise<ReleaseWithEntries | null> {
  // Publish the release itself
  await db
    .prepare(
      `UPDATE releases SET status = 'published', published_at = datetime('now'),
         release_date = COALESCE(release_date, datetime('now')), updated_at = datetime('now')
       WHERE id = ? AND app_id = ?`,
    )
    .bind(id, appId)
    .run();

  // Publish all associated entries — except any still pending/processing AI.
  // Publishing those now would expose the raw commit before the rewrite lands,
  // so instead flag them to publish the moment AI completes (see queue worker).
  await db
    .prepare(
      `UPDATE entries SET status = 'published', published_at = datetime('now'),
         entry_date = COALESCE(entry_date, datetime('now')),
         publish_on_ai_complete = 0, updated_at = datetime('now')
       WHERE id IN (SELECT entry_id FROM release_entries WHERE release_id = ?)
         AND app_id = ?
         AND (ai_status IS NULL OR ai_status NOT IN ('pending', 'processing'))`,
    )
    .bind(id, appId)
    .run();

  await db
    .prepare(
      `UPDATE entries SET publish_on_ai_complete = 1
       WHERE id IN (SELECT entry_id FROM release_entries WHERE release_id = ?)
         AND app_id = ?
         AND ai_status IN ('pending', 'processing')`,
    )
    .bind(id, appId)
    .run();

  return getRelease(db, appId, id);
}

// ─── Deferred publish-notification coordination ─────────
//
// A release's consolidated Slack message must carry post-AI titles, so when its
// entries are still being rewritten we defer the message: the release is flagged
// `publish_notify_pending`, and whichever party finishes the last entry sends it.
// The flag is also the de-dup lock — the atomic claim below guarantees exactly
// one send across concurrent queue workers and the publishing request.

/** Flag a published release as awaiting its consolidated notification. */
export async function markReleaseNotifyPending(
  db: D1Database,
  appId: number,
  id: number,
): Promise<void> {
  await db
    .prepare('UPDATE releases SET publish_notify_pending = 1 WHERE id = ? AND app_id = ?')
    .bind(id, appId)
    .run();
}

/**
 * If the release is awaiting its consolidated notification and none of its
 * entries are still being AI-processed, atomically claim it (clearing the flag)
 * so the caller — and only the caller — sends the message. Returns false when
 * the release isn't ready or another party already claimed it.
 */
export async function claimReleaseNotificationIfReady(
  db: D1Database,
  appId: number,
  id: number,
): Promise<boolean> {
  const pending = await db
    .prepare(
      `SELECT COUNT(*) AS n FROM release_entries re
       INNER JOIN entries e ON e.id = re.entry_id
       WHERE re.release_id = ? AND e.ai_status IN ('pending', 'processing')`,
    )
    .bind(id)
    .first<{ n: number }>();
  if ((pending?.n ?? 0) > 0) return false;

  // Atomic claim: only the statement that actually flips the flag may send.
  const res = await db
    .prepare(
      'UPDATE releases SET publish_notify_pending = 0 WHERE id = ? AND app_id = ? AND publish_notify_pending = 1',
    )
    .bind(id, appId)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

/**
 * Releases that contain this entry and are awaiting their consolidated
 * notification. Entry-driven, so the app scope comes from the join: only
 * releases owned by the entry's own app can be returned.
 */
export async function releaseIdsAwaitingNotifyForEntry(
  db: D1Database,
  entryId: number,
): Promise<number[]> {
  const rows = await db
    .prepare(
      `SELECT r.id AS id FROM releases r
       INNER JOIN release_entries re ON re.release_id = r.id
       INNER JOIN entries e ON e.id = re.entry_id
       WHERE re.entry_id = ? AND r.app_id = e.app_id AND r.publish_notify_pending = 1`,
    )
    .bind(entryId)
    .all<{ id: number }>();
  return rows.results.map((r) => r.id);
}
