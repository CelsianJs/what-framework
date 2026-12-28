# Deployments

How What Framework's packages and websites are built, hosted, and released. This is the
single source of truth — `docs/DEPLOYMENT-STATUS.md` (an old v0.7.0 snapshot) has been
removed in favor of this file.

## TL;DR

- **npm packages** publish from GitHub Actions (`Release And Deploy` workflow,
  manually triggered) or locally via `npm run release:*`.
- **Websites** deploy to **Vura** from GitHub Actions (`Deploy sites` workflow) when they change on
  `main`. Vercel hosted them until 2026-12-27.

---

## Websites — authoritative map (every marketing domain we own)

**This table is the single source of truth. Never guess where a site deploys — look here.**

`.github/workflows/deploy-sites.yml` builds the four sites and uploads them to Vura. It runs when a
site changes on `main`, and again after every `Release And Deploy` run, because the version-bump
commit lands before that version is on npm. After a local release (`npm run release:*`), start it
by hand: `gh workflow run deploy-sites.yml`. Pull requests get no preview site.

| Domain | Vura project | Source | Build → Output | Vura address |
|---|---|---|---|---|
| **whatfw.com** (+ `/docs`) | `whatfw-site` | `docs-site/` | `npm run build` → `dist/` | https://whatfw-site-fae244da.vura.app |
| **react.whatfw.com** | `whatfw-react` | `sites/react-compat/` | `npm run build` (Vite) → `dist/` | https://whatfw-react-fae244da.vura.app |
| **playground.whatfw.com** | `whatfw-playground` | `sites/playground/` | `npm run build` (Vite) → `dist/` | https://whatfw-playground-fae244da.vura.app |
| **benchmarks.whatfw.com** | `whatfw-benchmarks` | `sites/benchmarks/` | three static files, copied to `dist/` | https://whatfw-benchmarks-fae244da.vura.app |

Notes:
- `/docs` is served by the same `whatfw-site` project (a subpath, not its own project).
- `www.whatfw.com` redirects to whatfw.com. DNS is at GoDaddy.
- The project IDs are in `scripts/deploy-sites.mjs`.
- **Not deployed:** `sites/showcase/` (`what-showcase`) is local-only (`serve.js`).

**Did my push actually ship?** Look at the `Deploy sites` run for your commit
(`gh run list -w deploy-sites.yml`). The live site names its deployment in the
`x-vura-deployment-id` header. react.whatfw.com and playground.whatfw.com are client-rendered, so
`curl` does not show their text.

**Redirects and headers.** The script writes each site's `vura.json`. Redirects come from the
site's `vercel.json`, where the release tooling keeps them. Only our own scripts and tests still
read that file.

**From your own machine.** Sign in with `npx vura-platform login`, then run
`node scripts/deploy-sites.mjs build` and `node scripts/deploy-sites.mjs deploy`. Add
`--sites docs-site` for one site. Set `WHAT_DOCS_SEARCH_KEY` for the docs build. Without it the
docs search only uses the local index. The public key is in https://whatfw.com/docs/search.js.

**Roll back.** `npx vura-platform deployments <project-id>` lists the deployments, and
`npx vura-platform deployment promote <deployment-id>` puts one back.

**Secrets.** Two GitHub environments hold them. Both accept jobs from `main` only.

| Environment | Name | Kind | What it is |
|---|---|---|---|
| `vura-sites` | `VURA_TOKEN` | secret | Team token with `deploy:write`. It can deploy, promote, roll back and remove deployments of the team's projects. Only the job that uploads gets it. Vura tokens last at most a year. |
| `docs-search` | `WHAT_DOCS_ADMIN_KEY` | secret | Headband key that writes the docs search index. Only the docs build gets it. |
| `docs-search` | `WHAT_DOCS_SEARCH_KEY` | variable | The public search key. |
| `docs-search` | `DOCS_SEARCH_SYNC` | variable | `1` makes the docs build update the search index. |

