# Herald

**Open-source changelog app powered by Cloudflare Workers**

A self-hosted changelog solution that makes it easy to track, manage, and publish software changes. Herald ships as an npm package (`@frontiersh/herald`): your repo holds only your Cloudflare config, and updates arrive as one-line Dependabot pull requests.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

## Features

- Rich Markdown editor with image upload (drag & drop, paste, toolbar)
- Custom logo and favicon via Settings
- Image optimization via Cloudflare Images (auto WebP, resize)
- Categorize changes (Added, Changed, Fixed, Removed, Deprecated, Security)
- Organize entries by product area sections (e.g. Core, Desktop, API)
- Group entries into versioned releases
- Manage each app's platforms (Web, Mac, iPhone & iPad, ...) and tag releases with one, so readers can filter the changelog, feed and embed by the one they use
- Ignore internal-only changes (e.g. `tests/`) so they never reach the public changelog
- AI-powered summarization via Cloudflare Workers AI
- REST API + GitHub Action for CI/CD automation
- RSS feed for subscribers
- Public changelog page for your users
- One-click GitHub App setup — no OAuth app to manage, scoped to repo collaborators
- Updates as a version bump: Dependabot opens a pull request, you merge it, Workers Builds redeploys
- Runs on Cloudflare Workers -- fast, global, free tier friendly

## Setup

Deploy your own installation, then click through an in-app wizard that creates a private GitHub App for you. No OAuth app to create, no client IDs or secrets to copy.

### 1. Deploy to Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/frontier-sh/herald/tree/main/template)

Click the button. Cloudflare reads the [installation template](template/) and, in one flow:

- creates a private repo on your GitHub account holding just your config: `wrangler.jsonc`, a `package.json` that depends on `@frontiersh/herald`, and a Dependabot config,
- auto-provisions the D1 database, R2 bucket, queue, and AI binding,
- sets up Workers Builds so every push to your repo redeploys automatically, and
- deploys the Worker.

When it finishes you'll have a live URL at `https://herald.<your-subdomain>.workers.dev`.

<details>
<summary>Prefer the CLI?</summary>

```sh
npx @frontiersh/herald@latest init my-herald
cd my-herald
npm install
npx wrangler login
npm run deploy   # Cloudflare auto-provisions D1/R2/queue on first deploy
```

Push the folder to a GitHub repo, then connect Workers Builds for auto-deploy: in the dashboard go to **Workers & Pages > herald > Settings > Builds**, click **Connect**, and select your repo (build command `npm run build`, deploy command `npm run deploy`).
</details>

### 2. Run the in-app GitHub App setup wizard

Open your deployment URL. Herald detects that GitHub auth is not configured and walks you through:

1. **Create GitHub App** — one click. Herald POSTs a manifest to GitHub; you confirm the App on GitHub's screen; GitHub redirects back with the App's credentials, which Herald stores in your D1 database. Leave the **organization** field blank to create the App on your personal account, or enter an org slug to create it under an organization you own (you must be an org **owner**). Because the App is private, it can only be installed on the account that owns it — so if you want to gate access to an org repository, create the App under that org.
2. **Install on a repository** — pick the repo whose collaborators should have access.
3. **Sign in with GitHub** — on your first login Herald confirms which repo gates access (auto-selected when the App is installed on just one) and signs you in. Only collaborators of that repo can reach the admin panel.

That's it. No `wrangler secret put`, no OAuth app, no client ID / client secret to copy.

### Custom domain (optional)

By default the Worker is served at `https://herald.<your-subdomain>.workers.dev`. To bind your own domain, add it in the Cloudflare dashboard under **Workers & Pages > herald > Settings > Domains & Routes > Add** (the zone must already be in the same Cloudflare account), or add a [`routes`](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) entry to your `wrangler.jsonc`. That file is yours; updating Herald never touches it.

Then set the `BASE_URL` var in `wrangler.jsonc` to your custom origin (e.g. `https://changelog.example.com`) so RSS/canonical links and the AI-summary cache purge use the right host.

### Instant global cache purge (optional)

Herald caches its public pages (changelog, embed, `embed.json`, RSS feed, release permalinks) at the edge. That cache is kept per Cloudflare data centre, so when you publish, Herald can only clear the copy in the data centre that handled the publish. Every other copy expires within a minute (`s-maxage=60`), so a change reaches readers everywhere in about a minute with no setup.

