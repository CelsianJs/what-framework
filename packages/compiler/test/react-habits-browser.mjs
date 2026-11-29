// React habits that compiled code now follows, in real browsers: Chromium,
// WebKit and Firefox. The module is compiled by what-compiler, bundled with
// what-core's source, and run in each browser twice: rendered by the client,
// and hydrated over the server's render of it.
//   - A static `xlinkHref` (`<use xlinkHref="#icon" />`) draws the symbol it
//     names: the attribute is in the XLink namespace, and a point inside the
//     icon hits the <use>. A control parses what 4c10ba18 compiled the same JSX to
//     (`<use xlinkHref=#icon>`), which draws nothing in any of them.
//   - A component's early return follows its prop, a JSX helper handed props
//     follows them, and a useEffect cleanup leaves the old room.
//   - So do the shapes round 13 added: a return decided by a module's signal
//     or a context's value, a `let` the body computes from a prop, a
//     component that returns text, a helper called as a method and one handed
//     the props.
//
//   node packages/compiler/test/react-habits-browser.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import * as playwright from 'playwright';
import { compileJSX } from '../../../test-utils/compile.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

const HELPER = `
  export function mk({ value }) { return <i class="mk">{value}</i>; }
  export function tag({ value }) { return <u class="tag">{value}</u>; }
`;

const APP = `
  import { signal, useEffect, useContext, createContext, mount, hydrate } from 'what-framework';
  import { mk, tag } from './helper.jsx';
  export const value = signal('a');
  export const session = signal(null);
  export const log = [];
  const Auth = createContext({ user: null });
  const ui = { row({ value }) { return <s class="row">{value}</s>; } };
  function Gate() { if (!session()) return <p class="gate">sign in</p>; return <p class="gate">hello</p>; }
  function Button({ value }) { let cls = 'btn'; if (value) cls += ' on'; return <button class={cls}>{cls}</button>; }
  function Count({ value }) { if (!value) return 'none'; return value + '!'; }
  function Account() { const { user } = useContext(Auth); if (!user) return <p class="account">anon</p>; return <p class="account">{user}</p>; }
  function Row({ value }) { return ui.row({ value }); }
  function Spread(props) { return tag({ ...props }); }
  function Icon() {
    return <svg class="icon" width="24" height="24"><use class="static" xlinkHref="#icon" /></svg>;
  }
  function Badge({ value }) {
    if (!value) return null;
    return <b class="badge">{value}</b>;
  }
  function Helper({ value }) { return mk({ value }); }
  function Room({ roomId }) {
    useEffect(() => { log.push('join ' + roomId); return () => log.push('leave ' + roomId); });
    return <p class="room">{roomId}</p>;
  }
  export function App() {
    return <main>
      <Icon /><Badge value={value()} /><Helper value={value()} /><Room roomId={value()} />
      <Gate /><Button value={value()} /><span class="count"><Count value={value()} /></span>
      <Auth value={{ user: value() }}><Account /></Auth><Row value={value()} /><Spread value={value()} />
    </main>;
  }
  export const render = (el) => mount(<App />, el);
  export const adopt = (el) => hydrate(<App />, el, { onHydrationError: (e) => { throw e; } });
`;

const SPRITE = '<svg width="0" height="0" style="position:absolute"><symbol id="icon" viewBox="0 0 10 10"><rect width="10" height="10" fill="#c00" /></symbol></svg>';

