// Edge caching for public pages using the Cloudflare Cache API.
//
// The Cache API (`caches.default`) is local to one data centre: `put`, `match`
// and `delete` only touch the colo that runs the Worker. A purge from an API
// request therefore clears one colo and leaves every other one holding its copy.
// Two things keep the rest of the network fresh:
//
//  1. When CACHE_PURGE_ZONE_ID and CACHE_PURGE_API_TOKEN are set, purges also go
//     to the zone purge-by-URL API, which clears every data centre at once, and
//     pages are cached for a day.
//  2. Without them, cached pages carry a one-minute edge lifetime, so a copy the
//     purge could not reach expires within a minute on its own.

import type { App } from '../db/schema';
import { platformQuery, platformSlug } from './platforms';

/**
 * Edge lifetime of a cached public page (changelog, embed, embed.json, feed,
 * release permalinks) when only this data centre can be purged. Copies in other
 * data centres expire within a minute; a re-render per page per colo per
 * minute is cheap.
 */
export const PUBLIC_PAGE_EDGE_TTL_SECONDS = 60;

/**
 * Edge lifetime when zone purge is configured. Purges then reach every data
 * centre, so a page can stay cached much longer and readers in quiet regions
 * still get cache hits. A day still bounds a purge that fails (an expired
 * token, say).
 */
export const PURGED_PAGE_EDGE_TTL_SECONDS = 86_400;

// ─── Page cache keys and lifetimes ──────────────────────

/** Query parameters that change what a public page shows. */
export const PAGE_QUERY_PARAMS = ['before', 'platform'] as const;

/**
 * The URL a public page is cached under: the request URL keeping only the
 * query parameters that change the page. Anything else (`?utm_source=…`,
 * `?ref=…`) shares the plain page's copy, which is the one purges reach; kept
 * in the key, such a copy could never be purged.
 */
export function pageCacheKeyUrl(url: string): string {
  const parsed = new URL(url);
  const kept = new URLSearchParams();
  for (const name of PAGE_QUERY_PARAMS) {
    const value = parsed.searchParams.get(name);
    if (value !== null) kept.set(name, value);
  }
  parsed.search = kept.toString();
  parsed.hash = '';
  return parsed.toString();
}

/**
 * An older page of a changelog (`?before=`). Purges name only the first page,
 * so these always carry the short lifetime: a later page only changes when an
 * update on it is edited, removed or backdated, and then within a minute.
 *
 * A platform's first page (`?platform=mac`, no `?before=`) is not an older
 * page: purges name it (see publicPageUrls), so it gets the long lifetime like
 * the unfiltered one. Readers who follow one platform mostly land on exactly
 * that page, and with zone purge it would otherwise re-render in every data
 * centre every minute. The cost is a read of the app's platforms per purge.
 */
export function isOlderPage(url: string): boolean {
  return new URL(url).searchParams.has('before');
}

/** How long a cached public page may live at the edge for this deployment. */
export function pageEdgeTtl(env: CachePurgeSecrets, url?: string): number {
  if (url && isOlderPage(url)) return PUBLIC_PAGE_EDGE_TTL_SECONDS;
  return zonePurgeConfig(env) ? PURGED_PAGE_EDGE_TTL_SECONDS : PUBLIC_PAGE_EDGE_TTL_SECONDS;
}

/**
 * Cache-Control for a cached public page. Browsers ignore `s-maxage`, and
 * with no `max-age` they keep no copy of their own, so only the edge caches it.
 */
export function pageCacheControl(env: CachePurgeSecrets, url?: string): string {
  return `public, s-maxage=${pageEdgeTtl(env, url)}`;
}

/**
 * Same rule as appBasePath() in ./apps — inlined so this module imports
 * nothing that touches the Workers runtime and stays testable under
 * `node --test` (./platforms is pure).
 */
function basePathOf(app: App): string {
  return app.is_default ? '' : `/${app.slug}`;
}

/**
 * Public pages held in the edge cache, expressed relative to an app's base
 * path. The default app owns the site root, so its paths are unprefixed —
 * exactly the set that was cached before multi-app support.
 */
