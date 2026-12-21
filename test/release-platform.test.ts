/**
 * Tests for platforms over the API: managing an app's list (/api/platforms),
 * naming one on a release's create, update (published releases included, so
 * installations can label their history) and the webhook, the validation
 * rules, and the cache purges a change makes.
 *
 * Run with: npm test  (node --test, native TypeScript — no extra deps).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { apiKeyFor, callApi, createApp, createEnv, ORIGIN, type TestEnv } from './support/worker-env.ts';
import { MAX_PLATFORM_LENGTH, parsePlatformName, platformSlug } from '../src/services/platforms.ts';
import { fetchChangelogData } from '../src/services/changelog-data.ts';
import { buildEmbedJson } from '../src/services/embed-json.ts';

async function setup(): Promise<{ env: TestEnv; key: string }> {
  const env = createEnv();
  return { env, key: await apiKeyFor(env, 1) };
}

/** Run `fn` with a `caches.default` that records every URL it is asked to delete. */
async function recordingPurges(fn: (deleted: string[]) => Promise<void>) {
  const g = globalThis as any;
  const saved = g.caches;
  const deleted: string[] = [];
  g.caches = {
    default: {
      match: async () => undefined,
      put: async () => {},
      delete: async (req: Request | string) => {
        deleted.push(typeof req === 'string' ? req : req.url);
        return true;
      },
    },
  };
  try {
    await fn(deleted);
  } finally {
    g.caches = saved;
  }
}

/** Add platforms to the key's app, in this order. */
async function addPlatforms(env: TestEnv, key: string, ...names: string[]) {
  const created = [];
  for (const name of names) {
    const res = await callApi(env, 'POST', '/api/platforms', { key, json: { name } });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    created.push(res.body);
  }
  return created;
}

