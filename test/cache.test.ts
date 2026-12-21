/**
 * Tests for the edge cache: purge paths, the page cache policy, and global purges.
 *
 * Run with: npm test  (node --test, native TypeScript — no extra deps).
 *
 * The cache is keyed by full URL, so the purge paths have to match the URLs the
 * public router actually serves: the default app at the site root, every other
 * app under its slug.
 *
 * The Workers Cache API is local to one data centre, so a purge from an API
 * request only clears that colo. The tests below pin the two things that keep
 * every other colo fresh: the zone purge-by-URL call when CACHE_PURGE_ZONE_ID
 * and CACHE_PURGE_API_TOKEN are set, and otherwise a one-minute edge lifetime.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cachedPathsForApp,
  publicPageUrls,
  releasePageUrls,
  zonePurgeConfig,
  purgeUrls,
  purgePublicCache,
  purgeReleasePages,
  getCachedPage,
  cachePage,
  pageCacheKeyUrl,
  isOlderPage,
  sMaxAge,
  pageCacheControl,
  pageEdgeTtl,
  PUBLIC_PAGE_EDGE_TTL_SECONDS,
  PURGED_PAGE_EDGE_TTL_SECONDS,
  ZONE_PURGE_BATCH_SIZE,
} from '../src/services/cache.ts';
import type { App } from '../src/db/schema.ts';
import { createD1 } from './support/worker-env.ts';

function makeApp(slug: string, isDefault: boolean, id = 1): App {
  return {
    id,
    slug,
    name: slug,
    description: '',
    is_default: isDefault ? 1 : 0,
    created_at: '2026-01-01 00:00:00',
    updated_at: '2026-01-01 00:00:00',
  };
}

// ─── Fakes for the Workers runtime ──────────────────────

/** In-memory stand-in for `caches.default`, keyed by URL like the real one. */
class FakeCache {
  store = new Map<string, Response>();
  deleted: string[] = [];
  async match(req: Request | string) {
    const r = this.store.get(typeof req === 'string' ? req : req.url);
    return r?.clone();
  }
  async put(req: Request | string, res: Response) {
    this.store.set(typeof req === 'string' ? req : req.url, res);
  }
  async delete(req: Request | string) {
    const url = typeof req === 'string' ? req : req.url;
    this.deleted.push(url);
    return this.store.delete(url);
  }
}

interface FetchCall {
  url: string;
  init: RequestInit;
}

/**
 * Run `fn` with a fake `caches.default` and a fake `fetch` that records calls
 * and answers with `respond`.
 */
async function withRuntime(
  fn: (cache: FakeCache, calls: FetchCall[]) => Promise<void>,
  respond: () => Response | Promise<Response> = () => Response.json({ success: true }),
): Promise<void> {
  const g = globalThis as any;
  const savedCaches = g.caches;
  const savedFetch = g.fetch;
  const savedError = console.error;
  const cache = new FakeCache();
  const calls: FetchCall[] = [];
  g.caches = { default: cache };
  g.fetch = async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return respond();
  };
  console.error = () => {};
  try {
    await fn(cache, calls);
  } finally {
    g.caches = savedCaches;
    g.fetch = savedFetch;
    console.error = savedError;
  }
}

const SECRETS = { CACHE_PURGE_ZONE_ID: 'zone123', CACHE_PURGE_API_TOKEN: 'tok' };

// ─── Paths ──────────────────────────────────────────────

test('the default app keeps the pre-multi-app root paths', () => {
  assert.deepEqual(cachedPathsForApp(makeApp('default', true)), [
    '/',
    '/embed',
    '/embed.json',
    '/feed.xml',
  ]);
});

test('a non-default app is cached under its slug', () => {
  assert.deepEqual(cachedPathsForApp(makeApp('tiller', false)), [
    '/tiller',
    '/tiller/embed',
    '/tiller/embed.json',
    '/tiller/feed.xml',
  ]);
});

