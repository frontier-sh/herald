import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Bindings } from '../bindings';
import { apiKeyAuth } from '../middleware/auth';
import {
  listEntries,
  getEntry,
  createEntry,
  updateEntry,
  deleteEntry,
  publishEntry,
} from '../services/entries';
import {
  listReleases,
  getRelease,
  getReleaseByVersion,
  createRelease,
  updateRelease,
  deleteRelease,
  publishRelease,
  appendEntriesToRelease,
  getReleaseVersionsForEntry,
  type UpdateReleaseData,
} from '../services/releases';
import {
  createPlatform,
  deletePlatform,
  findPlatform,
  getPlatform,
  listPlatforms,
  movePlatform,
  platformReleaseVersions,
  renamePlatform,
  resolvePlatformInput,
} from '../services/platforms';
import {
  getAppSetting,
  getAllAppSettings,
  setAppSetting,
  PER_APP_SETTING_KEYS,
} from '../services/settings';
import { getApp } from '../services/apps';
import {
  IGNORED_PATHS_SETTING,
  applyIgnoredPaths,
  compileIgnorePatterns,
  parseIgnorePatterns,
} from '../services/ignored-paths';
import { notifyEntryPublished, notifyReleasePublishedWhenReady } from '../services/slack';
import {
  createApiKey,
  listApiKeys,
  deleteApiKey,
} from '../services/api-keys';
import { listSections, getOrCreateSection } from '../services/sections';
import { enqueueAISummarization } from '../services/ai';
import { purgePublicCache, purgeReleasePages } from '../services/cache';
import { parseItemLimit, PUBLIC_ITEM_LIMIT_SETTING } from '../services/changelog-data';
import {
  API_IMAGE_TYPES,
  CONTENT_IMAGE_MAX_BYTES,
  uploadContentImage,
} from '../services/images';
import { sniffImageType } from '../services/image-dimensions';
import {
  mediaFromPayload,
  recordAppImage,
  setEntryMedia,
  withAbsoluteMedia,
} from '../services/media';
import { getSetting } from '../services/settings';
import { BASE_URL_SETTING } from '../middleware/base-url';
import type { Category, EntryMedia, EntryStatus, ReleaseStatus } from '../db/schema';

/**
 * Every request to /api is authenticated by an API key, and every API key
 * belongs to exactly one app (keys issued before multi-app support carry
 * app_id = 1). `apiKeyAppId` is that app: it is the ONLY tenant selector in this
 * router — the payloads carry no app/tenant field, so existing GitHub Actions
 * keep hitting the default app with byte-identical requests.
 */
type ApiEnv = {
  Bindings: Bindings;
  Variables: {
    apiKeyAppId: number;
    /**
     * Platform slugs this request removed (a platform renamed or deleted). The
     * post-mutation purge reads the app's platforms after the change, so it is
     * told about these to drop their filtered pages too.
     */
    formerPlatformSlugs?: string[];
  };
};

const api = new Hono<ApiEnv>();

/** Public origin for cache purges: explicit BASE_URL wins, else the request host. */
function baseUrlFor(c: Context<ApiEnv>): string {
  const url = new URL(c.req.url);
  return c.env.BASE_URL || `${url.protocol}//${url.host}`;
}

/**
 * Origin that public image URLs are built on. Images are served at the site
 * root (`/images/<key>`), whatever the app's base path.
 */
function publicOrigin(c: Context<ApiEnv>): string {
  try {
    return new URL(baseUrlFor(c)).origin;
  } catch {
    return new URL(c.req.url).origin;
  }
}

/**
 * Every origin this Herald answers on, for recognising its own image URLs in
 * a `media` payload: the request's, the configured BASE_URL, and the origin
 * recorded from earlier admin/API traffic.
 */
async function heraldOrigins(c: Context<ApiEnv>): Promise<string[]> {
  const stored = await getSetting(c.env.DB, BASE_URL_SETTING);
  return [new URL(c.req.url).origin, c.env.BASE_URL, stored ?? ''].filter(Boolean);
}

/** Validate a `media` payload for the calling key's app. */
async function resolveMediaPayload(c: Context<ApiEnv>, raw: unknown, field = 'media') {
  return mediaFromPayload(
    c.env.DB,
    c.env.IMAGE_STORE,
    c.get('apiKeyAppId'),
    raw,
    await heraldOrigins(c),
    field,
  );
}

