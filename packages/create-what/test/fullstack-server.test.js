// Boots the --fullstack scaffold's server.js (with node_modules symlinked at
// the workspace packages — no npm install, no network) and asserts the audit
// fixes over real HTTP:
//   - static serving is deny-by-default: server-only modules (src/db.js,
//     src/actions/**, src/routes.js) are 404 while the client allowlist
//     (entry-client, styles, pages, framework modules) is 200
//   - /new SSRs the no-JS progressive-enhancement fields (_action,
//     what-csrf-token, _redirect) and a plain form-encoded POST creates a post
//   - with JavaScript, a /new post the server refuses is shown in the form
//   - unknown routes return a real 404 status and are never ISR-cached
//   - the ISR cache still works for legit routes (second hit is a HIT)

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { chromium } from 'playwright';
import { chromiumLaunches } from '../../../test-utils/chromium.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const createWhat = resolve(repoRoot, 'packages/create-what/index.js');

// Workspace dir -> package name, for everything server.js (or the import map)
// resolves at runtime. Symlinks instead of npm install keep the test hermetic;
// transitive deps (what-router, what-server, ...) resolve through the repo
// root's workspace links because Node resolves from the symlink target's
// real path.
const LINKS = {
  'packages/what': 'what-framework',
  'packages/core': 'what-core',
  'packages/router': 'what-router',
  'packages/server': 'what-server',
  'packages/compiler': 'what-compiler',
  'packages/cache': 'what-isr',
};

const PORT = 4650 + (process.pid % 40); // 4650-4689, collision-resistant
const BASE = `http://localhost:${PORT}`;