test("a non-default app's changelog page has no trailing slash", () => {
  const paths = cachedPathsForApp(makeApp('rivets', false));
  assert.equal(paths[0], '/rivets');
  assert.ok(!paths.some((p) => p.endsWith('/')));
});

test('apps never share a cached path', () => {
  const a = cachedPathsForApp(makeApp('tiller', false));
  const b = cachedPathsForApp(makeApp('tiller-2', false));
  assert.equal(a.filter((p) => b.includes(p)).length, 0);
});

test('public page URLs are the cached paths on the base URL', () => {
  assert.deepEqual(publicPageUrls('https://changelog.example.com', makeApp('default', true)), [
    'https://changelog.example.com/',
    'https://changelog.example.com/embed',
    'https://changelog.example.com/embed.json',
    'https://changelog.example.com/feed.xml',
  ]);
});

test('release permalink URLs sit under the app base path, version encoded', () => {
  const base = 'https://changelog.example.com';
  assert.deepEqual(releasePageUrls(base, makeApp('default', true), ['v1.1.25']), [
    'https://changelog.example.com/releases/v1.1.25',
  ]);
  assert.deepEqual(releasePageUrls(base, makeApp('worker', false), ['worker-v0.1.75', 'a b']), [
    'https://changelog.example.com/worker/releases/worker-v0.1.75',
    'https://changelog.example.com/worker/releases/a%20b',
  ]);
});

// ─── Cache policy ───────────────────────────────────────

test('without global purge, public pages expire from the edge within a minute', () => {
  const cc = pageCacheControl({});
  assert.equal(sMaxAge(cc), PUBLIC_PAGE_EDGE_TTL_SECONDS);
  assert.ok(PUBLIC_PAGE_EDGE_TTL_SECONDS <= 60);
  // No max-age: browsers must not keep their own copy past a publish.
  assert.ok(!/(^|[\s,])max-age/.test(cc));
});

test('with global purge, public pages stay cached for a day at most', () => {
  const cc = pageCacheControl(SECRETS);
  assert.equal(sMaxAge(cc), PURGED_PAGE_EDGE_TTL_SECONDS);
  assert.equal(PURGED_PAGE_EDGE_TTL_SECONDS, 86_400);
  assert.ok(!/(^|[\s,])max-age/.test(cc));
  // Half-configured is not configured.
  assert.equal(pageEdgeTtl({ CACHE_PURGE_ZONE_ID: 'zone123' }), PUBLIC_PAGE_EDGE_TTL_SECONDS);
});

test('sMaxAge reads the directive wherever it sits', () => {
  assert.equal(sMaxAge('public, s-maxage=31536000, stale-while-revalidate=60'), 31536000);
  assert.equal(sMaxAge('S-MAXAGE=5'), 5);
  assert.equal(sMaxAge('public, max-age=3600'), null);
  assert.equal(sMaxAge(null), null);
});

const LEGACY = 'public, s-maxage=31536000, stale-while-revalidate=60';

async function cachedWith(cache: FakeCache, url: string, cacheControl: string, body = 'x') {
  await cache.put(url, new Response(body, { headers: { 'Cache-Control': cacheControl } }));
}

test('a page cached under the old year-long policy is dropped, not served', async () => {
  for (const env of [{}, SECRETS]) {
    await withRuntime(async (cache) => {
      const url = 'https://changelog.example.com/embed.json';
      await cachedWith(cache, url, LEGACY);
      assert.equal(await getCachedPage(new Request(url), env), undefined);
      assert.deepEqual(cache.deleted, [url]);
      assert.equal(cache.store.has(url), false);
    });
  }
});

test('a page cached under the current policy is served', async () => {
  for (const env of [{}, SECRETS]) {
    await withRuntime(async (cache) => {
      const url = 'https://changelog.example.com/';
      await cachedWith(cache, url, pageCacheControl(env), 'fresh');
      const hit = await getCachedPage(new Request(url), env);
      assert.equal(await hit?.text(), 'fresh');
      assert.deepEqual(cache.deleted, []);
    });
  }
});