/** An entry as the API returns it: media URLs absolute. */
function presentEntry<T extends { media?: EntryMedia[] }>(c: Context<ApiEnv>, entry: T): T {
  return withAbsoluteMedia(entry, publicOrigin(c));
}

/** A release as the API returns it: its entries' media URLs absolute. */
function presentRelease<T extends { entries?: { media?: EntryMedia[] }[] }>(
  c: Context<ApiEnv>,
  release: T,
): T {
  if (!release.entries) return release;
  return { ...release, entries: release.entries.map((e) => presentEntry(c, e)) };
}

/** Purge the per-release public pages of the calling key's app. */
async function purgeAppReleasePages(
  c: Context<ApiEnv>,
  appId: number,
  versions: string[],
): Promise<void> {
  if (versions.length === 0) return;
  const app = await getApp(c.env.DB, appId);
  if (!app) return;
  await purgeReleasePages(c.env, baseUrlFor(c), app, versions);
}

/** Note a platform slug this request removed (see formerPlatformSlugs). */
function noteFormerPlatformSlug(c: Context<ApiEnv>, slug: string) {
  c.set('formerPlatformSlugs', [...(c.get('formerPlatformSlugs') ?? []), slug]);
}

// Apply API key auth to all routes
api.use('/*', apiKeyAuth);

// Purge public page cache after any successful mutation — for the app the
// calling key belongs to, since that's the only app this request can have
// changed.
api.use('/*', async (c, next) => {
  await next();
  const method = c.req.method;
  // An image upload changes no page, so it purges nothing.
  const isImageUpload = new URL(c.req.url).pathname.endsWith('/images');
  if (!isImageUpload && (method === 'POST' || method === 'PUT' || method === 'DELETE')) {
    const status = c.res.status;
    if (status >= 200 && status < 400) {
      const baseUrl = baseUrlFor(c);
      const appId = c.get('apiKeyAppId');
      c.executionCtx.waitUntil(
        (async () => {
          const app = await getApp(c.env.DB, appId);
          if (app) await purgePublicCache(c.env, baseUrl, app, c.get('formerPlatformSlugs') ?? []);
        })(),
      );
    }
  }
});

// ─── Entries ───────────────────────────────────────────────

api.post('/entries', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const body = await c.req.json<{
      title?: string;
      content?: string;
      category?: Category;
      section_name?: string;
      source?: string;
      source_metadata?: string;
      commit_sha?: string;
      media?: unknown;
    }>();

    if (!body.title) {
      return c.json({ error: 'title is required' }, 400);
    }

    // Validated before anything is written, so a bad image URL creates nothing.
    let media: EntryMedia[] = [];
    if (body.media !== undefined) {
      const resolved = await resolveMediaPayload(c, body.media);
      if (!resolved.ok) return c.json({ error: resolved.error }, 400);
      media = resolved.value;
    }

    let sectionId: number | null = null;
    if (body.section_name?.trim()) {
      const section = await getOrCreateSection(c.env.DB, appId, body.section_name.trim());
      sectionId = section.id;
    }

    const entry = await createEntry(c.env.DB, appId, {
      title: body.title,
      content: body.content,
      category: body.category,
      section_id: sectionId,
      source: body.source,
      source_metadata: body.source_metadata,
      commit_sha: body.commit_sha?.trim() || undefined,
    });
    if (media.length > 0) {
      await setEntryMedia(c.env.DB, entry.id, media);
      entry.media = media;
    }

    // Auto-publish entries received via the API when the setting is on — but
    // never before AI has rewritten them (see below). Both switches are per-app.
    const wantPublish = (await getAppSetting(c.env.DB, appId, 'auto_publish')) === 'true';

    // Check if AI processing is enabled and enqueue if so
    const aiEnabled = await getAppSetting(c.env.DB, appId, 'ai_enabled');
    if (aiEnabled === 'true' && entry.content) {
      // Defer publishing to the queue worker via publish_on_ai_complete so the
      // raw commit isn't exposed before the AI rewrite lands.
      await c.env.DB.prepare(
        'UPDATE entries SET raw_content = ?, ai_status = ?, publish_on_ai_complete = ? WHERE id = ?',
      ).bind(entry.content, 'pending', wantPublish ? 1 : 0, entry.id).run();

      await enqueueAISummarization(c.env.CHANGELOG_QUEUE, entry.id, entry.content);
    } else if (wantPublish) {
      // No AI rewrite to wait on — publish the original content immediately.
      await publishEntry(c.env.DB, appId, entry.id);
      c.executionCtx.waitUntil(notifyEntryPublished(c.env, entry.id));
    }

    return c.json(presentEntry(c, entry), 201);
  } catch (err) {
    return c.json({ error: 'Failed to create entry' }, 500);
  }
});

