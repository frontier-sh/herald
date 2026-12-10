/**
 * Entry media end to end: `POST /api/images`, the `media` field on the entry
 * and webhook endpoints, and every place media is served back out (API,
 * embed.json, RSS, Slack), plus the AI rewrite leaving it alone.
 *
 * Run with: npm test. The API router runs against a real SQLite schema (all
 * migrations applied) via test/support/worker-env.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apiKeyFor,
  callApi,
  createApp,
  createEnv,
  ORIGIN,
  type TestEnv,
} from './support/worker-env.ts';
import { makeGif, makePng } from './support/fixtures.ts';
import {
  contentImageKeyFromUrl,
  mediaFromAdminForm,
  parseMediaInput,
  MAX_ENTRY_MEDIA,
} from '../src/services/media.ts';
import { setAppSetting } from '../src/services/settings.ts';
import { fetchChangelogData } from '../src/services/changelog-data.ts';
import { buildEmbedJson } from '../src/services/embed-json.ts';
import { generateRSS } from '../src/services/rss.ts';
import { handleQueue } from '../src/queue/handler.ts';
import { buildEntryMessage, buildReleaseMessage, slackImageFor } from '../src/services/slack-format.ts';
import type { EntryMedia } from '../src/db/schema.ts';

const DEFAULT_APP = 1;

async function setup(): Promise<{ env: TestEnv; key: string }> {
  const env = createEnv();
  return { env, key: await apiKeyFor(env, DEFAULT_APP) };
}

async function upload(
  env: TestEnv,
  key: string,
  bytes: Uint8Array,
  type = 'image/png',
): Promise<{ status: number; body: any }> {
  return callApi(env, 'POST', '/api/images', {
    key,
    body: bytes,
    headers: { 'Content-Type': type },
  });
}

/** Upload a distinct PNG and return its URL. */
async function uploadedUrl(env: TestEnv, key: string, shade: number): Promise<string> {
  const res = await upload(env, key, makePng(40, 20, shade));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.url;
}

const db = (env: TestEnv) => env.DB as unknown as D1Database;

// ─── POST /api/images ──────────────────────────────────────

test('image upload requires an API key', async () => {
  const { env } = await setup();
  const none = await callApi(env, 'POST', '/api/images', {
    body: makePng(4, 4),
    headers: { 'Content-Type': 'image/png' },
  });
  assert.equal(none.status, 401);

  const wrong = await upload(env, 'not-a-real-key', makePng(4, 4));
  assert.equal(wrong.status, 401);
  assert.equal(env.IMAGE_STORE.objects.size, 0, 'nothing is stored without auth');
});

test('raw PNG upload returns a public absolute URL with its size', async () => {
  const { env, key } = await setup();
  const res = await upload(env, key, makePng(64, 32));
  assert.equal(res.status, 200);
  assert.match(res.body.url, /^https:\/\/herald\.test\/images\/[0-9a-f]{16}\.webp$/);
  assert.equal(res.body.width, 64);
  assert.equal(res.body.height, 32);

  const storedKey = res.body.url.split('/images/')[1];
  assert.ok(env.IMAGE_STORE.objects.has(storedKey), 'stored in the public image bucket');
});

test('uploading the same bytes twice returns the same URL', async () => {
  const { env, key } = await setup();
  const bytes = makePng(10, 10, 7);
  const first = await upload(env, key, bytes);
  const second = await upload(env, key, bytes);
  assert.equal(first.body.url, second.body.url);
  assert.equal(second.body.width, 10, 'size is still reported for a duplicate');
  assert.equal(env.IMAGE_STORE.objects.size, 1);

  const other = await upload(env, key, makePng(10, 10, 8));
  assert.notEqual(other.body.url, first.body.url);
});

test('multipart uploads use the `file` field', async () => {
  const { env, key } = await setup();
  const form = new FormData();
  form.append('file', new File([makePng(12, 6)], 'shot.png', { type: 'image/png' }));
  const res = await callApi(env, 'POST', '/api/images', { key, body: form });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.width, 12);

  const missing = new FormData();
  missing.append('image', new File([makePng(12, 6)], 'shot.png', { type: 'image/png' }));
  const bad = await callApi(env, 'POST', '/api/images', { key, body: missing });
  assert.equal(bad.status, 400);
});

