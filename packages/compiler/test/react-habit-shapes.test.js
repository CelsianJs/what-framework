// Eight more React-habit shapes that kept a prop's first value with no
// warning. Each follows the prop now, or is reported in development:
// - a `let` the body assigns from a prop (`let cls = 'btn'; if (primary) cls
//   += ' primary'`) is a memo of the statements that compute it
//   (common.js memoLiveLets), or, where they cannot move, reported;
// - a component that returns text (`if (!n) return 'none'; return n + '!'`,
//   `({ v }) => (v ? 'yes' : 'no')`) shows it in a fragment's hole
//   (rendersText);
// - a pattern destructured from a prop in the body that a return is decided
//   on (`const { length } = v`) is read off a memo of the prop
//   (memoBranchValues);
// - a JSX helper called as a method (`ui.row({ value })`) and one handed the
//   props (`mk({ ...props })`) get the props live (liveHelperArgs);
// - a return left out of a labeled block with `break` cannot be lowered, and
//   is reported.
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

function quietly(fn) {
  const warn = console.warn;
  const seen = [];
  console.warn = (...args) => seen.push(args.join(' '));
  try {
    return { result: fn(), seen };
  } finally {
    console.warn = warn;
  }
}

const readOnce = (seen) => seen.filter((w) => /READ_ONCE/.test(w));

async function loadQuietly(source, options) {
  const warn = console.warn;
  const seen = [];
  console.warn = (...args) => seen.push(args.join(' '));
  try {
    return { mod: await loadCompiled(source, options), seen };
  } finally {
    console.warn = warn;
  }
}

// [shape, the component C, the first and the second value of its prop `v`,
// what React shows for each].
const SHAPES = [
  ['a let assigned from a prop (+=)', "function C({ v }) { let cls = 'btn'; if (v) cls += ' primary'; return <button class={cls}>{cls}</button>; }", '', 'x', 'btn', 'btn primary'],
  ['a let assigned from a prop (=)', "function C({ v }) { let label = 'none'; if (v) label = v; return <b>{label}</b>; }", '', 'x', 'none', 'x'],
  ['a component that returns text', "function C({ v }) { if (!v) return 'none'; return v + '!'; }", '', 'x', 'none', 'x!'],
  ['a component that returns a text ternary', "const C = ({ v }) => (v ? 'yes' : 'no');", '', 'x', 'no', 'yes'],
  ['a pattern destructured from a prop in the body', "function C({ v }) { const { length } = v; if (length > 1) return <b>long</b>; return <i>short</i>; }", 'a', 'ab', 'short', 'long'],
  ['a helper called as a method', "const ui = { row({ value }) { return <i>{value}</i>; } }; function C({ v }) { return ui.row({ value: v }); }", 'a', 'b', 'a', 'b'],
  ['a helper handed the props', "const mk = ({ v }) => <i>{v}</i>; function C(props) { return mk({ ...props }); }", 'a', 'b', 'a', 'b'],
  ['a helper handed a rest of the props and its own property', "const mk = ({ v, tag }) => <i title={tag}>{v}</i>; function C({ extra, ...rest }) { return mk({ ...rest, tag: rest.v + '!' }); }", 'a', 'b', 'a', 'b'],
];

const program = (component, first) => `import { signal } from 'what-framework';\nexport const p = signal(${JSON.stringify(first)});\n${component}\nexport const Host = () => <div><C v={p()} /></div>;`;

describe('the shapes follow the prop, with no warning', () => {
  for (const [shape, component, a, b, wantA, wantB] of SHAPES) {
    it(shape, async () => {
      const filename = `/proj/src/${shape.replace(/\W+/g, '-')}.jsx`;
      const { seen } = quietly(() => compileJSX(program(component, a), { filename }));
      assert.deepEqual(readOnce(seen), []);
      const mod = await loadCompiled(program(component, a), { filename });
      const host = document.createElement('div');
      const stop = mount(h(mod.Host, {}), host);
      flushSync();
      assert.equal(host.textContent, wantA);
      mod.p(b); flushSync();
      assert.equal(host.textContent, wantB);
      mod.p(a); flushSync();
      assert.equal(host.textContent, wantA);
      stop();
    });
  }
});

