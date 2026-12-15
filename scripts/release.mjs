#!/usr/bin/env node
// Set the Herald version for the next release: package.json, package-lock.json
// and the version the installation template (template/package.json) pins.
//
// Usage: npm run release -- <patch|minor|major|x.y.z>
//
// patch/minor/major bump the version on origin/main (fetched first), not the
// one on this branch, so running it again (after a rebase, or to change the
// level) never bumps twice. Commit the change and merge it to main;
// .github/workflows/release.yml then publishes it to npm, tags it and creates
// the GitHub release.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const level = process.argv[2];
if (!/^(patch|minor|major|\d+\.\d+\.\d+(-[\w.]+)?)$/.test(level ?? '')) {
  console.error('Usage: npm run release -- <patch|minor|major|x.y.z>');
  process.exit(1);
}

function mainVersion() {
  try {
    execFileSync('git', ['fetch', '--quiet', 'origin', 'main'], { stdio: 'ignore' });
    return JSON.parse(execFileSync('git', ['show', 'origin/main:package.json'], { encoding: 'utf8' })).version;
  } catch {
    const local = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
    console.warn(`Couldn't read origin/main; bumping this branch's version (${local}) instead.`);
    return local;
  }
}

function bump(from, how) {
  const [major, minor, patch] = from.split(/[.-]/).map(Number);
  if (how === 'major') return `${major + 1}.0.0`;
  if (how === 'minor') return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

const base = mainVersion();
const version = /^\d/.test(level) ? level : bump(base, level);

execFileSync('npm', ['version', version, '--no-git-tag-version', '--allow-same-version'], { stdio: 'ignore' });

const file = 'template/package.json';
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
pkg.dependencies['@frontiersh/herald'] = version;
fs.writeFileSync(file, `${JSON.stringify(pkg, null, 2)}\n`);

console.log(`Set ${version} (main is ${base}). Commit and merge to main; the Release workflow publishes it.`);
