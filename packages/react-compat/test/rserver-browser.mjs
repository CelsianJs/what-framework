import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { chromium, webkit, firefox } from 'playwright';
import { test } from 'node:test';
import { reactCompat } from '../src/vite-plugin.js';

const root = fileURLToPath(new URL('./fixtures/rserver/', import.meta.url));
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const port = Number(process.env.WHAT_RSERVER_PORT) || 14680;
const gates = new Map();

function gate() {
  let release;
  const data = new Promise((resolve) => { release = resolve; });
  return { data, release };
}

test('full compatibility server rendering and hydration in three browser engines', async (t) => {
  const vite = await createServer({
    root, configFile: false, appType: 'custom', logLevel: 'error',
    plugins: [reactCompat()],
    server: { middlewareMode: true, hmr: false, fs: { allow: [repo] } },
    optimizeDeps: { noDiscovery: true },
  });
  const renderer = await vite.ssrLoadModule('/server-entry.js');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname !== '/' && url.pathname !== '/stream') {
      vite.middlewares(req, res, () => { res.statusCode = 404; res.end(); });
      return;
    }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.setHeader('content-security-policy', "script-src 'self' 'nonce-rserver'; object-src 'none'");
    if (url.pathname === '/') {
      res.end('<!DOCTYPE html><html><body><div id="app">' + renderer.page() + '</div></body></html>');
      return;
    }
    const first = gate();
    const second = gate();
    gates.set(url.searchParams.get('case'), { first, second });
    renderer.stream(first.data, second.data, res);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const origin = 'http://127.0.0.1:' + port;
  try {
    for (const engine of [chromium, webkit, firefox]) {
      await t.test(engine.name(), { timeout: 60_000 }, async () => {
        const browser = await engine.launch();
        try {
          const page = await browser.newPage();
          const errors = [];
          page.on('pageerror', (error) => errors.push(String(error)));
          const route = await page.goto(origin);
          assert.equal(route.status(), 200);
          await page.locator('input').fill('typed before hydration');
          await page.locator('input').focus();
          await page.evaluate(async () => {
            window.serverField = document.querySelector('input');
            window.serverLabel = document.querySelector('label');
            await import('/client.js').then((client) => client.start());
          });
          await page.waitForFunction(() => window.didCommit);
          assert.deepEqual(await page.evaluate(() => [
            window.serverField === document.querySelector('input'),
            window.serverLabel === document.querySelector('label'),
            document.activeElement === window.serverField,
            window.serverField.value,
            window.hydrationErrors,
          ]), [true, true, true, 'typed before hydration', []]);
          await page.locator('button').click();
          await page.waitForFunction(() => document.querySelector('button').textContent === 'Count 1');

          const name = engine.name();
          await page.goto(origin + '/stream?case=' + name, { waitUntil: 'commit' });
          await page.locator('#first-fallback').waitFor();
          await page.locator('#second-fallback').waitFor();
          await page.evaluate(async () => {
            window.serverMain = document.querySelector('main');
            await import('/client.js').then((client) => client.startStream());
          });
          const { first, second } = gates.get(name);
          second.release('Second ready');
          await page.locator('#second').waitFor();
          await page.waitForFunction(() => window.didClaim.length === 1);
          assert.equal(await page.locator('#first-fallback').count(), 1);
          first.release('First ready');
          await page.locator('#first').waitFor();
          await page.waitForFunction(() => window.didClaim.length === 2);
          assert.deepEqual(await page.evaluate(() => [
            window.didClaim[0] === document.querySelector('#second'),
            window.didClaim[1] === document.querySelector('#first'),
            window.serverMain === document.querySelector('main'),
            window.hydrationErrors,
          ]), [true, true, true, []]);
          assert.deepEqual(errors, []);
        } finally {
          await browser.close();
        }
      });
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await vite.close();
  }
});