test('day-long copies are dropped once the purge secrets are removed', async () => {
  await withRuntime(async (cache) => {
    const url = 'https://changelog.example.com/feed.xml';
    await cachedWith(cache, url, pageCacheControl(SECRETS));
    // Still fine while purging works...
    assert.ok(await getCachedPage(new Request(url), SECRETS));
    // ...but without it nothing could clear them, so they go.
    assert.equal(await getCachedPage(new Request(url), {}), undefined);
    assert.deepEqual(cache.deleted, [url]);
  });
});

// ─── Page cache keys ────────────────────────────────────

test('a page is cached under its URL without query parameters that do not change it', () => {
  assert.equal(pageCacheKeyUrl('https://x.test/?utm_source=news&ref=hn'), 'https://x.test/');
  assert.equal(pageCacheKeyUrl('https://x.test/embed.json#top'), 'https://x.test/embed.json');
  assert.equal(
    pageCacheKeyUrl('https://x.test/rivets?utm_source=a&before=20260304120000r12&x=1'),
    'https://x.test/rivets?before=20260304120000r12',
  );
});

test('the cache key keeps the platform, whatever order the parameters come in', () => {
  assert.equal(pageCacheKeyUrl('https://x.test/?platform=mac&utm_source=a'), 'https://x.test/?platform=mac');
  assert.equal(
    pageCacheKeyUrl('https://x.test/rivets/embed.json?platform=iphone-ipad&ref=x&before=e12'),
    pageCacheKeyUrl('https://x.test/rivets/embed.json?before=e12&platform=iphone-ipad'),
  );
  assert.notEqual(pageCacheKeyUrl('https://x.test/?platform=mac'), pageCacheKeyUrl('https://x.test/?platform=web'));
  assert.notEqual(pageCacheKeyUrl('https://x.test/?platform=mac'), pageCacheKeyUrl('https://x.test/'));
});

test("a platform's first page is purged, so it keeps the long lifetime; its older pages don't", () => {
  assert.equal(isOlderPage('https://x.test/?platform=mac'), false);
  assert.equal(pageEdgeTtl(SECRETS, 'https://x.test/feed.xml?platform=mac'), PURGED_PAGE_EDGE_TTL_SECONDS);
  assert.equal(pageEdgeTtl(SECRETS, 'https://x.test/?platform=mac&before=r3'), PUBLIC_PAGE_EDGE_TTL_SECONDS);
});

test('public page URLs add each platform\'s first pages, once per slug', () => {
  const urls = publicPageUrls('https://x.test', makeApp('rivets', false, 2), ['mac', 'mac', '', 'iphone-ipad']);
  assert.deepEqual(urls, [
    'https://x.test/rivets',
    'https://x.test/rivets/embed',
    'https://x.test/rivets/embed.json',
    'https://x.test/rivets/feed.xml',
    'https://x.test/rivets?platform=mac',
    'https://x.test/rivets/embed?platform=mac',
    'https://x.test/rivets/embed.json?platform=mac',
    'https://x.test/rivets/feed.xml?platform=mac',
    'https://x.test/rivets?platform=iphone-ipad',
    'https://x.test/rivets/embed?platform=iphone-ipad',
    'https://x.test/rivets/embed.json?platform=iphone-ipad',
    'https://x.test/rivets/feed.xml?platform=iphone-ipad',
  ]);
  const root = publicPageUrls('https://x.test', makeApp('default', true), ['web']);
  assert.ok(root.includes('https://x.test/?platform=web'));
});

