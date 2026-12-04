#!/usr/bin/env node
// An untimed companion to hydrate.mjs. Only builds What fixtures and runs
// one Chromium hydration per case. Never removes markers from browser input.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { transformAsync } from '@babel/core';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { chromium } from 'playwright';
import compiler from '../../packages/compiler/src/babel-plugin.js';
import { buildRows, FALLBACK_TEXT, SELECTED_ID } from './shared/data.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'dist', 'hydrate-check');
const draftRows = [{ id: 'a', label: 'Alice' }, { id: 'b', label: 'Bob' }];
const rowCount = 1000;
const rows = buildRows(rowCount);

function bundle(kind, side, source) {
  const client = side === 'client';
  return build({
    absWorkingDir: here,
    stdin: { contents: source, resolveDir: here, sourcefile: side + '.jsx', loader: 'jsx' },
    bundle: true, write: false, format: 'esm',
    platform: client ? 'browser' : 'node',
    conditions: client ? ['production', 'browser'] : [],
    minify: client,
    define: { __HYDRATABLE__: 'true', 'process.env.NODE_ENV': '"production"' },
    ...(kind === 'what' ? { jsx: 'automatic', jsxImportSource: 'what-framework' } : {}),
    plugins: kind === 'what' ? [] : [{
      name: 'what-jsx',
      setup(plugin) {
        plugin.onLoad({ filter: /\.jsx$/ }, async ({ path: filename }) => ({
          contents: await compile(await readFile(filename, 'utf8'), filename, client),
          loader: 'js',
        }));
      },
    }],
  });
}

async function compile(source, filename, client) {
  const options = client ? { hydratable: true } : { generate: 'ssr' };
  const { code } = await transformAsync(source, {
    filename, babelrc: false, configFile: false,
    parserOpts: { plugins: ['jsx'] },
    plugins: [[compiler, { ...options, production: true }]],
  });
  return code;
}

async function makeBundles(kind, scratch) {
  const serverSource = `
    export { renderString, stream, streamAsync } from './frameworks/${kind}/entry.jsx';
    import { Drafts } from './shared/hydrate-drafts.jsx';
    import { renderToHydratableString } from 'what-server';
    export const renderDrafts = (rows) => renderToHydratableString(<Drafts rows={rows} />);
  `;
  const clientSource = `
    import { hydrate, applyStreamedBoundaries } from 'what-framework';
    import { App, AsyncApp } from './frameworks/${kind}/app.jsx';
    import { Drafts } from './shared/hydrate-drafts.jsx';
    import { buildRows, SELECTED_ID } from './shared/data.mjs';
    const rows = buildRows(${rowCount});
    const main = document.getElementById('main');
    window.applyBoundaries = applyStreamedBoundaries;
    window.hydrateFixture = (mode) => {
      if (mode === 'drafts') return hydrate(<Drafts rows={${JSON.stringify(draftRows.toReversed())}} />, main);
      if (mode === 'suspense') return hydrate(<AsyncApp selected={SELECTED_ID} load={() => Promise.resolve(rows)} />, main);
      return hydrate(<App rows={rows} selected={SELECTED_ID} />, main);
    };
  `;
  const entry = path.join(scratch, kind + '.mjs');
  const server = kind === 'whatc' ? await compile(serverSource, 'server.jsx', false) : serverSource;
  const client = kind === 'whatc' ? await compile(clientSource, 'client.jsx', true) : clientSource;
  await writeFile(entry, (await bundle(kind, 'server', server)).outputFiles[0].text);
  return {
    server: await import(pathToFileURL(entry).href),
    client: (await bundle(kind, 'client', client)).outputFiles[0].text,
  };
}

async function collectStream(start, onChunk = () => {}) {
  const chunks = [];
  const out = new Writable({
    signal: AbortSignal.timeout(20000),
    write(chunk, _encoding, callback) {
      chunks.push(chunk);
      onChunk(chunk);
      callback();
    },
  });
  const done = finished(out);
  start(out);
  await done;
  return Buffer.concat(chunks).toString();
}

const documentHtml = (body) => `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="main">${body}</div></body></html>`;
const bytes = (html) => ({
  raw: Buffer.byteLength(html), gzip: gzipSync(html).length, brotli: brotliCompressSync(html).length,
});

const ROW_KEYS = /<!--k:[\s\S]*?-->/g;

