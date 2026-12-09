// `npm run build` in the --fullstack scaffold writes Vura output: static files
// plus ONE scale-to-zero Function. This scaffolds the app (node_modules
// symlinked at the workspace packages, no npm install, no network), runs the
// build script, then runs the produced Function from a copy of dist/ with no
// node_modules anywhere above it: in Node, and in workerd as the one
// Cloudflare Worker Vura runs it as.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { validateManifest } from '@celsian/vura-contract';
import { startWorkerd } from '../../../test-utils/workerd.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const createWhat = resolve(repoRoot, 'packages/create-what/index.js');

const LINKS = {
  'packages/what': 'what-framework',
  'packages/core': 'what-core',
  'packages/router': 'what-router',
  'packages/server': 'what-server',
  'packages/compiler': 'what-compiler',
  'packages/cache': 'what-isr',
  'packages/devtools': 'what-devtools',
  'packages/devtools-mcp': 'what-devtools-mcp',
  'node_modules/esbuild': 'esbuild',
};

async function scaffold(workDir, name = 'vura-app') {
  const out = spawnSync(process.execPath, [createWhat, name, '--fullstack', '--yes'], { cwd: workDir, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  const appDir = join(workDir, name);
  await mkdir(join(appDir, 'node_modules'), { recursive: true });
  for (const [dir, pkg] of Object.entries(LINKS)) {
    await symlink(resolve(repoRoot, dir), join(appDir, 'node_modules', pkg), 'dir');
  }
  return appDir;
}

test('fullstack scaffold declares the Vura build', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'create-what-vura-files-'));
  try {
    const out = spawnSync(process.execPath, [createWhat, 'files-app', '--fullstack', '--yes'], { cwd: workDir, encoding: 'utf8' });
    assert.equal(out.status, 0, out.stderr);
    const appDir = join(workDir, 'files-app');
    const pkg = JSON.parse(await readFile(join(appDir, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts.build, 'node build.js');
    assert.equal(pkg.scripts.dev, 'node --watch server.js', 'dev is unchanged');
    assert.equal(pkg.scripts.start, 'node server.js', 'start is unchanged');
    assert.match(pkg.devDependencies.esbuild || '', /^\^0\.\d+\.\d+$/, 'esbuild is a devDependency');
    assert.equal(pkg.dependencies.esbuild, undefined, 'and never a runtime dependency');

    const read = (f) => readFile(join(appDir, f), 'utf8');
    const [server, build, fn, clientFiles, config, readme, claude] = await Promise.all(
      ['server.js', 'build.js', 'function.js', 'client-files.js', 'what.config.js', 'README.md', 'CLAUDE.md'].map(read),
    );

    // One allowlist: server.js serves it, build.js publishes it.
    assert.match(clientFiles, /export const CLIENT_FILES/);
    assert.match(server, /from '\.\/client-files\.js'/);
    assert.match(build, /from '\.\/client-files\.js'/);
    assert.doesNotMatch(server, /new Set\(\['\/src\/entry-client\.js'/, 'server.js no longer hard-codes its own list');

    // The Function reuses server.js's handler instead of re-wiring SSR + ISR,
    // with the import map and preloads build.js derived (it has no
    // node_modules to read).
    assert.match(fn, /import \{ createHandler \} from '\.\/server\.js'/);
    assert.match(fn, /import importMap from '\.\/import-map\.json'/);
    assert.match(fn, /import preloads from '\.\/module-preloads\.json'/);
    assert.match(fn, /createVuraHandler\(createHandler\(\{ importMap, preloads \}\)\)/);
    assert.match(build, /buildVuraOutput/);
    assert.match(build, /writeFileSync\(join\(projectRoot, 'import-map\.json'\)/);
    assert.match(await read('.gitignore'), /^import-map\.json$/m, 'the generated map is not committed');
    assert.match(await read('.gitignore'), /^module-preloads\.json$/m, 'nor the generated preloads');

    assert.doesNotMatch(config, /`what build` \/ `what start` read this to pick a\s+\/\/ deploy adapter/, 'the false claim is gone');
    assert.match(config, /npm run build/);
    assert.match(readme, /npm run build/);
    assert.match(readme, /Vura/);
    assert.match(claude, /client-files\.js/, 'agents are told where the client allowlist lives');

    const eslint = await read('eslint.config.js');
    assert.match(eslint, /ignores: \[[^\]]*'dist'/, 'lint ignores the build output');
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

test('fullstack scaffold `npm run build` writes Vura output that runs with no node_modules', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'create-what-vura-build-'));
  try {
    const appDir = await scaffold(workDir);
    const build = spawnSync(process.execPath, ['build.js'], { cwd: appDir, encoding: 'utf8' });
    assert.equal(build.status, 0, `build failed:\n${build.stdout}\n${build.stderr}`);
    assert.doesNotMatch(build.stdout + build.stderr, /WHAT_REVALIDATE_SECRET/, 'building does not boot the server');

    // Manifest: valid against the published contract, free tier only.
    const manifest = JSON.parse(await readFile(join(appDir, 'dist', 'manifest.json'), 'utf8'));
    const result = validateManifest(manifest);
    assert.equal(result.success, true, JSON.stringify(result.issues, null, 2));
    assert.deepEqual(manifest.requiredFeatures, ['api', 'function-compute']);
    assert.equal(manifest.api.length, 1);
    assert.equal(manifest.api[0].urlPattern, '/*');
    assert.equal(manifest.api[0].filePath, 'function.js');
    assert.ok(existsSync(join(appDir, 'dist', 'functions', '_', 'index.js')));

    // Static: exactly the client allowlist, the client packages and public/,
    // never the app's server code or the dev-only devtools.
    const s = join(appDir, 'dist', 'static');
    for (const f of [
      'favicon.svg',
      'src/entry-client.js',
      'src/styles.css',
      'src/pages/home.js',
      'src/pages/post.js',
      'src/pages/new.js',
      'node_modules/what-framework/dist/index.min.js',
      'node_modules/what-core/dist/buildless/index.js',
      'node_modules/what-core/dist/buildless/core.js',
    ]) {
      assert.ok(existsSync(join(s, f)), `dist/static/${f} is published`);
    }
    // The packages' production builds only: no development tier in the payload.
    for (const f of ['src/db.js', 'src/routes.js', 'src/actions', 'server.js', 'function.js', 'import-map.json', 'node_modules/what-devtools', 'node_modules/what-devtools-mcp', 'node_modules/what-core/src', 'node_modules/what-framework/src']) {
      assert.equal(existsSync(join(s, f)), false, `dist/static/${f} must not be published`);
    }
    // Of each package, the production build's files alone: not the
    // development build beside them, not the source maps.
    const published = (await readdir(join(s, 'node_modules'), { recursive: true })).filter((f) => /\.(js|map)$/.test(f));
    assert.ok(published.length > 0);
    assert.deepEqual(published.filter((f) => !f.endsWith('.min.js') && !/^what-core\/dist\/buildless\/[^/]+\.js$/.test(f)), [], 'only *.min.js and what-core\'s buildless tier under node_modules');
    // Every URL in the page's import map is a published file, what-framework's
    // router and server subpaths among them.
    const { imports, scopes } = JSON.parse(await readFile(join(appDir, 'import-map.json'), 'utf8'));
    for (const specifier of ['what-framework/router', 'what-framework/server', 'what-framework/render', 'what-core/internal']) {
      assert.ok(imports[specifier], `the import map names ${specifier}`);
    }
    assert.equal(imports['what-framework'], '/node_modules/what-framework/dist/index.min.js', 'each package maps to its production build');
    assert.equal(imports['what-core'], '/node_modules/what-core/dist/buildless/index.js', 'what-core to its buildless tier');
    assert.equal(scopes['/node_modules/what-core/'], undefined, 'which imports no #env');
    for (const [specifier, url] of [...Object.entries(imports), ...Object.values(scopes).flatMap((scope) => Object.entries(scope))]) {
      assert.ok(existsSync(join(s, url)), `${specifier} -> dist/static${url} is published`);
    }
    assert.equal(Object.keys(imports).some((k) => k.startsWith('what-devtools')), false, 'the production map has no devtools');
    // The preloads name published files only, the framework's production
    // build and the app's own pages among them.
    const preloads = JSON.parse(await readFile(join(appDir, 'module-preloads.json'), 'utf8'));
    assert.ok(preloads.includes('/node_modules/what-core/dist/buildless/index.js'), JSON.stringify(preloads));
    assert.ok(preloads.includes('/node_modules/what-core/dist/buildless/core.js'), JSON.stringify(preloads));
    // what-core loads as its buildless tier alone: no per-module file of its
    // production build beside it (a second copy of its state).
    assert.deepEqual(preloads.filter((url) => url.startsWith('/node_modules/what-core/') && !url.startsWith('/node_modules/what-core/dist/buildless/')), []);
    assert.ok(preloads.some((url) => url.startsWith('/src/pages/')), JSON.stringify(preloads));
    for (const url of preloads) assert.ok(existsSync(join(s, url)), `preload ${url} -> dist/static${url} is published`);

    // Run the Function the way the platform does: dist/ alone, NODE_ENV=production,
    // no WHAT_REVALIDATE_SECRET, behind the edge's forwarded headers.
    const isolated = await mkdtemp(join(tmpdir(), 'create-what-vura-run-'));
    try {
      await cp(join(appDir, 'dist'), join(isolated, 'dist'), { recursive: true });
      assert.deepEqual(readdirSync(isolated), ['dist']);
      const probe = join(isolated, 'probe.mjs');
      await writeFile(probe, `
        const { default: fn } = await import('./dist/functions/_/index.js');
        const env = Object.freeze({ ...process.env });
        const edge = { 'x-forwarded-host': 'demo.vura.app', 'x-forwarded-proto': 'https' };
        const get = (p) => fn.fetch(new Request('http://10.1.2.3:3001' + p, { headers: edge }), env);
        const home = await get('/');
        const html = await home.text();
        const post = await get('/blog/hello-world');
        const missing = await get('/blog/nope');
        const webhook = await fn.fetch(new Request('http://10.1.2.3:3001/__what_revalidate', {
          method: 'POST', headers: { ...edge, 'content-type': 'application/json' }, body: '{"paths":["/"]}',
        }), env);
        const importMap = JSON.parse(html.match(/<script type="importmap">(.*?)<\\/script>/)[1]);
        const preloads = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]);
        const mapBeforePreloads = html.indexOf('<script type="importmap">') < html.indexOf('<link rel="modulepreload"');
        console.log(JSON.stringify({
          home: home.status, cookie: home.headers.get('set-cookie'), listsPosts: html.includes('/blog/hello-world'), importMap, preloads, mapBeforePreloads,
          post: post.status, missing: missing.status, webhook: webhook.status,
        }));
      `);
      const run = spawnSync(process.execPath, [probe], {
        cwd: isolated,
        encoding: 'utf8',
        env: { PATH: process.env.PATH, NODE_ENV: 'production' },
      });
      assert.equal(run.status, 0, `Function failed:\n${run.stdout}\n${run.stderr}`);
      // The build baked its mode in: a host that leaves NODE_ENV unset runs
      // the same production Function.
      const unset = spawnSync(process.execPath, [probe], { cwd: isolated, encoding: 'utf8', env: { PATH: process.env.PATH } });
      assert.equal(unset.status, 0, `Function failed without NODE_ENV:\n${unset.stdout}\n${unset.stderr}`);
      // Each run mints its own CSRF cookie; everything else is the same.
      const answers = (out) => ({ ...JSON.parse(out.trim().split('\n').pop()), cookie: null });
      assert.deepEqual(answers(unset.stdout), answers(run.stdout));
      const got = JSON.parse(run.stdout.trim().split('\n').pop());
      assert.equal(got.home, 200);
      assert.ok(got.listsPosts, 'SSR lists the posts');
      assert.deepEqual(got.importMap, { imports, scopes }, 'the Function renders the import map the build derived');
      assert.deepEqual(got.preloads, preloads, 'and the preloads, after the map');
      assert.ok(got.mapBeforePreloads);
      assert.match(got.cookie || '', /what-csrf=[^;]+;.*Secure/);
      assert.equal(got.post, 200);
      assert.equal(got.missing, 404);
      assert.equal(got.webhook, 404, 'no secret -> no webhook');
      assert.match(run.stderr + run.stdout, /WHAT_REVALIDATE_SECRET/, 'the Function warns about the missing secret');

      // As Vura runs it: one Worker on Workers for Platforms (nodejs_compat,
      // env as bindings). The same answers, plus the webhook with a secret.
      const secret = 'scaffold-revalidate-secret';
      const worker = await startWorkerd(join(isolated, 'dist', 'functions', '_'), {
        plain: { env: {} },
        withSecret: { env: { WHAT_REVALIDATE_SECRET: secret, PUBLIC_ORIGIN: 'https://demo.vura.app' } },
      });
      try {
        const edge = { 'x-forwarded-host': 'demo.vura.app', 'x-forwarded-proto': 'https' };
        const at = (service, path, init = {}) => fetch(worker.url(service) + path, { ...init, headers: { ...edge, ...init.headers } });
        const home = await at('plain', '/');
        const html = await home.text();
        assert.equal(home.status, 200, `${html}\n${worker.logs()}`);
        assert.ok(html.includes('/blog/hello-world'), 'the Worker lists the posts');
        assert.deepEqual(JSON.parse(html.match(/<script type="importmap">(.*?)<\/script>/)[1]), { imports, scopes });
        assert.match(home.headers.get('set-cookie') || '', /what-csrf=[^;]+;.*Secure/);
        assert.equal((await at('plain', '/blog/hello-world')).status, 200);
        assert.equal((await at('plain', '/blog/nope')).status, 404);
        const revalidate = (service, headers = {}) => at(service, '/__what_revalidate', {
          method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"paths":["/"]}',
        });
        assert.equal((await revalidate('plain', { 'x-what-revalidate-secret': secret })).status, 404, 'no secret -> no webhook');
        assert.equal((await at('withSecret', '/')).headers.get('x-what-cache'), 'MISS');
        assert.equal((await at('withSecret', '/')).headers.get('x-what-cache'), 'HIT');
        assert.equal((await revalidate('withSecret')).status, 401, 'the secret is required');
        const purged = await revalidate('withSecret', { 'x-what-revalidate-secret': secret });
        assert.equal(purged.status, 200);
        assert.deepEqual((await purged.json()).paths, ['/']);
        assert.equal((await at('withSecret', '/')).headers.get('x-what-cache'), 'MISS', 'the purge reached the cache');
        assert.match(worker.logs(), /WHAT_REVALIDATE_SECRET is not set/, 'the Worker without one warns');
        assert.doesNotMatch(worker.logs(), /uncaught exception|Uncaught/i, worker.logs());
      } finally {
        await worker.stop();
      }
    } finally {
      await rm(isolated, { recursive: true, force: true });
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});
