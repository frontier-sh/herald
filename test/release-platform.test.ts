/**
 * Tests for a release's platform over the API: setting it on create, update
 * (published releases included, so installations can label their history)
 * and the webhook, the validation rules, and the cache purges a change makes.
 *
 * Run with: npm test  (node --test, native TypeScript — no extra deps).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { apiKeyFor, callApi, createApp, createEnv, ORIGIN, type TestEnv } from './support/worker-env.ts';
import { MAX_PLATFORM_LENGTH, parsePlatformInput, platformSlug } from '../src/services/platforms.ts';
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

// ─── The slug and the input rules ──────────────────────────

test('platformSlug lowercases and turns every other run of characters into one dash', () => {
  assert.equal(platformSlug('iPhone & iPad'), 'iphone-ipad');
  assert.equal(platformSlug('Mac'), 'mac');
  assert.equal(platformSlug('  Web / PWA!! '), 'web-pwa');
  assert.equal(platformSlug('Apple Watch (watchOS 11)'), 'apple-watch-watchos-11');
  assert.equal(platformSlug('---'), '');
});

test('a submitted platform is trimmed, empty means none, and bad values are refused', () => {
  assert.deepEqual(parsePlatformInput('  Mac '), { ok: true, value: 'Mac' });
  assert.deepEqual(parsePlatformInput(''), { ok: true, value: null });
  assert.deepEqual(parsePlatformInput('   '), { ok: true, value: null });
  assert.deepEqual(parsePlatformInput(null), { ok: true, value: null });
  assert.equal(parsePlatformInput('x'.repeat(MAX_PLATFORM_LENGTH)).ok, true);
  assert.equal(parsePlatformInput(` ${'x'.repeat(MAX_PLATFORM_LENGTH)} `).ok, true, 'length counts after trimming');
  for (const bad of ['x'.repeat(MAX_PLATFORM_LENGTH + 1), '&&', 42, true, ['Mac'], { name: 'Mac' }]) {
    assert.equal(parsePlatformInput(bad).ok, false, JSON.stringify(bad));
  }
});

// ─── API ───────────────────────────────────────────────────

test('POST /api/releases stores the platform and every read returns it', async () => {
  const { env, key } = await setup();
  const created = await callApi(env, 'POST', '/api/releases', {
    key,
    json: { version: 'ios-1.6.0', platform: '  iPhone & iPad ' },
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.platform, 'iPhone & iPad');

  const plain = await callApi(env, 'POST', '/api/releases', { key, json: { version: 'v1' } });
  assert.equal(plain.body.platform, null);

  const one = await callApi(env, 'GET', `/api/releases/${created.body.id}`, { key });
  assert.equal(one.body.platform, 'iPhone & iPad');
  const list = await callApi(env, 'GET', '/api/releases', { key });
  assert.deepEqual(
    list.body.map((r: any) => [r.version, r.platform]).sort(),
    [['ios-1.6.0', 'iPhone & iPad'], ['v1', null]],
  );
  const published = await callApi(env, 'POST', `/api/releases/${created.body.id}/publish`, { key });
  assert.equal(published.body.platform, 'iPhone & iPad');
});

test('an invalid platform is a 400 and writes nothing', async () => {
  const { env, key } = await setup();
  for (const platform of ['x'.repeat(MAX_PLATFORM_LENGTH + 1), 7, '!!']) {
    const res = await callApi(env, 'POST', '/api/releases', { key, json: { version: 'v1', platform } });
    assert.equal(res.status, 400, JSON.stringify(platform));
    assert.match(res.body.error, /platform/);
  }
  assert.deepEqual((await callApi(env, 'GET', '/api/releases', { key })).body, []);

  const release = await publishedRelease(env, key, 'v2', 'Mac');
  const res = await callApi(env, 'PUT', `/api/releases/${release.id}`, {
    key,
    json: { title: 'Renamed', platform: 'x'.repeat(MAX_PLATFORM_LENGTH + 1) },
  });
  assert.equal(res.status, 400);
  const after = await callApi(env, 'GET', `/api/releases/${release.id}`, { key });
  assert.equal(after.body.platform, 'Mac');
  assert.equal(after.body.title, '', 'nothing else changed either');
});

test('PUT sets and clears the platform of a published release, and leaves it alone when omitted', async () => {
  const { env, key } = await setup();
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
  const otherApp = await createApp(env, 'other');
  const otherKey = await apiKeyFor(env, otherApp);
  const release = await publishedRelease(env, key, 'v1', 'Mac');
  const res = await callApi(env, 'PUT', `/api/releases/${release.id}`, { key: otherKey, json: { platform: 'Web' } });
  assert.equal(res.status, 404);
  assert.equal((await callApi(env, 'GET', `/api/releases/${release.id}`, { key })).body.platform, 'Mac');
});

test('backfilled platforms reach the public page, its filter and embed.json', async () => {
  const { env, key } = await setup();
  const web = await publishedRelease(env, key, 'web-1');
  const mac = await publishedRelease(env, key, 'mac-1');
  const db = env.DB as unknown as D1Database;
  assert.deepEqual((await fetchChangelogData(db, 1)).platforms, []);

  await callApi(env, 'PUT', `/api/releases/${web.id}`, { key, json: { platform: 'Web' } });
  await callApi(env, 'PUT', `/api/releases/${mac.id}`, { key, json: { platform: 'Mac' } });
  const all = await fetchChangelogData(db, 1);
  assert.deepEqual(all.platforms.map((p) => p.slug).sort(), ['mac', 'web']);
  const onlyMac = await fetchChangelogData(db, 1, null, 'mac');
  assert.deepEqual(onlyMac?.releases.map((r) => r.version), ['mac-1']);

  const json = buildEmbedJson(all, ORIGIN, ORIGIN);
  assert.deepEqual(json.releases.map((r) => [r.version, r.platform]).sort(), [['mac-1', 'Mac'], ['web-1', 'Web']]);
});

test("changing a published release's platform purges both platforms' filtered pages", async () => {
  const { env, key } = await setup();
  const release = await publishedRelease(env, key, 'v1', 'Mac');
  await recordingPurges(async (deleted) => {
    const res = await callApi(env, 'PUT', `/api/releases/${release.id}`, { key, json: { platform: 'macOS' } });
    assert.equal(res.status, 200);
    for (const path of ['/', '/embed', '/embed.json', '/feed.xml']) {
      assert.ok(deleted.includes(`${ORIGIN}${path}`), `${path}`);
      assert.ok(deleted.includes(`${ORIGIN}${path}?platform=macos`), `${path} new platform`);
      assert.ok(deleted.includes(`${ORIGIN}${path}?platform=mac`), `${path} former platform`);
    }
    assert.ok(deleted.includes(`${ORIGIN}/releases/v1`), 'the permalink shows the badge');
  });
});

test("deleting a release purges its platform's filtered pages", async () => {
  const { env, key } = await setup();
  const release = await publishedRelease(env, key, 'v1', 'Worker');
  await recordingPurges(async (deleted) => {
    const res = await callApi(env, 'DELETE', `/api/releases/${release.id}`, { key });
    assert.equal(res.status, 200);
    assert.ok(deleted.includes(`${ORIGIN}/feed.xml?platform=worker`));
  });
});

test('the webhook sets a new release’s platform and fills an empty one, never overwriting', async () => {
  const { env, key } = await setup();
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

  const bad = await callApi(env, 'POST', '/api/webhook', {
    key,
    json: { release: { version: 'v2', platform: 'x'.repeat(MAX_PLATFORM_LENGTH + 1) }, entries: [{ title: 'Three' }] },
  });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /release\.platform/);
});