const CACHED_PATHS = ['/', '/embed', '/embed.json', '/feed.xml'];

/**
 * Absolute paths of an app's cached public pages.
 *
 * Default app → ['/', '/embed', '/embed.json', '/feed.xml'].
 * Other apps  → the same list under `/${slug}`, with the changelog page at the
 * bare prefix (`/tiller`, not `/tiller/`) because that is the URL the router
 * serves and therefore the key the cache is stored under.
 */
export function cachedPathsForApp(app: App): string[] {
  const basePath = basePathOf(app);
  if (!basePath) return [...CACHED_PATHS];
  return CACHED_PATHS.map((path) => (path === '/' ? basePath : `${basePath}${path}`));
}

/** Cache key path for one release permalink of an app. */
export function releasePath(app: App, version: string): string {
  return `${basePathOf(app)}/releases/${encodeURIComponent(version)}`;
}

/**
 * Full URLs of an app's shared public pages, as stored in the cache: the
 * unfiltered first pages, then the first pages filtered to each platform
 * label given (as stored; the URL uses its slug).
 */
export function publicPageUrls(baseUrl: string, app: App, platforms: (string | null)[] = []): string[] {
  const urls = cachedPathsForApp(app).map((path) => baseUrl + path);
  const slugs = new Set(platforms.map((p) => (p ? platformSlug(p) : '')).filter(Boolean));
  for (const slug of slugs) {
    for (const path of cachedPathsForApp(app)) urls.push(baseUrl + path + platformQuery(slug));
  }
  return urls;
}

/** Full URLs of the permalink pages for the given versions of one app. */
export function releasePageUrls(baseUrl: string, app: App, versions: string[]): string[] {
  return versions.map((v) => baseUrl + releasePath(app, v));
}

// ─── Global purge (zone purge-by-URL API) ───────────────

/** The optional secrets that turn on global purges. */
export interface CachePurgeSecrets {
  CACHE_PURGE_ZONE_ID?: string;
  CACHE_PURGE_API_TOKEN?: string;
}

export interface ZonePurgeConfig {
  zoneId: string;
  apiToken: string;
}

/** Zone purge settings, or null when either secret is missing. */
export function zonePurgeConfig(env: CachePurgeSecrets): ZonePurgeConfig | null {
  const zoneId = env.CACHE_PURGE_ZONE_ID?.trim();
  const apiToken = env.CACHE_PURGE_API_TOKEN?.trim();
  if (!zoneId || !apiToken) return null;
  return { zoneId, apiToken };
}

/**
 * URLs per purge_cache call. Current plans accept 100, but 30 is the lowest cap
 * any plan has had, and real purges here are a handful of URLs.
 */
export const ZONE_PURGE_BATCH_SIZE = 30;

/**
 * Purge URLs from every Cloudflare data centre through the zone purge-by-URL
 * API. Failures are logged, not thrown: callers run this in waitUntil, and the
 * short edge lifetime still bounds how long a copy it missed can live.
 */
export async function purgeFromZone(config: ZonePurgeConfig, urls: string[]): Promise<void> {
  const endpoint = `https://api.cloudflare.com/client/v4/zones/${encodeURIComponent(config.zoneId)}/purge_cache`;
  const batches: string[][] = [];
  for (let i = 0; i < urls.length; i += ZONE_PURGE_BATCH_SIZE) {
    batches.push(urls.slice(i, i + ZONE_PURGE_BATCH_SIZE));
  }
  await Promise.all(
    batches.map(async (files) => {
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ files }),
        });
        if (!res.ok) {
          const detail = await res.text().catch(() => '');
          console.error(`Zone cache purge failed (HTTP ${res.status}): ${detail.slice(0, 500)}`);
        }
      } catch (err) {
        console.error('Zone cache purge failed:', err);
      }
    }),
  );
}

/**
 * Drop URLs from the cache: from this data centre's Cache API store right away,
 * and from every data centre when zone purge is configured.
 */
export async function purgeUrls(env: CachePurgeSecrets, urls: string[]): Promise<void> {
  if (urls.length === 0) return;
  const cache = (caches as any).default as Cache;
  const zone = zonePurgeConfig(env);
  await Promise.all([
    ...urls.map((url) => cache.delete(new Request(url))),
    zone ? purgeFromZone(zone, urls) : Promise.resolve(),
  ]);
}

