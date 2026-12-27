#!/usr/bin/env node
// Builds the web sites and deploys them to Vura.
//
//   node scripts/deploy-sites.mjs build [--sites a,b]    install and build
//   node scripts/deploy-sites.mjs deploy [--sites a,b]   upload what was built
//
// The workflow runs them on separate machines, so that a site's install and
// build scripts never share one with the deploy token. `deploy` needs
// VURA_TOKEN or a signed-in vura-platform.
//
// Three sites pin an exact what-framework version. The commit that bumps the
// pin lands on main before that version is on npm, so `build` leaves such a
// site out, and .github/workflows/deploy-sites.yml runs again after the
// release. NPM_WAIT_MINUTES makes that run wait for npm to serve the version.
//
// One site that fails does not hold back the others. The command still exits 1.

import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { retryWithBackoff } from './lib/retry.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = 'vura-platform@0.6.5';

export const SITES = {
  'docs-site': { domain: 'whatfw.com', project: '84640926-e776-4c80-8f7b-460eea96643b' },
  'sites/benchmarks': {
    domain: 'benchmarks.whatfw.com',
    project: '3396da63-a809-4a59-bcb2-3fed99967934',
    files: ['index.html', 'results.json', 'favicon.svg'],
  },
  'sites/playground': { domain: 'playground.whatfw.com', project: 'e3298ad2-3bd1-4715-a7e0-bf0d54118d52' },
  'sites/react-compat': { domain: 'react.whatfw.com', project: '6351b03f-24f8-43ea-b9a3-643ed67e028d' },
};

/** The sites named in `value` (comma separated), or all of them. */
export function selectSites(value) {
  if (value === undefined) return Object.keys(SITES);
  const names = value.split(',').map((name) => name.trim()).filter(Boolean);
  const unknown = names.filter((name) => !Object.hasOwn(SITES, name));
  if (unknown.length > 0) throw new Error(`Unknown site: ${unknown.join(', ')}. Sites: ${Object.keys(SITES).join(', ')}`);
  return names;
}

/** The exact what-* versions a site installs, as `name@version`. */
export function pinnedPackages(pkg) {
  return Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
    .filter(([name, version]) => name.startsWith('what-') && /^\d/.test(version))
    .map(([name, version]) => `${name}@${version}`);
}

// Vercel sends these two with every file. Vura does not add them by itself.
const HEADERS = {
  'Strict-Transport-Security': 'max-age=63072000',
  'Access-Control-Allow-Origin': '*',
};

/** A site's vura.json. Its redirects are in vercel.json, where the release tooling keeps them. */
export function vuraConfig(vercel) {
  return { headers: [{ source: '/(.*)', headers: HEADERS }], redirects: vercel.redirects ?? [] };
}

async function onNpm(spec) {
  const at = spec.lastIndexOf('@');
  const res = await fetch(`https://registry.npmjs.org/${spec.slice(0, at)}/${spec.slice(at + 1)}`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) return false;
  if (!res.ok) throw new Error(`npm answered ${res.status} for ${spec}`);
  return true;
}

function run(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed in ${cwd}`);
}

async function missingPins(dir) {
  const pins = pinnedPackages(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')));
  const missing = [];
  for (const pin of pins) if (!(await onNpm(pin))) missing.push(pin);
  return missing;
}

/** Installs and builds one site. False when its what-* version is not on npm. */
async function buildSite(name) {
  const dir = join(REPO_ROOT, name);
  const dist = join(dir, 'dist');
  rmSync(dist, { recursive: true, force: true });
  const { files } = SITES[name];
  if (files) {
    mkdirSync(dist);
    for (const file of files) cpSync(join(dir, file), join(dist, file));
    return true;
  }
  // One try a minute. npm can serve what-framework minutes before what-core, so
  // an install can still fail after the pins are found.
  const waitMinutes = Number(process.env.NPM_WAIT_MINUTES) || 0;
  let missing = [];
  const ready = await retryWithBackoff(
    async () => {
      missing = [];
      missing = await missingPins(dir);
      if (missing.length > 0) {
        if (waitMinutes === 0) return false;
        throw new Error(`${missing.join(', ')} is not on npm`);
      }
      // npm keeps a package's version list for 5 minutes, so a retry must ask again.
      run('npm', ['install', '--prefer-online', '--no-audit', '--no-fund'], dir);
      return true;
    },
    {
      attempts: Math.max(waitMinutes, 3),
      delaysMs: [60_000],
      onRetry: ({ attempt, attempts, error }) => console.log(`[sites] ${name}: ${error.message}. Try ${attempt} of ${attempts}, next in 60 s.`),
    },
  ).catch((error) => {
    if (missing.length > 0) return false;
    throw error;
  });
  if (!ready) {
    const next = waitMinutes > 0 ? 'Start the Deploy sites workflow by hand once it is.' : 'The run after the release deploys it.';
    console.log(`::${waitMinutes > 0 ? 'warning' : 'notice'}::${name} is not deployed yet: ${missing.join(', ')} is not on npm. ${next}`);
    return false;
  }
  run('npm', ['run', 'build'], dir);
  return true;
}

function deploySite(name) {
  const dir = join(REPO_ROOT, name);
  if (!existsSync(join(dir, 'dist', 'index.html'))) throw new Error('there is no dist/index.html, build it first');
  const vercelJson = join(dir, 'vercel.json');
  const vercel = existsSync(vercelJson) ? JSON.parse(readFileSync(vercelJson, 'utf8')) : {};
  writeFileSync(join(dir, 'vura.json'), `${JSON.stringify(vuraConfig(vercel), null, 2)}\n`);
  console.log(`[sites] ${name} -> ${SITES[name].domain}`);
  run('npx', ['--yes', CLI, 'deploy', '--cwd', dir, '--project', SITES[name].project, '--prod'], REPO_ROOT);
  return true;
}

/** Runs `step` for each site and reports every failure, so one site cannot hold back the others. */
export async function eachSite(names, step) {
  const done = [];
  const failed = [];
  for (const name of names) {
    try {
      if (await step(name)) done.push(name);
    } catch (error) {
      console.error(`::error::${name}: ${error.message}`);
      failed.push(name);
    }
  }
  return { done, failed };
}

async function main([command, ...rest]) {
  if (!['build', 'deploy'].includes(command) || (rest.length > 0 && (rest[0] !== '--sites' || rest.length !== 2))) {
    throw new Error('Usage: node scripts/deploy-sites.mjs <build|deploy> [--sites a,b]');
  }
  const { done, failed } = await eachSite(selectSites(rest[1]), command === 'build' ? buildSite : deploySite);
  if (command === 'build' && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `sites=${done.join(',')}\n`);
  console.log(`[sites] ${command} finished: ${done.join(', ') || 'none'}`);
  if (failed.length > 0) throw new Error(`${command} failed: ${failed.join(', ')}`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[sites] ${error.message}`);
    process.exit(1);
  });
}