To make changes show up everywhere within seconds, let Herald purge the cache across Cloudflare's whole network. Because purges then reach every data centre, Herald also keeps cached pages for up to a day instead of a minute, so readers in quieter regions get cached pages more often. This only applies to a custom domain, because a `workers.dev` address has no zone to purge.

1. Create an API token under **My Profile > API Tokens > Create Token > Custom token** with the **Zone > Cache Purge > Purge** permission, limited to your custom domain's zone.
2. Copy the zone's **Zone ID** from its **Overview** page in the dashboard.
3. Add both values to the Worker as secrets, in the dashboard (**Workers & Pages > herald > Settings > Variables and Secrets**) or with Wrangler:

   ```sh
   npx wrangler secret put CACHE_PURGE_ZONE_ID
   npx wrangler secret put CACHE_PURGE_API_TOKEN
   ```

Purged URLs are built on `BASE_URL`, or on the host the change came in on when `BASE_URL` is unset. If anything publishes through the `workers.dev` address, set `BASE_URL` to your custom origin so the purge names the URLs readers actually load.

Older pages of a changelog (`?before=…`) always keep the one-minute lifetime, since purges name only the first page. Their contents don't shift when something new is published, so they only change when an update on them is edited or removed. Query strings that don't change a page, such as `?utm_source=…`, are left out of the cache key, so tagged links share the plain page's copy and are purged with it.

Secrets live on the Worker, not in your repo, so updating Herald keeps them. If a purge fails (for example, the token has expired), Herald logs the error, and copies it missed can stay up to a day. If you remove the secrets, Herald goes back to one-minute caching and drops the day-long copies the next time each is read.

## Local development

This section is for working on Herald itself, in this repo. To run your own installation locally, use `npm run dev` in it.

```sh
cp .dev.vars.example .dev.vars   # optional — only BASE_URL is needed
npm run db:migrate
npm run dev
```

The app runs at `http://localhost:5173`. For local development you'll need to run through the same in-app setup wizard against a tunnel URL (e.g. `cloudflared tunnel`) since GitHub requires HTTPS callback URLs.

Worker types (`worker-configuration.d.ts`) are generated from `wrangler.jsonc`. After changing a binding or the compatibility date, run `npm run types` to regenerate them; `npm run typecheck` fails if they're stale.

## Authentication

Herald uses a **GitHub App** (created once, per deployment, via the in-app wizard) to gate the admin panel. Only users who are collaborators on the configured repository can sign in.

Access control follows the repository:

- **Private repo (recommended)**: Only collaborators can sign in. Manage them in the repo's **Settings > Collaborators**.
- **Public repo**: Anyone with a GitHub account can sign in.

The App only needs `metadata: read` — just enough to confirm repo access on login. It never reads your code.

### Generate from commits (optional)

To draft changelog entries from a repository's recent commits, go to **Settings > Generate from commits** and set a **Repository** (`owner/repo`) plus a **GitHub token** — a fine-grained personal access token with read-only **Contents** access to that repo (or a classic token with the `repo` scope). The token is stored in D1 and used only to read commits; commit reading is fully decoupled from login.

### Ignored paths (optional)

Some changes never matter to your users: tests, console commands, CI config. List their paths under **Settings > Ignored paths** (per app), one per line in `.gitignore` style. For a Laravel app:

```
tests/
app/Console/Commands/
```

- **`tests/`** matches everything under that top-level folder.
- **`*.md`** has no `/`, so it matches at any depth.
- **`**`** spans folders. `*` and `?` stay within one folder.
- **`#` comments** and blank lines are allowed.

Herald filters per commit, as updates arrive from the GitHub Action:

- A commit whose files are *all* ignored is dropped from the entry.
- A commit that also touches other files (a feature plus its tests) still counts.
- If every commit in a push is ignored, no entry is created.

When the newest commit is dropped, the entry's title and commit SHA move to the newest commit that remains. The filter needs the changed-file data the Action sends, so it doesn't apply to entries written by hand, to entries with explicit `content`, or to **Generate from commits**.

### Re-running setup

If you ever need to start over (e.g. moved deployments, want to point at a different repo), delete the row in D1 and reload:

```sh
npx wrangler d1 execute DB --remote --command "DELETE FROM github_app_config WHERE id = 1"
```

Then reload — the setup wizard runs again.

