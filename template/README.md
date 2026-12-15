# Herald

This repo deploys [Herald](https://github.com/frontier-sh/herald), an open-source changelog app, to Cloudflare Workers.

Herald comes from the [`@frontiersh/herald`](https://www.npmjs.com/package/@frontiersh/herald) npm package. This repo only holds your configuration:

| File | What it's for |
|------|---------------|
| `wrangler.jsonc` | Your Worker's name, D1 database, R2 bucket, queue, vars and routes. Yours to edit. |
| `package.json` | Which Herald version you run. |
| `.github/dependabot.yml` | Opens a pull request when a new Herald version ships. |

## Updating Herald

Dependabot opens a pull request when a new version is published. It changes only `package.json` and `package-lock.json`, so merge it however you like. Workers Builds redeploys, and `npm run deploy` applies any new database migrations first.

To update by hand instead:

```sh
npm install @frontiersh/herald@latest
git commit -am "Update Herald" && git push
```

Every build runs `herald check` first. If a new version needs a binding or setting that `wrangler.jsonc` doesn't have, the build stops before deploying and says exactly what to add. Your live Worker keeps running the previous version until you add it.

## Local development

```sh
npm install
npm run dev
```

## Setup, configuration and the API

See [Herald's README](https://github.com/frontier-sh/herald#readme).