test("purging an app drops the filtered pages of each of its platforms, used or not, and of one just removed", async () => {
  await withRuntime(async (cache, calls) => {
    const d1 = createD1();
    d1.sqlite.exec("INSERT INTO apps (id, slug, name, is_default) VALUES (2, 'other', 'Other', 0)");
    // Web has only a draft now, but may still have a cached page from before.
    d1.sqlite.exec(`INSERT INTO platforms (id, app_id, name, slug) VALUES
      (1, 1, 'Mac', 'mac'), (2, 1, 'Web', 'web'), (3, 2, 'Worker', 'worker')`);
    d1.sqlite.exec(`INSERT INTO releases (app_id, version, status, platform_id) VALUES
      (1, 'a', 'published', 1), (1, 'b', 'draft', 2), (1, 'c', 'published', NULL), (2, 'd', 'published', 3)`);
    const env = { ...SECRETS, DB: d1 as unknown as D1Database };
    const base = 'https://changelog.example.com';

    // Pages as the public router caches them, tracking parameters and all.
    for (const url of [`${base}/?platform=mac&utm_source=x`, `${base}/feed.xml?platform=web`, `${base}/embed.json?platform=ios`]) {
      await cachePage(new Request(url), new Response('page', { headers: { 'Cache-Control': pageCacheControl(env) } }));
    }
    // iOS was just renamed or deleted: no platform has its slug any more.
    await purgePublicCache(env, base, makeApp('default', true), ['ios']);

    assert.equal(cache.store.size, 0, 'every filtered copy is gone');
    const files = calls.flatMap((c) => JSON.parse(String(c.init.body)).files as string[]);
    for (const slug of ['mac', 'web', 'ios']) {
      for (const path of ['/', '/embed', '/embed.json', '/feed.xml']) {
        assert.ok(files.includes(`${base}${path}?platform=${slug}`), `${path}?platform=${slug}`);
      }
    }
    assert.ok(!files.some((f) => f.includes('worker')), "another app's platforms are not this app's");
    assert.equal(files.length, 16);
  });
});

test('a tracking-tagged visit shares, and is purged with, the plain page', async () => {
  await withRuntime(async (cache) => {
    const plain = 'https://changelog.example.com/';
    await cachePage(new Request(`${plain}?utm_source=newsletter`), new Response('page', {
      headers: { 'Cache-Control': pageCacheControl(SECRETS) },
    }));
    assert.deepEqual([...cache.store.keys()], [plain]);
    const hit = await getCachedPage(new Request(`${plain}?ref=twitter`), SECRETS);
    assert.equal(await hit?.text(), 'page');
    await purgePublicCache({}, 'https://changelog.example.com', makeApp('default', true));
    assert.equal(cache.store.size, 0);
  });
});

test('older pages keep the one-minute lifetime even when purges are global', () => {
  const older = 'https://x.test/?before=20260304120000r12';
  assert.equal(isOlderPage(older), true);
  assert.equal(isOlderPage('https://x.test/?utm_source=x'), false);
  assert.equal(pageEdgeTtl(SECRETS, older), PUBLIC_PAGE_EDGE_TTL_SECONDS);
  assert.equal(pageEdgeTtl(SECRETS, 'https://x.test/'), PURGED_PAGE_EDGE_TTL_SECONDS);
  assert.equal(pageCacheControl(SECRETS, older), `public, s-maxage=${PUBLIC_PAGE_EDGE_TTL_SECONDS}`);
});

test('a day-long copy of an older page is dropped, since no purge names it', async () => {
  await withRuntime(async (cache) => {
    const older = 'https://changelog.example.com/?before=e9';
    await cachedWith(cache, older, pageCacheControl(SECRETS));
    assert.equal(await getCachedPage(new Request(older), SECRETS), undefined);
    assert.deepEqual(cache.deleted, [older]);
  });
});

// ─── Global purge ───────────────────────────────────────

test('zone purge is off unless both secrets are set', () => {
  assert.equal(zonePurgeConfig({}), null);
  assert.equal(zonePurgeConfig({ CACHE_PURGE_ZONE_ID: 'z' }), null);
  assert.equal(zonePurgeConfig({ CACHE_PURGE_API_TOKEN: 't' }), null);
  assert.equal(zonePurgeConfig({ CACHE_PURGE_ZONE_ID: ' ', CACHE_PURGE_API_TOKEN: 't' }), null);
  assert.deepEqual(zonePurgeConfig({ CACHE_PURGE_ZONE_ID: ' z ', CACHE_PURGE_API_TOKEN: 't\n' }), {
    zoneId: 'z',
    apiToken: 't',
  });
});