## API Documentation

All API endpoints require authentication via a Bearer token. Create an API key in the admin panel under **Settings > API Keys**.

```bash
# Include this header with every request
-H "Authorization: Bearer YOUR_API_KEY"
```

### Entries

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/entries` | List all entries (optional query: `?status=draft&category=added`) |
| `GET` | `/api/entries/:id` | Get a single entry |
| `POST` | `/api/entries` | Create an entry |
| `PUT` | `/api/entries/:id` | Update an entry |
| `DELETE` | `/api/entries/:id` | Delete an entry |
| `POST` | `/api/entries/:id/publish` | Publish an entry |

**Create an entry:**

```bash
curl -X POST https://herald.example.com/api/entries \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Dark mode support",
    "content": "Added dark mode toggle in user preferences.",
    "section_name": "Desktop"
  }'
```

`category` is optional. Omit it and Herald categorizes the entry for you — when AI
features are enabled the AI picks the best of `added`, `changed`, `fixed`,
`removed`, `deprecated`, or `security` (and polishes the title and body);
otherwise Herald infers one from the title. Pass an explicit `category` only when
you want to set it yourself (note that with AI enabled, the AI may still
re-categorize it).

`commit_sha` is optional. Set it to the originating git commit SHA and Herald
will use it to de-duplicate against the **Generate from commits** flow, so a
commit already sent via the API isn't offered for import again. Both
`/api/entries` and `/api/webhook` accept it.

#### Entry images (`media`)

An entry can carry up to 6 images, shown in order under its text on the
changelog and release pages, and included in `/embed.json`, the RSS feed and
the Slack notification (first image). Images are stored apart from `content`, so
the AI rewrite never touches them. Upload each image first (see
[Images](#images)), then attach the returned URLs:

```bash
curl -X POST https://herald.example.com/api/entries \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "title": "Preview your dev server inside a task",
    "content": "Start a dev server and it shows up in the Preview tab.",
    "media": [
      { "url": "https://herald.example.com/images/19bdeb7b30648718.webp", "alt": "The Preview tab", "caption": "Next to the chat." }
    ]
  }'
```

- Each item needs `url` and `alt` (use `""` for a decorative image); `caption` is optional.
- `url` must be an image this Herald serves, uploaded by the same app through
  `POST /api/images` (or the admin editor). Any other URL is rejected with `400`
  and nothing is written.
- `PUT /api/entries/:id` with `media` replaces the whole list (`[]` clears it);
  leave the field out to keep the list as it is.
- `POST /api/webhook` accepts `media` on each entry. One bad URL rejects the
  whole batch.
- Entries returned by the API, `GET /api/releases/:id` included, carry
  `media: [{ url, alt, caption, width, height }]` with absolute URLs.
  `width`/`height` are `null` when unknown.

### Images

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/images` | Upload an image to attach to entries as `media` |

Send the raw bytes with `Content-Type: image/png`, `image/jpeg` or `image/webp`,
or a `multipart/form-data` body with a `file` field. The limit is 5 MB, the same
as admin uploads. Herald optimises the image and returns a public URL (no auth
needed to load it) with its size when known:

```bash
curl -X POST https://herald.example.com/api/images \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: image/png" \
  --data-binary @screenshot.png
# {"url":"https://herald.example.com/images/19bdeb7b30648718.webp","width":1280,"height":800}
```

Images are keyed by the SHA-256 of their bytes, so uploading the same file again
returns the same URL. Errors: `401` without a valid key, `415` for other types,
`413` over the limit, `400` when the bytes aren't the declared type.

### Sections

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/sections` | List all sections |

Sections are created automatically when you assign a `section_name` to an entry. Use sections to group entries by product area (e.g. Core, Desktop, API).

### Releases

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/releases` | List all releases (optional query: `?status=draft`) |
| `GET` | `/api/releases/:id` | Get a single release |
| `POST` | `/api/releases` | Create a release |
| `PUT` | `/api/releases/:id` | Update a release (supports `entryIds` array to assign entries) |
| `DELETE` | `/api/releases/:id` | Delete a release |
| `POST` | `/api/releases/:id/publish` | Publish a release |

**Create a release:**

```bash
curl -X POST https://herald.example.com/api/releases \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "version": "1.2.0",
    "title": "January Release",
    "summary": "Dark mode, bug fixes, and performance improvements.",
    "platform": "Mac"
  }'
```

