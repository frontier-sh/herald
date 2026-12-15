# Working on Herald

Herald is published to npm as `@frontiersh/herald`. Installations depend on
that package and get updates as Dependabot pull requests, so a change only
reaches them once it's released. See the README's "Updating" section for how
installations work.

## Before finishing a branch: release it

As the last step before a branch is merged (opening or updating its pull
request, or when asked to wrap up, ship or close the branch):

1. Rebase on the latest `origin/main`.
2. Run `npm run release -- <level>`:
   - `patch`: bug fixes, copy and styling tweaks, internal refactors.
   - `minor`: new features, settings, API fields or D1 migrations, and any
     change that needs installations to edit their `wrangler.jsonc` (a new
     binding, a newer `compatibility_date` or flag).
   - `major`: only when the user asks for it.
3. Commit `package.json`, `package-lock.json` and `template/package.json`
   together, e.g. `Release 0.3.0`.

Skip it when the branch changes nothing that ships in the package: only the
README, tests, `.github/` or `.rivets/`. The package contains `dist/` (built
from `src/`), `migrations/`, `bin/` and `template/`.

The script bumps the version on `origin/main`, so re-running it (after a
rebase, or to change the level) never bumps twice. If another branch released
first, the version files conflict on rebase: take `main`'s versions and run
the script again.

Merging to `main` does the rest: `.github/workflows/release.yml` publishes any
version that isn't on npm yet, then tags it and creates the GitHub release.
Never tag or `npm publish` by hand.

## Changing the Worker's config

A binding, `compatibility_date` or compatibility flag added to `wrangler.jsonc`
must be added to `template/wrangler.jsonc` too (`test/cli.test.ts` fails until
they match). Installations are told what to add by `herald check` when they
update; spell out the change in the pull request description, since it becomes
the release notes.

## Checks

`npm run typecheck` and `npm test` must pass.
