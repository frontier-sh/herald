// Logic behind the `herald` CLI (bin/herald.mjs), kept apart so it can be
// tested without spawning a process.
//
// An installation of Herald is a small repo that depends on this package and
// owns only its Cloudflare config (wrangler.jsonc). See template/ for what an
// installation looks like.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_NAME = '@frontiersh/herald';
export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Paths, relative to an installation's root, that wrangler.jsonc must point at. */
export const INSTALL_PATHS = {
  main: `node_modules/${PACKAGE_NAME}/dist/index.js`,
  assets: `node_modules/${PACKAGE_NAME}/dist/client`,
  migrations: `node_modules/${PACKAGE_NAME}/migrations`,
};

export function packageVersion() {
  return JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf8')).version;
}

/**
 * Parse JSONC (JSON with // and /* comments and trailing commas), the format
 * wrangler.jsonc uses.
 */
export function parseJsonc(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/** The wrangler config file in `dir`, or null. */
export function findWranglerConfig(dir) {
  for (const name of ['wrangler.jsonc', 'wrangler.json', 'wrangler.toml']) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

export function templateConfig() {
  return parseJsonc(fs.readFileSync(path.join(PACKAGE_ROOT, 'template', 'wrangler.jsonc'), 'utf8'));
}

// Binding keys whose entries are arrays of objects named by `binding` (or `name`).
const LIST_BINDINGS = [
  'd1_databases',
  'r2_buckets',
  'kv_namespaces',
  'services',
  'vectorize',
  'hyperdrive',
  'analytics_engine_datasets',
  'workflows',
  'mtls_certificates',
  'dispatch_namespaces',
  'secrets_store_secrets',
];
// Binding keys whose value is a single `{ binding }` object.
const SINGLE_BINDINGS = ['ai', 'images', 'browser', 'version_metadata', 'assets'];

/** Every binding in a wrangler config, as `"<key> <binding name>"` → its entry. */
function bindingsOf(config) {
  const found = new Map();
  for (const key of LIST_BINDINGS) {
    for (const entry of config[key] ?? []) {
      const name = entry.binding ?? entry.name;
      if (name) found.set(`${key} ${name}`, { key, entry });
    }
  }
  for (const key of SINGLE_BINDINGS) {
    const entry = config[key];
    if (entry?.binding) found.set(`${key} ${entry.binding}`, { key, entry });
  }
  for (const entry of config.durable_objects?.bindings ?? []) {
    found.set(`durable_objects ${entry.name}`, { key: 'durable_objects.bindings', entry });
  }
  for (const entry of config.queues?.producers ?? []) {
    found.set(`queues.producers ${entry.binding}`, { key: 'queues.producers', entry });
  }
  return found;
}

function samePath(root, value, expected) {
  return typeof value === 'string' && path.resolve(root, value) === path.resolve(root, expected);
}

/**
 * Compare an installation's wrangler config against what this version of
 * Herald needs (template/wrangler.jsonc). Returns a list of problems, each a
 * human-readable message; empty means the config is good.
 */
export function checkConfig(config, root, required = templateConfig()) {
  const problems = [];

  if (!samePath(root, config.main, INSTALL_PATHS.main)) {
    problems.push(`"main" must be "${INSTALL_PATHS.main}" (found ${JSON.stringify(config.main)}).`);
  }
  if (!samePath(root, config.assets?.directory, INSTALL_PATHS.assets)) {
    problems.push(
      `"assets.directory" must be "${INSTALL_PATHS.assets}" (found ${JSON.stringify(config.assets?.directory)}).`,
    );
  }

  if (required.compatibility_date && !(config.compatibility_date >= required.compatibility_date)) {
    problems.push(
      `"compatibility_date" must be "${required.compatibility_date}" or later (found ${JSON.stringify(config.compatibility_date)}).`,
    );
  }
  for (const flag of required.compatibility_flags ?? []) {
    if (!(config.compatibility_flags ?? []).includes(flag)) {
      problems.push(`"compatibility_flags" must include "${flag}".`);
    }
  }

  const have = bindingsOf(config);
  for (const [id, { key, entry }] of bindingsOf(required)) {
    if (key === 'assets') continue; // checked by path above
    if (!have.has(id)) {
      problems.push(`Missing binding in "${key}". Add:\n${indent(JSON.stringify(entry, null, 2))}`);
    }
  }

  const db = (config.d1_databases ?? []).find((d) => d.binding === 'DB');
  if (db && !samePath(root, db.migrations_dir, INSTALL_PATHS.migrations)) {
    problems.push(
      `The DB database's "migrations_dir" must be "${INSTALL_PATHS.migrations}" (found ${JSON.stringify(db.migrations_dir)}).`,
    );
  }

  // Each queue Herald produces to must also be consumed by this Worker.
  const requiredQueueOf = new Map((required.queues?.producers ?? []).map((p) => [p.queue, p.binding]));
  const queueOf = new Map((config.queues?.producers ?? []).map((p) => [p.binding, p.queue]));
  const consumed = new Set((config.queues?.consumers ?? []).map((c) => c.queue));
  for (const consumer of required.queues?.consumers ?? []) {
    const binding = requiredQueueOf.get(consumer.queue);
    const queue = binding && queueOf.get(binding);
    if (queue && !consumed.has(queue)) {
      problems.push(
        `Missing a queue consumer for "${queue}" (the ${binding} queue). Add to "queues.consumers":\n` +
          indent(JSON.stringify({ ...consumer, queue }, null, 2)),
      );
    }
  }

  const tags = new Set((config.migrations ?? []).map((m) => m.tag));
  for (const migration of required.migrations ?? []) {
    if (!tags.has(migration.tag)) {
      problems.push(`Missing Durable Object migration. Add to "migrations":\n${indent(JSON.stringify(migration, null, 2))}`);
    }
  }

  const crons = new Set(config.triggers?.crons ?? []);
  for (const cron of required.triggers?.crons ?? []) {
    if (!crons.has(cron)) problems.push(`"triggers.crons" must include "${cron}".`);
  }

  return problems;
}

function indent(text) {
  return text.replace(/^/gm, '    ');
}

// Files and folders a copy-based installation (made from the old GitHub
// template) got from Herald. `convert` removes them; the package provides them.
export const LEGACY_PATHS = [
  'src',
  'test',
  'migrations',
  'scripts',
  'action',
  'brand',
  'public',
  'dist',
  'bin',
  'template',
  '.rivets/settings.toml',
  '.github/workflows/release.yml',
  'vite.config.ts',
  'tsconfig.json',
  'worker-configuration.d.ts',
  'apple-touch-icon.png',
  '.herald-upstream',
  'package-lock.json',
];

/**
 * Point an existing wrangler.jsonc's `main`, `assets.directory` and the DB's
 * `migrations_dir` at the package, editing the text in place so comments and
 * every other setting (names, IDs, vars, routes) are kept.
 */
export function rewriteConfigText(text) {
  const set = (source, key, value) => {
    const pattern = new RegExp(`("${key}"\\s*:\\s*)"[^"]*"`);
    if (!pattern.test(source)) throw new Error(`Couldn't find "${key}" in the wrangler config.`);
    return source.replace(pattern, `$1"${value}"`);
  };
  let out = set(text, 'main', INSTALL_PATHS.main);
  out = set(out, 'directory', INSTALL_PATHS.assets);
  out = set(out, 'migrations_dir', INSTALL_PATHS.migrations);
  return out;
}

/** package.json for an installation, from the template. */
export function installPackageJson(name, version = packageVersion()) {
  const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'template', 'package.json'), 'utf8'));
  pkg.name = name;
  pkg.dependencies[PACKAGE_NAME] = version;
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