// ─── Read / write ───────────────────────────────────────

export async function getCachedResponse(request: Request): Promise<Response | undefined> {
  const cache = (caches as any).default as Cache;
  const response = await cache.match(request);
  return response;
}

/** The `s-maxage` of a Cache-Control value, or null when it has none. */
export function sMaxAge(cacheControl: string | null): number | null {
  const match = cacheControl?.match(/(?:^|[\s,])s-maxage\s*=\s*"?(\d+)/i);
  return match ? Number(match[1]) : null;
}

/**
 * Whether a cached page was stored under a longer edge lifetime than pages get
 * now: the year-long `s-maxage` this module used to set, or the day-long one
 * from before the zone purge secrets were removed.
 */
export function outlivesPagePolicy(cached: Response, maxTtl: number): boolean {
  const ttl = sMaxAge(cached.headers.get('Cache-Control'));
  return ttl !== null && ttl > maxTtl;
}

/**
 * Cached copy of a public page, or undefined on a miss. A copy stored with a
 * longer edge lifetime than the current policy counts as a miss and is dropped,
 * so deploying this clears the old year-long copies in each data centre on the
 * first request there, without a manual purge.
 */
export async function getCachedPage(
  request: Request,
  env: CachePurgeSecrets,
): Promise<Response | undefined> {
  const cache = (caches as any).default as Cache;
  const key = pageCacheKeyUrl(request.url);
  const response = await cache.match(key);
  if (!response) return undefined;
  if (outlivesPagePolicy(response, pageEdgeTtl(env, key))) {
    await cache.delete(key);
    return undefined;
  }
  return response;
}

/** Store a rendered public page under its cache key (see pageCacheKeyUrl). */
export async function cachePage(request: Request, response: Response): Promise<void> {
  const cache = (caches as any).default as Cache;
  await cache.put(pageCacheKeyUrl(request.url), response.clone());
}

export async function cacheResponse(request: Request, response: Response): Promise<void> {
  const cache = (caches as any).default as Cache;
  await cache.put(request, response.clone());
}

// ─── Purges by page ─────────────────────────────────────

/** What purgePublicCache needs: the purge secrets, and D1 to list platforms. */
export interface PublicCacheEnv extends CachePurgeSecrets {
  DB?: D1Database;
}

/**
 * Every platform label on the app's releases, drafts included: a release
 * unpublished a moment ago may still have a cached filtered page.
 */
async function platformLabelsOf(db: D1Database | undefined, app: App): Promise<string[]> {
  if (!db) return [];
  const rows = await db
    .prepare('SELECT DISTINCT platform FROM releases WHERE app_id = ? AND platform IS NOT NULL')
    .bind(app.id)
    .all<{ platform: string }>();
  return rows.results.map((r) => r.platform);
}

/**
 * Drop the cached changelog, embed, embed.json and feed for one app, both
 * unfiltered and filtered to each platform its releases use. `alsoPlatforms`
 * names labels no release may carry any more (a platform just renamed or
 * deleted), whose filtered pages are stale too.
 */
export async function purgePublicCache(
  env: PublicCacheEnv,
  baseUrl: string,
  app: App,
  alsoPlatforms: (string | null)[] = [],
): Promise<void> {
  const platforms = [...(await platformLabelsOf(env.DB, app)), ...alsoPlatforms];
  await purgeUrls(env, publicPageUrls(baseUrl, app, platforms));
}

/** Drop the cached permalink pages for the given versions of one app. */
export async function purgeReleasePages(
  env: CachePurgeSecrets,
  baseUrl: string,
  app: App,
  versions: string[],
): Promise<void> {
  await purgeUrls(env, releasePageUrls(baseUrl, app, versions));
}

export async function purgeImageCache(
  env: CachePurgeSecrets,
  baseUrl: string,
  imageKey: string,
): Promise<void> {
  await purgeUrls(env, [`${baseUrl}/images/${imageKey}`]);
}