api.get('/entries', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const status = c.req.query('status') as EntryStatus | undefined;
    const category = c.req.query('category') as Category | undefined;
    const entries = await listEntries(c.env.DB, appId, { status, category });
    return c.json(entries.map((e) => presentEntry(c, e)));
  } catch (err) {
    return c.json({ error: 'Failed to list entries' }, 500);
  }
});

api.get('/entries/:id', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const id = parseInt(c.req.param('id'), 10);
    if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400);

    // Scoped lookup: an id belonging to another app reads as "not found".
    const entry = await getEntry(c.env.DB, appId, id);
    if (!entry) return c.json({ error: 'Entry not found' }, 404);

    return c.json(presentEntry(c, entry));
  } catch (err) {
    return c.json({ error: 'Failed to get entry' }, 500);
  }
});

api.put('/entries/:id', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const id = parseInt(c.req.param('id'), 10);
    if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400);

    const { media: rawMedia, ...body } = await c.req.json<Record<string, unknown>>();

    // `media` replaces the whole list when present and is left alone when
    // omitted. It's validated before the update so a bad URL changes nothing.
    let media: EntryMedia[] | undefined;
    if (rawMedia !== undefined) {
      const resolved = await resolveMediaPayload(c, rawMedia);
      if (!resolved.ok) return c.json({ error: resolved.error }, 400);
      media = resolved.value;
    }

    let entry = await updateEntry(c.env.DB, appId, id, body);
    if (!entry) return c.json({ error: 'Entry not found' }, 404);
    if (media !== undefined) {
      await setEntryMedia(c.env.DB, id, media);
      entry = { ...entry, media };
    }

    const versions = await getReleaseVersionsForEntry(c.env.DB, id);
    c.executionCtx.waitUntil(purgeAppReleasePages(c, appId, versions));

    return c.json(presentEntry(c, entry));
  } catch (err) {
    return c.json({ error: 'Failed to update entry' }, 500);
  }
});

api.delete('/entries/:id', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const id = parseInt(c.req.param('id'), 10);
    if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400);

    const versions = await getReleaseVersionsForEntry(c.env.DB, id);
    const deleted = await deleteEntry(c.env.DB, appId, id);
    if (!deleted) return c.json({ error: 'Entry not found' }, 404);

    c.executionCtx.waitUntil(purgeAppReleasePages(c, appId, versions));

    return c.json({ success: true });
  } catch (err) {
    return c.json({ error: 'Failed to delete entry' }, 500);
  }
});

api.post('/entries/:id/publish', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const id = parseInt(c.req.param('id'), 10);
    if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400);

    const entry = await publishEntry(c.env.DB, appId, id);
    if (!entry) return c.json({ error: 'Entry not found' }, 404);

    const versions = await getReleaseVersionsForEntry(c.env.DB, id);
    c.executionCtx.waitUntil(purgeAppReleasePages(c, appId, versions));

    return c.json(presentEntry(c, entry));
  } catch (err) {
    return c.json({ error: 'Failed to publish entry' }, 500);
  }
});

// ─── Images ───────────────────────────────────────────────
//
// Upload an image to attach to entries as `media`. The body is the raw image
// bytes (Content-Type image/png, image/jpeg or image/webp) or a multipart form
// with a `file` field. Images are content-addressed, so the same bytes always
// return the same URL. The upload is recorded against the key's app, and only
// that app's entries can then reference it.