describe('a let the body computes', () => {
  const LET = `
    import { signal, useState } from 'what-framework';
    export const primary = signal(false);
    export const log = [];
    export let setSize = null;
    export function Button({ primary, disabled }) {
      let cls = 'btn';
      if (primary) cls += ' primary';
      const [size, set] = useState('md');
      setSize = set;
      if (disabled) cls += ' off';
      cls += ' ' + size();
      return <button class={cls} onClick={() => log.push(cls)}>{cls}</button>;
    }
    export const Page = () => <div><Button primary={primary()} /></div>;
  `;

  it('is a memo of the statements that compute it, read where it is used', () => {
    const code = quietly(() => compileJSX(LET)).result;
    assert.match(code, /const \[size, set\] = useState\('md'\);\s+setSize = set;\s+const cls = _\$lazyMemo\(\(\) => \{\s+let cls = 'btn';\s+if \(_props\.primary\) cls \+= ' primary';\s+if \(_props\.disabled\) cls \+= ' off';\s+cls \+= ' ' \+ size\(\);\s+return cls;\s+\}\);/);
    assert.match(code, /log\.push\(cls\(\)\)/, 'a handler reads its current value');
  });

  it('follows the props and the state it reads, in place, and a handler sees its value', async () => {
    const mod = await loadCompiled(LET);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const stop = mount(h(mod.Page, {}), host);
    flushSync();
    const button = host.querySelector('button');
    assert.equal(button.className, 'btn md');
    mod.primary(true); flushSync();
    assert.equal(host.querySelector('button'), button, 'the same element');
    assert.equal(button.className, 'btn primary md');
    mod.setSize('lg'); flushSync();
    assert.equal(button.textContent, 'btn primary lg');
    button.click();
    assert.deepEqual(mod.log, ['btn primary lg']);
    stop();
    host.remove();
  });

  it('the server renders its value, and hydration adopts it and follows the prop after it', async () => {
    const server = await loadCompiled(LET, { pluginOptions: { generate: 'ssr' } });
    const client = await loadCompiled(LET, { pluginOptions: { hydratable: true } });
    const host = document.createElement('div');
    host.innerHTML = renderToHydratableString(h(server.Page, {}));
    assert.match(host.innerHTML, /<button[^>]* class="btn md">btn md<\/button>/);
    document.body.appendChild(host);
    const button = host.querySelector('button');
    clearDiagnostics();
    const errors = [];
    const stop = hydrate(h(client.Page, {}), host, { onHydrationError: (e) => errors.push(e) });
    flushSync();
    assert.deepEqual(errors, []);
    assert.deepEqual(getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH'), []);
    client.primary(true); flushSync();
    assert.equal(host.querySelector('button'), button);
    assert.equal(button.className, 'btn primary md');
    assert.equal(button.textContent, 'btn primary md');
    stop();
    host.remove();
  });

  it('a useEffect cleanup sees the value of the run that made it', async () => {
    const mod = await loadCompiled(`
      import { signal, useEffect } from 'what-framework';
      export const room = signal('a');
      export const log = [];
      function Chat({ room }) {
        let id = 'room';
        if (room) id += ':' + room;
        useEffect(() => { log.push('join ' + id); return () => log.push('leave ' + id); });
        return <p>{id}</p>;
      }
      export const Page = () => <div><Chat room={room()} /></div>;
    `);
    const host = document.createElement('div');
    const stop = mount(h(mod.Page, {}), host);
    flushSync();
    mod.room('b'); flushSync();
    assert.equal(host.textContent, 'room:b');
    assert.deepEqual(mod.log, ['join room:a', 'leave room:a', 'join room:b']);
    stop();
  });

  it('a return decided on it follows it', async () => {
    const mod = await loadCompiled(`
      import { signal } from 'what-framework';
      export const items = signal([]);
      function List({ items }) { let empty = true; if (items.length > 0) empty = false; if (empty) return <p class="none">none</p>; return <ul>{items.length}</ul>; }
      export const Page = () => <div><List items={items()} /></div>;
    `);
    const host = document.createElement('div');
    const stop = mount(h(mod.Page, {}), host);
    flushSync();
    assert.equal(host.textContent, 'none');
    mod.items([1, 2]); flushSync();
    assert.equal(host.querySelector('ul').textContent, '2');
    stop();
  });

  for (const [shape, body] of [
    ['one that builds JSX', "let content = <i>none</i>; if (v) content = <b>{v}</b>; return <div>{content}</div>;"],
    ['one also assigned in a handler', "let label = 'none'; if (v) label = v; return <b onClick={() => { label = 'clicked'; }}>{label}</b>;"],
    ['one read before it is computed', "let label = 'none'; const first = label; if (v) label = v; return <b title={first}>{label}</b>;"],
    ['one whose statement writes another name', "let label = 'none'; let count = 0; if (v) { label = v; count++; } return <b>{label}{count}</b>;"],
  ]) {
    it(`is reported, not moved: ${shape}`, () => {
      const { result: code, seen } = quietly(() => compileJSX(`function C({ v }) { ${body} }\nexport const Host = () => <C v="x" />;`, { filename: `/proj/src/let-${shape.replace(/\W+/g, '-')}.jsx` }));
      assert.doesNotMatch(code, /_\$lazyMemo/);
      const found = readOnce(seen);
      assert.ok(found.length >= 1 && found.every((w) => w.includes('ERR_PROP_READ_ONCE')), seen.join('\n'));
      assert.ok(found.some((w) => /is assigned from it in the component body and shown in JSX/.test(w)), found.join('\n'));
    });
  }

  it('leaves a let that no prop or state decides as it is', () => {
    const code = quietly(() => compileJSX(`
      export function A({ v }) { let el; const set = (node) => { el = node; }; return <i ref={set}>{v}</i>; }
      export function B({ v }) { let n = 0; n += 1; return <i title={String(n)}>{v}</i>; }
    `)).result;
    assert.doesNotMatch(code, /_\$lazyMemo/);
  });
});

describe('a component that returns text', () => {
  it('is lowered only where the module renders it as a component', () => {
    const code = quietly(() => compileJSX(`
      export function Count({ n }) { if (!n) return 'none'; return n + ' items'; }
      export function Plain({ n }) { return n + ' items'; }
      export function Format({ value }) { return value.toFixed(2); }
      export const Page = (props) => <p><Count n={props.n} /><Plain n={props.n} /> {Format({ value: props.n })}</p>;
    `)).result;
    assert.match(code, /export function Count\(_props\) \{\s+return \(\) => !_props\.n \? 'none' : _props\.n \+ ' items';/);
    assert.match(code, /export function Plain\((_props\d*)\) \{\s+return \(\) => \1\.n \+ ' items';/);
    assert.match(code, /export function Format\(\{\s+value\s+\}\) \{\s+return value\.toFixed\(2\);/, 'a function the module calls stays a function');
  });

  it('shows the same text on the server and hydrates', async () => {
    const SOURCE = `
      import { signal } from 'what-framework';
      export const n = signal(0);
      function Count({ n }) { if (!n) return 'none'; return n + ' items'; }
      export const Page = () => <p class="count"><Count n={n()} /></p>;
    `;
    const server = await loadCompiled(SOURCE, { pluginOptions: { generate: 'ssr' } });
    const client = await loadCompiled(SOURCE, { pluginOptions: { hydratable: true } });
    const host = document.createElement('div');
    host.innerHTML = renderToHydratableString(h(server.Page, {}));
    assert.equal(host.textContent, 'none');
    clearDiagnostics();
    const stop = hydrate(h(client.Page, {}), host);
    flushSync();
    assert.deepEqual(getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH'), []);
    client.n(3); flushSync();
    assert.equal(host.textContent, '3 items');
    stop();
  });
});

describe('a return the compiler cannot lower is reported', () => {
  for (const [shape, component] of [
    ['a labeled block left with break', 'export function C({ v }) { out: { if (!v) break out; return <b>{v}</b>; } return <i>none</i>; }'],
    ['a switch whose default comes first', "export function C({ v }) { switch (v) { default: return <i>none</i>; case 'a': return <b>a</b>; } }"],
  ]) {
    it(shape, () => {
      const { result: code, seen } = quietly(() => compileJSX(component, { filename: `/proj/src/${shape.replace(/\W+/g, '-')}.jsx` }));
      assert.doesNotMatch(code, /_\$memo/);
      const found = readOnce(seen);
      assert.equal(found.length, 1, seen.join('\n'));
      assert.match(found[0], /ERR_PROP_READ_ONCE: `v`.*it decides what the component returns/);
    });
  }

  it('a development build hands the page the report of the labeled block', async () => {
    clearDiagnostics();
    await loadCompiled('export function C({ v }) {\n  out: {\n    if (!v) break out;\n    return <b>{v}</b>;\n  }\n  return <i>none</i>;\n}', { filename: '/proj/src/labeled.jsx', pluginOptions: { devMetadata: true, projectRoot: '/proj' } });
    const found = getDiagnostics().events.filter((e) => e.code === 'ERR_PROP_READ_ONCE');
    assert.equal(found.length, 1);
    assert.equal(found[0].loc, 'src/labeled.jsx:3:9');
  });
});

describe('the helper handed the props', () => {
  it('merges them with their getters kept', () => {
    const code = quietly(() => compileJSX(`
      const mk = ({ v }) => <i>{v}</i>;
      export function A(props) { return mk({ ...props }); }
      export function B({ extra, ...rest }) { return mk({ ...rest, tag: extra }); }
      export function C(props) { return mk({ ...props.style }); }
    `)).result;
    assert.match(code, /export function A\(props\) \{\s+return mk\(_\$merge\(props\)\);/);
    assert.match(code, /const rest = _\$omit\((_props\d*), \["extra"\]\);\s+return mk\(_\$merge\(rest, _\$marked\(\{\s+get tag\(\) \{\s+return \1\.extra;/);
    assert.match(code, /export function C\(props\) \{\s+return mk\(\{\s+\.\.\.props\.style\s+\}\);/, 'a prop\'s value spread is a copy, as written');
  });

  it('the helper keeps its elements and follows a prop of the rest', async () => {
    const mod = await loadCompiled(`
      import { signal } from 'what-framework';
      export const v = signal('a');
      export let built = 0;
      const mk = ({ v, tag }) => { built++; return <i title={tag}>{v}</i>; };
      function C({ extra, ...rest }) { return mk({ ...rest, tag: extra }); }
      export const Page = () => <div><C v={v()} extra={v() + '!'} /></div>;
    `);
    const host = document.createElement('div');
    const stop = mount(h(mod.Page, {}), host);
    flushSync();
    const el = host.querySelector('i');
    assert.equal(el.textContent, 'a');
    assert.equal(el.title, 'a!');
    mod.v('b'); flushSync();
    assert.equal(host.querySelector('i'), el);
    assert.equal(el.textContent, 'b');
    assert.equal(el.title, 'b!');
    assert.equal(mod.built, 1);
    stop();
  });
});

// The repro of v13-native N6, kept whole: no shape keeps its first value silently.
it('no React-habit shape keeps its first value silently', async () => {
  let silent = 0;
  for (const [shape, component, a, b, wantA, wantB] of [
    ...SHAPES,
    ['a labeled block left with break', 'function C({ v }) { out: { if (!v) break out; return <b>{v}</b>; } return <i>none</i>; }', '', 'x', 'none', 'x'],
  ]) {
    const { mod, seen } = await loadQuietly(program(component, a), { filename: `/proj/src/silent-${shape.replace(/\W+/g, '-')}.jsx` });
    const host = document.createElement('div');
    const stop = mount(h(mod.Host, {}), host);
    flushSync();
    const first = host.textContent;
    mod.p(b); flushSync();
    if (!(first === wantA && host.textContent === wantB) && readOnce(seen).length === 0) silent++;
    stop();
  }
  assert.equal(silent, 0);
});
