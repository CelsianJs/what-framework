#!/usr/bin/env node
// Fresh install check: a new project that depends on the LOCAL packages by
// version range must install with the npm that is running this script.
//
//   1. `npm pack` every publishable workspace package into a temp dir.
//   2. Serve them from a throwaway registry on 127.0.0.1 (a free port the
//      system picks); every other package passes through to the public one.
//   3. For each consumer below: an empty project, `npm install` with no
//      lockfile, then import what it installed.
//
// Why a registry and not `file:` tarballs with `overrides`, as
// scripts/smoke-scaffold.mjs does: overrides replace the resolution this
// check is about. Here npm builds the tree the way it does after a publish,
// from packuments, with every peer dependency edge between the what-*
// packages in play (what-framework peers on what-compiler, which peers back
// on what-framework, optionally). npm 10, which Node 22 bundles, and npm 11
// resolve peer sets with different code, so CI runs this on both.
//
// Usage:  node scripts/smoke-fresh-install.mjs       (or `npm run smoke:fresh-install`)
//         --npm-major=10      fail unless the running npm has this major
//                             (CI sets it, so a runner image that moves npm
//                             cannot quietly stop testing the old one)
//         --with=name@range   add a devDependency to every consumer
//         --timeout-ms=N      how long one install may take (default 240000)
//         --keep              keep the temp dir
//
// Needs `npm run build` first (the tarballs carry dist/), and the network
// for everything that is not a what-* package. Nothing is published.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startLocalRegistry } from './lib/local-registry.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name) => args.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const KEEP = args.includes('--keep');
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm';

/** `name@range` (a scoped name keeps its leading @). */
function parseSpec(spec) {
  const at = spec.lastIndexOf('@');
  return at > 0 ? [spec.slice(0, at), spec.slice(at + 1)] : [spec, 'latest'];
}
const extra = Object.fromEntries((option('with') || '').split(',').filter(Boolean).map(parseSpec));

// An install that has not ended by then is a failure of its own: npm 10 does
// not always fail on a peer set it cannot resolve, it can loop on it.
const INSTALL_TIMEOUT_MS = Number(option('timeout-ms')) || 240_000;

function run(cmd, cmdArgs, cwd, env, timeoutMs = INSTALL_TIMEOUT_MS) {
  return new Promise((done) => {
    // Async: the registry answers from this process while npm runs. Its own
    // process group, so a timeout ends npm and everything it started.
    const posix = process.platform !== 'win32';
    const child = spawn(cmd, cmdArgs, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], shell: !posix, detached: posix });
    let out = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { if (posix) process.kill(-child.pid, 'SIGKILL'); else child.kill(); } catch { /* already gone */ }
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('error', (error) => { clearTimeout(timer); done({ code: 1, out: String(error), timedOut }); });
    child.on('exit', (code) => { clearTimeout(timer); done({ code, out, timedOut }); });
  });
}

const npmVersion = execFileSync(NPM, ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' }).trim();
const wantMajor = option('npm-major');
if (wantMajor && npmVersion.split('.')[0] !== wantMajor) {
  console.error(`[fresh-install] this check was asked to run on npm ${wantMajor}, and npm is ${npmVersion}`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'what-fresh-install-'));
const tars = join(work, 'tarballs');
mkdirSync(tars);

// Every package that is published, by its manifest.
const packed = {};
for (const dir of readdirSync(join(REPO, 'packages')).sort()) {
  const manifestPath = join(REPO, 'packages', dir, 'package.json');
  if (!existsSync(manifestPath)) continue;
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.private) continue;
  const file = execFileSync(NPM, ['pack', join(REPO, 'packages', dir), '--pack-destination', tars, '--ignore-scripts', '--silent'], { encoding: 'utf8', shell: process.platform === 'win32' }).trim().split('\n').pop();
  packed[manifest.name] = { version: manifest.version, file: join(tars, file) };
}
if (!existsSync(join(REPO, 'packages', 'what', 'dist'))) {
  console.error('[fresh-install] packages/what/dist is missing. Run `npm run build` first.');
  process.exit(1);
}
const range = (name) => `^${packed[name].version}`;
const local = (...names) => Object.fromEntries(names.map((name) => [name, range(name)]));

