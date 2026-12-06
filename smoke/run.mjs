#!/usr/bin/env node
// App smoke suite: builds and drives real applications against a chosen build
// of the framework, then asserts a declared capability matrix actually held.
//
// Why this exists, precisely: 0.12.0 and 0.12.1 shipped a what-server packaging
// defect that every unit test, the type gates and the scaffold smoke all passed.
// It was only observable to something that INSTALLED the published artifact and
// used it. `--source=npm` is that something.
//
// Usage:
//   node smoke/run.mjs                          # workspace code (pre-release)
//   node smoke/run.mjs --source=npm             # published `latest`
//   node smoke/run.mjs --source=npm --version=0.12.2
//   node smoke/run.mjs --apps=storefront        # one app, while iterating
//   node smoke/run.mjs --keep                   # keep the workdir to inspect
//   WHAT_SMOKE_BROWSER=webkit node smoke/run.mjs  # webkit or firefox; chromium by default
//   WHAT_SMOKE_MODE=dev node smoke/run.mjs      # the Vite apps on their dev servers
//   node smoke/run.mjs --mode=production        # the buildless apps' servers in production
//
// Exits non-zero if any check fails, any capability is uncovered, or any
// declared capability never reported a passing check.

import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  applyPackageSource,
  assertPortFree,
  createReporter,
  killAllChildren,
  launchBrowser,
  resolvePackageSource,
  run,
  smokeBrowserName,
  smokeMode,
  verifyInstalledSource,
  watchDiagnostics,
  watchRequests,
} from './harness/index.mjs';
import { CAPABILITIES, auditResults, coverageReport, validateCoverage } from './harness/capabilities.mjs';
import { WORKDIR_PREFIX, markWorkdir } from '../scripts/lib/smoke-workdir.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const APPS_DIR = join(HERE, 'apps');
const PORT_BASE = Number(process.env.WHAT_SMOKE_APP_PORT_BASE) || 4700;
// How long one app's checks may run. A check waiting on something that never
// comes (an event a browser does not send, a promise that never settles) fails
// its app at this point, and the run goes on to the next app.
const APP_TIMEOUT_MS = Number(process.env.WHAT_SMOKE_APP_TIMEOUT_MS) || 5 * 60_000;

function flag(name, fallback = null) {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  const eq = hit.indexOf('=');
  return eq === -1 ? true : hit.slice(eq + 1);
}

const SOURCE = flag('source', 'workspace');
const KEEP = !!flag('keep', false);
const ONLY = flag('apps', null);
const BROWSER = smokeBrowserName();
const MODE = smokeMode();
const SERVER_MODE = flag('mode', 'development');
if (!['development', 'production'].includes(SERVER_MODE)) {
  console.error(`--mode must be "development" or "production" (got "${SERVER_MODE}")`);
  process.exit(2);
}
// The app servers read it through appServerEnv (smoke/harness/index.mjs).
process.env.WHAT_SMOKE_SERVER_MODE = SERVER_MODE;
const PRODUCTION = SERVER_MODE === 'production';

if (!['workspace', 'npm'].includes(SOURCE)) {
  console.error(`--source must be "workspace" or "npm" (got "${SOURCE}")`);
  process.exit(2);
}
if (PRODUCTION && MODE === 'dev') {
  console.error('--mode=production serves production servers; it cannot run with WHAT_SMOKE_MODE=dev');
  process.exit(2);
}

const VERSION = flag('version', null)
  || JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')).version;

function log(msg) { console.log(`[smoke-apps] ${msg}`); }

// --- Load app definitions --------------------------------------------------

const appNames = readdirSync(APPS_DIR).filter((d) => existsSync(join(APPS_DIR, d, 'smoke.config.mjs')));
const wanted = ONLY ? String(ONLY).split(',').map((s) => s.trim()) : appNames;

const apps = [];
for (const name of wanted) {
  if (!appNames.includes(name)) {
    console.error(`unknown app "${name}"; available: ${appNames.join(', ')}`);
    process.exit(2);
  }
  const mod = await import(join(APPS_DIR, name, 'smoke.config.mjs'));
  apps.push({ name, dir: join(APPS_DIR, name), ...mod.default });
}

// --- Coverage contract (before doing any expensive work) -------------------
// Only enforced on a full run: a filtered run legitimately covers a subset.

const isFullRun = !ONLY;
const { problems: coverageProblems, covered } = validateCoverage(apps);
if (isFullRun && coverageProblems.length) {
  console.error('\nCapability coverage contract violated:');
  for (const p of coverageProblems) console.error(`  - ${p}`);
  console.error('\nEither cover the capability in an app or remove it from smoke/harness/capabilities.mjs.');
  process.exit(1);
}

