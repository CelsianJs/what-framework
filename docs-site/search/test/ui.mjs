// Browser check of the docs search box against a fake Headband (page.route).
// Needs a built site: run `npm run build` first. Run from the framework
// checkout, which already includes Playwright.
//
//   node search/test/ui.mjs
//
// It serves dist/ and swaps /docs/search.js for one with a test search key,
// so no request reaches the real Headband.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { renderSearchScript } from '../build-step.mjs';
import { DOCS_SEARCH_INDEX } from '../config.mjs';
import { pageLabels } from '../records.mjs';

const DIST = fileURLToPath(new URL('../../dist/', import.meta.url));
if (!existsSync(join(DIST, 'search-index.json'))) throw new Error('docs search ui: build the site first (npm run build)');
const entries = JSON.parse(readFileSync(join(DIST, 'search-index.json'), 'utf8'));
const HOST = 'https://api.headband.dev';
const scriptWith = (key) => renderSearchScript({ key, host: HOST, index: DOCS_SEARCH_INDEX, pages: pageLabels(entries) });
const WITH_KEY = scriptWith('hb_src_live_uitest');
const WITHOUT_KEY = scriptWith('');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
let script = WITH_KEY;
const server = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (path === '/docs/search.js') {
    res.writeHead(200, { 'content-type': 'text/javascript' });
    res.end(script);
    return;
  }
  let file = normalize(join(DIST, path));
  if (!file.startsWith(DIST)) { res.writeHead(403); res.end(); return; }
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
  if (!existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream' });
  res.end(readFileSync(file));
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

const SIGNALS = '/docs/learn/signals';
const BATCH = '/docs/reference/batch';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hit = (page, anchor, title) => ({ page, anchor, title, _formatted: { title, body: `about \uE000${title}\uE001 here` } });

/** The fake Headband: `handler(q)` answers { delay, status, hits } or 'hang'. */
async function fakeHeadband(page, handler) {
  const seen = { search: [], warm: 0 };
  await page.route(`${HOST}/**`, async (route) => {
    const req = route.request();
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'POST, OPTIONS' };
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const url = new URL(req.url());
    if (url.pathname === '/v1/warm') { seen.warm++; return route.fulfill({ status: 200, headers: cors, json: {} }); }
    const body = req.postDataJSON();
    seen.search.push(body.q);
    const a = handler(body.q, body);
    if (a === 'hang') { await sleep(6000); return route.abort().catch(() => {}); }
    if (a.delay) await sleep(a.delay);
    return route.fulfill({ status: a.status ?? 200, headers: cors, json: { hits: a.hits ?? [] } }).catch(() => {});
  });
  return seen;
}

async function openBox(page) {
  await page.goto(`${ORIGIN}/docs/learn/`);
  await page.click('.search-placeholder');
  await page.waitForSelector('dialog.ws-panel[open] .ws-input');
}

const list = (page) => page.locator('.ws-results');
const source = (page) => list(page).getAttribute('data-source');
const hrefs = (page) => page.$$eval('.ws-results .ws-item a', (as) => as.map((a) => a.getAttribute('href')));

const browser = await chromium.launch();
let passed = 0;
async function check(name, fn) {
  const page = await browser.newPage();
  try {
    await fn(page);
    passed++;
    console.log(`ok ${name}`);
  } finally {
    await page.close();
  }
}

