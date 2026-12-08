# Release Guide

This document is the source of truth for publishing What Framework packages and deploying web surfaces.

## CI Workflow

Canonical workflow:

- `/.github/workflows/release-and-deploy.yml`

Manual trigger inputs:

1. `publish_packages` (boolean)
2. `npm_tag` (default `latest`)
3. `dry_run` (boolean)

Web surfaces (docs-site, benchmarks, playground, react-compat) deploy through
Vercel's Git integration on push. There is no CI deploy step, and no
`VERCEL_TOKEN` in this repo. `scripts/deploy-vercel.mjs` remains available for
local, token-in-hand deploys.

**The site builds race the publish, by design of that ordering.** `docs-site`,
`sites/react-compat` and `sites/playground` pin an exact `what-*` version.
Vercel starts building the moment the version-bump commit lands on `main`,
which is before anyone dispatches this workflow and before anything is on npm,
so `npm install` fails with `ETARGET` and those three checks go red on a commit
that is perfectly fine. Every release did this.

Their `vercel.json` now retries the install, and **only** on `ETARGET`: ten
attempts, twenty seconds apart, so a build that starts inside that window heals
itself. Any other install failure exits immediately, so a genuinely broken build
still fails in seconds.

If you edit that `installCommand`, keep it under **256 characters**. Vercel
validates the `vercel.json` schema before it builds anything, and a longer value
fails the deployment instantly with `installCommand should NOT be longer than
256 characters`, which looks nothing like a build error and produces a zero-second
build.

That covers a prompt release. If the gap between merging the bump and
dispatching the workflow is longer than a few minutes, those three builds still
fail and need a redeploy after publish, from the Vercel dashboard or with
`npm run deploy:vercel`. The lasting fix is to dispatch the release promptly
after the bump lands.

The workflow rejects non-main refs before credential-bearing steps and runs
the shared `release:verify:correctness` runner before publishing. The local
`release:verify` uses the same list plus `bench:gate`, which runs as a separate non-blocking CI step
because the perf baselines are recorded on local hardware. Run
`npm run -s release:verify` locally to get the blocking perf gate. The DOM portion compares pooled script-only timings. Record that baseline with `npm run bench:dom` on the release benchmark machine.
When packages are published, it also runs `npm run -s verify:registry` and uploads
`artifacts/registry-smoke.json`. A release is not complete until this registry
smoke passes against npm.

### Recover verification after npm propagation

If **Publish npm packages** succeeded and the registry check exhausted its
retries, run **Verify Published Release** from `main` once npm can serve the
published tarballs. Set `PUBLISH_SHA` to the original run's full commit SHA
and `VERSION` to its exact npm version.

```bash
gh workflow run verify-published-release.yml --ref main \
  -f "release_sha=$PUBLISH_SHA" -f "version=$VERSION" -f npm_tag=latest
```

Use the original run's full commit SHA and the dist-tag that still points to
the release. The recovery verifies every published package's version, tag,
and npm `gitHead` against that checkout, then runs the full Chromium app
suite against the exact npm version. Both reports are in the
`what-published-release-verification` artifact. This workflow is read-only
and uses no publish credentials.

## Release Qualification

`npm run release:verify` runs on one Node version inside the workspace. Before
a release, also:

- run the suite and the stress tests on Node 20 (latest 20.x), 22, 24 and the
  current release, the versions CI's test job runs;
- pass both real-install smokes, `npm run smoke:scaffold` (every create-what
  template from packed tarballs) and `npm run smoke:apps` (the apps under
  `smoke/apps`), which `release:verify` includes;
- build and run the bundler matrix: Vite, esbuild, Rollup, webpack and Bun, in
  development and production;
- run benchmarks only on a quiet machine, one at a time, checking `uptime`
  first;
- regenerate every `benchmark/*/RESULTS.md` and `results.json` after the
  version bump, so each names the release it measured;
- verify versioned documentation sync with `npm run check:docs-versions`
  (`scripts/bump-version.mjs` invokes `scripts/docs-snapshot.mjs` automatically:
  minor/major bumps freeze the outgoing minor snapshot under
  `docs-site/versions/<prev-minor>/`, while patch bumps update
  `docs-site/versions.json`, `docs-site/vercel.json`, and `docs-site/llms*.txt`
  in place).

[RELEASE-CHECKLIST.md](RELEASE-CHECKLIST.md#qualify-the-release-candidate) has
the commands for each.

## Required Secrets

Set these repository secrets in GitHub:

1. `NPM_TOKEN` (npm publish token with package publish permissions)

## Local Verification

Run full release gates locally:

```bash
npm ci
npm ci --prefix packages/react-compat/test/fixtures/mixed --ignore-scripts
npm ci --prefix benchmark/krausest --workspaces --include-workspace-root
npx playwright install chromium
npm run release:verify
```

After packages are published, verify npm has the expected public package set:

```bash
npm run verify:registry
```

For a non-latest release, pass the same tag explicitly:

```bash
WHAT_REGISTRY_TAG=next npm run verify:registry
```

## Publish

Preferred path: trigger the GitHub `Release And Deploy` workflow from `main`.
It uses the repository `NPM_TOKEN`, publishes in dependency order, then runs the
registry smoke. That smoke verifies both each exact version and the requested
tag; a matching existing version does not prove its tag is correct. Reruns
reconcile tags only after missing cohort versions have published successfully.
Tag writes are not atomic: a failure stops further writes, and rerunning
reconciles the remaining members. A dry run never changes tags.

Local publish is emergency-only. If needed, publish all non-private packages in
dependency order:

```bash
npm run release:publish
```

Dry-run:

```bash
npm run release:publish -- --dry-run
```

Custom tag:

```bash
npm run release:publish -- --tag next
```

## Local Deploy (Vercel)

Deploy defaults:

```bash
npm run deploy:vercel
```

Dry-run:

```bash
npm run deploy:vercel -- --dry-run
```

Override targets:

```bash
npm run deploy:vercel -- --targets "sites/benchmarks,docs-site"
```

Current default targets in `scripts/deploy-vercel.mjs`:

1. `sites/benchmarks`
2. `docs-site`
3. `docs-site/docs`
4. `sites/react-compat`

See also: `docs/RELEASE-CHECKLIST.md` for the full post-release verification checklist.
