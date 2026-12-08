#!/usr/bin/env node
// Release-versioned documentation verification gate (npm run check:docs-versions).
//
// Verifies:
//   1. docs-site/versions.json matches packages/what/package.json and every
//      archived minor line has a valid frozen snapshot under docs-site/versions/.
//   2. docs-site/build.mjs builds cleanly and checkLinks() passes across
//      canonical latest, current-minor alias, and every archived version.
//   3. Canonical <link rel="canonical">, <meta name="robots" content="noindex, follow">,
//      sticky outdated-version banner, accessible version switcher (with route
//      preservation and clean fallback), per-version scoped search indexes,
//      versioned llms.txt / llms-full.txt feeds, and vercel.json redirects all
//      satisfy the versioning contract.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { checkLinks } from './check-links.mjs';

const DOCS_SITE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(DOCS_SITE, '..');
const DIST = join(DOCS_SITE, 'dist');
const SITE_ORIGIN = 'https://whatfw.com';
const skipBuild = process.argv.includes('--no-build');

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function readBuiltHtml(route) {
  const rel = route === '/' ? 'index.html' : join(route.replace(/^\//, ''), 'index.html');
  const file = join(DIST, rel);
  assert.ok(existsSync(file), `expected built page ${rel} to exist`);
  return readFileSync(file, 'utf8');
}

function checkManifest() {
  const whatPkg = readJson(join(REPO_ROOT, 'packages', 'what', 'package.json'));
  const rootPkg = readJson(join(REPO_ROOT, 'package.json'));
  const manifest = readJson(join(DOCS_SITE, 'versions.json'));

  assert.equal(manifest.latestExact, whatPkg.version, `versions.json latestExact (${manifest.latestExact}) must match packages/what/package.json (${whatPkg.version})`);
  assert.equal(rootPkg.version, whatPkg.version, `root package.json (${rootPkg.version}) must match packages/what/package.json (${whatPkg.version})`);

  const expectedMinor = whatPkg.version.split('.').slice(0, 2).join('.');
  assert.equal(manifest.latest, expectedMinor, `versions.json latest (${manifest.latest}) must match minor line (${expectedMinor})`);
  assert.ok(Array.isArray(manifest.versions) && manifest.versions.length >= 2, 'versions.json must include latest and at least one archived version');

  const latestEntries = manifest.versions.filter((v) => v.status === 'latest');
  assert.equal(latestEntries.length, 1, 'versions.json must have exactly one latest entry');
  const latest = latestEntries[0];
  assert.equal(latest.id, manifest.latest);
  assert.equal(latest.exact, manifest.latestExact);
  assert.equal(latest.tag, `v${manifest.latestExact}`);
  assert.match(latest.released, /^\d{4}-\d{2}-\d{2}$/);

  const archived = manifest.versions.filter((v) => v.status === 'archived');
  assert.ok(archived.length >= 1, 'versions.json must have at least one archived version');
  for (const v of archived) {
    assert.match(v.id, /^\d+\.\d+$/, `invalid archived minor id: ${v.id}`);
    assert.match(v.exact, /^\d+\.\d+\.\d+$/, `invalid archived exact version: ${v.exact}`);
    assert.equal(v.tag, `v${v.exact}`);
    assert.match(v.released, /^\d{4}-\d{2}-\d{2}$/);
    const snapDir = join(DOCS_SITE, 'versions', v.id);
    assert.ok(existsSync(join(snapDir, 'docs', 'index.html')), `missing archived landing docs-site/versions/${v.id}/docs/index.html`);
    assert.ok(existsSync(join(snapDir, 'llms.txt')), `missing archived docs-site/versions/${v.id}/llms.txt`);
    assert.ok(existsSync(join(snapDir, 'llms-full.txt')), `missing archived docs-site/versions/${v.id}/llms-full.txt`);
  }

  return { manifest, latest, archived };
}

function checkRedirects(manifest, latest, archived) {
  const vercel = readJson(join(DOCS_SITE, 'vercel.json'));
  assert.ok(typeof vercel.installCommand === 'string' && vercel.installCommand.length < 256, 'vercel.json installCommand must stay under 256 chars');
  assert.ok(Array.isArray(vercel.redirects), 'vercel.json must declare redirects');

  const findRedirect = (source) => vercel.redirects.find((r) => r.source === source);
  assert.equal(findRedirect('/v/latest/:path*')?.destination, '/docs/:path*', 'missing /v/latest/:path* -> /docs/:path* redirect');
  assert.equal(findRedirect(`/v/${latest.exact}/:path*`)?.destination, '/docs/:path*', `missing /v/${latest.exact}/:path* -> /docs/:path* redirect`);
  for (const v of archived) {
    assert.equal(findRedirect(`/v/${v.exact}/:path*`)?.destination, `/v/${v.id}/:path*`, `missing /v/${v.exact}/:path* -> /v/${v.id}/:path* redirect`);
  }
  assert.equal(manifest.latestExact, latest.exact);
}

function checkBuiltSite(manifest, latest, archived) {
  if (!skipBuild) {
    execFileSync(process.execPath, ['build.mjs'], { cwd: DOCS_SITE, stdio: 'pipe' });
  }

  const linkReport = checkLinks(DIST);
  assert.ok(linkReport.pages > 100, `expected latest + alias + archived pages in dist, found ${linkReport.pages}`);

  const archived014 = archived.find((v) => v.id === '0.14') || archived[0];

  // 1. Canonical unprefixed latest routes
  for (const [route, expectedCanonical] of [
    ['/', `${SITE_ORIGIN}/`],
    ['/docs', `${SITE_ORIGIN}/docs`],
    ['/docs/learn/signals', `${SITE_ORIGIN}/docs/learn/signals`],
    ['/docs/learn/full-stack', `${SITE_ORIGIN}/docs/learn/full-stack`],
    ['/docs/learn/islands', `${SITE_ORIGIN}/docs/learn/islands`],
    ['/docs/learn/ssr', `${SITE_ORIGIN}/docs/learn/ssr`],
    ['/docs/reference/signal', `${SITE_ORIGIN}/docs/reference/signal`],
    ['/docs/tutorial', `${SITE_ORIGIN}/docs/tutorial`],
  ]) {
    const html = readBuiltHtml(route);
    assert.ok(html.includes(`<link rel="canonical" href="${expectedCanonical}">`), `${route} missing canonical ${expectedCanonical}`);
    assert.ok(!/name="robots"[^>]*noindex/i.test(html), `${route} must not carry noindex`);
    assert.ok(!html.includes('data-version-banner='), `${route} must not render outdated version banner`);
    assert.ok(html.includes('data-version-switcher'), `${route} missing version switcher`);
    assert.ok(html.includes(`v${latest.id} (Latest)`), `${route} switcher missing latest label`);
    assert.ok(html.includes(`data-version-target="${archived014.id}"`), `${route} switcher missing archived option ${archived014.id}`);
  }

  // Route preservation vs fallback on the switcher
  const latestSignals = readBuiltHtml('/docs/learn/signals');
  assert.ok(
    latestSignals.includes(`href="/v/${archived014.id}/learn/signals"`),
    'latest /docs/learn/signals switcher must preserve slug when switching to archived version',
  );
  const latestFullStack = readBuiltHtml('/docs/learn/full-stack');
  assert.ok(
    latestFullStack.includes(`href="/v/${archived014.id}" data-version-target="${archived014.id}"`),
    'latest /docs/learn/full-stack (absent in 0.14) must fall back cleanly to archived docs root',
  );

  // 2. Current-minor alias (/v/<latest>/...)
  for (const [aliasRoute, expectedCanonical] of [
    [`/v/${latest.id}`, `${SITE_ORIGIN}/docs`],
    [`/v/${latest.id}/learn/signals`, `${SITE_ORIGIN}/docs/learn/signals`],
    [`/v/${latest.id}/learn/full-stack`, `${SITE_ORIGIN}/docs/learn/full-stack`],
  ]) {
    const html = readBuiltHtml(aliasRoute);
    assert.ok(html.includes(`<link rel="canonical" href="${expectedCanonical}">`), `${aliasRoute} canonical must point to ${expectedCanonical}`);
    assert.ok(!/name="robots"[^>]*noindex/i.test(html), `${aliasRoute} must not carry noindex`);
    assert.ok(!html.includes('data-version-banner='), `${aliasRoute} must not render outdated version banner`);
    assert.ok(html.includes(`content="/v/${latest.id}/search-index.json"`), `${aliasRoute} must scope search index to /v/${latest.id}/search-index.json`);
  }

  // 3. Archived minor snapshots (/v/<id>/...)
  for (const v of archived) {
    const landing = readBuiltHtml(`/v/${v.id}`);
    assert.ok(landing.includes('<meta name="robots" content="noindex, follow">'), `/v/${v.id} missing noindex, follow`);
    assert.ok(landing.includes(`data-version-banner="${v.id}"`), `/v/${v.id} missing outdated-version banner`);
    assert.ok(landing.includes(`You are viewing docs for <strong>v${v.id}</strong>`), `/v/${v.id} banner text mismatch`);
    assert.ok(landing.includes(`View the latest release (v${latest.exact})`), `/v/${v.id} banner missing latest exact version`);
    assert.ok(landing.includes(`<meta name="what-search-index" content="/v/${v.id}/search-index.json">`), `/v/${v.id} missing scoped search meta`);
    assert.ok(landing.includes(`<meta name="what-docs-status" content="archived">`), `/v/${v.id} missing archived status meta`);

    const archivedSignals = readBuiltHtml(`/v/${v.id}/learn/signals`);
    assert.ok(archivedSignals.includes('<meta name="robots" content="noindex, follow">'), `/v/${v.id}/learn/signals missing noindex`);
    assert.ok(archivedSignals.includes(`data-version-banner="${v.id}"`), `/v/${v.id}/learn/signals missing banner`);
    assert.ok(archivedSignals.includes('href="/docs/learn/signals"'), `/v/${v.id}/learn/signals must link to matching latest slug /docs/learn/signals`);
    assert.ok(archivedSignals.includes(`href="/v/${v.id}/learn/components"`), `/v/${v.id}/learn/signals sidebar links must stay prefixed to /v/${v.id}/`);

    const archivedCaching = readBuiltHtml(`/v/${v.id}/learn/caching`);
    assert.ok(
      archivedCaching.includes(`href="/v/${v.id}/learn/data-fetching#`) &&
        !archivedCaching.includes('href="/docs/learn/data-fetching'),
      `/v/${v.id}/learn/caching must prefix internal /docs prose links to /v/${v.id}/`,
    );
  }

  // 4. Scoped search indexes & search.js runtime scope resolution
  const latestIndex = readJson(join(DIST, 'search-index.json'));
  assert.ok(latestIndex.length > 30, 'latest search-index.json must be populated');
  assert.ok(latestIndex.some((e) => e.route === '/docs/learn/signals'), 'latest search-index.json missing /docs/learn/signals');
  assert.ok(latestIndex.every((e) => !e.route.startsWith('/v/')), 'latest search-index.json must never contain /v/ routes');

  const aliasIndex = readJson(join(DIST, 'v', latest.id, 'search-index.json'));
  assert.ok(aliasIndex.length > 30, `/v/${latest.id}/search-index.json must be populated`);
  assert.ok(aliasIndex.every((e) => e.route.startsWith(`/v/${latest.id}/`)), `/v/${latest.id}/search-index.json routes must stay under /v/${latest.id}/`);

  for (const v of archived) {
    const idx = readJson(join(DIST, 'v', v.id, 'search-index.json'));
    assert.ok(idx.length > 30, `/v/${v.id}/search-index.json must be populated`);
    assert.ok(idx.every((e) => e.route.startsWith(`/v/${v.id}/`)), `/v/${v.id}/search-index.json routes must stay under /v/${v.id}/`);
    assert.ok(idx.every((e) => !e.route.startsWith('/docs/')), `/v/${v.id}/search-index.json must never contain unprefixed /docs/ routes`);
  }

  const searchSrc = readFileSync(join(DIST, 'docs', 'search.js'), 'utf8');
  const sandbox = { setTimeout, clearTimeout, Promise, AbortController, JSON, Math, Date, Object, String };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(searchSrc, sandbox);
  const { resolveSearchScope } = sandbox.__whatDocsSearch;
  assert.equal(typeof resolveSearchScope, 'function', 'docs/search.js must expose resolveSearchScope');

  const fakeDoc = (metas) => ({
    querySelector: (sel) => {
      const m = sel.match(/meta\[name="([^"]+)"\]/);
      return m && metas[m[1]] ? { getAttribute: () => metas[m[1]] } : null;
    },
  });
  const latestScope = resolveSearchScope(
    fakeDoc({ 'what-search-index': '/search-index.json', 'what-docs-version': latest.id, 'what-docs-status': 'latest' }),
    { pathname: '/docs/learn/signals' },
  );
  assert.equal(latestScope.indexUrl, '/search-index.json');
  assert.equal(latestScope.useHeadband, true);

  const archivedScope = resolveSearchScope(
    fakeDoc({ 'what-search-index': `/v/${archived014.id}/search-index.json`, 'what-docs-version': archived014.id, 'what-docs-status': 'archived' }),
    { pathname: `/v/${archived014.id}/learn/signals` },
  );
  assert.equal(archivedScope.indexUrl, `/v/${archived014.id}/search-index.json`);
  assert.equal(archivedScope.useHeadband, false);

  // 5. Versioned llms.txt & llms-full.txt feeds
  const rootLlms = readFileSync(join(DIST, 'llms.txt'), 'utf8');
  const rootLlmsFull = readFileSync(join(DIST, 'llms-full.txt'), 'utf8');
  assert.ok(rootLlms.includes(`v${latest.exact}`), 'dist/llms.txt must mention latestExact');
  assert.ok(rootLlmsFull.includes(`v${latest.exact}`), 'dist/llms-full.txt must mention latestExact');
  assert.ok(rootLlms.includes(`/v/${latest.id}/llms.txt`), 'dist/llms.txt must link to current-minor alias llms.txt');
  assert.ok(existsSync(join(DIST, 'v', latest.id, 'llms.txt')), `missing dist/v/${latest.id}/llms.txt`);
  assert.ok(existsSync(join(DIST, 'v', latest.id, 'llms-full.txt')), `missing dist/v/${latest.id}/llms-full.txt`);

  for (const v of archived) {
    assert.ok(rootLlms.includes(`/v/${v.id}/llms.txt`), `dist/llms.txt must reference /v/${v.id}/llms.txt`);
    const vLlms = readFileSync(join(DIST, 'v', v.id, 'llms.txt'), 'utf8');
    const vLlmsFull = readFileSync(join(DIST, 'v', v.id, 'llms-full.txt'), 'utf8');
    assert.ok(vLlms.includes(`Archived documentation for What Framework v${v.id}`), `dist/v/${v.id}/llms.txt missing archived notice`);
    assert.ok(vLlms.includes(`${SITE_ORIGIN}/v/${v.id}/learn/`), `dist/v/${v.id}/llms.txt must prefix doc URLs to /v/${v.id}/`);
    assert.ok(vLlmsFull.includes(`Archived documentation for What Framework v${v.id}`), `dist/v/${v.id}/llms-full.txt missing archived notice`);
  }

  return linkReport;
}

const { manifest, latest, archived } = checkManifest();
checkRedirects(manifest, latest, archived);
const links = checkBuiltSite(manifest, latest, archived);
console.log(
  `[check:docs-versions] OK: latest v${latest.id} (v${latest.exact}), ` +
  `${archived.length} archived minor line(s) (${archived.map((v) => `v${v.id}`).join(', ')}), ` +
  `${links.pages} HTML pages, ${links.checked} internal links, canonical/noindex/banner/switcher/search/llms verified.`,
);