async function scaffoldAndBoot(workDir, { name = 'fs-app', port = PORT, env = {} } = {}) {
  const out = spawnSync(process.execPath, [createWhat, name, '--fullstack', '--yes'], {
    cwd: workDir, encoding: 'utf8',
  });
  assert.equal(out.status, 0, out.stderr);
  const appDir = join(workDir, name);

  await mkdir(join(appDir, 'node_modules'), { recursive: true });
  for (const [dir, name] of Object.entries(LINKS)) {
    await symlink(resolve(repoRoot, dir), join(appDir, 'node_modules', name), 'dir');
  }

  const child = spawn(process.execPath, ['server.js'], {
    cwd: appDir,
    env: {
      ...process.env,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, '--preserve-symlinks'].filter(Boolean).join(' '),
      PORT: String(port),
      NODE_ENV: '',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.logs = '';
  child.stdout.on('data', (d) => { child.logs += d; });
  child.stderr.on('data', (d) => { child.logs += d; });

  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      assert.fail(`server.js exited (${child.exitCode}) before listening:\n${child.logs}`);
    }
    try {
      const res = await fetch(`http://localhost:${port}/`);
      if (res.ok) return { appDir, child, base: `http://localhost:${port}` };
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`server.js did not answer on :${port} within 60s:\n${child.logs}`);
}

function readCsrfCookie(res) {
  const setCookie = res.headers.get('set-cookie') || '';
  const match = setCookie.match(/what-csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

test('fullstack scaffold server: /src/ allowlist, no-JS form, real 404s, ISR', async (t) => {
  const workDir = await mkdtemp(join(tmpdir(), 'create-what-boot-'));
  const { child, appDir } = await scaffoldAndBoot(workDir);

  try {
    await t.test('SSR document renders with hydration payload + import map', async () => {
      const res = await fetch(BASE + '/');
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.match(html, /id="__what_data"/, 'embeds the hydration payload');
      assert.match(html, /src="\/src\/entry-client\.js"/, 'references the client entry');
      assert.match(html, /type="importmap"/, 'injects the import map');
    });

    await t.test('the first line names the mode, and a target that is not a path is refused without ending the server', async () => {
      assert.match(child.logs, /http:\/\/127\.0\.0\.1:\d+ \(development; NODE_ENV=production serves the production build\)/);
      const net = await import('node:net');
      const send = (target) => new Promise((resolve) => {
        const socket = net.connect(PORT, '127.0.0.1');
        let data = '';
        socket.on('connect', () => socket.write(`GET ${target} HTTP/1.1\r\nhost: localhost\r\nconnection: close\r\n\r\n`));
        socket.on('data', (chunk) => { data += chunk; });
        socket.on('close', () => resolve(Number((/^HTTP\/1\.1 (\d+)/.exec(data) || [])[1] || 0)));
        socket.on('error', () => resolve(0));
      });
      for (const target of ['//', '//[::1', '*', 'http://[']) {
        assert.ok([400, 404].includes(await send(target)), target);
      }
      assert.equal(child.exitCode, null, child.logs);
      assert.equal((await fetch(BASE + '/')).status, 200);
    });

    await t.test('server-only modules are NOT served over HTTP', async () => {
      for (const path of ['/src/db.js', '/src/actions/posts.js', '/src/routes.js']) {
        const res = await fetch(BASE + path);
        assert.equal(res.status, 404, `${path} must be blocked (got ${res.status})`);
      }
      // Unlisted src files are blocked too (deny-by-default, not a blocklist).
      assert.equal((await fetch(BASE + '/src/secrets.js')).status, 404);
    });

    await t.test('allowlisted client files ARE served', async () => {
      // what_scaffold writes a store under src/stores/, which pages import.
      await mkdir(join(appDir, 'src', 'stores'), { recursive: true });
      await writeFile(join(appDir, 'src', 'stores', 'demo.js'), 'export const demo = 1;\n');
      for (const path of [
        '/src/stores/demo.js',
        '/src/entry-client.js',
        '/src/styles.css',
        '/src/pages/home.js',
        '/src/pages/post.js',
        '/src/pages/new.js',
        '/node_modules/what-framework/src/index.js',
        '/node_modules/what-core/src/index.js',
      ]) {
        const res = await fetch(BASE + path);
        assert.equal(res.status, 200, `${path} must be served (got ${res.status})`);
      }
      // The client never imports server-only modules: entry-client + pages
      // must not statically import ./routes.js or ../db.js.
      const entry = await (await fetch(BASE + '/src/entry-client.js')).text();
      assert.doesNotMatch(entry, /^import .*routes\.js/m);
      for (const page of ['home', 'post', 'new']) {
        const src = await (await fetch(BASE + `/src/pages/${page}.js`)).text();
        assert.doesNotMatch(src, /^import .*db\.js/m, `pages/${page}.js must not statically import db.js`);
      }
    });

    await t.test('malformed request paths return 400 and do not kill the server', async () => {
      const bad = await fetch(BASE + '/%E0%A4%A');
      assert.equal(bad.status, 400);

      const after = await fetch(BASE + '/');
      assert.equal(after.status, 200, `server must survive malformed path:\n${child.logs}`);
      assert.equal(child.exitCode, null, `server exited after malformed path:\n${child.logs}`);
    });

    await t.test('/new SSRs the no-JS progressive-enhancement fields', async () => {
      const res = await fetch(BASE + '/new');
      const html = await res.text();
      assert.equal(res.status, 200);
      assert.match(html, /<input type="hidden" name="_action" value="createPost"/);
      assert.match(html, /<input type="hidden" name="what-csrf-token" value="[^"]+"/, 'CSRF token field is non-empty');
      assert.match(html, /<input type="hidden" name="_redirect" value="\/"/);
      // Double-submit contract: the SSR'd token matches the cookie token.
      const cookieToken = readCsrfCookie(res);
      const fieldToken = html.match(/name="what-csrf-token" value="([^"]+)"/)[1];
      assert.ok(cookieToken, 'response sets the what-csrf cookie');
      assert.equal(fieldToken, cookieToken, 'form token matches the cookie (double-submit)');
    });

    await t.test('a plain form-encoded POST (no JS) creates a post end-to-end', async () => {
      const formRes = await fetch(BASE + '/new');
      const token = readCsrfCookie(formRes);
      const body = new URLSearchParams({
        _action: 'createPost',
        'what-csrf-token': token,
        _redirect: '/',
        title: 'No JS Boot Post',
        body: 'Created by a form-encoded POST in fullstack-server.test.js.',
      });
      const post = await fetch(BASE + '/__what_action', {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          cookie: `what-csrf=${encodeURIComponent(token)}`,
        },
        body: body.toString(),
      });
      assert.equal(post.status, 303, `expected 303 redirect, got ${post.status}: ${await post.text()}`);
      assert.equal(post.headers.get('location'), '/');

      const page = await fetch(BASE + '/blog/no-js-boot-post');
      assert.equal(page.status, 200, 'created post is served');
      assert.match(await page.text(), /No JS Boot Post/);

      const home = await (await fetch(BASE + '/')).text();
      assert.match(home, /No JS Boot Post/, 'action revalidated the cached home listing');
    });

    await t.test('with JavaScript, a /new post the server refuses is shown in the form', { skip: !(await chromiumLaunches(chromium)) && 'Chromium does not launch' }, async () => {
      const browser = await chromium.launch();
      try {
        const page = await browser.newPage();
        const errors = [];
        page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push(m.text()); });
        await page.goto(BASE + '/new', { waitUntil: 'networkidle' });
        await page.fill('input[name=title]', 'Over the limit');
        await page.evaluate(() => { document.querySelector('textarea[name=body]').value = 'x'.repeat(2 * 1024 * 1024); });
        const refused = page.waitForResponse((r) => r.url().endsWith('/__what_action'));
        await page.click('button[type=submit]');
        const { limit, code } = await (await refused).json();
        assert.equal(code, 'ERR_PAYLOAD_TOO_LARGE');
        const alert = page.locator('form [role=alert]');
        await alert.waitFor();
        assert.equal(await alert.textContent(), `Too large: the limit is ${limit} bytes.`);
        assert.equal(new URL(page.url()).pathname, '/new', 'the visitor stays on the form');

        // Any other refusal says the server's message, in the same place.
        await page.route('**/__what_action', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ message: 'The database is down.' }) }));
        await page.evaluate(() => { document.querySelector('textarea[name=body]').value = 'short'; });
        await page.click('button[type=submit]');
        await page.waitForFunction(() => document.querySelector('form [role=alert]').textContent.startsWith('Could not'));
        assert.equal(await alert.textContent(), 'Could not publish: The database is down.');
        assert.equal(await page.locator('form [role=alert]').count(), 1, 'one message, replaced');
        assert.deepEqual(errors, []);
      } finally {
        await browser.close();
      }
    });

    await t.test('unknown routes return 404 and are never ISR-cached', async () => {
      const first = await fetch(BASE + '/blog/definitely-not-a-post');
      assert.equal(first.status, 404);
      const second = await fetch(BASE + '/blog/definitely-not-a-post');
      assert.equal(second.status, 404, 'still 404 on the second request');
      assert.notEqual(second.headers.get('x-what-cache'), 'HIT', '404s must not be served from the ISR cache');
      assert.equal((await fetch(BASE + '/no-such-route')).status, 404, 'unmatched paths are 404 too');
    });

    await t.test('ISR still caches legit routes (second request is a HIT)', async () => {
      await fetch(BASE + '/blog/hello-world');
      const second = await fetch(BASE + '/blog/hello-world');
      assert.equal(second.status, 200);
      assert.equal(second.headers.get('x-what-cache'), 'HIT');
    });
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => { child.on('exit', r); setTimeout(r, 2000); });
    await rm(workDir, { recursive: true, force: true });
  }
});