try {
  script = WITH_KEY;

  await check('Headband hits show, with the heading anchor, and Enter opens the first', async (page) => {
    const seen = await fakeHeadband(page, () => ({ hits: [hit(SIGNALS, 'reading-signals', 'Reading Signals'), hit(BATCH, '', 'batch()')] }));
    await openBox(page);
    assert.ok(seen.warm >= 1, 'the box warms Headband when it opens');
    await page.fill('.ws-input', 'reding signls');
    await page.waitForSelector('.ws-results[data-source="headband"]');
    assert.deepEqual(await hrefs(page), [`${SIGNALS}#reading-signals`, BATCH]);
    assert.equal(await page.locator('.ws-item').first().locator('.ws-item-section').textContent(), 'Signals');
    assert.equal(await page.locator('.ws-item mark').first().textContent(), 'Reading Signals');
    await Promise.all([page.waitForURL(/\/docs\/learn\/signals\/?#reading-signals$/), page.press('.ws-input', 'Enter')]);
  });

  await check('an answer for an earlier query never shows while the reader keeps typing', async (page) => {
    const STALE = '/docs/reference/untrack';
    await fakeHeadband(page, (q) =>
      q === 'signal'
        ? { delay: 1500, hits: [hit(SIGNALS, '', 'Signals')] }
        : { delay: 500, hits: [hit(STALE, 'stale-marker', 'Stale answer')] }
    );
    await openBox(page);
    await page.type('.ws-input', 'sig');
    await sleep(200); // the "sig" search is on its way
    await page.type('.ws-input', 'nal');
    // Watch the list until the "signal" answer is in: the "sig" answer lands in between.
    const deadline = Date.now() + 2500;
    let sawHeadband = false;
    while (Date.now() < deadline) {
      const h = await hrefs(page);
      assert.ok(!h.some((x) => x.includes('stale-marker')), `a stale hit was on screen: ${h.join(', ')}`);
      if ((await source(page)) === 'headband') { sawHeadband = true; break; }
      await sleep(40);
    }
    assert.ok(sawHeadband, 'the answer for "signal" arrived');
    assert.deepEqual(await hrefs(page), [SIGNALS]);
  });

  await check('Enter while Headband is on its way opens a result for what is typed', async (page) => {
    await fakeHeadband(page, (q) => (q === 'batch' ? { delay: 2000, hits: [hit(SIGNALS, '', 'Signals')] } : { delay: 100, hits: [hit('/docs/reference/untrack', 'stale-marker', 'Stale')] }));
    await openBox(page);
    await page.type('.ws-input', 'bat');
    await sleep(400); // the "bat" answer is in
    await page.type('.ws-input', 'ch');
    await page.waitForSelector('.ws-results[data-source="local"]');
    await Promise.all([page.waitForURL(/\/docs\/reference\/batch\/?$/), page.press('.ws-input', 'Enter')]);
  });

  await check('an answer that lands between the last keystroke and Enter is not opened', async (page) => {
    await fakeHeadband(page, (q) => (q === 'batch' ? 'hang' : { delay: 500, hits: [hit('/docs/reference/untrack', 'stale-marker', 'Stale')] }));
    await openBox(page);
    await page.type('.ws-input', 'bat');
    await sleep(150); // the "bat" search is on its way
    await page.type('.ws-input', 'ch');
    await sleep(700); // the "bat" answer has landed by now
    assert.ok(!(await hrefs(page)).some((x) => x.includes('stale-marker')));
    await Promise.all([page.waitForURL(/\/docs\/reference\/batch\/?$/), page.press('.ws-input', 'Enter')]);
  });

  await check('a reader who arrows through local results keeps them when Headband answers', async (page) => {
    await fakeHeadband(page, () => ({ delay: 600, hits: [hit(BATCH, '', 'batch()')] }));
    await openBox(page);
    await page.fill('.ws-input', 'signal');
    await page.waitForSelector('.ws-results[data-source="local"]');
    const local = await hrefs(page);
    await page.press('.ws-input', 'ArrowDown');
    await sleep(900);
    assert.equal(await source(page), 'local');
    assert.deepEqual(await hrefs(page), local);
    const second = local[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    await Promise.all([page.waitForURL(new RegExp(`${second}/?$`)), page.press('.ws-input', 'Enter')]);
  });

  await check('an error falls back to the local index', async (page) => {
    const seen = await fakeHeadband(page, () => ({ status: 500 }));
    await openBox(page);
    await page.fill('.ws-input', 'signals');
    await page.waitForFunction(() => document.querySelector('.ws-results').getAttribute('data-source') === 'local');
    await sleep(600);
    assert.equal(await source(page), 'local');
    assert.ok((await hrefs(page)).includes(SIGNALS));
    assert.equal(seen.search.length, 1, 'a 500 is not retried');
  });

  await check('zero hits keep the local answer, including its empty state', async (page) => {
    const seen = await fakeHeadband(page, () => ({ hits: [] }));
    await openBox(page);
    await page.fill('.ws-input', 'zzqxvbn');
    await sleep(600);
    assert.deepEqual(seen.search, ['zzqxvbn']);
    assert.equal(await page.locator('.ws-empty').textContent(), 'No results for \u201czzqxvbn\u201d');
  });

  await check('a hit for a page the build did not write is dropped', async (page) => {
    await fakeHeadband(page, () => ({ hits: [hit('/not-a-page', '', 'Nope')] }));
    await openBox(page);
    await page.fill('.ws-input', 'effect');
    await sleep(600);
    assert.equal(await source(page), 'local');
    assert.ok(!(await hrefs(page)).includes('/not-a-page'));
  });

  await check('a timeout is retried once, then the local answer stays', async (page) => {
    const seen = await fakeHeadband(page, () => 'hang');
    await openBox(page);
    await page.fill('.ws-input', 'computed');
    await page.waitForSelector('.ws-results[data-source="local"]');
    await sleep(7800);
    assert.equal(await source(page), 'local');
    assert.ok((await hrefs(page)).includes('/docs/reference/computed'));
    assert.equal(seen.search.length, 2);
  });

  script = WITHOUT_KEY;
  await check('a build without a search key never calls Headband', async (page) => {
    const seen = await fakeHeadband(page, () => ({ hits: [hit(SIGNALS, '', 'Signals')] }));
    await openBox(page);
    await page.fill('.ws-input', 'signals');
    await page.waitForSelector('.ws-results[data-source="local"]');
    await sleep(400);
    assert.deepEqual(seen, { search: [], warm: 0 });
  });

  console.log(`docs search ui: ${passed} checks passed`);
} finally {
  await browser.close();
  server.close();
}