api.post('/images', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const contentType = (c.req.header('Content-Type') || '').split(';')[0].trim().toLowerCase();
    const allowed: readonly string[] = API_IMAGE_TYPES;
    const tooLarge = () =>
      c.json(
        { error: `Image too large. Maximum: ${CONTENT_IMAGE_MAX_BYTES / (1024 * 1024)}MB.` },
        413,
      );

    let file: File;
    if (contentType === 'multipart/form-data') {
      const body = await c.req.parseBody();
      const field = body['file'];
      if (!(field instanceof File)) {
        return c.json({ error: 'multipart upload needs a `file` field' }, 400);
      }
      file = field;
    } else if (allowed.includes(contentType)) {
      // Refuse an oversized body before reading it when the size is declared.
      const declared = Number(c.req.header('Content-Length'));
      if (declared > CONTENT_IMAGE_MAX_BYTES) return tooLarge();
      file = new File([await c.req.arrayBuffer()], 'upload', { type: contentType });
    } else {
      return c.json(
        { error: `Unsupported Content-Type. Send ${API_IMAGE_TYPES.join(', ')} or multipart/form-data.` },
        415,
      );
    }

    if (!allowed.includes(file.type)) {
      return c.json({ error: `Unsupported image type. Allowed: ${API_IMAGE_TYPES.join(', ')}.` }, 415);
    }
    if (file.size === 0) return c.json({ error: 'Image is empty' }, 400);
    if (file.size > CONTENT_IMAGE_MAX_BYTES) return tooLarge();

    // The declared type is only a claim; the bytes have to agree with it.
    const head = new Uint8Array(await file.slice(0, 32).arrayBuffer());
    if (sniffImageType(head) !== file.type) {
      return c.json({ error: `The uploaded bytes are not a valid ${file.type} image` }, 400);
    }

    const result = await uploadContentImage(c.env.IMAGES, c.env.IMAGE_STORE, file);
    if ('error' in result) return c.json({ error: result.error }, 400);

    await recordAppImage(c.env.DB, appId, result.key);

    const response: { url: string; width?: number; height?: number } = {
      url: `${publicOrigin(c)}${result.url}`,
    };
    if (result.width && result.height) {
      response.width = result.width;
      response.height = result.height;
    }
    return c.json(response);
  } catch (err) {
    return c.json({ error: 'Failed to upload image' }, 500);
  }
});

// ─── Sections ─────────────────────────────────────────────

api.get('/sections', async (c) => {
  try {
    const sections = await listSections(c.env.DB, c.get('apiKeyAppId'));
    return c.json(sections);
  } catch (err) {
    return c.json({ error: 'Failed to list sections' }, 500);
  }
});

// ─── Releases ──────────────────────────────────────────────

api.post('/releases', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const body = await c.req.json<{
      version?: string;
      title?: string;
      summary?: string;
      platform?: unknown;
    }>();

    if (!body.version) {
      return c.json({ error: 'version is required' }, 400);
    }

    let platformId: number | null = null;
    if (body.platform !== undefined) {
      const resolved = await resolvePlatformInput(c.env.DB, appId, body.platform);
      if (!resolved.ok) return c.json({ error: resolved.error }, 400);
      platformId = resolved.value;
    }

    const release = await createRelease(c.env.DB, appId, {
      version: body.version,
      title: body.title,
      summary: body.summary,
      platform_id: platformId,
    });
    return c.json(release, 201);
  } catch (err) {
    return c.json({ error: 'Failed to create release' }, 500);
  }
});

api.get('/releases', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const status = c.req.query('status') as ReleaseStatus | undefined;
    const releases = await listReleases(c.env.DB, appId, { status });
    return c.json(releases);
  } catch (err) {
    return c.json({ error: 'Failed to list releases' }, 500);
  }
});

api.get('/releases/:id', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const id = parseInt(c.req.param('id'), 10);
    if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400);

    const release = await getRelease(c.env.DB, appId, id);
    if (!release) return c.json({ error: 'Release not found' }, 404);

    return c.json(presentRelease(c, release));
  } catch (err) {
    return c.json({ error: 'Failed to get release' }, 500);
  }
});

api.put('/releases/:id', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const id = parseInt(c.req.param('id'), 10);
    if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400);

    const body = await c.req.json<{
      version?: string;
      title?: string;
      summary?: string;
      status?: ReleaseStatus;
      platform?: unknown;
      entryIds?: number[];
    }>();

    const { entryIds, platform: rawPlatform, ...data } = body;
    const update: UpdateReleaseData = data;
    // Settable whatever the release's status, so installations can label
    // releases published before platforms existed.
    if (rawPlatform !== undefined) {
      const resolved = await resolvePlatformInput(c.env.DB, appId, rawPlatform);
      if (!resolved.ok) return c.json({ error: resolved.error }, 400);
      update.platform_id = resolved.value;
    }

    // The version is the permalink, so a rename leaves a stale page at the old
    // URL as well as at the new one — both are purged.
    const before = await getRelease(c.env.DB, appId, id);
    const release = await updateRelease(c.env.DB, appId, id, update, entryIds);
    if (!release) return c.json({ error: 'Release not found' }, 404);

    const versions = new Set<string>([release.version]);
    if (before) versions.add(before.version);
    c.executionCtx.waitUntil(purgeAppReleasePages(c, appId, [...versions]));

    return c.json(presentRelease(c, release));
  } catch (err) {
    return c.json({ error: 'Failed to update release' }, 500);
  }
});