log(`source=${SOURCE}${SOURCE === 'npm' ? ` version=${VERSION}` : ''} browser=${BROWSER} mode=${MODE}${PRODUCTION ? ' server=production' : ''} apps=${apps.map((a) => a.name).join(',')}`);

// --- Run -------------------------------------------------------------------

const workRoot = mkdtempSync(join(tmpdir(), WORKDIR_PREFIX));
// smoke:clean reaps only the servers of runs this checkout started.
markWorkdir(workRoot, REPO);
const allResults = [];
const ranApps = [];
let browser = null;

try {
  const pkgSource = resolvePackageSource({
    source: SOURCE,
    version: VERSION,
    repoRoot: REPO,
    tarballDir: join(workRoot, 'tarballs'),
    log,
  });

  browser = await launchBrowser({ required: true, browserName: BROWSER });

  let port = PORT_BASE;
  for (const app of apps) {
    console.log(`\n── ${app.name} ──────────────────────────────────────────`);
    const appPort = port++;
    // Dev mode runs the apps whose checks serve them on a dev server
    // (`dev: true`); an app without a dev path of its own says why instead.
    if (MODE === 'dev' && app.dev !== true) {
      const reporter = createReporter(app.name);
      if (typeof app.dev === 'string') reporter.skip('dev mode', app.dev);
      else reporter.fail('dev mode', 'smoke.config.mjs sets no `dev`: true when its checks serve the app on a dev server in dev mode, or a string saying why the app has no dev path');
      allResults.push(...reporter.results.map((r) => ({ ...r, capability: null })));
      continue;
    }
    // Production mode runs the buildless apps (`production: true`), whose own
    // servers it can start with NODE_ENV=production.
    if (PRODUCTION && app.production !== true) {
      const reporter = createReporter(app.name);
      reporter.skip('production mode', 'not covered in production mode: only the buildless apps (`production: true`) run there');
      allResults.push(...reporter.results.map((r) => ({ ...r, capability: null })));
      continue;
    }
    ranApps.push(app);
    await assertPortFree(appPort);

    // Copy to a workdir so the checked-in app stays pristine and demoable:
    // `cd smoke/apps/<name> && npm i && npm run dev` must keep working.
    const workDir = join(workRoot, app.name);
    cpSync(app.dir, workDir, {
      recursive: true,
      filter: (src) => !src.includes('node_modules') && !src.includes(`${app.name}/dist`),
    });

    applyPackageSource(workDir, pkgSource.specs);
    run('npm', ['install', '--no-audit', '--no-fund'], { cwd: workDir });
    verifyInstalledSource(workDir, { kind: pkgSource.kind, version: VERSION });
    log(`installed ${app.name} (${pkgSource.kind})`);

    const reporter = createReporter(app.name);
    const capabilityOf = new Map();
    const check = (capability, cond, name, detail) => {
      const passed = reporter.assert(cond, `[${capability}] ${name}`, detail);
      capabilityOf.set(capability, (capabilityOf.get(capability) ?? true) && passed);
      return passed;
    };
    // For a check this browser cannot run (a Chromium-only API), with the reason.
    const skip = (capability, name, reason) => reporter.skip(`[${capability}] ${name}`, reason);

    // On a dev server every page is watched for development diagnostics.
    const watched = MODE === 'dev' ? watchDiagnostics(browser) : null;
    // In production every request is recorded, for the tier check below.
    const requests = PRODUCTION ? watchRequests(browser) : null;
    let timer;
    let timedOut = false;
    try {
      const checks = app.check({
        workDir,
        port,
        appPort,
        browser: watched ? watched.browser : requests ? requests.browser : browser,
        browserName: BROWSER,
        mode: MODE,
        check,
        skip,
        reporter,
        log: (m) => console.log(`    .. ${m}`),
        run,
      });
      // After a timeout the checks are abandoned; their later rejection is not a result.
      checks.catch(() => {});
      await Promise.race([checks, new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`no result after ${APP_TIMEOUT_MS / 1000}s: a check is waiting on something that never came (WHAT_SMOKE_APP_TIMEOUT_MS sets the limit)`));
        }, APP_TIMEOUT_MS);
      })]);
    } catch (err) {
      reporter.fail('app harness', err.message.split('\n').slice(0, 4).join(' | '));
    } finally {
      clearTimeout(timer);
    }
    if (watched) {
      // An app lists a diagnostic it expects (`devDiagnostics`: a piece of
      // its text, and why), which then prints with its reason instead.
      const expected = Object.entries(app.devDiagnostics ?? {});
      for (const [text, why] of expected) {
        if (watched.seen.some((d) => d.text.includes(text))) reporter.ok(`expected development diagnostic: ${text}`, why);
      }
      const unexpected = watched.seen.filter((d) => !expected.some(([text]) => d.text.includes(text)));
      const lines = [...new Set(unexpected.map((d) => `${d.text.split('\n').slice(0, 3).join(' / ')} (${new URL(d.url).pathname})`))];
      reporter.assert(lines.length === 0, 'no development diagnostic reached the console on the dev server',
        lines.length ? `${lines.length} distinct: ${lines.slice(0, 6).join(' | ')}` : 'none');
    }
    if (requests) {
      // The production tier is the buildless bundle, never the per-file
      // *.min.js build or the source: a page that loaded either did not get
      // the tier clientPackages({ production: true }) is meant to serve.
      const core = [...new Set(requests.urls.map((u) => new URL(u).pathname).filter((p) => p.includes('/what-core/')))];
      const minified = core.filter((p) => /\/what-core\/dist\/[^/]+\.min\.js$/.test(p));
      const source = core.filter((p) => p.includes('/what-core/src/'));
      reporter.assert(core.some((p) => p.endsWith('/what-core/dist/buildless/core.js')) && !minified.length && !source.length,
        'production: the page loaded what-core/dist/buildless/core.js and no what-core/dist/*.min.js or what-core/src/ file',
        `${core.length} what-core files${minified.length ? `, min.js: ${minified.slice(0, 3).join(' ')}` : ''}${source.length ? `, src: ${source.slice(0, 3).join(' ')}` : ''}`);
    }
    // A fresh browser for the next app: closing this one ends the abandoned
    // checks' pages, so they stop where they waited.
    if (timedOut) {
      await browser.close().catch(() => {});
      browser = await launchBrowser({ required: true, browserName: BROWSER });
    }

    for (const r of reporter.results) {
      const m = /^\[([^\]]+)\]/.exec(r.name);
      allResults.push({ ...r, capability: m ? m[1] : null });
    }
    killAllChildren();
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  killAllChildren();
  if (!KEEP) rmSync(workRoot, { recursive: true, force: true });
  else log(`workdir kept at ${workRoot}`);
}

