import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, it } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';
import { compileJSX } from '../../../test-utils/compile.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

const { document, cleanup } = installDOM();
after(cleanup);
const { h, mount, hydrate, flushSync } = await import('what-framework');
const { renderToHydratableString } = await import('what-server');

const guards = `
  import { signal } from 'what-framework';
  export const role = signal('guest');
  export const audit = [];
  function usePermissions() {
    return {
      status(prefix) { audit.push(prefix); return role(); },
      get name() { audit.push('get'); return role(); },
    };
  }
  function matches(role, capability) { return role === capability; }
  function allowed(capability) { return matches(role(), capability); }
  export function Helper() {
    if (allowed('admin')) return <p>admin</p>;
    return <p>guest</p>;
  }
  export function Method() {
    const permissions = usePermissions();
    switch (permissions.status('method')) {
      case 'guest': return <p>guest</p>;
      case 'admin':
      case 'owner': return <p>staff</p>;
      default: return <p>other</p>;
    }
  }
  export function Accessor() {
    const permissions = usePermissions();
    const status = () => permissions.status('accessor');
    switch (status()) {
      case 'guest': return <p>guest</p>;
      case 'admin': return <p>staff</p>;
      default: return <p>other</p>;
    }
  }
  export function Getter() {
    const permissions = usePermissions();
    switch (permissions.name) {
      case 'guest': return <p>guest</p>;
      case 'admin': return <p>staff</p>;
    }
    return <p>other</p>;
  }
`;

for (const [name, read] of [['Helper', null], ['Method', 'method'], ['Accessor', 'accessor'], ['Getter', 'get']]) {
  it(`updates a ${name} guard and reads its discriminant once per selection`, async () => {
    const app = await loadCompiled(guards);
    const host = document.createElement('div');
    const stop = mount(h(app[name]), host);
    try {
      assert.equal(host.textContent, 'guest');
      assert.deepEqual(app.audit.splice(0), read ? [read] : []);
      app.role('admin');
      flushSync();
      assert.equal(host.textContent, read ? 'staff' : 'admin');
      assert.deepEqual(app.audit.splice(0), read ? [read] : []);
      if (name === 'Method') {
        const staff = host.firstElementChild;
        app.role('owner');
        flushSync();
        assert.equal(host.firstElementChild, staff);
        assert.deepEqual(app.audit, [read]);
      }
    } finally {
      stop();
    }
  });
}

it('runs the server switch once and hydrates its selected branch by identity', async () => {
  const server = await loadCompiled(guards, { pluginOptions: { generate: 'ssr' } });
  server.role('owner');
  const host = document.createElement('div');
  host.innerHTML = renderToHydratableString(h(server.Method));
  assert.equal(host.textContent, 'staff');
  assert.deepEqual(server.audit, ['method']);
  const staff = host.firstElementChild;
  const client = await loadCompiled(guards, { pluginOptions: { hydratable: true } });
  client.role('owner');
  const errors = [];
  const stop = hydrate(h(client.Method), host, { onHydrationError: error => errors.push(error) });
  try {
    assert.equal(host.firstElementChild, staff);
    assert.deepEqual(errors, []);
    assert.deepEqual(client.audit, ['method']);
    client.role('guest');
    flushSync();
    assert.equal(host.textContent, 'guest');
    assert.deepEqual(client.audit, ['method', 'method']);
  } finally {
    stop();
  }
});

const propsSource = `
  import { signal } from 'what-framework';
  export const count = signal(0);
  export const other = signal(0);
  export const calls = [0, 0, 0];
  function useCatalog() {
    return {
      get options() { calls[0]++; return { size: count() }; },
      optionsFor(n) { calls[1]++; return { size: count() * n }; },
    };
  }
  function useOptions() {
    return () => { calls[2]++; return { size: count() * 3 }; };
  }
  function Child(props) {
    return <output>{[props.options === props.options, props.options.size, other()].join(':')}</output>;
  }
  export function App() {
    const catalog = useCatalog();
    const options = useOptions();
    return <div><Child options={catalog.options} /><Child options={catalog.optionsFor(2)} /><Child options={options()} /></div>;
  }
`;

it('shares a live hook-derived prop across reads, until its source changes', async () => {
  const app = await loadCompiled(propsSource);
  const host = document.createElement('div');
  const outputs = () => [...host.querySelectorAll('output')].map(node => node.textContent);
  const stop = mount(h(app.App), host);
  try {
    assert.deepEqual(outputs(), ['true:0:0', 'true:0:0', 'true:0:0']);
    assert.deepEqual(app.calls, [1, 1, 1]);
    app.other(1);
    flushSync();
    assert.deepEqual(outputs(), ['true:0:1', 'true:0:1', 'true:0:1']);
    assert.deepEqual(app.calls, [1, 1, 1]);
    app.count(2);
    flushSync();
    assert.deepEqual(outputs(), ['true:2:1', 'true:4:1', 'true:6:1']);
    assert.deepEqual(app.calls, [2, 2, 2]);
  } finally {
    stop();
  }
});

it('warns on a stateful snapshot field from a relative hook, leaving a live getter and constant fields alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'what-hook-diagnostic-'));
  const warnings = [];
  const warn = console.warn;
  try {
    writeFileSync(join(dir, 'state.mjs'), `
      import { signal } from 'what-framework';
      const count = signal(0);
      const snapshot = () => count();
      export function useStock() {
        const size = snapshot();
        return { size, fixed: true, get available() { return count() > 0; } };
      }
    `);
    console.warn = (...args) => warnings.push(args.join(' '));
    compileJSX(`
      import { useStock } from './state.mjs';
      export function Snapshot() { const stock = useStock(); if (stock.size) return <p>some</p>; return null; }
      export function Getter() { const stock = useStock(); if (stock.available) return <p>some</p>; return null; }
      export function Static() { const stock = useStock(); if (stock.fixed) return <p>some</p>; return null; }
    `, { filename: join(dir, 'App.jsx') });
    assert.equal(warnings.length, 1, warnings.join('\n'));
    assert.match(warnings[0], /ERR_STATE_READ_ONCE: `stock.size`, state of <Snapshot>/);
  } finally {
    console.warn = warn;
    rmSync(dir, { recursive: true, force: true });
  }
});

it('leaves a guard on a stateless hook result alone', () => {
  const warnings = [];
  const warn = console.warn;
  try {
    console.warn = (...args) => warnings.push(args.join(' '));
    compileJSX(`
      const built = true;
      const flag = () => built;
      function useBuildFlag() { return flag(); }
      export function Flag() { const enabled = useBuildFlag(); if (enabled) return <p>on</p>; return null; }
    `);
    assert.deepEqual(warnings, []);
  } finally {
    console.warn = warn;
  }
});