function sizes(html) {
  // Remove whole comments, including the render salt and digests, from a
  // copy of the exact response. Do not compress the markers in isolation.
  const markers = html.match(ROW_KEYS) ?? [];
  assert.ok(markers.length, 'expected row-key markers');
  const without = html.replace(ROW_KEYS, '');
  const full = bytes(html);
  const stripped = bytes(without);
  return {
    full, markers: markers.length,
    markerDelta: Object.fromEntries(Object.keys(full).map((key) => [key, full[key] - stripped[key]])),
  };
}

async function check(browser, html, client, mode) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  try {
    await page.setContent(html);
    await page.addScriptTag({ content: client, type: 'module' });
    await page.waitForFunction(() => typeof window.hydrateFixture === 'function');
    if (mode === 'suspense') await page.evaluate(() => window.applyBoundaries());
    const selector = mode === 'drafts' ? 'li' : 'tbody tr';
    const row = page.locator(selector).first();
    const count = await page.locator(selector).count();
    assert.equal(count, mode === 'drafts' ? draftRows.length : rowCount);
    if (mode === 'drafts') {
      await page.locator('[data-row="a"] input').fill('draft for Alice');
      await page.locator('[data-row="b"] input').fill('draft for Bob');
    }
    await page.evaluate((selector) => {
      window.serverRows = [...document.querySelectorAll(selector)];
      window.serverInputs = window.serverRows.map((row) => row.querySelector('input'));
    }, selector);
    await page.evaluate((mode) => { window.hydrateFixture(mode); }, mode);
    assert.ok(await page.locator(selector).evaluateAll((nodes, mode) => {
      const expected = mode === 'drafts' ? window.serverRows.toReversed() : window.serverRows;
      return nodes.length === expected.length && nodes.every((node, i) => node === expected[i]);
    }, mode), mode + ': hydration replaced server rows');
    if (mode === 'drafts') {
      assert.deepEqual(await page.locator(selector).evaluateAll((nodes) => nodes.map((node) => node.dataset.row)), ['b', 'a']);
      assert.deepEqual(await page.locator('li input').evaluateAll((nodes) => nodes.map((node) => node.value)), ['draft for Bob', 'draft for Alice']);
      assert.ok(await page.locator('li input').evaluateAll((nodes) => nodes.every((node, i) => node === window.serverInputs[1 - i])));
      await row.locator('button').click();
      await page.waitForFunction(() => document.querySelector('li button').getAttribute('aria-pressed') === 'true');
    } else {
      assert.doesNotMatch(await row.getAttribute('class') ?? '', /\bdanger\b/);
      await row.locator('a.lbl').click();
      await page.waitForFunction(() => document.querySelector('tbody tr').classList.contains('danger'));
    }
    assert.deepEqual(errors, []);
    return count;
  } finally {
    await page.close();
  }
}

await mkdir(out, { recursive: true });
const scratch = await mkdtemp(path.join(out, 'bundles-'));
const results = [];
let browser;
try {
  browser = await chromium.launch();
  for (const kind of ['what', 'whatc']) {
    const { server, client } = await makeBundles(kind, scratch);
    const plain = server.renderString(rows, SELECTED_ID);
    const streamed = await collectStream((out) => server.stream(rows, SELECTED_ID, out));
    let release;
    let shell = '';
    const pending = new Promise((resolve) => { release = resolve; });
    const suspense = await collectStream((out) => server.streamAsync(SELECTED_ID, () => pending, out), (chunk) => {
      shell += chunk.toString();
      if (shell.includes(FALLBACK_TEXT)) release(rows);
    });
    assert.ok(suspense.includes(FALLBACK_TEXT), 'expected Suspense fallback in the streamed shell');
    assert.match(suspense, /<template\b[^>]*id="wb[^"]+"/, 'expected a late boundary');
    for (const [name, body, mode] of [
      ['string table', plain, 'table'],
      ['streamed table', streamed, 'table'],
      ['streamed Suspense', suspense, 'suspense'],
      ['reordered drafts under Suspense', server.renderDrafts(draftRows), 'drafts'],
    ]) {
      const html = documentHtml(body);
      const retainedRows = await check(browser, html, client, mode);
      results.push({ entry: kind, fixture: name, retainedRows, ...sizes(html) });
    }
  }
  console.table(results.map(({ entry, fixture, retainedRows, full, markerDelta }) => ({
    entry, fixture, retainedRows, raw: full.raw, gzip: full.gzip, brotli: full.brotli,
    markerRaw: markerDelta.raw, markerGzip: markerDelta.gzip, markerBrotli: markerDelta.brotli,
  })));
  await writeFile(path.join(out, 'results.json'), JSON.stringify({ chromium: browser.version(), results }, null, 2) + '\n');
} finally {
  await browser?.close();
  await rm(scratch, { recursive: true, force: true });
}
