// A component that returns what a JSX helper makes of its props
// (`function Helper({ value }) { return mk({ value }); }`) follows them, with
// `mk` imported from another module or declared in the same one: the props
// the component hands the helper in an object literal are getters, as compiled
// JSX hands a component its live props, so `mk`'s JSX reads each where it
// shows it and updates in place (common.js liveHelperArgs). Calls of anything
// else (`fetch(url, { body })`, `JSON.stringify(…)`, a function that renders no
// JSX) are compiled as written. A prop handed to the helper another way
// (`mk(value)`) is read once and reported in development, across modules too.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installDOM } from '../../../test-utils/dom.js';
import { compileJSX } from '../../../test-utils/compile.js';

const { document, cleanup } = installDOM();
after(cleanup);

const { h, mount, flushSync, getDiagnostics, clearDiagnostics } = await import('what-framework');
const { hydrate } = await import('what-core/render');
const { renderToHydratableString, renderToString } = await import('what-server');

const dir = mkdtempSync(path.join(tmpdir(), 'what-helper-props-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let build = 0;

// Each module compiled with `options`, written beside the others, and the
// one named `entry` imported: relative imports of `.jsx` modules read the
// compiled ones.
async function loadModules(modules, entry, options = {}) {
  const at = path.join(dir, String(build++));
  mkdirSync(at);
  const seen = [];
  const warn = console.warn;
  console.warn = (...args) => seen.push(args.join(' '));
  try {
    for (const [name, source] of Object.entries(modules)) {
      const code = compileJSX(source, { filename: `/proj/src/${name}`, ...options })
        .replace(/(['"])(what-framework(?:\/[\w-]+)?)\1/g, (_m, _q, spec) => JSON.stringify(import.meta.resolve(spec)))
        .replace(/(['"])\.\/([\w-]+)\.jsx\1/g, (_m, _q, file) => JSON.stringify(`./${file}.mjs`));
      writeFileSync(path.join(at, name.replace(/\.jsx$/, '.mjs')), code);
    }
  } finally {
    console.warn = warn;
  }
  return { mod: await import(pathToFileURL(path.join(at, entry.replace(/\.jsx$/, '.mjs'))).href), warnings: seen.filter((w) => w.includes('ERR_PROP_READ_ONCE')) };
}

const MK = `
  import { createContext, useContext } from 'what-framework';
  export const log = { built: 0 };
  export function mk({ value, label }) {
    log.built++;
    return <i class="mk" title={label}>{value}</i>;
  }
  function Badge(props) { return <b class="badge">{props.text}</b>; }
  export const card = (opts) => <section><Badge {...opts} /></section>;
`;

const APP = `
  import { signal, useState } from 'what-framework';
  import { mk, card } from './mk.jsx';
  import * as ui from './mk.jsx';
  export const value = signal('a');
  export let setN = null;
  export function Helper({ value }) { return mk({ value, label: 'v:' + value }); }
  export function Spread(props) { return card({ text: props.value }); }
  export const Namespaced = (props) => ui.mk({ value: props.value });
  export function Counted() { const [n, set] = useState(1); setN = set; return mk({ value: n() }); }
  export function Positional({ value }) { return mk(value); }
  export function Page() {
    return <div>
      <Helper value={value()} />
      <Spread value={value()} />
      <Namespaced value={value()} />
      <Counted />
    </div>;
  }
`;

describe('the compiled call', () => {
  it('hands the helper getters for the props, marked as props, with no warning', () => {
    const warn = console.warn;
    const seen = [];
    console.warn = (...args) => seen.push(args.join(' '));
    let code;
    try {
      code = compileJSX(APP, { filename: '/proj/src/app.jsx' });
    } finally {
      console.warn = warn;
    }
    assert.match(code, /export function Helper\(_props\) \{\s+return mk\(_\$marked\(\{\s+get value\(\) \{\s+return _props\.value;\s+\},\s+get label\(\) \{\s+return 'v:' \+ _props\.value;/);
    assert.match(code, /=> ui\.mk\(_\$marked\(\{\s+get value\(\)/, 'a member of a namespace import');
    assert.match(code, /return mk\(_\$marked\(\{\s+get value\(\) \{\s+return n\(\);/, 'state the component reads');
    assert.deepEqual(seen.filter((w) => w.includes('handed to')).length, 1, 'only the prop handed as a value is reported');
  });

  it('leaves every other call as written', () => {
    const code = compileJSX(`
      import { signal, untrack } from 'what-framework';
      const format = ({ n }) => n.toFixed(2);
      export function Send({ url, body }) { fetch(url, { body }); return JSON.stringify({ body }); }
      export function Price({ n }) { return format({ n }); }
      export function Raw({ n }) { return untrack(() => ({ n })); }
      export function Global({ n }) { return structuredClone({ n }); }
      export function Method(props) { return props.render({ n: props.n }); }
    `);
    assert.doesNotMatch(code, /_\$marked|get n\(\)|get body\(\)/);
  });

  it('the server target hands the values as written', () => {
    assert.doesNotMatch(compileJSX(APP, { pluginOptions: { generate: 'ssr' } }), /get value\(\)|_\$marked/);
  });
});

describe('in a DOM, with the helper in another module', () => {
  it('follows the props, updating the helper\'s elements in place', async () => {
    const { mod } = await loadModules({ 'mk.jsx': MK, 'app.jsx': APP }, 'app.jsx');
    const { log } = await import(pathToFileURL(path.join(dir, String(build - 1), 'mk.mjs')).href);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const stop = mount(h(mod.Page, {}), host);
    flushSync();
    const [helper, namespaced, counted] = host.querySelectorAll('.mk');
    assert.equal(helper.textContent, 'a');
    assert.equal(helper.title, 'v:a');
    assert.equal(host.querySelector('.badge').textContent, 'a');
    const built = log.built;
    mod.value('b'); flushSync();
    assert.equal(helper.textContent, 'b');
    assert.equal(helper.title, 'v:b');
    assert.equal(namespaced.textContent, 'b');
    assert.equal(host.querySelector('.badge').textContent, 'b', 'a helper that spreads the object into a component keeps it live');
    assert.equal(host.querySelectorAll('.mk')[0], helper, 'the same element');
    assert.equal(log.built, built, 'the helper is not called again');
    assert.equal(counted.textContent, '1');
    mod.setN(5); flushSync();
    assert.equal(counted.textContent, '5');
    stop();
    host.remove();
  });

  it('a development build hands the page the report of a prop handed to an imported helper as a value', async () => {
    clearDiagnostics();
    await loadModules({ 'mk.jsx': MK, 'app.jsx': APP }, 'app.jsx', { pluginOptions: { devMetadata: true, projectRoot: '/proj' } });
    const found = getDiagnostics().events.filter((e) => e.code === 'ERR_PROP_READ_ONCE');
    assert.equal(found.length, 1);
    assert.match(found[0].loc, /^src\/app\.jsx:11:\d+$/);
    assert.match(found[0].message, /`value`.*<Positional>/);
  });
});

describe('server render and hydration', () => {
  it('the server renders the helper\'s output for the props', async () => {
    const { mod } = await loadModules({ 'mk.jsx': MK, 'app.jsx': APP }, 'app.jsx', { pluginOptions: { generate: 'ssr' } });
    assert.match(renderToString(h(mod.Page, {})), /<i class="mk" title="v:a">a<\/i><section><b class="badge">a<\/b><\/section><i class="mk">a<\/i><i class="mk">1<\/i>/);
  });

  it('hydration adopts the helper\'s elements with no mismatch, and they follow the props after it', async () => {
    const server = (await loadModules({ 'mk.jsx': MK, 'app.jsx': APP }, 'app.jsx', { pluginOptions: { generate: 'ssr' } })).mod;
    const client = (await loadModules({ 'mk.jsx': MK, 'app.jsx': APP }, 'app.jsx', { pluginOptions: { hydratable: true } })).mod;
    const host = document.createElement('div');
    host.innerHTML = renderToHydratableString(h(server.Page, {}));
    document.body.appendChild(host);
    const before = [...host.querySelectorAll('*')];
    clearDiagnostics();
    const errors = [];
    const stop = hydrate(h(client.Page, {}), host, { onHydrationError: (e) => errors.push(e) });
    flushSync();
    assert.deepEqual(errors, []);
    assert.deepEqual(getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH'), []);
    assert.deepEqual([...host.querySelectorAll('*')], before, 'every server node adopted');
    client.value('z'); flushSync();
    assert.equal(host.querySelector('.mk').textContent, 'z');
    assert.equal(host.querySelector('.mk'), before.find((n) => n.classList?.contains('mk')));
    assert.equal(host.querySelector('.badge').textContent, 'z');
    stop();
    host.remove();
  });
});