/**
 * Create a new installation in `dir` from the template. Returns the files written.
 */
export function initInstallation(dir, { name = path.basename(path.resolve(dir)), version = packageVersion() } = {}) {
  if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f !== '.git')) {
    throw new Error(`${dir} isn't empty.`);
  }
  const templateDir = path.join(PACKAGE_ROOT, 'template');
  fs.cpSync(templateDir, dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), installPackageJson(name, version));
  // npm leaves .gitignore out of published packages, so write it here.
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules/\n.wrangler/\n.dev.vars\n.env\n.env.*\n');
  return fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile());
}

/**
 * Turn a copy-based installation in `dir` into a package-based one. Returns
 * what it did, for the caller to report.
 */
export function convertInstallation(dir, { version = packageVersion() } = {}) {
  const configFile = findWranglerConfig(dir);
  if (!configFile || configFile.endsWith('.toml')) {
    throw new Error('No wrangler.jsonc or wrangler.json here. Run this from the root of your Herald repo.');
  }
  const configText = fs.readFileSync(configFile, 'utf8');
  const config = parseJsonc(configText);

  const rewritten = rewriteConfigText(configText);
  const problems = checkConfig(parseJsonc(rewritten), dir);
  // Only path problems are fixed here; report anything else (an old
  // compatibility date, a binding added since) for the user to add.
  const removed = [];
  for (const rel of LEGACY_PATHS) {
    const target = path.join(dir, rel);
    if (fs.existsSync(target)) {
      fs.rmSync(target, { recursive: true, force: true });
      removed.push(rel);
    }
  }
  for (const rel of ['.rivets', '.github/workflows', '.github']) {
    const target = path.join(dir, rel);
    if (fs.existsSync(target) && fs.readdirSync(target).length === 0) fs.rmdirSync(target);
  }

  fs.writeFileSync(configFile, rewritten);
  fs.writeFileSync(path.join(dir, 'package.json'), installPackageJson(config.name || 'herald', version));

  const written = ['package.json', path.basename(configFile)];
  const fromTemplate = (rel, { overwrite }) => {
    const target = path.join(dir, rel);
    if (!overwrite && fs.existsSync(target)) return;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(PACKAGE_ROOT, 'template', rel), target);
    written.push(rel);
  };
  // Herald's own README and example vars are replaced with the installation's.
  // The existing .gitignore (Herald's) already covers everything an
  // installation needs, and npm leaves .gitignore files out of packages anyway.
  fromTemplate('README.md', { overwrite: true });
  fromTemplate('.dev.vars.example', { overwrite: true });
  fromTemplate('.github/dependabot.yml', { overwrite: false });

  return { removed, written, problems };
}