test('only PNG, JPEG and WebP are accepted, and the bytes must match the type', async () => {
  const { env, key } = await setup();
  assert.equal((await upload(env, key, makeGif(4, 4), 'image/gif')).status, 415);
  assert.equal((await upload(env, key, new TextEncoder().encode('<svg/>'), 'image/svg+xml')).status, 415);
  assert.equal((await upload(env, key, makePng(4, 4), 'image/jpeg')).status, 400);
  assert.equal((await upload(env, key, new Uint8Array(0))).status, 400);
  assert.equal(env.IMAGE_STORE.objects.size, 0);
});

test('images over the admin size limit are refused', async () => {
  const { env, key } = await setup();
  const big = new Uint8Array(5 * 1024 * 1024 + 1);
  big.set(makePng(4, 4));
  const res = await upload(env, key, big);
  assert.equal(res.status, 413);
  assert.equal(env.IMAGE_STORE.objects.size, 0);
});

test('an upload is recorded against the uploading key’s app only', async () => {
  const { env, key } = await setup();
  const tillerId = await createApp(env, 'tiller');
  const tillerKey = await apiKeyFor(env, tillerId);

  await uploadedUrl(env, tillerKey, 3);
  const owners = await env.DB.prepare('SELECT app_id FROM app_images').all<{ app_id: number }>();
  assert.deepEqual(owners.results.map((r) => r.app_id), [tillerId]);

  // The default app's key can't attach tiller's image...
  const url = await uploadedUrl(env, tillerKey, 4);
  const denied = await callApi(env, 'POST', '/api/entries', {
    key,
    json: { title: 'Borrowed', media: [{ url, alt: 'x' }] },
  });
  assert.equal(denied.status, 400);
  assert.match(denied.body.error, /not uploaded by this app/);

  // ...until it uploads the same bytes itself (same URL, now its own too).
  const again = await upload(env, key, makePng(40, 20, 4));
  assert.equal(again.body.url, url);
  const allowed = await callApi(env, 'POST', '/api/entries', {
    key,
    json: { title: 'Own copy', media: [{ url, alt: 'x' }] },
  });
  assert.equal(allowed.status, 201);
});

test('another app’s key cannot read or replace an entry’s media', async () => {
  const { env, key } = await setup();
  const tillerKey = await apiKeyFor(env, await createApp(env, 'tiller'));
  const url = await uploadedUrl(env, key, 5);
  const entry = await callApi(env, 'POST', '/api/entries', {
    key,
    json: { title: 'Default app entry', media: [{ url, alt: 'mine' }] },
  });

  const tillerUrl = await uploadedUrl(env, tillerKey, 6);
  const put = await callApi(env, 'PUT', `/api/entries/${entry.body.id}`, {
    key: tillerKey,
    json: { media: [{ url: tillerUrl, alt: 'theirs' }] },
  });
  assert.equal(put.status, 404);
  assert.equal((await callApi(env, 'GET', `/api/entries/${entry.body.id}`, { key: tillerKey })).status, 404);
  assert.deepEqual(
    (await callApi(env, 'GET', `/api/entries/${entry.body.id}`, { key })).body.media.map((m: EntryMedia) => m.alt),
    ['mine'],
  );
});

// ─── media on entries ──────────────────────────────────────