test('fullstack scaffold production server starts from a path containing spaces', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'create what space root '));
  const port = PORT + 1;
  const { child, base } = await scaffoldAndBoot(workDir, {
    name: 'fs space app',
    port,
    env: { NODE_ENV: 'production', WHAT_REVALIDATE_SECRET: 'test-secret-for-spaces-startup' },
  });

  try {
    const res = await fetch(base + '/');
    assert.equal(res.status, 200, `server in a path with spaces must answer:\n${child.logs}`);
    const html = await res.text();
    assert.match(html, /fs space app/);
    assert.equal(res.headers.get('content-encoding'), null, 'the HTML document is never compressed');
    // The entry's static imports are preloaded, after the import map (a
    // preload before it would make the browser ignore the map), and each
    // one is served compressed with a validator.
    const preloads = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]);
    assert.ok(preloads.includes('/node_modules/what-core/dist/buildless/index.js'), JSON.stringify(preloads));
    assert.ok(preloads.includes('/src/pages/home.js'), JSON.stringify(preloads));
    assert.ok(html.indexOf('<script type="importmap">') < html.indexOf('<link rel="modulepreload"'));
    for (const url of preloads) {
      const mod = await fetch(base + url, { headers: { 'accept-encoding': 'br' } });
      assert.equal(mod.status, 200, url);
      await mod.arrayBuffer();
      assert.equal(mod.headers.get('cache-control'), 'no-cache', url);
      const again = await fetch(base + url, { headers: { 'accept-encoding': 'br', 'if-none-match': mod.headers.get('etag') } });
      assert.equal(again.status, 304, url);
    }
    const big = await fetch(base + '/node_modules/what-core/dist/buildless/core.js', { headers: { 'accept-encoding': 'gzip, br' } });
    assert.equal(big.headers.get('content-encoding'), 'br');
    assert.equal(big.headers.get('vary'), 'Accept-Encoding');
    assert.equal(child.exitCode, null, `server exited in path with spaces:\n${child.logs}`);
    assert.match(child.logs, /http:\/\/(\[::\]|0\.0\.0\.0):\d+ \(production\)/, 'the first line names the bound address and the mode');
    // Of each package, the build the map names only: what-core's buildless
    // tier, the others' production files. No development build, no map, and
    // no per-module file of what-core (a second copy of it beside the tier).
    for (const path of ['/node_modules/what-core/dist/buildless/index.js', '/node_modules/what-framework/dist/index.min.js']) {
      assert.equal((await fetch(base + path)).status, 200, path);
    }
    for (const path of ['/node_modules/what-core/dist/reactive.js', '/node_modules/what-core/dist/index.min.js', '/node_modules/what-core/dist/testing.min.js', '/node_modules/what-framework/dist/index.min.js.map', '/node_modules/what-core/dist/entries/dom.js', '/node_modules/what-core/dist/buildless/core.js.map']) {
      assert.equal((await fetch(base + path)).status, 404, path);
    }
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => { child.on('exit', r); setTimeout(r, 2000); });
    await rm(workDir, { recursive: true, force: true });
  }
});