test('without the secrets a purge clears this data centre only', async () => {
  await withRuntime(async (cache, calls) => {
    await purgePublicCache({}, 'https://changelog.example.com', makeApp('default', true));
    assert.deepEqual(cache.deleted, publicPageUrls('https://changelog.example.com', makeApp('default', true)));
    assert.equal(calls.length, 0);
  });
});

test('with the secrets a purge also clears every data centre by URL', async () => {
  await withRuntime(async (cache, calls) => {
    const app = makeApp('default', true);
    await purgePublicCache(SECRETS, 'https://changelog.example.com', app);

    const urls = publicPageUrls('https://changelog.example.com', app);
    assert.deepEqual(cache.deleted, urls);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.cloudflare.com/client/v4/zones/zone123/purge_cache');
    assert.equal(calls[0].init.method, 'POST');
    const headers = new Headers(calls[0].init.headers);
    assert.equal(headers.get('Authorization'), 'Bearer tok');
    assert.equal(headers.get('Content-Type'), 'application/json');
    assert.deepEqual(JSON.parse(String(calls[0].init.body)), { files: urls });
  });
});

test("a global purge covers only the calling app's pages, slug paths included", async () => {
  await withRuntime(async (_cache, calls) => {
    const app = makeApp('worker', false, 2);
    await purgePublicCache(SECRETS, 'https://changelog.example.com', app);
    await purgeReleasePages(SECRETS, 'https://changelog.example.com', app, ['worker-v0.1.75']);

    const files = calls.flatMap((c) => JSON.parse(String(c.init.body)).files as string[]);
    assert.deepEqual(files, [
      'https://changelog.example.com/worker',
      'https://changelog.example.com/worker/embed',
      'https://changelog.example.com/worker/embed.json',
      'https://changelog.example.com/worker/feed.xml',
      'https://changelog.example.com/worker/releases/worker-v0.1.75',
    ]);
    // Nothing at the site root, which belongs to the default app.
    assert.ok(!files.some((f) => f === 'https://changelog.example.com/'));
  });
});

test('long purge lists are split into batches the API accepts', async () => {
  await withRuntime(async (cache, calls) => {
    const versions = Array.from({ length: ZONE_PURGE_BATCH_SIZE * 2 + 5 }, (_, i) => `v1.0.${i}`);
    await purgeReleasePages(SECRETS, 'https://x.test', makeApp('default', true), versions);

    assert.equal(cache.deleted.length, versions.length);
    const sizes = calls.map((c) => JSON.parse(String(c.init.body)).files.length);
    assert.deepEqual(sizes, [ZONE_PURGE_BATCH_SIZE, ZONE_PURGE_BATCH_SIZE, 5]);
    const files = calls.flatMap((c) => JSON.parse(String(c.init.body)).files);
    assert.deepEqual(files, releasePageUrls('https://x.test', makeApp('default', true), versions));
  });
});

test('an empty purge makes no calls', async () => {
  await withRuntime(async (cache, calls) => {
    await purgeReleasePages(SECRETS, 'https://x.test', makeApp('default', true), []);
    assert.equal(cache.deleted.length, 0);
    assert.equal(calls.length, 0);
  });
});

test('a failed zone purge is logged, not thrown, and the local purge still runs', async () => {
  await withRuntime(
    async (cache, calls) => {
      await purgeUrls(SECRETS, ['https://x.test/']);
      assert.deepEqual(cache.deleted, ['https://x.test/']);
      assert.equal(calls.length, 1);
    },
    () => new Response('{"success":false}', { status: 403 }),
  );
  await withRuntime(
    async (cache) => {
      await purgeUrls(SECRETS, ['https://x.test/']);
      assert.deepEqual(cache.deleted, ['https://x.test/']);
    },
    () => {
      throw new Error('network down');
    },
  );
});