// Each consumer is a package.json a person could write. `imports` are loaded
// from the installed tree afterwards.
const CONSUMERS = [
  {
    // The one line of the README: npm installs the compiler and Babel as
    // peers of what-framework.
    name: 'what-framework alone',
    manifest: { dependencies: local('what-framework') },
    installed: ['what-framework', 'what-core', 'what-router', 'what-server', 'what-compiler', '@babel/core'],
    imports: ['what-framework', 'what-framework/server', 'what-framework/router', 'what-compiler/vite'],
  },
  {
    // GETTING-STARTED.md "Manual Setup (Vite + Compiler)".
    name: 'Vite app',
    manifest: { dependencies: local('what-framework'), devDependencies: { ...local('what-compiler'), '@babel/core': '^7.29.0', vite: '^7.0.0' } },
    installed: ['what-framework', 'what-compiler', 'vite'],
    imports: ['what-framework', 'what-compiler/vite'],
  },
  {
    // A test runner with a wide optional peer set next to What's own peers.
    name: 'Vite app with vitest and jsdom',
    manifest: { dependencies: local('what-framework'), devDependencies: { vitest: '^5.1.2', jsdom: '^29.1.1' } },
    installed: ['what-framework', 'what-compiler', 'vitest', 'jsdom'],
    imports: ['what-framework', 'what-framework/testing'],
  },
  {
    // Every published package together: each peer range between them has to
    // be met by the versions packed here.
    name: 'every package',
    manifest: {
      dependencies: local('what-framework', 'what-react', 'what-text', 'what-isr'),
      devDependencies: { ...local('what-compiler', 'what-devtools', 'what-devtools-mcp', 'what-framework-cli', 'eslint-plugin-what'), eslint: '^9.0.0' },
    },
    installed: ['what-framework', 'what-react', 'what-text', 'what-isr', 'what-devtools', 'what-devtools-mcp', 'what-framework-cli', 'eslint-plugin-what'],
    imports: ['what-framework', 'what-react', 'what-isr', 'eslint-plugin-what'],
  },
];

const registry = await startLocalRegistry({ tarballs: Object.values(packed).map((p) => p.file) });
const failures = [];
console.log(`[fresh-install] npm ${npmVersion}, node ${process.version}, ${Object.keys(packed).length} packed packages served from ${registry.url}`);

try {
  for (const [index, consumer] of CONSUMERS.entries()) {
    const dir = join(work, `app-${index}`);
    mkdirSync(dir);
    const manifest = { name: `fresh-install-${index}`, private: true, type: 'module', ...consumer.manifest };
    manifest.devDependencies = { ...manifest.devDependencies, ...extra };
    writeFileSync(join(dir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    const fail = (why) => { failures.push(`${consumer.name}: ${why}`); console.log(`  FAIL ${consumer.name}: ${why}`); };

    // No --legacy-peer-deps and no --force: a person's first install has neither.
    const install = await run(NPM, ['install', '--no-audit', '--no-fund'], dir, { npm_config_registry: registry.url, npm_config_update_notifier: 'false' });
    if (install.timedOut) {
      fail(`npm install did not end within ${INSTALL_TIMEOUT_MS / 1000} s`);
      continue;
    }
    if (install.code !== 0) {
      fail(`npm install exited ${install.code}\n${install.out.split('\n').filter((line) => /npm (error|ERR!)/.test(line)).slice(0, 12).join('\n')}`);
      continue;
    }
    const missing = consumer.installed.filter((name) => !existsSync(join(dir, 'node_modules', name, 'package.json')));
    if (missing.length) { fail(`not installed: ${missing.join(', ')}`); continue; }

    // The what-* packages in the tree are the ones packed here, by content:
    // the lockfile npm wrote names this registry and the packed tarball's
    // hash (npm may take the bytes from its cache instead of asking again).
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')).packages;
    const foreign = Object.keys(lock).filter((path) => {
      const name = path.slice(path.lastIndexOf('node_modules/') + 13);
      return packed[name] && !(lock[path].resolved?.startsWith(registry.url) && lock[path].integrity === registry.integrity[name]);
    });
    if (foreign.length) { fail(`not the packed tarball: ${foreign.join(', ')}`); continue; }

    const code = consumer.imports.map((spec) => `await import(${JSON.stringify(spec)});`).join(' ');
    const loaded = await run(process.execPath, ['--input-type=module', '-e', code], dir, {});
    if (loaded.code !== 0) { fail(`import failed\n${loaded.out.trim().split('\n').slice(0, 8).join('\n')}`); continue; }
    console.log(`  ok   ${consumer.name}`);
  }
} finally {
  await registry.close();
  if (KEEP) console.log(`[fresh-install] kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`[fresh-install] ${failures.length} of ${CONSUMERS.length} consumers failed on npm ${npmVersion}`);
  process.exit(1);
}
console.log(`[fresh-install] ${CONSUMERS.length} of ${CONSUMERS.length} consumers install and load on npm ${npmVersion}`);