#### Platforms (`platform`)

One app can ship several products from one repository: a web app, a Mac app,
an iPhone app. Each app keeps a list of its platforms, managed under
**Platforms** in the admin (add, rename, reorder, delete) or through
`/api/platforms`. A release can name one of them, and every release the API
returns carries `platform` (its name, or `null`) and `platform_id`.

- `POST /api/releases` and `PUT /api/releases/:id` accept `platform`: the name
  or slug of one of the app's platforms (`"iPhone & iPad"` or `"iphone-ipad"`).
  `null` or `""` means none (on `PUT` it clears it; leaving it out keeps it).
  A platform the app doesn't have is a `400` whose message lists the ones it
  does, so a typo can't start a new platform.
- `PUT` sets it on published releases too, so you can label releases published
  before platforms existed:

  ```bash
  curl -X PUT https://herald.example.com/api/releases/42 \
    -H "Authorization: Bearer YOUR_API_KEY" \
    -H "Content-Type: application/json" \
    -d '{"platform": "iPhone & iPad"}'
  ```

- The webhook's `release` accepts `platform` too. It is set when the webhook
  creates the release, and fills in an existing release only when that release
  has none.

The platform belongs to the release, not the entry: one change can ship on the
web first and then in the Mac and iPhone releases.

**Managing platforms.**

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/platforms` | The app's platforms, in order, each with `release_count` and `published_count` |
| `POST` | `/api/platforms` | Add one: `{"name": "Mac"}`, at the end, or at `"position"` (0 is first) |
| `PUT` | `/api/platforms/:id` | Rename (`"name"`) and/or move (`"position"`) one |
| `DELETE` | `/api/platforms/:id` | Delete one. Its releases are left with no platform, or with `?move_to=<id, name or slug>` move to another, which merges the two |

A name is up to 40 characters, trimmed, with at least one letter or digit.
Each has a slug: the name lowercased, with each run of other characters turned
into `-` (`iPhone & iPad` → `iphone-ipad`). Slugs are unique per app, so `Mac`
and `mac` can't both exist. Renaming a platform changes its slug, and with it
its public URLs.

```bash
curl -X POST https://herald.example.com/api/platforms \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "iPhone & iPad"}'
```

**On the public changelog.** When two or more of an app's platforms have a
published release, the changelog shows a row of choices above the list (All,
then those platforms in the order you set), and each release on the All view
gets a platform badge. With fewer than two, nothing changes. `?platform=<slug>`
filters, and works on every public URL, at the site root and under
`/:appSlug`:

| URL | Shows |
|-----|-------|
| `/?platform=mac` | The changelog, Mac releases only. Older pages keep the parameter. |
| `/feed.xml?platform=mac` | The RSS feed of Mac releases. |
| `/embed?platform=mac` | The embeddable page, Mac releases only. |
| `/embed.json?platform=mac` | The JSON document, Mac releases only (each release in `embed.json` carries `platform`; `nextUrl` keeps the filter). |

Under a platform, entries that are in no release are left out; they show only
under All. A slug with no published release is a `404`. The embed widget takes
it as `data-herald-platform="mac"`.

### Webhook

The webhook endpoint accepts one or more entries in a single request. This is what the GitHub Action uses.

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/webhook` | Create one or more entries in bulk |

```bash
curl -X POST https://herald.example.com/api/webhook \
  -H "Authorization: Bearer YOUR_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "entries": [
      {
        "title": "Fix login timeout",
        "content": "Resolved session expiry issue causing premature logouts.",
        "section_name": "Core"
      }
    ]
  }'
```