To deploy again, start a new run. Do not re-run an old one: its builds are kept for a day, and it
would upload those.

---

## Deploying apps built WITH What (the adapters)

This file covers the framework's own sites/packages. To deploy an **app built
with What**, use the `what-server` deploy adapters — Node (`createServer`),
static export (`exportStatic`), Vercel (`createVercelHandler` +
`buildVercelOutput`, Build Output API v3), Cloudflare Workers
(`createCloudflareHandler`, ES module worker), and Vura (`createVuraHandler` +
`buildVuraOutput`: static files plus one serverless Function, which Vura runs
as one Cloudflare Worker on Workers for Platforms). All five wrap the
same Web-Fetch core, with CSRF protection on by default. Step-by-step instructions:
[`packages/server/README.md` → "Deploying"](packages/server/README.md#deploying).
Node, static, Vercel and Cloudflare are verified by
`packages/server/test/deploy-readiness.test.js`, Vura by
`packages/server/test/adapter-vura.test.js` and, in workerd (the Workers
runtime), `packages/server/test/adapter-vura-workerd.test.js`. The create-what
full-stack template runs `buildVuraOutput` from `npm run build`.

---

## npm packages

The 13 maintained packages publish together at the version recorded in
[`CHANGELOG.md`](CHANGELOG.md). Deprecated `what-mcp` is frozen at 0.12.4 and
excluded from new cohorts. See [`README.md`](README.md#packages).

### Release commands (local)
```bash
npm run release:patch   # bump patch + verify + publish
npm run release:minor
npm run release:major
# or, granularly:
npm run version:bump <patch|minor|major>
npm run release:verify   # shared correctness gates + blocking local benchmarks
npm run release:publish  # publish maintained cohort and reconcile requested tags
```

### Release via CI (preferred)
GitHub Actions → **Release And Deploy** workflow (`.github/workflows/release-and-deploy.yml`),
triggered manually (`workflow_dispatch`) with inputs:
- `publish_packages` (default true) — publish to npm
- `npm_tag` (default `latest`) — requested tag verified across the maintained cohort
- `dry_run` (default false) — do not publish or retag

Dispatch from `main` only. The workflow rejects other refs before accessing
publication credentials. It runs `release:verify:correctness`, followed by a
separate nonblocking CI benchmark signal. Local `release:verify` retains the
blocking benchmark. Web deployment is not a release-workflow input.

npm auth uses the existing `NPM_TOKEN` repository secret. Its permissions must
cover the maintained packages and satisfy npm's publishing/2FA policy. The
workflow preflights authentication and requests OIDC provenance. Do not print
tokens or assume provenance means token-free trusted publishing. Publication
and tag reconciliation are separate non-atomic operations; a failed cohort
stops, and a verified rerun reconciles remaining members.

---

## Quality gates (run before any release)

`npm run release:verify` uses the shared correctness runner with a blocking
local benchmark. The correctness list includes:
- `hygiene:publish` — publish-surface check
- `test` — full unit/integration suite + stress tests
- `build` — rebuild `dist/*.min.js` (`node scripts/build.js`)
- type/export parity, both typechecks, lint, error catalog/documentation consistency and bundle budgets
- `test:prod` — production-conditions build check (`--conditions=production`)
- `bench:gate` — benchmark regression gate
- packed scaffolder and real application browser smokes

Automatic CI lives under `.github/workflows/` on GitHub-hosted runners. Benchmark refreshes use a branch/PR, not a direct main
push. If repository policy denies the bot's PR creation, its branch and
artifact remain available for a maintainer to open the PR without bypassing
checks.

---

## Quick reference

| I want to… | Do this |
|---|---|
| Deploy a website change | Merge to `main` (`Deploy sites` workflow) |
| Publish new package versions | GitHub Actions → Release And Deploy, or `npm run release:<level>` |
| Roll a site back | `npx vura-platform deployment promote <deployment-id>` |
| Run a site locally | `cd <site> && npm install && npm run dev` (or `npm run build && npm run preview`) |
