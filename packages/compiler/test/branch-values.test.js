// A `const` of the body derived from a prop or from the component's state,
// that the component decides its return on (`const empty = items.length ===
// 0; if (empty) return <Empty />`), follows the value: the compiler makes it
// a lazy memo read where it is used, with each such `const` it reads, so the
// branch lowered on it (lowerLiveReturns) follows it (common.js
// memoBranchValues). The server reads it once and lowers the same branch, so
// the page hydrates. A shape the branch lowering does not take keeps its
// development warning, now naming the value.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';
import { compileJSX } from '../../../test-utils/compile.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

const { document, cleanup } = installDOM();
after(cleanup);

const { h, mount, flushSync, getDiagnostics, clearDiagnostics } = await import('what-framework');
const { hydrate } = await import('what-core/render');
const { renderToHydratableString } = await import('what-server');

const SOURCE = `
  import { signal, useState } from 'what-framework';
  export const items = signal([]);
  export const log = { body: 0 };
  export let setCount = null;

  export function List({ items }) {
    log.body++;
    const n = items.length;
    const empty = n === 0;
    if (empty) return <p class="empty">none</p>;
    return <ul class="list">{items.map((i) => <li key={i}>{i}</li>)}<b class="n">{empty ? 'e' : n}</b></ul>;
  }
  export function Count() {
    const [count, set] = useState(0);
    setCount = set;
    const big = count() > 2;
    const label = big ? 'big' : 'small';
    return label === 'big' ? <b class="count">big {count()}</b> : <i class="count">{label} {count()}</i>;
  }
  export function Page() {
    return <div><List items={items()} /><Count /></div>;
  }
`;

const quietly = (fn) => {
  const warn = console.warn;
  const seen = [];
  console.warn = (...args) => seen.push(args.join(' '));
  try {
    return { result: fn(), seen };
  } finally {
    console.warn = warn;
  }
};

describe('a derived value the return is decided on', () => {
  it('is a lazy memo read where it is used, with the values it reads, and no warning', () => {
    const { result: code, seen } = quietly(() => compileJSX(SOURCE, { filename: '/proj/src/Values.jsx' }));
    assert.deepEqual(seen.filter((w) => /READ_ONCE/.test(w)), []);
    const list = code.slice(code.indexOf('export function List'), code.indexOf('export function Count'));
    assert.match(list, /const n = _\$lazyMemo\(\(\) => /);
    assert.match(list, /const empty = _\$lazyMemo\(\(\) => n\(\) === 0\)/);
    assert.match(list, /_\$memo\(\(\) => !!empty\(\)\)/, 'the branch is lowered on it');
    assert.match(list, /empty\(\) \? 'e' : n\(\)/, 'a read in JSX is a call');
    const count = code.slice(code.indexOf('export function Count'), code.indexOf('export function Page'));
    assert.match(count, /const label = _\$lazyMemo\(\(\) => big\(\) \? 'big' : 'small'\)/);
  });

  it('on the server, stays a value and lowers the same branch', () => {
    const code = quietly(() => compileJSX(SOURCE, { pluginOptions: { generate: 'ssr' } })).result;
    assert.doesNotMatch(code, /lazyMemo/);
    assert.match(code, /const empty = n === 0;\s+return _\$ssrFragment\(\[\(\) => empty \? /);
  });

  it('follows the value in a DOM, and the code before it runs once', async () => {
    const mod = await loadCompiled(SOURCE);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const stop = mount(h(mod.Page, {}), host);
    flushSync();
    assert.equal(host.querySelector('.empty').textContent, 'none');
    mod.items(['a', 'b']); flushSync();
    assert.equal(host.querySelector('.empty'), null);
    assert.equal(host.querySelector('.list').textContent, 'ab2');
    mod.items(['a', 'b', 'c']); flushSync();
    assert.equal(host.querySelector('.n').textContent, '3');
    mod.items([]); flushSync();
    assert.equal(host.querySelector('.empty').textContent, 'none');
    assert.equal(mod.log.body, 1);

    assert.equal(host.querySelector('.count').textContent, 'small 0');
    mod.setCount(3); flushSync();
    assert.equal(host.querySelector('b.count').textContent, 'big 3');
    mod.setCount(1); flushSync();
    assert.equal(host.querySelector('i.count').textContent, 'small 1');
    stop();
    host.remove();
  });

  it('hydrates what the server rendered', async () => {
    const server = await loadCompiled(SOURCE, { pluginOptions: { generate: 'ssr' } });
    const client = await loadCompiled(SOURCE, { pluginOptions: { hydratable: true } });
    server.items(['x']);
    client.items(['x']);
    const html = renderToHydratableString(h(server.Page, {}));
    const host = document.createElement('div');
    host.innerHTML = html;
    document.body.appendChild(host);
    const li = host.querySelector('li');
    clearDiagnostics();
    hydrate(h(client.Page, {}), host);
    flushSync();
    assert.deepEqual(getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH'), []);
    assert.equal(host.querySelector('li'), li, 'the server\'s node is adopted');
    client.items([]); flushSync();
    assert.equal(host.querySelector('.empty').textContent, 'none');
    host.remove();
  });

  it('a shape the branch lowering does not take reports the value', () => {
    const source = `import { useState } from 'what-framework';
      export function A() { const [rows] = useState([]); const none = rows().length === 0; try { if (none) return <b />; } catch { } return <i />; }`;
    const { seen } = quietly(() => compileJSX(source, { filename: '/proj/src/Try.jsx' }));
    assert.equal(seen.filter((w) => w.includes('ERR_STATE_READ_ONCE') && w.includes('none()')).length, 1, seen.join('\n'));
  });

  it('leaves a value no return reads, and one made by a hook, as they were', () => {
    const source = `import { useState, useMemo } from 'what-framework';
      export function A({ items }) { const n = items.length; const total = useMemo(() => items.length); if (total() > 1) return <b>{n}</b>; return <i />; }`;
    const code = quietly(() => compileJSX(source)).result;
    assert.doesNotMatch(code, /const n = _\$lazyMemo/);
    assert.match(code, /const total = useMemo\(/);
  });
});
