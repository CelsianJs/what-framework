// A component library that bundles its own what-core, used by an app with its
// own: two copies on one page, in Chromium, WebKit and Firefox (where they
// launch), development and production. The library is built first, its copy
// of what-core inlined as a library's dist would hold it, and the app's bundle
// takes that dist beside its own copy. Real clicks and typed keys: every
// delegated handler runs once, the library's inside the app's tree and the
// app's around the library's, a stop in either copy ends the walk, onChange
// fires once per edit, and development warns once (ERR_SECOND_CORE_COPY).

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, firefox, webkit } from 'playwright';
import { chromiumLaunches } from '../../../test-utils/chromium.js';
import { compileJSX } from '../../../test-utils/compile.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const core = (file) => JSON.stringify(path.join(root, 'packages/core/src', file));
const resolveWhat = (code) => code.replace(/(['"])what-framework(\/render)?\1/g, (_, q, sub) => core(sub ? 'render.js' : 'index.js'));

const library = `
  export const seen = [];
  export function LibButton(props) {
    return <button id={props.id} onClick={(e) => { seen.push('lib ' + props.id); if (props.stop) e.stopPropagation(); }}>{props.children}</button>;
  }
  export function LibField() {
    return <input id="libField" onChange={(e) => seen.push('libField ' + e.target.value)} />;
  }
`;

const app = `
  import { mount } from 'what-framework';
  import { LibButton, LibField, seen } from './library.mjs';
  export { seen };
  function App() {
    return <main onClick={() => seen.push('app main')}>
      <button id="own" onClick={() => seen.push('app own')}>own</button>
      <section onClick={() => seen.push('app section')}><LibButton id="inLib">lib</LibButton></section>
      <section onClick={() => seen.push('app stopped')}><LibButton id="stopLib" stop>stop</LibButton></section>
      <LibButton id="wrapped"><span id="appInLib" onClick={() => seen.push('app inside lib')}>inside</span></LibButton>
      <input id="appField" onChange={(e) => seen.push('appField ' + e.target.value)} />
      <LibField />
    </main>;
  }
  export function start() { mount(<App />, document.getElementById('app')); }
`;

async function launches(type) {
  if (type === chromium) return chromiumLaunches(chromium);
  try {
    await (await type.launch()).close();
    return true;
  } catch {
    return false;
  }
}

async function bundle(dev) {
  const dir = mkdtempSync(path.join(tmpdir(), 'what-two-copies-browser-'));
  try {
    const define = { __WHAT_DEV__: String(dev) };
    writeFileSync(path.join(dir, 'library-src.mjs'), resolveWhat(compileJSX(library, { production: !dev })));
    await build({ entryPoints: [path.join(dir, 'library-src.mjs')], bundle: true, format: 'esm', outfile: path.join(dir, 'library.mjs'), define, logLevel: 'silent' });
    writeFileSync(path.join(dir, 'app.mjs'), resolveWhat(compileJSX(app, { production: !dev })));
    const out = await build({ entryPoints: [path.join(dir, 'app.mjs')], bundle: true, format: 'iife', globalName: 'M', write: false, define, logLevel: 'silent' });
    return out.outputFiles[0].text;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const engines = [['Chromium', chromium], ['WebKit', webkit], ['Firefox', firefox]];
const available = new Map();
for (const [, type] of engines) available.set(type, await launches(type));
const bundles = { true: await bundle(true), false: await bundle(false) };

for (const [engine, type] of engines) {
  for (const dev of [true, false]) {
    describe(`two copies of what-core on one page (${engine}, ${dev ? 'development' : 'production'})`, { skip: !available.get(type) && `${engine} does not launch here` }, () => {
      let browser;
      let page;
      const errors = [];
      const warnings = [];
      before(async () => {
        browser = await type.launch();
        page = await (await browser.newContext()).newPage();
        page.on('pageerror', (e) => errors.push(e.message));
        page.on('console', (m) => {
          if (m.type() === 'error') errors.push(m.text());
          if (m.type() === 'warning' || m.type() === 'warn') warnings.push(m.text());
        });
        await page.setContent('<!doctype html><html><body><div id="app"></div></body></html>');
        await page.addScriptTag({ content: bundles[dev] });
        await page.evaluate(() => globalThis.M.start());
      });
      after(async () => {
        await browser?.close();
        assert.deepEqual(errors, []);
      });

      const seen = () => page.evaluate(() => new Promise((resolve) => setTimeout(() => resolve(globalThis.M.seen.splice(0)), 0)));

      it('the bundle holds two copies', () => {
        assert.equal(bundles[dev].split('what-core.props.v1').length - 1, 2);
      });

      it("each handler runs once: the app's, the library's in the app's tree, the app's inside the library's", async () => {
        await page.click('#own');
        assert.deepEqual(await seen(), ['app own', 'app main']);
        await page.click('#inLib');
        assert.deepEqual(await seen(), ['lib inLib', 'app section', 'app main']);
        await page.click('#appInLib');
        assert.deepEqual(await seen(), ['app inside lib', 'lib wrapped', 'app main']);
      });

      it("a stop in the library's handler ends the walk for the app's handlers", async () => {
        await page.click('#stopLib');
        assert.deepEqual(await seen(), ['lib stopLib']);
      });

      it('onChange fires once per typed key in either copy', async () => {
        await page.click('#appField');
        await page.keyboard.type('ab');
        await page.click('#libField');
        await page.keyboard.type('cd');
        await page.click('#own');
        assert.deepEqual(await seen(), ['app main', 'appField a', 'appField ab', 'app main', 'libField c', 'libField cd', 'app own', 'app main']);
      });

      it(dev ? 'development warns once, with the fix' : 'production says nothing', () => {
        const reports = warnings.filter((w) => w.includes('ERR_SECOND_CORE_COPY'));
        assert.equal(reports.length, dev ? 1 : 0);
        if (dev) assert.match(reports[0], /second copy of what-core/);
      });
    });
  }
}
