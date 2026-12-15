#!/usr/bin/env node
// The `herald` command, installed with the @frontiersh/herald package.
//
//   herald init      Create a new Herald installation in a folder.
//   herald check     Check wrangler.jsonc has everything this Herald version needs.
//   herald convert   Turn a repo made from the old GitHub template into one
//                    that installs Herald from npm.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  PACKAGE_NAME,
  checkConfig,
  convertInstallation,
  findWranglerConfig,
  initInstallation,
  packageVersion,
  parseJsonc,
} from './lib.mjs';

const USAGE = `herald ${packageVersion()}

Usage:
  herald init [dir]   Create a new Herald installation (default: the current
                      folder): npx ${PACKAGE_NAME}@latest init my-herald
  herald check        Check wrangler.jsonc has every binding and setting this
                      version of Herald needs. Runs before each build and deploy.
  herald convert      Convert a repo made from the old Herald GitHub template
                      into one that installs Herald as an npm package. Run it at
                      the repo root, on a branch: npx ${PACKAGE_NAME}@latest convert
`;

function check() {
  const root = process.cwd();
  const file = findWranglerConfig(root);
  if (!file) fail('No wrangler.jsonc found in this folder.');
  if (file.endsWith('.toml')) {
    console.warn('herald check: wrangler.toml isn\'t checked; switch to wrangler.jsonc to have it checked.');
    return;
  }
  const problems = checkConfig(parseJsonc(fs.readFileSync(file, 'utf8')), root);
  if (problems.length === 0) {
    console.log(`herald check: ${path.basename(file)} is ready for Herald ${packageVersion()}.`);
    return;
  }
  console.error(`herald check: ${path.basename(file)} needs changes for Herald ${packageVersion()}:\n`);
  for (const problem of problems) console.error(`  - ${problem}\n`);
  process.exit(1);
}

function init(args) {
  const dir = args.find((a) => !a.startsWith('-')) ?? '.';
  try {
    initInstallation(dir);
  } catch (err) {
    fail(err.message);
  }
  const cd = dir === '.' ? '' : `cd ${dir}\n  `;
  console.log(`Created a Herald ${packageVersion()} installation in ${path.resolve(dir)}.

Next:
  ${cd}npm install
  npm run dev                     # local, at http://localhost:8787
  npx wrangler login && npm run deploy

Rename the Worker or its resources in wrangler.jsonc first if you like. Push the
folder to GitHub and connect it to Workers Builds to deploy on every push; then
Dependabot keeps Herald up to date.`);
}

function convert(args) {
  const root = process.cwd();
  const force = args.includes('--force');
  const install = !args.includes('--no-install');

  let dirty = '';
  try {
    dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
  } catch {
    if (!force) fail('This isn\'t a git repository. Pass --force to convert it anyway.');
  }
  if (dirty.trim() && !force) {
    fail('Your working tree has uncommitted changes. Commit or stash them first (or pass --force).');
  }
  if (!fs.existsSync(path.join(root, 'src', 'index.ts')) && !force) {
    fail('This doesn\'t look like a copy of Herald (no src/index.ts). Pass --force to convert it anyway.');
  }

  let result;
  try {
    result = convertInstallation(root);
  } catch (err) {
    fail(err.message);
  }

  console.log(`Converted to ${PACKAGE_NAME}@${packageVersion()}.\n`);
  console.log('Removed (now provided by the package):');
  for (const rel of result.removed) console.log(`  ${rel}`);
  console.log('\nWrote:');
  for (const rel of result.written) console.log(`  ${rel}`);
  console.log('\nYour wrangler config keeps its names, IDs, vars and routes; only "main",');
  console.log('"assets.directory" and "migrations_dir" now point into the package.');

  if (result.problems.length) {
    console.log('\nStill to fix in your wrangler config (`npx herald check` re-checks):');
    for (const problem of result.problems) console.log(`  - ${problem}`);
  }

  if (install) {
    console.log('\nInstalling...');
    execFileSync('npm', ['install'], { cwd: root, stdio: 'inherit' });
  }

  console.log(`
Next:
  git add -A && git commit -m "Install Herald from npm"
  git push   # Workers Builds redeploys; already-applied D1 migrations are skipped

From now on, updates arrive as Dependabot pull requests that bump ${PACKAGE_NAME}.`);
}

function fail(message) {
  console.error(`herald: ${message}`);
  process.exit(1);
}

const [command, ...args] = process.argv.slice(2);
switch (command) {
  case 'init':
    init(args);
    break;
  case 'check':
    check();
    break;
  case 'convert':
    convert(args);
    break;
  case '--version':
  case '-v':
    console.log(packageVersion());
    break;
  default:
    console.log(USAGE);
    if (command && command !== 'help' && command !== '--help' && command !== '-h') process.exit(1);
}
