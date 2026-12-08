#!/usr/bin/env node
// Run every package's node:test suite.
//
// The runner DISCOVERS packages/*/test/*.test.js and examples/*/test/*.test.js
// instead of listing package test dirs by hand, so a new package's tests cannot
// be left out.
//
// Why a script instead of `node --test <glob>`: the repo supports Node >= 20
// (package.json engines), and the test runner's own glob expansion is only
// reliable on Node >= 21 — shell globbing differs across sh/zsh/Windows.
//
// Usage:
//   node scripts/run-all-tests.mjs              # run everything
//   node scripts/run-all-tests.mjs server core  # only matching package names
//   node scripts/run-all-tests.mjs --gc         # only forced-GC tests

import { readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const gcOnly = args.includes('--gc');
const filters = args.filter(arg => arg !== '--gc');

function isDir(p) {
  try { return statSync(p).isDirectory(); } catch { return false; }
}

function testFilesIn(dir) {
  if (!isDir(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.test.js') || f.endsWith('.test.mjs'))
    .filter((f) => /\.gc\.test\.[cm]?js$/.test(f) === gcOnly)
    .map((f) => join(dir, f))
    .sort();
}

const files = [];
for (const groupDir of ['packages', 'examples', 'scripts']) {
  const base = join(root, groupDir);
  if (!isDir(base)) continue;
  for (const name of readdirSync(base).sort()) {
    if (filters.length && !filters.some((f) => name.includes(f))) continue;
    files.push(...testFilesIn(join(base, name, 'test')));
  }
}

if (files.length === 0) {
  console.error('[run-all-tests] No test files found' + (filters.length ? ` for filters: ${filters.join(', ')}` : ''));
  process.exit(1);
}

// Tests that bundle the packages as a production build does resolve the
// `production` export condition, dist/*.min.js, which `npm run build` writes.
function newestMtimeMs(dir) {
  let newest = 0;
  if (!isDir(dir)) return newest;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      newest = Math.max(newest, newestMtimeMs(full));
    } else if (entry.isFile() && /\.(js|jsx|mjs)$/.test(entry.name)) {
      newest = Math.max(newest, statSync(full).mtimeMs);
    }
  }
  return newest;
}

if (!gcOnly) {
  const builtPackages = ['core', 'router', 'server', 'what', 'cache', 'devtools', 'react-compat'];
  const missing = [];
  const stale = [];
  for (const pkg of builtPackages) {
    const distDir = join(root, 'packages', pkg, 'dist');
    const srcDir = join(root, 'packages', pkg, 'src');
    if (!isDir(distDir)) {
      missing.push(pkg);
      continue;
    }
    const srcTime = newestMtimeMs(srcDir);
    const distTime = newestMtimeMs(distDir);
    if (distTime === 0) missing.push(pkg);
    else if (srcTime > distTime + 1000) stale.push(pkg);
  }
  if (missing.length) {
    console.warn(`[run-all-tests] Missing dist/ for ${missing.join(', ')}: tests that bundle production exports may fail. Run \`npm run build\` first.`);
  } else if (stale.length) {
    console.warn(`[run-all-tests] Stale dist/ detected for ${stale.join(', ')} (src/ is newer than dist/): tests that bundle production exports may fail. Run \`npm run build\` first.`);
  }
}

const suites = new Set(files.map((f) => relative(root, dirname(f))));
console.log(`[run-all-tests] ${files.length} test files across ${suites.size} suites:`);
for (const s of [...suites].sort()) console.log(`  - ${s}`);

const result = spawnSync(process.execPath, [...(gcOnly ? ['--expose-gc'] : []), '--test', ...files], {
  cwd: root,
  stdio: 'inherit',
});

process.exit(result.status ?? 1);