// A Vura Function boots server.js's createHandler() under NODE_ENV=production
// with no WHAT_REVALIDATE_SECRET unless the user sets one. Exiting at import
// would crash every cold start, so production without the secret runs and
// simply does not mount the webhook; with the secret it is mounted as before.
test('fullstack scaffold production server: the revalidate webhook is mounted only with a secret', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'create-what-prod-secret-'));
  const revalidate = (base, secret) => fetch(base + '/__what_revalidate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(secret ? { 'x-what-revalidate-secret': secret } : {}) },
    body: JSON.stringify({ paths: ['/'] }),
  });

  const without = await scaffoldAndBoot(workDir, {
    name: 'no-secret-app',
    port: PORT + 2,
    env: { NODE_ENV: 'production', WHAT_REVALIDATE_SECRET: '' },
  });
  try {
    assert.equal((await fetch(without.base + '/')).status, 200, `production without the secret must serve pages:\n${without.child.logs}`);
    assert.equal((await revalidate(without.base)).status, 404, 'no secret -> the webhook is not mounted');
    assert.equal((await revalidate(without.base, 'guess')).status, 404, 'and cannot be unlocked by guessing');
    assert.match(without.child.logs, /WHAT_REVALIDATE_SECRET/, 'logs a warning naming the variable');
    assert.equal(without.child.logs.match(/WHAT_REVALIDATE_SECRET/g).length, 1, 'warns once');
    assert.equal(without.child.exitCode, null);
  } finally {
    without.child.kill('SIGTERM');
    await new Promise((r) => { without.child.on('exit', r); setTimeout(r, 2000); });
  }

  const withSecret = await scaffoldAndBoot(workDir, {
    name: 'secret-app',
    port: PORT + 3,
    env: { NODE_ENV: 'production', WHAT_REVALIDATE_SECRET: 'prod-secret-for-webhook-test' },
  });
  try {
    assert.equal((await revalidate(withSecret.base, 'wrong')).status, 401, 'mounted: a wrong secret is refused');
    const ok = await revalidate(withSecret.base, 'prod-secret-for-webhook-test');
    assert.equal(ok.status, 200);
    assert.deepEqual((await ok.json()).paths, ['/']);
    assert.doesNotMatch(withSecret.child.logs, /WHAT_REVALIDATE_SECRET/, 'no warning when the secret is set');
  } finally {
    withSecret.child.kill('SIGTERM');
    await new Promise((r) => { withSecret.child.on('exit', r); setTimeout(r, 2000); });
    await rm(workDir, { recursive: true, force: true });
  }
});

