/**
 * Tests for choosing the GitHub App installation at admin login.
 *
 * Run with: npm test  (node --test, native TypeScript — no extra deps).
 *
 * /setup/installed is unauthenticated, so an installation ID is only trusted
 * once the signed-in user's own token can reach the allowed repo through it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseInstallationId,
  resolveInstallation,
  type InstallationLookups,
} from '../src/services/installation.ts';

// What the user's token can see: installation id -> repos reachable through it.
function lookups(visible: Record<number, string[]>): InstallationLookups & {
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    async listRepos(id) {
      calls.push(`repos:${id}`);
      const repos = visible[id];
      return repos ? repos.map((full_name) => ({ full_name })) : null;
    },
    async listInstallations() {
      calls.push('installations');
      return Object.keys(visible).map(Number);
    },
  };
}

const ALLOWED = 'acme/site';

test('uses the stored installation when it reaches the allowed repo', async () => {
  const l = lookups({ 1: [ALLOWED] });
  const r = await resolveInstallation(
    { pending: null, stored: 1, allowedRepo: ALLOWED },
    l,
  );
  assert.equal(r?.installationId, 1);
  assert.deepEqual(l.calls, ['repos:1']);
});

test('matches the allowed repo case-insensitively', async () => {
  const r = await resolveInstallation(
    { pending: null, stored: 1, allowedRepo: 'Acme/Site' },
    lookups({ 1: [ALLOWED] }),
  );
  assert.equal(r?.installationId, 1);
});

test('adopts a reinstall passed back from GitHub', async () => {
  const r = await resolveInstallation(
    { pending: 2, stored: 1, allowedRepo: ALLOWED },
    lookups({ 2: [ALLOWED] }),
  );
  assert.equal(r?.installationId, 2);
});

test('ignores a bogus pending ID and keeps the stored one', async () => {
  const r = await resolveInstallation(
    { pending: 999, stored: 1, allowedRepo: ALLOWED },
    lookups({ 1: [ALLOWED] }),
  );
  assert.equal(r?.installationId, 1);
});

test('ignores a pending installation that does not reach the allowed repo', async () => {
  const r = await resolveInstallation(
    { pending: 2, stored: 1, allowedRepo: ALLOWED },
    lookups({ 1: [ALLOWED], 2: ['acme/other'] }),
  );
  assert.equal(r?.installationId, 1);
});

test('recovers from a stale stored ID by finding the reinstall', async () => {
  // App uninstalled and reinstalled, but the redirect back never arrived.
  const r = await resolveInstallation(
    { pending: null, stored: 1, allowedRepo: ALLOWED },
    lookups({ 3: ['acme/other'], 4: [ALLOWED] }),
  );
  assert.equal(r?.installationId, 4);
});

test('denies a user who cannot reach the allowed repo anywhere', async () => {
  const r = await resolveInstallation(
    { pending: 2, stored: 1, allowedRepo: ALLOWED },
    lookups({ 1: ['acme/other'], 2: ['acme/other'] }),
  );
  assert.equal(r, null);
});

test('denies when the user can see no installations', async () => {
  const r = await resolveInstallation(
    { pending: 2, stored: 1, allowedRepo: ALLOWED },
    lookups({}),
  );
  assert.equal(r, null);
});

test('first login: takes the stored installation without an allowed repo', async () => {
  const r = await resolveInstallation(
    { pending: null, stored: 1, allowedRepo: null },
    lookups({ 1: ['acme/a', 'acme/b'] }),
  );
  assert.equal(r?.installationId, 1);
  assert.equal(r?.repos.length, 2);
});

test('first login: falls back only to a single other installation', async () => {
  const one = await resolveInstallation(
    { pending: null, stored: 1, allowedRepo: null },
    lookups({ 5: ['acme/a'] }),
  );
  assert.equal(one?.installationId, 5);

  const two = await resolveInstallation(
    { pending: null, stored: 1, allowedRepo: null },
    lookups({ 5: ['acme/a'], 6: ['acme/b'] }),
  );
  assert.equal(two, null);
});

test('skips installations with no reachable repos', async () => {
  const r = await resolveInstallation(
    { pending: null, stored: 1, allowedRepo: null },
    lookups({ 1: [] }),
  );
  assert.equal(r, null);
});

test('parseInstallationId accepts only positive integers', () => {
  assert.equal(parseInstallationId('152540365'), 152540365);
  for (const bad of [undefined, null, '', '0', '-1', '1.5', '1e3', 'abc', '12 ', '9'.repeat(16)]) {
    assert.equal(parseInstallationId(bad), null, String(bad));
  }
});
