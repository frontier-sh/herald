import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  INSTALL_PATHS,
  LEGACY_PATHS,
  PACKAGE_NAME,
  checkConfig,
  convertInstallation,
  initInstallation,
  packageVersion,
  parseJsonc,
  rewriteConfigText,
  templateConfig,
} from '../bin/lib.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

test('parseJsonc handles comments, trailing commas and comment-like strings', () => {
  const parsed = parseJsonc(`{
    // line comment
    "url": "https://example.com/*not a comment*/", /* block */
    "list": [1, 2,],
  }`);
  assert.deepEqual(parsed, { url: 'https://example.com/*not a comment*/', list: [1, 2] });
});

test('the template passes its own check', () => {
  assert.deepEqual(checkConfig(templateConfig(), '/install'), []);
});

test("the template needs the same bindings and settings as Herald's own config", () => {
  // Adding a binding to wrangler.jsonc without adding it to the template would
  // ship a Herald that installations can't run; this keeps them together.
  const own = parseJsonc(read('wrangler.jsonc'));
  const asInstalled = {
    ...own,
    main: INSTALL_PATHS.main,
    assets: { ...own.assets, directory: INSTALL_PATHS.assets },
    d1_databases: own.d1_databases.map((d: Record<string, unknown>) =>
      d.binding === 'DB' ? { ...d, migrations_dir: INSTALL_PATHS.migrations } : d,
    ),
  };
  assert.deepEqual(checkConfig(asInstalled, '/install'), []);
  assert.deepEqual(checkConfig(templateConfig(), '/install', own), []);
  assert.equal(templateConfig().compatibility_date, own.compatibility_date);
});

test('the template depends on the version being published', () => {
  const pkg = JSON.parse(read('template/package.json'));
  assert.equal(pkg.dependencies[PACKAGE_NAME], packageVersion());
});

test('check reports renamed resources as fine, but missing bindings and old settings', () => {
  const config = templateConfig();
  config.name = 'acme-changelog';
  config.d1_databases[0].database_name = 'acme-db';
  config.d1_databases[0].database_id = '00000000-0000-0000-0000-000000000000';
  config.queues.producers[0].queue = 'acme-queue';
  config.queues.consumers[0].queue = 'acme-queue';
  config.vars = { BASE_URL: 'https://changelog.acme.dev' };
  assert.deepEqual(checkConfig(config, '/install'), []);

  delete config.images;
  config.queues.consumers = [];
  config.compatibility_date = '2024-01-01';
  const problems = checkConfig(config, '/install');
  assert.equal(problems.length, 3);
  assert.match(problems.join('\n'), /compatibility_date/);
  assert.match(problems.join('\n'), /"images"[\s\S]*"binding": "IMAGES"/);
  assert.match(problems.join('\n'), /queue consumer for "acme-queue"/);
});

test('check accepts equivalent paths and rejects paths outside the package', () => {
  const config = templateConfig();
  config.main = `./${INSTALL_PATHS.main}`;
  assert.deepEqual(checkConfig(config, '/install'), []);
  config.main = './dist/index.js';
  config.assets.directory = './dist/client';
  config.d1_databases[0].migrations_dir = 'migrations';
  assert.equal(checkConfig(config, '/install').length, 3);
});

test('a newly required binding is reported with the entry to add', () => {
  const required = templateConfig();
  required.kv_namespaces = [{ binding: 'CACHE' }];
  const problems = checkConfig(templateConfig(), '/install', required);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /kv_namespaces[\s\S]*"binding": "CACHE"/);
});

test('rewriteConfigText repoints paths and keeps comments and custom values', () => {
  const before = read('wrangler.jsonc')
    .replace('"name": "herald"', '"name": "acme-changelog"')
    .replace('"BASE_URL": ""', '"BASE_URL": "https://changelog.acme.dev"');
  const after = rewriteConfigText(before);
  const config = parseJsonc(after);
  assert.equal(config.name, 'acme-changelog');
  assert.equal(config.vars.BASE_URL, 'https://changelog.acme.dev');
  assert.match(after, /\/\/ Workers AI/);
  assert.deepEqual(checkConfig(config, '/install'), []);
});

test('convertInstallation turns a template copy into a package install', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'herald-convert-'));
  try {
    // A copy-based installation: Herald's files plus a customised config.
    for (const rel of ['src/index.ts', 'migrations/0001_initial_schema.sql', 'scripts/update.sh', 'tsconfig.json', '.herald-upstream']) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), '');
    }
    fs.writeFileSync(path.join(dir, 'notes.md'), 'mine');
    fs.writeFileSync(path.join(dir, 'package.json'), read('package.json'));
    fs.writeFileSync(
      path.join(dir, 'wrangler.jsonc'),
      read('wrangler.jsonc').replace('"name": "herald"', '"name": "acme-changelog"'),
    );

    const result = convertInstallation(dir, { version: '9.9.9' });

    assert.deepEqual(result.problems, []);
    assert.ok(result.removed.includes('src') && result.removed.includes('.herald-upstream'));
    for (const rel of LEGACY_PATHS) assert.ok(!fs.existsSync(path.join(dir, rel)), `${rel} removed`);
    assert.equal(fs.readFileSync(path.join(dir, 'notes.md'), 'utf8'), 'mine');
    assert.ok(fs.existsSync(path.join(dir, '.github/dependabot.yml')));

    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'acme-changelog');
    assert.equal(pkg.dependencies[PACKAGE_NAME], '9.9.9');
    assert.match(pkg.scripts.deploy, /herald check && wrangler d1 migrations apply DB --remote && wrangler deploy/);

    const config = parseJsonc(fs.readFileSync(path.join(dir, 'wrangler.jsonc'), 'utf8'));
    assert.equal(config.name, 'acme-changelog');
    assert.equal(config.main, INSTALL_PATHS.main);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('initInstallation creates a ready-to-install installation', () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'herald-init-')), 'acme-changelog');
  try {
    initInstallation(dir, { version: '9.9.9' });
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'acme-changelog');
    assert.equal(pkg.dependencies[PACKAGE_NAME], '9.9.9');
    for (const rel of ['wrangler.jsonc', '.gitignore', '.dev.vars.example', 'README.md', '.github/dependabot.yml']) {
      assert.ok(fs.existsSync(path.join(dir, rel)), rel);
    }
    assert.deepEqual(checkConfig(parseJsonc(fs.readFileSync(path.join(dir, 'wrangler.jsonc'), 'utf8')), dir), []);
    assert.throws(() => initInstallation(dir), /isn't empty/);
  } finally {
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  }
});
