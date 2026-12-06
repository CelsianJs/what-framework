// A form submitted before its React island hydrates, under a strict Content
// Security Policy (`script-src 'nonce-…'`, sent as the page's response header
// by a real HTTP server), in Chromium, WebKit and Firefox (where they launch).
// The server render's `nonce` option reaches what-react's capture script, so
// the policy runs it: the submit neither navigates nor is lost, and once the
// island hydrates its action runs with what was typed, as React replays it.
// Without the nonce the policy refuses the script, and the guard alone holds:
// nothing navigates, and the submission is gone.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, firefox, webkit } from 'playwright';
import { chromiumLaunches } from '../../../test-utils/chromium.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pk = path.resolve(here, '../..');
// The server's port: WHAT_CSP_TEST_PORT, else one the system picks (a fixed
// default collided with another suite on the same machine).
let PORT = Number(process.env.WHAT_CSP_TEST_PORT || 0);
const NONCE = 'n0nce-For-This-Request';

// The page, shared by the server render and the browser bundle.
const pageSource = `
  import { h } from ${JSON.stringify(path.join(pk, 'core/src/index.js'))};
  import { createElement as e, useActionState } from ${JSON.stringify(path.join(pk, 'react-compat/src/index.js'))};
  import { ReactIsland } from ${JSON.stringify(path.join(pk, 'react-compat/src/mixed.js'))};
  export const log = [];
  function Form() {
    const [state, act] = useActionState((prev, data) => { log.push(data.get('q') + ':' + data.get('btn')); return prev + 1; }, 0);
    return e('form', { action: act }, e('input', { name: 'q', id: 'q' }), e('button', { name: 'btn', value: 'go', id: 'go' }, 'go'), e('output', null, 'sent ' + state));
  }
  export function Page() { return h('main', null, h(ReactIsland, { view: () => e(Form) })); }
`;
const clientSource = `
  import { h } from ${JSON.stringify(path.join(pk, 'core/src/index.js'))};
  import { hydrate } from ${JSON.stringify(path.join(pk, 'core/src/render.js'))};
  import { _hydrateIslands } from ${JSON.stringify(path.join(pk, 'react-compat/src/mixed.js'))};
  import { Page, log } from './page.mjs';
  _hydrateIslands();
  window.__log = log;
  window.__start = () => hydrate(h(Page), document.getElementById('app'));
`;

const dir = mkdtempSync(path.join(tmpdir(), 'what-csp-'));
writeFileSync(path.join(dir, 'page.mjs'), pageSource);
writeFileSync(path.join(dir, 'client.mjs'), clientSource);
// The `development` condition resolves what-core to its source, as the page's
// own imports do: one copy of it in the bundle.
const clientBundle = (await build({ entryPoints: [path.join(dir, 'client.mjs')], bundle: true, format: 'iife', write: false, conditions: ['development'], define: { __WHAT_DEV__: 'false' }, logLevel: 'silent' })).outputFiles[0].text;
const { Page } = await import(path.join(dir, 'page.mjs'));
const { h } = await import(path.join(pk, 'core/src/index.js'));
const server = await import(path.join(pk, 'server/src/index.js'));

const bodies = {
  nonce: (await server.renderToStringAsync(h(Page), undefined, { nonce: NONCE })).body,
  none: (await server.renderToStringAsync(h(Page))).body,
};

const document = (body) => `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="app">${body}</div><script nonce="${NONCE}" src="/client.js"></script></body></html>`;
const httpServer = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname === '/client.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    res.end(clientBundle);
    return;
  }
  if (url.pathname === '/') {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': `default-src 'self'; script-src 'nonce-${NONCE}'; base-uri 'none'; object-src 'none'`,
    });
    res.end(document(bodies[url.searchParams.get('page')]));
    return;
  }
  res.writeHead(404);
  res.end();
});
await new Promise((resolve) => httpServer.listen(PORT, '127.0.0.1', resolve));
PORT = httpServer.address().port;
after(() => {
  httpServer.close();
  rmSync(dir, { recursive: true, force: true });
});

async function launches(type) {
  if (type === chromium) return chromiumLaunches(chromium);
  try {
    await (await type.launch()).close();
    return true;
  } catch {
    return false;
  }
}

// Every launch is tried before a test is registered: a top-level await
// between tests lets the root after() hook (the server's close) run first.
const engines = [['Chromium', chromium], ['WebKit', webkit], ['Firefox', firefox]];
const available = new Map();
for (const [, type] of engines) available.set(type, await launches(type));

it('the server writes the render\'s nonce on the capture script', () => {
  assert.match(bodies.nonce, new RegExp(`<script nonce="${NONCE}">\\(function\\(\\)\\{`));
  assert.match(bodies.none, /<script>\(function\(\)\{/, 'none without one');
});

for (const [engine, type] of engines) {
  describe(`a form submitted before hydration under a strict CSP (${engine})`, { skip: !available.get(type) && `${engine} does not launch here` }, () => {
    let browser;
    before(async () => { browser = await type.launch(); });
    after(async () => { await browser?.close(); });

    async function submitBeforeHydration(which) {
      const page = await browser.newPage();
      const violations = [];
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.exposeFunction('__violation', (v) => violations.push(v));
      await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => globalThis.__violation(e.violatedDirective + ' ' + e.blockedURI)));
      await page.goto(`http://127.0.0.1:${PORT}/?page=${which}`);
      await page.waitForFunction(() => typeof window.__start === 'function');
      const url = page.url();
      await page.fill('#q', 'typed');
      await page.click('#go');
      await page.waitForTimeout(100);
      const kept = await page.evaluate(() => (document.$$whatForms ? document.$$whatForms.length : -1));
      assert.equal(page.url(), url, 'no navigation');
      await page.evaluate(() => window.__start());
      await page.waitForTimeout(100);
      const result = { kept, log: await page.evaluate(() => window.__log.slice()), output: await page.textContent('output'), violations, errors };
      await page.close();
      return result;
    }

    it('with the nonce, the capture script runs and the action replays once the island hydrates', async () => {
      const r = await submitBeforeHydration('nonce');
      assert.equal(r.kept, 3, 'the form, its action owner and its data, kept');
      assert.deepEqual(r.log, ['typed:go'], 'run once, with what was submitted');
      assert.equal(r.output, 'sent 1');
      assert.deepEqual(r.violations.filter((v) => !v.includes('javascript')), [], 'the policy refused no script');
    });

    it('without it, the policy refuses the script: nothing navigates, and the submission is lost', async () => {
      const r = await submitBeforeHydration('none');
      assert.equal(r.kept, -1, 'the capture script did not run');
      assert.ok(r.violations.some((v) => v.startsWith('script-src')), r.violations.join('; '));
      assert.deepEqual(r.log, []);
      assert.equal(r.output, 'sent 0');
    });
  });
}