// --- Report ----------------------------------------------------------------

const failures = allResults.filter((r) => !r.passed);
const skipped = allResults.filter((r) => r.skipped);
// In dev and production mode only the apps that ran there owe their capabilities.
const unproven = isFullRun ? auditResults(MODE === 'dev' || PRODUCTION ? ranApps : apps, allResults) : [];

console.log('\n──────────── coverage ────────────');
const report = coverageReport(covered);
for (const [area, { total, covered: c }] of Object.entries(report)) {
  const mark = c === total ? 'ok  ' : 'GAP ';
  console.log(`  ${mark} ${area.padEnd(12)} ${c}/${total}`);
}
const ran = allResults.length - skipped.length;
console.log(`\nchecks (${BROWSER}${MODE === 'dev' ? ', dev' : ''}${PRODUCTION ? ', production' : ''}): ${ran - failures.length}/${ran} passed across ${apps.length} app(s)${skipped.length ? `, ${skipped.length} skipped` : ''}`);
for (const s of skipped) console.log(`  skipped ${s.app}: ${s.name}: ${s.detail}`);

const artifact = {
  source: SOURCE,
  version: VERSION,
  browser: BROWSER,
  mode: MODE,
  server: SERVER_MODE,
  apps: apps.map((a) => a.name),
  capabilities: Object.keys(CAPABILITIES).length,
  results: allResults,
  failures: failures.length,
  skipped: skipped.length,
  unproven,
};
mkdirSync(join(REPO, 'artifacts'), { recursive: true });
// A dev-mode or production run writes its own file, so it never replaces a build run's.
writeFileSync(join(REPO, 'artifacts', MODE === 'dev' ? 'smoke-apps-dev.json' : PRODUCTION ? 'smoke-apps-production.json' : 'smoke-apps.json'), `${JSON.stringify(artifact, null, 2)}\n`);

if (failures.length) {
  console.error('\nFailed checks:');
  for (const f of failures) console.error(`  - ${f.app}: ${f.name}${f.detail ? `: ${f.detail}` : ''}`);
}
if (unproven.length) {
  console.error('\nDeclared capabilities with no passing check (the suite would be overstating coverage):');
  for (const u of unproven) console.error(`  - ${u}`);
}

if (failures.length || unproven.length) process.exit(1);
console.log('\nAll app smoke checks passed.');