api.delete('/releases/:id', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const id = parseInt(c.req.param('id'), 10);
    if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400);

    // Read the version while the row still exists — it names the page to purge.
    const existing = await getRelease(c.env.DB, appId, id);
    const deleted = await deleteRelease(c.env.DB, appId, id);
    if (!deleted) return c.json({ error: 'Release not found' }, 404);

    if (existing) {
      c.executionCtx.waitUntil(purgeAppReleasePages(c, appId, [existing.version]));
    }

    return c.json({ success: true });
  } catch (err) {
    return c.json({ error: 'Failed to delete release' }, 500);
  }
});

api.post('/releases/:id/publish', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const id = parseInt(c.req.param('id'), 10);
    if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400);

    const before = await getRelease(c.env.DB, appId, id);
    const release = await publishRelease(c.env.DB, appId, id);
    if (!release) return c.json({ error: 'Release not found' }, 404);
    if (before && before.status !== 'published') {
      c.executionCtx.waitUntil(notifyReleasePublishedWhenReady(c.env, id));
    }

    c.executionCtx.waitUntil(purgeAppReleasePages(c, appId, [release.version]));

    return c.json(presentRelease(c, release));
  } catch (err) {
    return c.json({ error: 'Failed to publish release' }, 500);
  }
});

// ─── Platforms ─────────────────────────────────────────────
// The app's managed list of platforms. A release's `platform` must name one.
// Renaming or deleting one moves or removes its `?platform=` URLs, so the old
// slug is purged with the rest (see formerPlatformSlugs), and so are the
// permalinks of its releases, which show its name.

/** The app's platform an id path segment names, or null. */
async function platformFromParam(c: Context<ApiEnv>) {
  const id = parseInt(c.req.param('id') ?? '', 10);
  if (isNaN(id)) return null;
  return getPlatform(c.env.DB, c.get('apiKeyAppId'), id);
}

api.get('/platforms', async (c) => {
  try {
    const platforms = await listPlatforms(c.env.DB, c.get('apiKeyAppId'));
    return c.json(platforms);
  } catch (err) {
    return c.json({ error: 'Failed to list platforms' }, 500);
  }
});

api.post('/platforms', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const body = await c.req.json<{ name?: unknown; position?: unknown }>();
    if (body.position !== undefined && typeof body.position !== 'number') {
      return c.json({ error: 'position must be a number' }, 400);
    }
    const created = await createPlatform(c.env.DB, appId, body.name);
    if (!created.ok) return c.json({ error: created.error }, 400);
    if (typeof body.position === 'number') await movePlatform(c.env.DB, appId, created.value.id, body.position);
    const platform = await getPlatform(c.env.DB, appId, created.value.id);
    return c.json(platform, 201);
  } catch (err) {
    return c.json({ error: 'Failed to create platform' }, 500);
  }
});

api.put('/platforms/:id', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const existing = await platformFromParam(c);
    if (!existing) return c.json({ error: 'Platform not found' }, 404);
    const body = await c.req.json<{ name?: unknown; position?: unknown }>();
    if (body.position !== undefined && typeof body.position !== 'number') {
      return c.json({ error: 'position must be a number' }, 400);
    }

    if (body.name !== undefined) {
      const renamed = await renamePlatform(c.env.DB, appId, existing.id, body.name);
      if (!renamed) return c.json({ error: 'Platform not found' }, 404);
      if (!renamed.ok) return c.json({ error: renamed.error }, 400);
      const { before, after } = renamed.value;
      if (before.slug !== after.slug) noteFormerPlatformSlug(c, before.slug);
      if (before.name !== after.name) {
        const versions = await platformReleaseVersions(c.env.DB, appId, existing.id);
        c.executionCtx.waitUntil(purgeAppReleasePages(c, appId, versions));
      }
    }
    if (typeof body.position === 'number') await movePlatform(c.env.DB, appId, existing.id, body.position);

    const platform = await getPlatform(c.env.DB, appId, existing.id);
    return c.json(platform);
  } catch (err) {
    return c.json({ error: 'Failed to update platform' }, 500);
  }
});