async function clientBundle(options) {
  const dir = mkdtempSync(path.join(tmpdir(), 'what-habits-browser-'));
  try {
    const core = (file) => JSON.stringify(path.join(root, 'packages/core/src', file));
    const compile = (source, name) => compileJSX(source, { filename: `/proj/src/${name}`, ...options })
      .replace(/(['"])what-framework(\/render)?\1/g, (_, q, sub) => core(sub ? 'render.js' : 'index.js'))
      .replace(/(['"])\.\/helper\.jsx\1/g, '"./helper.mjs"');
    writeFileSync(path.join(dir, 'helper.mjs'), compile(HELPER, 'helper.jsx'));
    writeFileSync(path.join(dir, 'app.mjs'), compile(APP, 'app.jsx'));
    const out = await build({ entryPoints: [path.join(dir, 'app.mjs')], bundle: true, format: 'iife', globalName: 'App', write: false, logLevel: 'silent', define: { __WHAT_DEV__: 'false' } });
    return out.outputFiles[0].text;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function serverHtml() {
  const { renderToHydratableString } = await import('what-server');
  const { h } = await import('what-framework');
  const dir = mkdtempSync(path.join(tmpdir(), 'what-habits-server-'));
  try {
    const warn = console.warn;
    console.warn = () => {};
    let app;
    try {
      const helper = compileJSX(HELPER, { pluginOptions: { generate: 'ssr' } }).replace(/(['"])(what-framework(?:\/[\w-]+)?)\1/g, (_m, _q, spec) => JSON.stringify(import.meta.resolve(spec)));
      writeFileSync(path.join(dir, 'helper.mjs'), helper);
      app = await loadCompiled(APP.replace("'./helper.jsx'", JSON.stringify(path.join(dir, 'helper.mjs'))), { pluginOptions: { generate: 'ssr' } });
    } finally {
      console.warn = warn;
    }
    return renderToHydratableString(h(app.App, {}));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// What the page shows, read in the browser: whether the <use> is in the
// XLink namespace, and what the point at the middle of its <svg> hits, the
// <use> where it draws the symbol and the <svg> where it draws nothing; the
// same for the control.
function look() {
  const XLINK = 'http://www.w3.org/1999/xlink';
  const hit = (svg) => {
    const box = svg.getBoundingClientRect();
    const at = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return at === null ? null : at.localName;
  };
  const use = document.querySelector('#host use.static');
  const control = document.createElement('div');
  control.innerHTML = '<svg width="24" height="24"><use xlinkHref=#icon></use></svg>';
  document.body.appendChild(control);
  const out = {
    href: use.getAttributeNS(XLINK, 'href'),
    hit: hit(use.ownerSVGElement),
    controlHref: control.querySelector('use').getAttributeNS(XLINK, 'href'),
    controlHit: hit(control.querySelector('svg')),
  };
  control.remove();
  return out;
}

const client = await clientBundle({});
const hydratable = await clientBundle({ pluginOptions: { hydratable: true } });
const html = await serverHtml();
assert.match(html, /<use class="static" xlink:href="#icon">/, 'the server writes the qualified name');

let failed = 0;
for (const name of ['chromium', 'webkit', 'firefox']) {
  let browser;
  try {
    browser = await playwright[name].launch();
  } catch (error) {
    console.log(`SKIP ${name}: it does not launch here (${String(error.message).split('\n')[0]})`);
    continue;
  }
  for (const [mode, bundle, body, start] of [
    ['client render', client, '', 'render'],
    ['hydration', hydratable, html, 'adopt'],
  ]) {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(String(e)));
    try {
      await page.setContent(`<!doctype html><html><body>${SPRITE}<div id="host">${body}</div></body></html>`);
      await page.addScriptTag({ content: bundle });
      await page.evaluate((fn) => window.App[fn](document.getElementById('host')), start);
      await page.waitForTimeout(30);
      const seen = await page.evaluate(look);
      assert.equal(seen.href, '#icon', 'the static xlinkHref is in the XLink namespace');
      assert.equal(seen.hit, 'use', 'the <use> draws the symbol: the middle of the icon hits it');
      assert.equal(seen.controlHref, null, 'control: what 4c10ba18 compiled is not in the namespace');
      assert.equal(seen.controlHit, 'svg', 'control: and draws nothing there');
      const text = (sel) => page.evaluate((s) => document.querySelector(s)?.textContent ?? null, sel);
      const shapes = async () => [await text('.gate'), await text('button'), await text('.count'), await text('.account'), await text('.row'), await text('.tag')];
      assert.equal(await text('.badge'), 'a');
      assert.deepEqual(await shapes(), ['sign in', 'btn on', 'a!', 'a', 'a', 'a']);
      const button = await page.evaluateHandle(() => document.querySelector('button'));
      await page.evaluate(() => { window.App.value('b'); window.App.session({}); });
      await page.waitForTimeout(30);
      assert.equal(await text('.badge'), 'b');
      assert.equal(await text('.mk'), 'b', 'the imported helper follows the prop');
      assert.deepEqual(await shapes(), ['hello', 'btn on', 'b!', 'b', 'b', 'b'], 'the module signal, context, let, text, method and spread shapes follow');
      await page.evaluate(() => { window.App.value(''); });
      await page.waitForTimeout(30);
      assert.equal(await text('.badge'), null, 'the early return follows the prop');
      assert.deepEqual(await shapes(), ['hello', 'btn', 'none', 'anon', '', '']);
      assert.ok(await page.evaluate((b) => b === document.querySelector('button') && b.className === 'btn', button), 'the let updates the same <button>');
      assert.deepEqual(await page.evaluate(() => window.App.log), ['join a', 'leave a', 'join b', 'leave b', 'join '], 'the cleanup leaves the old room');
      assert.deepEqual(errors, []);
      console.log(`ok   ${name} ${mode}: <use xlinkHref> ${seen.href}, the icon's middle hits <${seen.hit}> (control: <${seen.controlHit}>); branch, helper, cleanup and the round-13 shapes follow`);
    } catch (error) {
      failed++;
      console.log(`FAIL ${name} ${mode}: ${error.message}`);
    } finally {
      await page.close();
    }
  }
  await browser.close();
}
if (failed > 0) process.exit(1);