async function publishedRelease(env: TestEnv, key: string, version: string, platform?: unknown) {
  const created = await callApi(env, 'POST', '/api/releases', {
    key,
    json: platform === undefined ? { version } : { version, platform },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const published = await callApi(env, 'POST', `/api/releases/${created.body.id}/publish`, { key });
  assert.equal(published.status, 200);
  return created.body;
}

// ─── The slug and the name rules ──────────────────────────

test('platformSlug lowercases and turns every other run of characters into one dash', () => {
  assert.equal(platformSlug('iPhone & iPad'), 'iphone-ipad');
  assert.equal(platformSlug('Mac'), 'mac');
  assert.equal(platformSlug('  Web / PWA!! '), 'web-pwa');
  assert.equal(platformSlug('Apple Watch (watchOS 11)'), 'apple-watch-watchos-11');
  assert.equal(platformSlug('---'), '');
});

test('a platform name is trimmed, required, and refused when too long or without a letter or digit', () => {
  assert.deepEqual(parsePlatformName('  Mac '), { ok: true, value: 'Mac' });
  assert.equal(parsePlatformName('x'.repeat(MAX_PLATFORM_LENGTH)).ok, true);
  assert.equal(parsePlatformName(` ${'x'.repeat(MAX_PLATFORM_LENGTH)} `).ok, true, 'length counts after trimming');
  for (const bad of ['', '   ', null, undefined, 'x'.repeat(MAX_PLATFORM_LENGTH + 1), '&&', 42, true, ['Mac'], { name: 'Mac' }]) {
    assert.equal(parsePlatformName(bad).ok, false, JSON.stringify(bad));
  }
});

// ─── /api/platforms ────────────────────────────────────────

test('platforms are added at the end, listed in order with their release counts, and unique by slug', async () => {
  const { env, key } = await setup();
  const [web, mac] = await addPlatforms(env, key, '  Web ', 'Mac');
  assert.equal(web.name, 'Web');
  assert.equal(web.slug, 'web');
  assert.ok(mac.sort_order > web.sort_order);

  for (const name of ['mac', 'MAC!', '', 'x'.repeat(MAX_PLATFORM_LENGTH + 1), 7]) {
    const res = await callApi(env, 'POST', '/api/platforms', { key, json: { name } });
    assert.equal(res.status, 400, JSON.stringify(name));
  }

  // At a position: first.
  const ios = await callApi(env, 'POST', '/api/platforms', { key, json: { name: 'iPhone & iPad', position: 0 } });
  assert.equal(ios.status, 201);
  await publishedRelease(env, key, 'v1', 'mac');
  await callApi(env, 'POST', '/api/releases', { key, json: { version: 'v2', platform: 'Mac' } });

  const list = await callApi(env, 'GET', '/api/platforms', { key });
  assert.deepEqual(
    list.body.map((p: any) => [p.name, p.slug, p.release_count, p.published_count]),
    [['iPhone & iPad', 'iphone-ipad', 0, 0], ['Web', 'web', 0, 0], ['Mac', 'mac', 2, 1]],
  );

  // Another app has its own list.
  const otherKey = await apiKeyFor(env, await createApp(env, 'other'));
  assert.deepEqual((await callApi(env, 'GET', '/api/platforms', { key: otherKey })).body, []);
  assert.equal((await addPlatforms(env, otherKey, 'Mac'))[0].slug, 'mac', 'the same name is fine in another app');
});

test('PUT renames and moves a platform; its releases follow the new name', async () => {
  const { env, key } = await setup();
  const [web, mac, worker] = await addPlatforms(env, key, 'Web', 'Mac', 'Worker');
  const release = await publishedRelease(env, key, 'v1', 'Mac');

  const renamed = await callApi(env, 'PUT', `/api/platforms/${mac.id}`, { key, json: { name: 'macOS' } });
  assert.equal(renamed.status, 200);
  assert.deepEqual([renamed.body.name, renamed.body.slug], ['macOS', 'macos']);
  assert.equal((await callApi(env, 'GET', `/api/releases/${release.id}`, { key })).body.platform, 'macOS');

  const clash = await callApi(env, 'PUT', `/api/platforms/${mac.id}`, { key, json: { name: 'web' } });
  assert.equal(clash.status, 400);
  assert.match(clash.body.error, /already exists/);

  await callApi(env, 'PUT', `/api/platforms/${worker.id}`, { key, json: { position: 0 } });
  const order = (await callApi(env, 'GET', '/api/platforms', { key })).body.map((p: any) => p.id);
  assert.deepEqual(order, [worker.id, web.id, mac.id]);

  const otherKey = await apiKeyFor(env, await createApp(env, 'other'));
  const foreign = await callApi(env, 'PUT', `/api/platforms/${web.id}`, { key: otherKey, json: { name: 'Hacked' } });
  assert.equal(foreign.status, 404);
  assert.equal((await callApi(env, 'DELETE', `/api/platforms/${web.id}`, { key: otherKey })).status, 404);
});

test('DELETE leaves its releases with no platform, or with move_to merges them into another', async () => {
  const { env, key } = await setup();
  const [ios, ipad, mac] = await addPlatforms(env, key, 'iOS', 'iPadOS', 'Mac');
  const a = await publishedRelease(env, key, 'ios-1', 'iOS');
  const b = await publishedRelease(env, key, 'ipad-1', 'iPadOS');
  const c = await publishedRelease(env, key, 'mac-1', 'Mac');

  assert.equal((await callApi(env, 'DELETE', `/api/platforms/${ipad.id}?move_to=${ipad.id}`, { key })).status, 400);
  assert.equal((await callApi(env, 'DELETE', `/api/platforms/${ipad.id}?move_to=nope`, { key })).status, 400);

  const merged = await callApi(env, 'DELETE', `/api/platforms/${ipad.id}?move_to=ios`, { key });
  assert.equal(merged.status, 200);
  assert.equal(merged.body.moved, 1);
  assert.equal((await callApi(env, 'GET', `/api/releases/${b.id}`, { key })).body.platform, 'iOS');
  assert.equal((await callApi(env, 'GET', `/api/releases/${a.id}`, { key })).body.platform, 'iOS');

  const dropped = await callApi(env, 'DELETE', `/api/platforms/${mac.id}`, { key });
  assert.equal(dropped.status, 200);
  const after = (await callApi(env, 'GET', `/api/releases/${c.id}`, { key })).body;
  assert.deepEqual([after.platform, after.platform_id], [null, null]);
  assert.deepEqual((await callApi(env, 'GET', '/api/platforms', { key })).body.map((p: any) => p.id), [ios.id]);
});

// ─── A release's platform ──────────────────────────────────

test('POST /api/releases names a platform by name or slug, and every read returns its name', async () => {
  const { env, key } = await setup();
  const [ios] = await addPlatforms(env, key, 'iPhone & iPad');
  const created = await callApi(env, 'POST', '/api/releases', {
    key,
    json: { version: 'ios-1.6.0', platform: '  iPhone & iPad ' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.platform, 'iPhone & iPad');
  assert.equal(created.body.platform_id, ios.id);
  const bySlug = await callApi(env, 'POST', '/api/releases', { key, json: { version: 'ios-1.7.0', platform: 'iphone-ipad' } });
  assert.equal(bySlug.body.platform, 'iPhone & iPad');

  const plain = await callApi(env, 'POST', '/api/releases', { key, json: { version: 'v1' } });
  assert.equal(plain.body.platform, null);

  const one = await callApi(env, 'GET', `/api/releases/${created.body.id}`, { key });
  assert.equal(one.body.platform, 'iPhone & iPad');
  const list = await callApi(env, 'GET', '/api/releases', { key });
  assert.deepEqual(
    list.body.map((r: any) => [r.version, r.platform]).sort(),
    [['ios-1.6.0', 'iPhone & iPad'], ['ios-1.7.0', 'iPhone & iPad'], ['v1', null]],
  );
  const published = await callApi(env, 'POST', `/api/releases/${created.body.id}/publish`, { key });
  assert.equal(published.body.platform, 'iPhone & iPad');
});

test('an unknown or invalid platform is a 400 that names the known ones, and writes nothing', async () => {
  const { env, key } = await setup();
  await addPlatforms(env, key, 'Mac', 'Web');
  for (const platform of ['Linux', 7, '!!', 'x'.repeat(MAX_PLATFORM_LENGTH + 1)]) {
    const res = await callApi(env, 'POST', '/api/releases', { key, json: { version: 'v1', platform } });
    assert.equal(res.status, 400, JSON.stringify(platform));
    assert.match(res.body.error, /platform/);
  }
  const unknown = await callApi(env, 'POST', '/api/releases', { key, json: { version: 'v1', platform: 'Linux' } });
  assert.match(unknown.body.error, /Known platforms: Mac, Web/);
  assert.match(unknown.body.error, /POST \/api\/platforms/);
  assert.deepEqual((await callApi(env, 'GET', '/api/releases', { key })).body, []);

  // Another app's platform is unknown here.
  const otherKey = await apiKeyFor(env, await createApp(env, 'other'));
  await addPlatforms(env, otherKey, 'Worker');
  assert.equal((await callApi(env, 'POST', '/api/releases', { key, json: { version: 'v1', platform: 'Worker' } })).status, 400);

  const release = await publishedRelease(env, key, 'v2', 'Mac');
  const res = await callApi(env, 'PUT', `/api/releases/${release.id}`, { key, json: { title: 'Renamed', platform: 'Linux' } });
  assert.equal(res.status, 400);
  const after = await callApi(env, 'GET', `/api/releases/${release.id}`, { key });
  assert.equal(after.body.platform, 'Mac');
  assert.equal(after.body.title, '', 'nothing else changed either');
});

test('PUT sets and clears the platform of a published release, and leaves it alone when omitted', async () => {
  const { env, key } = await setup();
  await addPlatforms(env, key, 'Mac');
  const release = await publishedRelease(env, key, 'mac-1.13.0');
  assert.equal(release.platform, null);

  const set = await callApi(env, 'PUT', `/api/releases/${release.id}`, { key, json: { platform: 'Mac' } });
  assert.equal(set.status, 200);
  assert.equal(set.body.platform, 'Mac');
  assert.equal(set.body.status, 'published', 'still published');

  const other = await callApi(env, 'PUT', `/api/releases/${release.id}`, { key, json: { title: 'Fixes' } });
  assert.equal(other.body.platform, 'Mac');

  const cleared = await callApi(env, 'PUT', `/api/releases/${release.id}`, { key, json: { platform: null } });
  assert.equal(cleared.body.platform, null);
  await callApi(env, 'PUT', `/api/releases/${release.id}`, { key, json: { platform: 'Mac' } });
  const blank = await callApi(env, 'PUT', `/api/releases/${release.id}`, { key, json: { platform: '' } });
  assert.equal(blank.body.platform, null, 'an empty string clears it too');
});

test("a key can't set the platform of another app's release", async () => {
  const { env, key } = await setup();
  await addPlatforms(env, key, 'Mac', 'Web');
  const otherKey = await apiKeyFor(env, await createApp(env, 'other'));
  await addPlatforms(env, otherKey, 'Web');
  const release = await publishedRelease(env, key, 'v1', 'Mac');
  const res = await callApi(env, 'PUT', `/api/releases/${release.id}`, { key: otherKey, json: { platform: 'Web' } });
  assert.equal(res.status, 404);
  assert.equal((await callApi(env, 'GET', `/api/releases/${release.id}`, { key })).body.platform, 'Mac');
});

test('backfilled platforms reach the public page, its filter and embed.json', async () => {
  const { env, key } = await setup();
  await addPlatforms(env, key, 'Web', 'Mac');
  const web = await publishedRelease(env, key, 'web-1');
  const mac = await publishedRelease(env, key, 'mac-1');
  const db = env.DB as unknown as D1Database;
  assert.deepEqual((await fetchChangelogData(db, 1)).platforms, [], 'no platform has a release yet');

  await callApi(env, 'PUT', `/api/releases/${web.id}`, { key, json: { platform: 'Web' } });
  await callApi(env, 'PUT', `/api/releases/${mac.id}`, { key, json: { platform: 'Mac' } });
  const all = await fetchChangelogData(db, 1);
  assert.deepEqual(all.platforms.map((p) => p.slug), ['web', 'mac'], 'in the managed order');
  const onlyMac = await fetchChangelogData(db, 1, null, 'mac');
  assert.deepEqual(onlyMac?.releases.map((r) => r.version), ['mac-1']);

  const json = buildEmbedJson(all, ORIGIN, ORIGIN);
  assert.deepEqual(json.releases.map((r) => [r.version, r.platform]).sort(), [['mac-1', 'Mac'], ['web-1', 'Web']]);
});

// ─── Cache purges ──────────────────────────────────────────

const PAGES = ['/', '/embed', '/embed.json', '/feed.xml'];

test("changing a published release's platform purges every platform's filtered pages", async () => {
  const { env, key } = await setup();
  await addPlatforms(env, key, 'Mac', 'Web');
  const release = await publishedRelease(env, key, 'v1', 'Mac');
  await recordingPurges(async (deleted) => {
    const res = await callApi(env, 'PUT', `/api/releases/${release.id}`, { key, json: { platform: 'Web' } });
    assert.equal(res.status, 200);
    for (const path of PAGES) {
      assert.ok(deleted.includes(`${ORIGIN}${path}`), `${path}`);
      assert.ok(deleted.includes(`${ORIGIN}${path}?platform=web`), `${path} new platform`);
      assert.ok(deleted.includes(`${ORIGIN}${path}?platform=mac`), `${path} former platform`);
    }
    assert.ok(deleted.includes(`${ORIGIN}/releases/v1`), 'the permalink shows the badge');
  });
});

test("deleting a release purges its platform's filtered pages", async () => {
  const { env, key } = await setup();
  await addPlatforms(env, key, 'Worker');
  const release = await publishedRelease(env, key, 'v1', 'Worker');
  await recordingPurges(async (deleted) => {
    const res = await callApi(env, 'DELETE', `/api/releases/${release.id}`, { key });
    assert.equal(res.status, 200);
    assert.ok(deleted.includes(`${ORIGIN}/feed.xml?platform=worker`));
  });
});

test("renaming a platform purges its old and new slugs' pages and its releases' permalinks", async () => {
  const { env, key } = await setup();
  const [mac] = await addPlatforms(env, key, 'Mac', 'Web');
  await publishedRelease(env, key, 'v1', 'Mac');
  await publishedRelease(env, key, 'v2', 'Web');
  await recordingPurges(async (deleted) => {
    const res = await callApi(env, 'PUT', `/api/platforms/${mac.id}`, { key, json: { name: 'macOS' } });
    assert.equal(res.status, 200);
    for (const path of PAGES) {
      assert.ok(deleted.includes(`${ORIGIN}${path}?platform=mac`), `${path} old slug`);
      assert.ok(deleted.includes(`${ORIGIN}${path}?platform=macos`), `${path} new slug`);
    }
    assert.ok(deleted.includes(`${ORIGIN}/releases/v1`), 'the permalink shows the new name');
    assert.ok(!deleted.includes(`${ORIGIN}/releases/v2`), "another platform's permalinks are untouched");
  });
});

test("deleting a platform purges its slug's pages and its releases' permalinks", async () => {
  const { env, key } = await setup();
  const [ipad] = await addPlatforms(env, key, 'iPadOS', 'iOS');
  await publishedRelease(env, key, 'v1', 'iPadOS');
  await recordingPurges(async (deleted) => {
    const res = await callApi(env, 'DELETE', `/api/platforms/${ipad.id}?move_to=ios`, { key });
    assert.equal(res.status, 200);
    for (const path of PAGES) {
      assert.ok(deleted.includes(`${ORIGIN}${path}?platform=ipados`), `${path} deleted slug`);
      assert.ok(deleted.includes(`${ORIGIN}${path}?platform=ios`), `${path} merged into`);
    }
    assert.ok(deleted.includes(`${ORIGIN}/releases/v1`));
  });
});

test('the webhook sets a new release’s platform and fills an empty one, never overwriting', async () => {
  const { env, key } = await setup();
  await addPlatforms(env, key, 'Web', 'Mac');
  const first = await callApi(env, 'POST', '/api/webhook', {
    key,
    json: { release: { version: 'v1', platform: 'Web', publish: true }, entries: [{ title: 'One' }] },
  });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.release.platform, 'Web');

  const again = await callApi(env, 'POST', '/api/webhook', {
    key,
    json: { release: { version: 'v1', platform: 'Mac' }, entries: [{ title: 'Two' }] },
  });
  assert.equal(again.body.release.platform, 'Web');

  const unset = await callApi(env, 'POST', '/api/webhook', { key, json: { release: { version: 'v3' }, entries: [{ title: 'Four' }] } });
  assert.equal(unset.status, 201);
  const filled = await callApi(env, 'POST', '/api/webhook', {
    key,
    json: { release: { version: 'v3', platform: 'mac' }, entries: [{ title: 'Five' }] },
  });
  assert.equal(filled.body.release.platform, 'Mac');

  const bad = await callApi(env, 'POST', '/api/webhook', {
    key,
    json: { release: { version: 'v2', platform: 'Linux' }, entries: [{ title: 'Three' }] },
  });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /release\.platform/);
  const releases = (await callApi(env, 'GET', '/api/releases', { key })).body;
  assert.ok(!releases.some((r: any) => r.version === 'v2'), 'nothing was written');
});