test('media round-trips through create, get, list and update', async () => {
  const { env, key } = await setup();
  const a = await uploadedUrl(env, key, 10);
  const b = await uploadedUrl(env, key, 11);
  const c = await uploadedUrl(env, key, 12);

  const created = await callApi(env, 'POST', '/api/entries', {
    key,
    json: {
      title: 'Screenshots',
      content: 'Text.',
      media: [
        { url: a, alt: 'First', caption: 'The first one' },
        // The site-relative form is accepted too; responses are absolute.
        { url: new URL(b).pathname, alt: 'Second' },
      ],
    },
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const expected = [
    { url: a, alt: 'First', caption: 'The first one', width: 40, height: 20 },
    { url: b, alt: 'Second', caption: null, width: 40, height: 20 },
  ];
  assert.deepEqual(created.body.media, expected);
  assert.equal(created.body.content, 'Text.', 'media never ends up in content');
  const id = created.body.id;

  assert.deepEqual((await callApi(env, 'GET', `/api/entries/${id}`, { key })).body.media, expected);
  const listed = (await callApi(env, 'GET', '/api/entries', { key })).body;
  assert.deepEqual(listed.find((e: { id: number }) => e.id === id).media, expected);

  // Omitting media leaves it as it is.
  const retitled = await callApi(env, 'PUT', `/api/entries/${id}`, { key, json: { title: 'Renamed' } });
  assert.equal(retitled.body.title, 'Renamed');
  assert.deepEqual(retitled.body.media, expected);

  // Sending media replaces the whole list, in the order given.
  const replaced = await callApi(env, 'PUT', `/api/entries/${id}`, {
    key,
    json: { media: [{ url: c, alt: 'Third' }, { url: a, alt: 'First again' }] },
  });
  assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
  assert.deepEqual(
    replaced.body.media.map((m: EntryMedia) => [m.url, m.alt]),
    [[c, 'Third'], [a, 'First again']],
  );
  assert.deepEqual(
    (await callApi(env, 'GET', `/api/entries/${id}`, { key })).body.media.map((m: EntryMedia) => m.url),
    [c, a],
  );

  // An empty list clears it.
  const cleared = await callApi(env, 'PUT', `/api/entries/${id}`, { key, json: { media: [] } });
  assert.deepEqual(cleared.body.media, []);
});

test('entries without media report an empty list', async () => {
  const { env, key } = await setup();
  const created = await callApi(env, 'POST', '/api/entries', { key, json: { title: 'Plain' } });
  assert.deepEqual(created.body.media, []);
  assert.deepEqual((await callApi(env, 'GET', `/api/entries/${created.body.id}`, { key })).body.media, []);
});

test('external and non-image URLs are rejected with 400 and nothing is written', async () => {
  const { env, key } = await setup();
  const own = await uploadedUrl(env, key, 20);
  const ownKey = own.split('/images/')[1];

  const refused = [
    'https://evil.example/images/' + ownKey, // right path, wrong host
    'https://cdn.example.com/screenshot.png',
    'http://herald.test.evil.example/images/' + ownKey,
    `${ORIGIN}/images/${ownKey}?v=2`,
    `${ORIGIN}/images/_app1_logo.webp`, // brand image, not content
    `${ORIGIN}/admin/entries`,
    '//evil.example/images/' + ownKey,
    `${ORIGIN}/images/0123456789abcdef.webp`, // well-formed but never uploaded
    'javascript:alert(1)',
  ];
  for (const url of refused) {
    const res = await callApi(env, 'POST', '/api/entries', {
      key,
      json: { title: 'Nope', media: [{ url, alt: '' }] },
    });
    assert.equal(res.status, 400, `expected ${url} to be refused`);
  }
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM entries').first<{ n: number }>();
  assert.equal(count!.n, 0, 'a refused create writes no entry');

  // A refused update leaves both the entry and its media untouched.
  const created = await callApi(env, 'POST', '/api/entries', {
    key,
    json: { title: 'Keep', media: [{ url: own, alt: 'mine' }] },
  });
  const put = await callApi(env, 'PUT', `/api/entries/${created.body.id}`, {
    key,
    json: { title: 'Changed', media: [{ url: 'https://cdn.example.com/x.png', alt: '' }] },
  });
  assert.equal(put.status, 400);
  const after = (await callApi(env, 'GET', `/api/entries/${created.body.id}`, { key })).body;
  assert.equal(after.title, 'Keep');
  assert.deepEqual(after.media.map((m: EntryMedia) => m.url), [own]);
});

test('media payloads are shape-checked', async () => {
  const { env, key } = await setup();
  const url = await uploadedUrl(env, key, 30);
  const bad: unknown[] = [
    'not-an-array',
    [{ alt: 'no url' }],
    [{ url }], // alt is required
    [{ url, alt: 'x', caption: 5 }],
    Array.from({ length: MAX_ENTRY_MEDIA + 1 }, () => ({ url, alt: 'x' })),
  ];
  for (const media of bad) {
    const res = await callApi(env, 'POST', '/api/entries', { key, json: { title: 'T', media } });
    assert.equal(res.status, 400, `expected ${JSON.stringify(media).slice(0, 60)} to be refused`);
  }
  const six = await callApi(env, 'POST', '/api/entries', {
    key,
    json: { title: 'Six', media: Array.from({ length: MAX_ENTRY_MEDIA }, () => ({ url, alt: 'x' })) },
  });
  assert.equal(six.status, 201);
});

test('BASE_URL is honoured for both accepted and returned URLs', async () => {
  const { env, key } = await setup();
  env.BASE_URL = 'https://changelog.example.com';
  const up = await upload(env, key, makePng(8, 8, 40));
  assert.match(up.body.url, /^https:\/\/changelog\.example\.com\/images\//);

  // Accepted on the configured origin and on the request's own origin.
  const path = new URL(up.body.url).pathname;
  for (const url of [up.body.url, `${ORIGIN}${path}`]) {
    const res = await callApi(env, 'POST', '/api/entries', { key, json: { title: 'T', media: [{ url, alt: '' }] } });
    assert.equal(res.status, 201, url);
    assert.equal(res.body.media[0].url, up.body.url);
  }
});

test('the webhook accepts media per entry and rejects the batch on a bad URL', async () => {
  const { env, key } = await setup();
  const url = await uploadedUrl(env, key, 50);

  const ok = await callApi(env, 'POST', '/api/webhook', {
    key,
    json: {
      release: { version: '1.0.0' },
      entries: [
        { title: 'With image', media: [{ url, alt: 'Shot', caption: 'Look' }] },
        { title: 'Without' },
      ],
    },
  });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.entries[0].media.map((m: EntryMedia) => m.url), [url]);
  assert.deepEqual(ok.body.entries[1].media, []);
  assert.deepEqual(ok.body.release.entries[0].media.map((m: EntryMedia) => m.caption), ['Look']);

  const bad = await callApi(env, 'POST', '/api/webhook', {
    key,
    json: {
      entries: [
        { title: 'Fine', media: [{ url, alt: '' }] },
        { title: 'Bad', media: [{ url: 'https://elsewhere.example/a.png', alt: '' }] },
      ],
    },
  });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /entries\[1\]\.media\[0\]\.url/);
  const count = await env.DB.prepare('SELECT COUNT(*) AS n FROM entries').first<{ n: number }>();
  assert.equal(count!.n, 2, 'the rejected batch created nothing');
});

test('GET /api/releases/:id returns each entry’s media', async () => {
  const { env, key } = await setup();
  const url = await uploadedUrl(env, key, 60);
  const entry = await callApi(env, 'POST', '/api/entries', {
    key,
    json: { title: 'In a release', media: [{ url, alt: 'Shot' }] },
  });
  const release = await callApi(env, 'POST', '/api/releases', { key, json: { version: '2.0.0' } });
  await callApi(env, 'PUT', `/api/releases/${release.body.id}`, {
    key,
    json: { entryIds: [entry.body.id] },
  });
  const got = await callApi(env, 'GET', `/api/releases/${release.body.id}`, { key });
  assert.equal(got.status, 200);
  assert.deepEqual(got.body.entries[0].media, [
    { url, alt: 'Shot', caption: null, width: 40, height: 20 },
  ]);
});

test('deleting an entry deletes its media rows', async () => {
  const { env, key } = await setup();
  const url = await uploadedUrl(env, key, 70);
  const entry = await callApi(env, 'POST', '/api/entries', {
    key,
    json: { title: 'Gone soon', media: [{ url, alt: '' }] },
  });
  await callApi(env, 'DELETE', `/api/entries/${entry.body.id}`, { key });
  const rows = await env.DB.prepare('SELECT COUNT(*) AS n FROM entry_media').first<{ n: number }>();
  assert.equal(rows!.n, 0);
});

// ─── AI rewrite ────────────────────────────────────────────

test('an AI rewrite changes the text and leaves media intact', async () => {
  const { env, key } = await setup();
  await setAppSetting(db(env), DEFAULT_APP, 'ai_enabled', 'true');
  const url = await uploadedUrl(env, key, 80);
  const created = await callApi(env, 'POST', '/api/entries', {
    key,
    json: {
      title: 'feat: gallery',
      content: '- add gallery\n- fix thumbnails',
      media: [{ url, alt: 'Gallery', caption: 'The new gallery' }],
    },
  });
  assert.equal(created.status, 201);
  assert.equal(env.CHANGELOG_QUEUE.sent.length, 1, 'queued for the AI rewrite');

  env.AI.run = async () => ({
    response: JSON.stringify({
      title: 'A gallery for your photos',
      body: 'Browse photos in a new gallery.',
      category: 'added',
    }),
  });
  await handleQueue(
    {
      messages: env.CHANGELOG_QUEUE.sent.map((body) => ({ body, ack() {}, retry() {} })),
    } as never,
    env as never,
  );

  const after = (await callApi(env, 'GET', `/api/entries/${created.body.id}`, { key })).body;
  assert.equal(after.ai_status, 'completed');
  assert.equal(after.content, 'Browse photos in a new gallery.');
  assert.deepEqual(after.media, created.body.media);
});

// ─── embed.json and RSS ────────────────────────────────────

async function publishedFixture() {
  const { env, key } = await setup();
  const one = await uploadedUrl(env, key, 90);
  const two = await uploadedUrl(env, key, 91);
  await callApi(env, 'POST', '/api/webhook', {
    key,
    json: {
      release: { version: '3.0.0', publish: true },
      entries: [{ title: 'Release entry', content: 'In the release.', media: [{ url: one, alt: 'One', caption: 'Cap & <one>' }] }],
    },
  });
  const loose = await callApi(env, 'POST', '/api/entries', {
    key,
    json: { title: 'Loose entry', media: [{ url: two, alt: 'Two' }] },
  });
  await callApi(env, 'POST', `/api/entries/${loose.body.id}/publish`, { key });
  const plain = await callApi(env, 'POST', '/api/entries', { key, json: { title: 'No images' } });
  await callApi(env, 'POST', `/api/entries/${plain.body.id}/publish`, { key });
  return { env, one, two };
}

test('embed.json gives every entry a media list with absolute URLs', async () => {
  const { env, one, two } = await publishedFixture();
  const data = await fetchChangelogData(db(env), DEFAULT_APP);
  const json = buildEmbedJson(data, 'https://public.example', 'https://public.example');

  const releaseEntry = json.releases[0].entries[0];
  assert.deepEqual(releaseEntry.media, [
    {
      url: `https://public.example${new URL(one).pathname}`,
      alt: 'One',
      caption: 'Cap & <one>',
      width: 40,
      height: 20,
    },
  ]);
  const loose = json.standaloneEntries.find((e) => e.title === 'Loose entry')!;
  assert.equal(loose.media[0].url, `https://public.example${new URL(two).pathname}`);
  const plain = json.standaloneEntries.find((e) => e.title === 'No images')!;
  assert.deepEqual(plain.media, [], 'always present, possibly empty');
});

test('the RSS feed appends each entry’s images and captions to its description', async () => {
  const { env, one, two } = await publishedFixture();
  const data = await fetchChangelogData(db(env), DEFAULT_APP);
  const xml = generateRSS(data.releases, data.standaloneEntries, {
    name: 'Acme',
    description: '',
    url: 'https://public.example/tiller',
  });

  const onePath = new URL(one).pathname;
  const twoPath = new URL(two).pathname;
  // Release item: image after the entry's content, caption escaped.
  assert.match(
    xml,
    new RegExp(
      `In the release\\.</p>\\n?<figure><img src="https://public\\.example${onePath}" alt="One" width="40" height="20"><figcaption>Cap &amp; &lt;one&gt;</figcaption></figure>`,
    ),
  );
  // Standalone item, on the site origin (not the app's base path).
  assert.ok(xml.includes(`<img src="https://public.example${twoPath}" alt="Two" width="40" height="20">`));
  assert.ok(!xml.includes('/tiller/images/'));
});

// ─── pure helpers ──────────────────────────────────────────

test('contentImageKeyFromUrl only recognises this Herald’s content images', () => {
  const origins = ['https://herald.test', 'https://changelog.example.com/'];
  const key = '0123456789abcdef.webp';
  assert.equal(contentImageKeyFromUrl(`/images/${key}`, origins), key);
  assert.equal(contentImageKeyFromUrl(`https://herald.test/images/${key}`, origins), key);
  assert.equal(contentImageKeyFromUrl(`https://changelog.example.com/images/${key}`, origins), key);
  for (const url of [
    `https://other.test/images/${key}`,
    `https://herald.test/images/${key}#x`,
    `https://user:pw@herald.test/images/${key}`,
    `/images/_app1_logo.webp`,
    `/images/../admin`,
    `/images/${key}/extra`,
    `//other.test/images/${key}`,
    'not a url',
  ]) {
    assert.equal(contentImageKeyFromUrl(url, origins), null, url);
  }
});

test('parseMediaInput trims, treats null as empty and drops blank captions', () => {
  assert.deepEqual(parseMediaInput(null), { ok: true, value: [] });
  assert.deepEqual(parseMediaInput([{ url: ' /images/a ', alt: ' A ', caption: '  ' }]), {
    ok: true,
    value: [{ url: '/images/a', alt: 'A', caption: null }],
  });
});

test('the admin form can reorder, relabel and remove but never add images', () => {
  const existing: EntryMedia[] = [
    { url: '/images/a.webp', alt: 'A', caption: 'cap A', width: 1, height: 2 },
    { url: '/images/b.webp', alt: 'B', caption: null, width: null, height: null },
  ];
  assert.deepEqual(
    mediaFromAdminForm(
      existing,
      ['/images/b.webp', '/images/evil.webp', '/images/a.webp', '/images/a.webp'],
      ['B2', 'x', 'A', 'dup'],
      ['', 'x', 'cap A2', ''],
    ),
    [
      { url: '/images/b.webp', alt: 'B2', caption: null, width: null, height: null },
      { url: '/images/a.webp', alt: 'A', caption: 'cap A2', width: 1, height: 2 },
    ],
  );
  assert.deepEqual(mediaFromAdminForm(existing, [], [], []), []);
});

test('Slack messages show the first image as a PNG block', () => {
  const media: EntryMedia[] = [
    { url: '/images/0123456789abcdef.webp', alt: '', caption: 'The new view', width: 1, height: 1 },
    { url: '/images/fedcba9876543210.webp', alt: 'Second', caption: null, width: 1, height: 1 },
  ];
  const image = slackImageFor(media, 'https://herald.test', 'Entry title');
  assert.deepEqual(image, {
    url: 'https://herald.test/images/0123456789abcdef.webp?format=png',
    alt: 'Entry title', // alt_text is required, so the title stands in
    caption: 'The new view',
  });
  assert.equal(slackImageFor(media, null, 'x'), null, 'no public origin, no image');
  assert.equal(slackImageFor([], 'https://herald.test', 'x'), null);

  const branding = { projectName: 'Acme', faviconUrl: null, changelogUrl: null };
  const entryMsg = buildEntryMessage({ title: 'T', content: '', category: 'added' }, branding, image);
  const block = entryMsg.blocks.find((b) => (b as { type: string }).type === 'image');
  assert.deepEqual(block, {
    type: 'image',
    image_url: 'https://herald.test/images/0123456789abcdef.webp?format=png',
    alt_text: 'Entry title',
    title: { type: 'plain_text', text: 'The new view', emoji: true },
  });
  const releaseMsg = buildReleaseMessage('1.0', [{ title: 'T', category: 'added' }], branding, image);
  assert.ok(releaseMsg.blocks.some((b) => (b as { type: string }).type === 'image'));
  const withoutImage = buildEntryMessage({ title: 'T', content: '', category: 'added' }, branding);
  assert.ok(!withoutImage.blocks.some((b) => (b as { type: string }).type === 'image'));
});