// The browser loads the modules the client entry imports, and the server
// preloads each one. Of what-server, a page that declares or submits a server
// action needs only the action registry and <Form> (what-framework/actions):
// importing what-framework/server from a browser module would also load the
// renderer, streams and deploy adapters, 12 more modules the page never runs.
test('fullstack scaffold production server: the page loads no server-only module of what-server', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'create-what-client-graph-'));
  const { child, base } = await scaffoldAndBoot(workDir, {
    name: 'client-graph-app',
    port: PORT + 4,
    env: { NODE_ENV: 'production', WHAT_REVALIDATE_SECRET: 'test-secret-for-client-graph' },
  });
  try {
    for (const path of ['/', '/edit/hello-world']) {
      const res = await fetch(base + path);
      assert.equal(res.status, 200, `${path}:\n${child.logs}`);
      const html = await res.text();
      const preloads = [...html.matchAll(/<link rel="modulepreload" href="([^"]+)">/g)].map((m) => m[1]);
      assert.ok(preloads.includes('/src/pages/edit.js') && preloads.includes('/src/components/post-actions.js'), JSON.stringify(preloads));
      assert.equal(preloads.includes('/node_modules/what-framework/dist/server.min.js'), false, `${path} preloads what-framework/server`);
      const server = preloads.filter((url) => url.startsWith('/node_modules/what-server/')).sort();
      assert.deepEqual(server, [
        '/node_modules/what-server/dist/actions.min.js',
        '/node_modules/what-server/dist/fields.min.js',
        '/node_modules/what-server/dist/form.min.js',
        '/node_modules/what-server/dist/revalidation-registry.min.js',
      ], `${path} preloads what-server modules beyond the action registry and <Form>`);
      assert.ok(preloads.includes('/node_modules/what-framework/dist/actions.min.js'), JSON.stringify(preloads));
      // what-core as its buildless tier: the entries the page imports and
      // their shared core.js, no file of its per-module production build.
      const core = preloads.filter((url) => url.startsWith('/node_modules/what-core/'));
      assert.ok(core.includes('/node_modules/what-core/dist/buildless/core.js'), JSON.stringify(core));
      assert.deepEqual(core.filter((url) => !url.startsWith('/node_modules/what-core/dist/buildless/')), [], `${path} preloads what-core outside its buildless tier`);
    }
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => { child.on('exit', r); setTimeout(r, 2000); });
    await rm(workDir, { recursive: true, force: true });
  }
});

// A port a client can open on \`host\`: true when something listens there.
function reachable(host, port) {
  return new Promise((done) => {
    const socket = connect(port, host);
    socket.once('connect', () => { socket.destroy(); done(true); });
    socket.once('error', () => done(false));
  });
}

async function stopChild(child) {
  child.kill('SIGTERM');
  await new Promise((r) => { if (child.exitCode !== null) r(); child.on('exit', r); setTimeout(r, 2000); });
}