/**
 * Delete a platform. Its releases are left with none, or with `?move_to=`
 * (another platform's id, name or slug), which merges the two.
 */
api.delete('/platforms/:id', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const existing = await platformFromParam(c);
    if (!existing) return c.json({ error: 'Platform not found' }, 404);

    let moveTo: number | null = null;
    const rawMoveTo = c.req.query('move_to');
    if (rawMoveTo) {
      const target = /^\d+$/.test(rawMoveTo)
        ? await getPlatform(c.env.DB, appId, parseInt(rawMoveTo, 10))
        : await findPlatform(c.env.DB, appId, rawMoveTo);
      if (!target) return c.json({ error: `move_to: no platform "${rawMoveTo}"` }, 400);
      if (target.id === existing.id) return c.json({ error: 'move_to must be another platform' }, 400);
      moveTo = target.id;
    }

    const deleted = await deletePlatform(c.env.DB, appId, existing.id, moveTo);
    if (!deleted) return c.json({ error: 'Platform not found' }, 404);
    noteFormerPlatformSlug(c, deleted.platform.slug);
    c.executionCtx.waitUntil(purgeAppReleasePages(c, appId, deleted.versions));

    return c.json({ success: true, moved: deleted.versions.length, move_to: moveTo });
  } catch (err) {
    return c.json({ error: 'Failed to delete platform' }, 500);
  }
});

// ─── Settings ──────────────────────────────────────────────
//
// These endpoints read and write the calling key's app ONLY, and only the keys
// on the per-app allowlist (PER_APP_SETTING_KEYS). Instance-wide settings
// (`ai_model`, `base_url`, `onboarding_completed`) are deliberately not exposed
// here: an API key is scoped to one app and must not read or rewrite state that
// affects the whole install (or another app).

api.get('/settings', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const stored = await getAllAppSettings(c.env.DB, appId);
    const settings: Record<string, string> = {};
    for (const key of PER_APP_SETTING_KEYS) {
      if (key in stored) settings[key] = stored[key];
    }
    return c.json(settings);
  } catch (err) {
    return c.json({ error: 'Failed to get settings' }, 500);
  }
});

api.put('/settings', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const body = await c.req.json<Record<string, string>>();

    // Keys outside the per-app allowlist are ignored rather than rejected, so a
    // client sending an unknown/global key still gets its valid keys applied.
    for (const [key, value] of Object.entries(body)) {
      if (!PER_APP_SETTING_KEYS.includes(key)) continue;
      // Stored as the limit it means, so GET reports what the pages use.
      const stored = key === PUBLIC_ITEM_LIMIT_SETTING ? String(parseItemLimit(String(value).trim())) : value;
      await setAppSetting(c.env.DB, appId, key, stored);
    }

    // Theme, branding, timezone, grouping and attribution all render on the
    // release permalinks too, and those are outside the blanket middleware's
    // four shared paths — so every published release page is purged as well.
    const releases = await listReleases(c.env.DB, appId, { status: 'published' });
    c.executionCtx.waitUntil(
      purgeAppReleasePages(c, appId, releases.map((r) => r.version)),
    );

    const stored = await getAllAppSettings(c.env.DB, appId);
    const settings: Record<string, string> = {};
    for (const key of PER_APP_SETTING_KEYS) {
      if (key in stored) settings[key] = stored[key];
    }
    return c.json(settings);
  } catch (err) {
    return c.json({ error: 'Failed to update settings' }, 500);
  }
});

// ─── API Keys ──────────────────────────────────────────────
//
// Key management stays available over the API but never crosses app
// boundaries: a key can only mint, list and revoke keys for its own app.

api.post('/keys', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const body = await c.req.json<{ name?: string }>();

    if (!body.name) {
      return c.json({ error: 'name is required' }, 400);
    }

    const apiKey = await createApiKey(c.env.DB, appId, body.name);
    return c.json(apiKey, 201);
  } catch (err) {
    return c.json({ error: 'Failed to create API key' }, 500);
  }
});

api.get('/keys', async (c) => {
  try {
    const keys = await listApiKeys(c.env.DB, c.get('apiKeyAppId'));
    return c.json(keys);
  } catch (err) {
    return c.json({ error: 'Failed to list API keys' }, 500);
  }
});