**Ignored paths:** each entry can carry an optional `commits` array listing the commits its `content` was built from. Each item has a `sha`, a `subject` and `files` (repo-relative paths). The GitHub Action sends this automatically. When the app has [ignored paths](#ignored-paths-optional), Herald drops commits whose files are all ignored and rebuilds `content` as one `- subject` line per remaining commit. If every commit is ignored, the entry is skipped and listed in the response's `skipped` array instead of `entries`. Entries without `commits` are never filtered.

### Settings

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/settings` | Get all settings |
| `PUT` | `/api/settings` | Update settings (key-value pairs) |

### API Keys

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/keys` | List all API keys |
| `POST` | `/api/keys` | Create an API key (requires `name` in body) |
| `DELETE` | `/api/keys/:id` | Delete an API key |

## GitHub Action

Automatically send changelog entries from your CI/CD pipeline. See the full [Action documentation](action/README.md).

**Quick setup:**

```yaml
# .github/workflows/changelog.yml
name: Changelog
on:
  release:
    types: [published]

jobs:
  changelog:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: frontier-sh/herald/action@main
        with:
          herald-url: ${{ secrets.HERALD_URL }}
          api-key: ${{ secrets.HERALD_API_KEY }}
```

The entry is categorized automatically. Set the optional `category` input only if
you want to choose it yourself.

## Configuration

### Environment Variables

| Variable | Required | Description |
|----------|----------|-------------|
| `BASE_URL` | No | Public origin of the deployment (e.g. `https://changelog.example.com`). Auto-detected from the incoming request if unset. |
| `CACHE_PURGE_ZONE_ID` | No | Secret. Zone ID of your custom domain. With `CACHE_PURGE_API_TOKEN`, purges public pages from every Cloudflare data centre after a change. See [Instant global cache purge](#instant-global-cache-purge-optional). |
| `CACHE_PURGE_API_TOKEN` | No | Secret. API token with the **Zone > Cache Purge** permission for that zone. |

GitHub App credentials and the repo access gate are stored in D1 (table `github_app_config`), populated by the in-app setup wizard. There are no GitHub-related env vars to set.

### Cloudflare Resources

Default names, from the [template](template/wrangler.jsonc). Rename any of them in your `wrangler.jsonc`.

| Resource | Name | Purpose |
|----------|------|---------|
| D1 Database | `herald-db` | Stores entries, releases, settings, and API keys |
| R2 Bucket | `herald-images` | Stores uploaded images (logo, favicon, content images) |
| Queue | `herald-queue` | Async processing for AI summarization |
| Workers AI | -- | Optional AI-powered changelog summarization |
| Images | -- | Automatic image optimization on upload (resize, WebP conversion) |

### Settings

Configurable via the admin panel or the `/api/settings` endpoint:

| Setting | Default | Description |
|---------|---------|-------------|
| `project_name` | My Project | Displayed on the public changelog |
| `project_description` | -- | Short description shown on the public page |
| `auto_publish` | false | Automatically publish entries created via API/webhook |
| `entry_grouping` | category | How entries are grouped on the public changelog (`category` or `section`) |
| `public_item_limit` | 100 | Updates (releases plus standalone entries) per page of the public changelog, embed and `embed.json`, from 1 to 500; also how many the RSS feed carries. Older pages are linked from the bottom of each page (`?before=…`), and `embed.json` gives the next page as `nextUrl`. Set under **Customise > Display > Updates per page** |
| `ai_enabled` | false | Enable AI summarization of raw changelog content |
| `ai_model` | `@cf/deepseek-ai/deepseek-v4.1-flash-1017` | Cloudflare Workers AI model to use |

## Tech Stack

- **Runtime**: [Cloudflare Workers](https://workers.cloudflare.com/)
- **Framework**: [Hono](https://hono.dev/)
- **Database**: [Cloudflare D1](https://developers.cloudflare.com/d1/) (SQLite)
- **Storage**: [Cloudflare R2](https://developers.cloudflare.com/r2/) (image uploads)
- **Images**: [Cloudflare Images](https://developers.cloudflare.com/images/) (optimization)
- **AI**: [Cloudflare Workers AI](https://developers.cloudflare.com/workers-ai/)
- **Queue**: [Cloudflare Queues](https://developers.cloudflare.com/queues/)
- **Build**: [Vite](https://vite.dev/)
- **Editor**: [EasyMDE](https://github.com/Ionaru/easy-markdown-editor) (Markdown)
- **Language**: TypeScript

## Project Structure

```
herald/
  action/           # GitHub Action (composite, bash + curl)
  bin/              # The `herald` CLI shipped in the package (init, check, convert)
  migrations/       # D1 database migrations (shipped in the package)
  src/
    client/         # Client-side JS and CSS
    db/             # Database schema types
    middleware/      # Auth middleware (admin + API key)
    routes/         # Hono route handlers (auth, api, admin, public)
    services/       # Data access layer (entries, releases, settings, api-keys, github)
    index.ts        # App entry point
  test/             # node --test suites; test/support/ runs the API router
                    # and queue handler against an in-memory SQLite D1 with
                    # every migration applied
  template/         # An installation: what the Deploy button and `herald init` create
  wrangler.jsonc    # Cloudflare Workers config, for developing Herald itself
```

## Updating

An installation depends on the `@frontiersh/herald` npm package, which holds all of Herald: the built Worker, its static assets and its D1 migrations. Your repo holds only `wrangler.jsonc` (names, IDs, vars, routes) and `package.json` (which Herald version), so there's nothing to merge.

When a new version is published, Dependabot opens a pull request that changes only `package.json` and `package-lock.json`. Merge it however you like (squash is fine). Workers Builds then runs `npm run deploy`, which applies any new D1 migrations and deploys the new version. To update by hand instead, run `npm install @frontiersh/herald@latest` and push.

Every build runs `herald check` first. It compares your `wrangler.jsonc` with what the new version needs (bindings, queue consumers, compatibility date and flags). If something is missing, the build fails before deploying, with the exact entry to add, and your live Worker keeps running the previous version.

### Moving from a template copy

Installations made before Herald became a package are full copies of this repo, updated with `npm run update`. Switch one over once; after that, updates are the Dependabot pull requests above. Herald no longer has `npm run update`, but an unconverted copy still has its old one: don't run it, because it would merge Herald's source back in. `convert` removes it.

You'll need a local clone of your installation with a clean working tree, Node.js 22 or later, and its config in `wrangler.jsonc` or `wrangler.json`. `convert` doesn't read `wrangler.toml`.

1. **Convert it on a branch**, at the root of your clone:

   ```sh
   git checkout -b herald-package
   npx @frontiersh/herald@latest convert
   ```

   This deletes Herald's files (`src/`, `migrations/`, `test/`, `scripts/` and so on), writes a `package.json` that depends on the package, adds the Dependabot config and runs `npm install`. In your `wrangler.jsonc` it changes only `main`, `assets.directory` and `migrations_dir`, which now point into `node_modules/@frontiersh/herald/`. Everything else stays as it was, including comments: worker and resource names, `database_id`, `BASE_URL` and routes. If you'd changed Herald's own code, those changes go with `src/`; they stay in your git history.

2. **Check it.** `npm run build` runs `herald check`, which should say your config is ready. To see which D1 migrations the first deploy will run, use `npx wrangler d1 migrations list DB --remote` (after `npx wrangler login`). D1 tracks applied migrations by file name and the package ships the same files, so only migrations newer than your last sync are listed.

3. **Check your Workers Builds commands.** In the dashboard, under **Workers & Pages > *your worker* > Settings > Builds**, the build command must be `npm run build` and the deploy command `npm run deploy`. They're Herald's defaults, but if yours say `npx wrangler deploy`, change them. Otherwise new migrations won't run and `herald check` is skipped. Leave the non-production branch deploy command (`npx wrangler versions upload`) as it is.

4. **Commit, push and merge**:

   ```sh
   git add -A && git commit -m "Install Herald from npm"
   git push -u origin herald-package
   ```

   Open a pull request and merge it; Workers Builds deploys it. If you deploy from your machine instead of Workers Builds, run `npm run deploy` after merging.

### Releasing (maintainers)

On a branch, run `npm run release -- patch` (or `minor`, `major`, or an exact version such as `0.2.0`), then commit and merge it. Coding agents do this when they finish a branch; see [AGENTS.md](AGENTS.md). This sets the version in `package.json` and pins it in `template/package.json`. When a version that isn't on npm yet lands on `main`, [`.github/workflows/release.yml`](.github/workflows/release.yml) runs the typecheck and tests, publishes the package to npm with provenance, and tags it with a GitHub release whose notes list the merged pull requests. Publishing uses npm trusted publishing or an `NPM_TOKEN` secret. There's no tag to push by hand.

If you add a binding or raise the compatibility date in `wrangler.jsonc`, make the same change in `template/wrangler.jsonc`; a test fails until they match. Installations are told what to add by `herald check`, so mention it in the release notes too.

## Contributing

Contributions are welcome! Please follow these steps:

1. Fork the repository
2. Create a feature branch: `git checkout -b my-feature`
3. Make your changes
4. Run the build to verify: `npm run build`
5. Commit your changes: `git commit -m "Add my feature"`
6. Push to your fork: `git push origin my-feature`
7. Open a pull request

## License

MIT