// Development listens on loopback only, so the dev build, the devtools bridge
// and the per-run revalidate secret are not on the network; production listens
// on every interface, so a container's published port reaches it. HOST picks
// another address. The first line prints the address the server bound.
test('fullstack scaffold server: loopback in development, every interface in production, HOST, bound address printed', async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'create-what-host-'));
  const lan = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal);
  try {
    const dev = await scaffoldAndBoot(workDir, { name: 'host-dev', port: PORT + 5, env: { HOST: '' } });
    try {
      assert.match(dev.child.logs, new RegExp(`http://127\\.0\\.0\\.1:${PORT + 5} \\(development`), dev.child.logs);
      assert.equal(await reachable('127.0.0.1', PORT + 5), true);
      if (lan) assert.equal(await reachable(lan.address, PORT + 5), false, `development must not listen on ${lan.address}`);
      // The dev server makes up a revalidate secret and never prints it.
      assert.match(dev.child.logs, /WHAT_REVALIDATE_SECRET is not set/);
      assert.doesNotMatch(dev.child.logs, /[0-9a-f]{32}/, 'no generated secret in the log');
    } finally {
      await stopChild(dev.child);
    }

    const prod = await scaffoldAndBoot(workDir, { name: 'host-prod', port: PORT + 6, env: { NODE_ENV: 'production', HOST: '', WHAT_REVALIDATE_SECRET: 's' } });
    try {
      assert.match(prod.child.logs, new RegExp(`http://(\\[::\\]|0\\.0\\.0\\.0):${PORT + 6} \\(production\\)`), prod.child.logs);
      if (lan) assert.equal(await reachable(lan.address, PORT + 6), true, `production listens on ${lan.address}`);
    } finally {
      await stopChild(prod.child);
    }

    const chosen = await scaffoldAndBoot(workDir, { name: 'host-env', port: PORT + 7, env: { NODE_ENV: 'production', HOST: '127.0.0.1', WHAT_REVALIDATE_SECRET: 's' } });
    try {
      assert.match(chosen.child.logs, new RegExp(`http://127\\.0\\.0\\.1:${PORT + 7} \\(production\\)`), chosen.child.logs);
      if (lan) assert.equal(await reachable(lan.address, PORT + 7), false, 'HOST=127.0.0.1 keeps it off the network');
    } finally {
      await stopChild(chosen.child);
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
});

// A request that never finishes (a client that sent half its body) must not
// keep the process alive after SIGTERM: past SHUTDOWN_TIMEOUT_MS the server
// closes it and exits, inside a container runtime's kill grace period.
test('fullstack scaffold server: SIGTERM closes a request still open at SHUTDOWN_TIMEOUT_MS and exits', { timeout: 60_000 }, async () => {
  const workDir = await mkdtemp(join(tmpdir(), 'create-what-shutdown-'));
  const port = PORT + 8;
  const { child } = await scaffoldAndBoot(workDir, {
    name: 'shutdown-app', port,
    env: { NODE_ENV: 'production', WHAT_REVALIDATE_SECRET: 's', SHUTDOWN_TIMEOUT_MS: '300' },
  });
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  try {
    await new Promise((r) => socket.once('connect', r));
    socket.write('POST /__what_action HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: text/plain\r\nContent-Length: 100\r\n\r\nabc');
    await new Promise((r) => setTimeout(r, 200));
    const started = Date.now();
    child.kill('SIGTERM');
    const exit = await Promise.race([
      new Promise((r) => { if (child.exitCode !== null) r(child.exitCode); child.once('exit', (code) => r(code)); }),
      new Promise((r) => setTimeout(() => r('running'), 4000)),
    ]);
    assert.notEqual(exit, 'running', `server.js still running 4 s after SIGTERM with a 300 ms deadline:\n${child.logs}`);
    assert.equal(exit, 0, child.logs);
    assert.ok(Date.now() - started >= 250, 'the open request got its deadline first');
  } finally {
    socket.destroy();
    child.kill('SIGKILL');
    await rm(workDir, { recursive: true, force: true });
  }
});