api.delete('/keys/:id', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const id = parseInt(c.req.param('id'), 10);
    if (isNaN(id)) return c.json({ error: 'Invalid ID' }, 400);

    const deleted = await deleteApiKey(c.env.DB, appId, id);
    if (!deleted) return c.json({ error: 'API key not found' }, 404);

    return c.json({ success: true });
  } catch (err) {
    return c.json({ error: 'Failed to delete API key' }, 500);
  }
});

// ─── Webhook (generic ingest) ──────────────────────────────
//
// The payload is unchanged and carries no app field — the target app is the one
// the API key belongs to. Existing GitHub Actions keep posting exactly what they
// posted before and land in the default app (their keys have app_id = 1).

api.post('/webhook', async (c) => {
  try {
    const appId = c.get('apiKeyAppId');
    const body = await c.req.json<{
      release?: {
        version?: string;
        title?: string;
        summary?: string;
        platform?: unknown;
        publish?: boolean;
      };
      entries?: Array<{
        title: string;
        content?: string;
        category?: Category;
        section_name?: string;
        commit_sha?: string;
        // The commits `content` was auto-built from, each with its changed
        // files. Sent by the GitHub Action; used to apply ignored paths.
        commits?: unknown;
        media?: unknown;
      }>;
    }>();

    if (!body.entries || !Array.isArray(body.entries)) {
      return c.json({ error: 'entries array is required' }, 400);
    }

    // Every entry's media is validated before any entry is created, so one bad
    // image URL rejects the whole batch instead of leaving half of it behind.
    const mediaByIndex: EntryMedia[][] = [];
    for (let i = 0; i < body.entries.length; i++) {
      const raw = body.entries[i]?.media;
      if (raw === undefined) {
        mediaByIndex.push([]);
        continue;
      }
      const resolved = await resolveMediaPayload(c, raw, `entries[${i}].media`);
      if (!resolved.ok) return c.json({ error: resolved.error }, 400);
      mediaByIndex.push(resolved.value);
    }

    if (body.release !== undefined) {
      if (!body.release.version || typeof body.release.version !== 'string') {
        return c.json({ error: 'release.version is required when release is provided' }, 400);
      }
    }
    let releasePlatformId: number | null = null;
    if (body.release?.platform !== undefined) {
      const resolved = await resolvePlatformInput(c.env.DB, appId, body.release.platform, 'release.platform');
      if (!resolved.ok) return c.json({ error: resolved.error }, 400);
      releasePlatformId = resolved.value;
    }

    // Check AI/publish settings once for all entries in the batch. An entry
    // should auto-publish when the setting is on, or when it's part of a release
    // being published in this same request — but always after AI, never before.
    // Both are per-app settings, read for the key's app.
    const aiEnabled = await getAppSetting(c.env.DB, appId, 'ai_enabled');
    const autoPublish = (await getAppSetting(c.env.DB, appId, 'auto_publish')) === 'true';
    const wantPublish = autoPublish || body.release?.publish === true;

    // Determine up front whether a single consolidated release message will be
    // sent for this batch, so per-entry notifications (here and in the AI queue
    // worker) can be suppressed to avoid double-notifying. It fires only on a
    // draft→published transition; an already-published release sends no
    // consolidated message, so its entries fall back to per-entry notifications.
    // Versions are unique per app, so the lookup is app-scoped.
    const existingRelease = body.release?.version
      ? await getReleaseByVersion(c.env.DB, appId, body.release.version)
      : null;
    const releaseWillNotify =
      body.release?.publish === true &&
      (!existingRelease || existingRelease.status !== 'published');

    // Changes that only touch the app's ignored paths (tests, console
    // commands, …) are dropped here rather than becoming public entries.
    const ignoreMatchers = compileIgnorePatterns(
      parseIgnorePatterns(await getAppSetting(c.env.DB, appId, IGNORED_PATHS_SETTING)),
    );

    const created = [];
    const skipped: Array<{ title: string; reason: 'ignored_paths'; ignored_commits: number }> = [];
    for (const [index, rawItem] of body.entries.entries()) {
      if (!rawItem.title) {
        return c.json({ error: 'Each entry must have a title' }, 400);
      }

      const filtered = applyIgnoredPaths(rawItem, ignoreMatchers);
      if (filtered.skip) {
        skipped.push({
          title: rawItem.title,
          reason: 'ignored_paths',
          ignored_commits: filtered.ignoredCommits,
        });
        continue;
      }
      const item = {
        ...rawItem,
        title: filtered.title,
        content: filtered.content,
        commit_sha: filtered.commit_sha,
      };

      let sectionId: number | null = null;
      if (item.section_name?.trim()) {
        const section = await getOrCreateSection(c.env.DB, appId, item.section_name.trim());
        sectionId = section.id;
      }

      const entry = await createEntry(c.env.DB, appId, {
        title: item.title,
        content: item.content,
        category: item.category,
        section_id: sectionId,
        source: 'api',
        commit_sha: item.commit_sha?.trim() || undefined,
      });
      const media = mediaByIndex[index];
      if (media.length > 0) {
        await setEntryMedia(c.env.DB, entry.id, media);
        entry.media = media;
      }

      // Enqueue for AI processing if enabled
      if (aiEnabled === 'true' && entry.content) {
        // Defer publishing to the queue worker via publish_on_ai_complete so the
        // raw commit isn't exposed before the AI rewrite lands.
        await c.env.DB.prepare(
          'UPDATE entries SET raw_content = ?, ai_status = ?, publish_on_ai_complete = ? WHERE id = ?',
        ).bind(entry.content, 'pending', wantPublish ? 1 : 0, entry.id).run();

        // The queue message shape is unchanged (entry id only) — the worker
        // reads the entry's app_id from the row, so messages enqueued before an
        // upgrade still process correctly.
        await enqueueAISummarization(
          c.env.CHANGELOG_QUEUE,
          entry.id,
          entry.content,
          releaseWillNotify,
        );
      } else if (wantPublish) {
        // No AI rewrite to wait on — publish the original content immediately.
        // (The release.publish cascade below would also catch these, but doing
        // it here keeps non-release auto-publish working too.)
        await publishEntry(c.env.DB, appId, entry.id);
        // Notify per-entry unless a consolidated release message will cover this
        // batch, in which case that single message replaces the per-entry ones.
        if (!releaseWillNotify) {
          c.executionCtx.waitUntil(notifyEntryPublished(c.env, entry.id));
        }
      }

      created.push(entry);
    }

    let releaseResponse = null;
    if (body.release?.version) {
      const version = body.release.version;
      // Reuse the status snapshot taken before the entry loop; releaseWillNotify
      // was derived from it, so the publish-time check below stays consistent.
      let release = existingRelease;
      if (!release) {
        release = await createRelease(c.env.DB, appId, {
          version,
          title: body.release.title,
          summary: body.release.summary,
          platform_id: releasePlatformId,
        });
      } else {
        // Only fill in title/summary/platform when currently empty - don't clobber human edits
        const updates: { title?: string; summary?: string; platform_id?: number } = {};
        if (body.release.title && !release.title) updates.title = body.release.title;
        if (body.release.summary && !release.summary) updates.summary = body.release.summary;
        if (releasePlatformId && !release.platform_id) updates.platform_id = releasePlatformId;
        if (Object.keys(updates).length > 0) {
          await updateRelease(c.env.DB, appId, release.id, updates);
        }
      }

      await appendEntriesToRelease(
        c.env.DB,
        appId,
        release.id,
        created.map((e) => e.id),
      );

      if (body.release.publish) {
        // `release.status` reflects state before this publish — only the
        // draft→published transition should fire the consolidated message. When
        // entries are still being AI-rewritten this defers until they land, so
        // the message carries post-AI titles (the queue worker sends it then).
        const wasPublished = release.status === 'published';
        await publishRelease(c.env.DB, appId, release.id);
        if (!wasPublished) {
          c.executionCtx.waitUntil(notifyReleasePublishedWhenReady(c.env, release.id));
        }
      }

      releaseResponse = await getRelease(c.env.DB, appId, release.id);

      // Invalidate the per-release public page in addition to the global purge
      // performed by the API middleware. Both are scoped to the key's app, so
      // the path carries that app's base path.
      c.executionCtx.waitUntil(purgeAppReleasePages(c, appId, [version]));
    }

    return c.json(
      {
        release: releaseResponse ? presentRelease(c, releaseResponse) : null,
        entries: created.map((e) => presentEntry(c, e)),
        skipped,
      },
      201,
    );
  } catch (err) {
    return c.json({ error: 'Failed to process webhook' }, 500);
  }
});

export default api;
