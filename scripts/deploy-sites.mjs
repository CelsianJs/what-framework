#!/usr/bin/env node
// Builds the web sites and deploys them to Vura.
//
//   node scripts/deploy-sites.mjs build [--sites a,b]    install and build
//   node scripts/deploy-sites.mjs deploy [--sites a,b]   upload what was built
//
// The two are separate so that a site's install and build scripts never see
// the deploy token. `deploy` needs VURA_TOKEN or a signed-in vura-platform.
//
// Three sites pin an exact what-framework version. The commit that bumps the
// pin lands on main before that version is on npm, so `build` leaves such a
// site out, and .github/workflows/deploy-sites.yml runs again after the
// release has published.

import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLI = 'vura-platform@0.6.5';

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

/** The vura.json for a site whose redirects the release tooling keeps in vercel.json. */
export function vuraConfig(vercel) {
  return { redirects: vercel.redirects ?? [] };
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

async function build(names) {
  // Only the docs-site build writes the search index, so nothing else gets its key.
  const { WHAT_DOCS_ADMIN_KEY: _adminKey, ...withoutAdminKey } = process.env;
  const built = [];
  for (const name of names) {
    const dir = join(REPO_ROOT, name);
    const dist = join(dir, 'dist');
    rmSync(dist, { recursive: true, force: true });
    const { files } = SITES[name];
    if (files) {
      mkdirSync(dist);
      for (const file of files) cpSync(join(dir, file), join(dist, file));
      built.push(name);
      continue;
    }
    const pins = pinnedPackages(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')));
    const missing = [];
    for (const pin of pins) if (!(await onNpm(pin))) missing.push(pin);
    if (missing.length > 0) {
      console.log(`::notice::${name} is not deployed yet: ${missing.join(', ')} is not on npm. The release deploys it after it publishes.`);
      continue;
    }
    run('npm', ['install', '--no-audit', '--no-fund'], dir, withoutAdminKey);
    run('npm', ['run', 'build'], dir, name === 'docs-site' ? process.env : withoutAdminKey);
    built.push(name);
  }
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `sites=${built.join(',')}\n`);
  console.log(`[sites] built: ${built.join(', ') || 'none'}`);
}

function deploy(names) {
  const failed = [];
  for (const name of names) {
    const dir = join(REPO_ROOT, name);
    if (!existsSync(join(dir, 'dist', 'index.html'))) throw new Error(`${name} has no dist/index.html. Build it first.`);
    if (name === 'docs-site') {
      const vercel = JSON.parse(readFileSync(join(dir, 'vercel.json'), 'utf8'));
      writeFileSync(join(dir, 'vura.json'), `${JSON.stringify(vuraConfig(vercel), null, 2)}\n`);
    }
    console.log(`[sites] ${name} -> ${SITES[name].domain}`);
    const args = ['--yes', CLI, 'deploy', '--cwd', dir, '--project', SITES[name].project, '--prod'];
    if (spawnSync('npx', args, { cwd: REPO_ROOT, stdio: 'inherit' }).status !== 0) failed.push(name);
  }
  if (failed.length > 0) throw new Error(`Not deployed: ${failed.join(', ')}`);
}

async function main([command, ...rest]) {
  if (!['build', 'deploy'].includes(command) || (rest.length > 0 && (rest[0] !== '--sites' || rest.length !== 2))) {
    throw new Error('Usage: node scripts/deploy-sites.mjs <build|deploy> [--sites a,b]');
  }
  const names = selectSites(rest[1]);
  if (command === 'build') await build(names);
  else deploy(names);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[sites] ${error.message}`);
    process.exit(1);
  });
}
