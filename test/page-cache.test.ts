/**
 * Tests for answering public pages from the edge cache before app resolution.
 *
 * Run with: npm test  (node --test, native TypeScript — no extra deps).
 *
 * Resolving the app is a D1 query. A cache hit must not make it, or every hit
 * in a data centre far from the database pays a full round trip.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { servePageFromCache } from '../src/middleware/page-cache.ts';
import { pageCacheControl } from '../src/services/cache.ts';

class FakeCache {
  store = new Map<string, Response>();
  lookups = 0;
  async match(req: Request | string) {
    this.lookups++;
    return this.store.get(typeof req === 'string' ? req : req.url)?.clone();
  }
  async put(req: Request | string, res: Response) {
    this.store.set(typeof req === 'string' ? req : req.url, res);
  }
  async delete(req: Request | string) {
    return this.store.delete(typeof req === 'string' ? req : req.url);
  }
}

/** An app shaped like the public router: cache, then "resolve the app", then render. */
function makeApp() {
  const seen = { resolved: 0, rendered: 0 };
  const app = new Hono();
  const resolveApp = async (_c: unknown, next: () => Promise<void>) => {
    seen.resolved++; // stands in for the D1 lookup
    await next();
  };
  app.get('/', servePageFromCache, resolveApp, (c) => {
    seen.rendered++;
    return c.text('rendered');
  });
  app.post('/', servePageFromCache, resolveApp, (c) => c.text('posted'));
  return { app, seen };
}

async function withCache(fn: (cache: FakeCache) => Promise<void>) {
  const g = globalThis as any;
  const saved = g.caches;
  const cache = new FakeCache();
  g.caches = { default: cache };
  try {
    await fn(cache);
  } finally {
    g.caches = saved;
  }
}

const URL_ = 'https://changelog.example.com/';

test('a cache hit is served without resolving the app', async () => {
  await withCache(async (cache) => {
    await cache.put(URL_, new Response('cached', { headers: { 'Cache-Control': pageCacheControl({}) } }));
    const { app, seen } = makeApp();
    const res = await app.request(URL_, {}, {});
    assert.equal(await res.text(), 'cached');
    assert.deepEqual(seen, { resolved: 0, rendered: 0 });
  });
});

test('a cache miss falls through to app resolution and render', async () => {
  await withCache(async () => {
    const { app, seen } = makeApp();
    const res = await app.request(URL_, {}, {});
    assert.equal(await res.text(), 'rendered');
    assert.deepEqual(seen, { resolved: 1, rendered: 1 });
  });
});

test('an old year-long copy is not served from in front of resolution', async () => {
  await withCache(async (cache) => {
    await cache.put(URL_, new Response('stale', { headers: { 'Cache-Control': 'public, s-maxage=31536000' } }));
    const { app, seen } = makeApp();
    const res = await app.request(URL_, {}, {});
    assert.equal(await res.text(), 'rendered');
    assert.equal(seen.resolved, 1);
    assert.equal(cache.store.has(URL_), false);
  });
});

test('non-GET requests never consult the cache', async () => {
  await withCache(async (cache) => {
    const { app } = makeApp();
    const res = await app.request(URL_, { method: 'POST' }, {});
    assert.equal(await res.text(), 'posted');
    assert.equal(cache.lookups, 0);
  });
});

test('a visit with tracking parameters is answered from the plain page', async () => {
  await withCache(async (cache) => {
    await cache.put(URL_, new Response('cached', { headers: { 'Cache-Control': pageCacheControl({}) } }));
    const { app, seen } = makeApp();
    const res = await app.request(`${URL_}?utm_source=newsletter`, {}, {});
    assert.equal(await res.text(), 'cached');
    assert.deepEqual(seen, { resolved: 0, rendered: 0 });
  });
});

test('an older page is its own cache entry', async () => {
  await withCache(async (cache) => {
    await cache.put(URL_, new Response('first page', { headers: { 'Cache-Control': pageCacheControl({}) } }));
    const { app, seen } = makeApp();
    const res = await app.request(`${URL_}?before=e12`, {}, {});
    assert.equal(await res.text(), 'rendered');
    assert.deepEqual(seen, { resolved: 1, rendered: 1 });
  });
});

test('each platform is its own cache entry, shared by tracking-tagged visits', async () => {
  await withCache(async (cache) => {
    await cache.put(URL_, new Response('all', { headers: { 'Cache-Control': pageCacheControl({}) } }));
    await cache.put(`${URL_}?platform=mac`, new Response('mac', { headers: { 'Cache-Control': pageCacheControl({}) } }));
    const { app, seen } = makeApp();
    assert.equal(await (await app.request(`${URL_}?platform=mac&utm_source=x`, {}, {})).text(), 'mac');
    assert.equal(await (await app.request(`${URL_}?ref=y`, {}, {})).text(), 'all');
    assert.deepEqual(seen, { resolved: 0, rendered: 0 });
    assert.equal(await (await app.request(`${URL_}?platform=web`, {}, {})).text(), 'rendered');
  });
});
