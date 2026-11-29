// Every copy of what-core after the first on a page is reported in
// development (ERR_SECOND_CORE_COPY), whichever of them is a development
// build: a development copy reports itself, and a production copy, which
// cannot, is reported by a development copy loaded before it. A page of
// production copies reports nothing. Each copy is a real bundle of what-core's
// source (delegation-two-copies.test.js has the delegation itself).

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { installDOM } from '../../../test-utils/dom.js';

const { window, cleanup } = installDOM();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const dir = mkdtempSync(path.join(tmpdir(), 'what-copies-report-'));
after(() => {
  cleanup();
  rmSync(dir, { recursive: true, force: true });
});

const entry = `
  export { delegateEvents } from ${JSON.stringify(path.join(root, 'packages/core/src/render.js'))};
  export { getDiagnostics } from ${JSON.stringify(path.join(root, 'packages/core/src/index.js'))};
`;

let made = 0;
async function copy(dev) {
  const name = `copy-${++made}`;
  const file = path.join(dir, `${name}-entry.mjs`);
  writeFileSync(file, entry);
  const out = path.join(dir, `${name}.mjs`);
  await build({ entryPoints: [file], bundle: true, format: 'esm', outfile: out, platform: 'neutral',
    define: { __WHAT_DEV__: String(dev) }, logLevel: 'silent' });
  return import(pathToFileURL(out).href);
}

const DELEGATION = Symbol.for('what-core.delegation.v1');
const reports = (copy) => copy.getDiagnostics().events.filter((d) => d.code === 'ERR_SECOND_CORE_COPY').reduce((n, d) => n + d.count, 0);

// Loads the copies in order, each delegating under a root of the page's own
// as a page's code would, and returns them, the root and the warnings
// printed (a copy prints its first report; repeats fold into its count).
async function page(...builds) {
  delete globalThis[DELEGATION];
  const copies = [];
  for (const dev of builds) copies.push(await copy(dev));
  const root = document.body.appendChild(document.createElement('div'));
  const warn = console.warn;
  const printed = [];
  console.warn = (...args) => printed.push(args.join(' '));
  try {
    for (const each of copies) each.delegateEvents(['click'], root);
  } finally {
    console.warn = warn;
  }
  return { copies, root, printed: printed.filter((line) => line.includes('ERR_SECOND_CORE_COPY')).length };
}

describe('ERR_SECOND_CORE_COPY', () => {
  it('a development app reports a production library loaded after it', async () => {
    const { copies: [app], printed } = await page(true, false);
    assert.equal(reports(app), 1);
    assert.equal(printed, 1);
  });

  it('a development library reports itself after a production app', async () => {
    const { copies: [, library], printed } = await page(false, true);
    assert.equal(reports(library), 1);
    assert.equal(printed, 1);
  });

  it('two development copies: the second reports itself, once', async () => {
    const { copies: [first, second], printed } = await page(true, true);
    assert.equal(reports(first), 0);
    assert.equal(reports(second), 1);
    assert.equal(printed, 1);
  });

  it('each copy after the first is reported once', async () => {
    const { copies: [first, second], printed } = await page(true, true, false, false);
    assert.equal(reports(first), 2, 'the two production copies, by the first development one');
    assert.equal(reports(second), 1);
    assert.equal(printed, 2);
  });

  it('production copies alone report nothing, and share one listener', async () => {
    const { root, printed } = await page(false, false);
    assert.equal(printed, 0);
    const el = root.appendChild(document.createElement('button'));
    let runs = 0;
    el.$$click = () => runs++;
    el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    assert.equal(runs, 1);
  });
});
