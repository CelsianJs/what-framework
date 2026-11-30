// A component that decides what it returns from a prop or from its own state,
// the React way (`if (!value) return null; return <i>{value}</i>`, `return
// value ? <i>{value}</i> : null`, a `switch` of returns), follows the value: the
// compiler lowers the body from that statement on to the branch it means, as
// `<>{value ? <i>{value}</i> : null}</>` is (common.js lowerLiveReturns). The
// code before it runs once; the statements of a branch run each time it is
// shown, with the hooks they call. Compiled output, behaviour in a DOM, the
// shapes that keep their development warning, and a server render that
// hydrates.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';
import { compileJSX } from '../../../test-utils/compile.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

const { document, cleanup } = installDOM();
after(cleanup);

const { h, mount, flushSync, getDiagnostics, clearDiagnostics } = await import('what-framework');
const { hydrate } = await import('what-core/render');
const { renderToHydratableString, renderToString } = await import('what-server');

const ssr = { pluginOptions: { generate: 'ssr' } };
const hydratable = { pluginOptions: { hydratable: true } };

const SOURCE = `
  import { signal, useState, useSignal, onCleanup } from 'what-framework';
  export const value = signal('a');
  export const status = signal('load');
  export const log = { body: 0, made: [], cleaned: [] };
  export let loading = null;

  export function Badge({ value }) {
    if (!value) return null;
    return <i class="badge">{value}</i>;
  }
  export function Ternary({ value }) {
    return value ? <b class="tern">{value}</b> : <em class="tern">none</em>;
  }
  export const And = (props) => props.value && <u class="and">{props.value}</u>;
  export function Status({ status, msg }) {
    switch (status) {
      case 'load': return <p class="status">loading</p>;
      case 'err':
      case 'fail': return <p class="status">{'failed: ' + msg}</p>;
      default: return <p class="status">ok</p>;
    }
  }
  export function Panel(props) {
    log.body++;
    const [count] = useState(7);
    if (!props.value) return <p class="panel">empty</p>;
    const made = props.value;
    log.made.push(made);
    onCleanup(() => log.cleaned.push(made));
    const [size] = useState(made.length);
    return <p class="panel">{props.value}/{size()}/{count()}</p>;
  }
  export function Loader() {
    const busy = useSignal(true);
    loading = busy;
    if (busy()) return <p class="loader">Loading</p>;
    return <ul class="loader"><li>done</li></ul>;
  }
  export function Page() {
    return <div>
      <Badge value={value()} />
      <Ternary value={value()} />
      <And value={value()} />
      <Status status={status()} msg={value()} />
      <Panel value={value()} />
      <Loader />
    </div>;
  }
`;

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

const reset = (mod) => {
  mod.value('a');
  mod.status('load');
  mod.log.body = 0;
  mod.log.made.length = 0;
  mod.log.cleaned.length = 0;
  flushSync();
};

describe('the compiled branch', () => {
  it('memoizes the condition and builds the branch where the component returns, with no warning', () => {
    const { result: code, seen } = quietly(() => compileJSX(SOURCE, { filename: '/proj/src/Branches.jsx' }));
    assert.deepEqual(seen.filter((w) => /READ_ONCE/.test(w)), []);
    const badge = code.slice(code.indexOf('export function Badge'), code.indexOf('export function Ternary'));
    assert.match(badge, /_\$memo\(\(\) => !!!_props\.value\)/);
    assert.match(badge, /return \(\) => _c\$\d+\(\) \? null : /);
    const panel = code.slice(code.indexOf('export function Panel'), code.indexOf('export function Loader'));
    assert.match(panel, /log\.body\+\+;\s+const \[count\] = useState\(7\);\s+const _c\$\d+ = _\$memo/, 'the code before the branch stays in the body');
    assert.match(panel, /_\$untrack\(\(\) => \{\s+const made = props\.value;/, 'the statements of the branch run in it, untracked');
  });

  it('lowers a switch of returns to one memoized index', () => {
    const code = quietly(() => compileJSX(SOURCE)).result;
    const status = code.slice(code.indexOf('export function Status'), code.indexOf('export function Panel'));
    assert.match(status, /_\$lazyMemo\(\(\) => \{\s+switch \(_props\d*\.status\) \{\s+case 'load':\s+return 0;\s+case 'err':\s+case 'fail':\s+return 1;/);
    assert.equal([...status.matchAll(/_props\d*\.status/g)].length, 1);
  });

  it('lowers the same on the server target, with no runtime the server lacks', () => {
    const code = quietly(() => compileJSX(SOURCE, ssr)).result;
    assert.match(code, /export function Badge\(_props\) \{\s+return _\$ssrFragment\(\[\(\) => !_props\.value \? null : /);
    assert.doesNotMatch(code, /untrack/);
  });

  it('changes nothing for a component whose return does not depend on a prop or its state', () => {
    const plain = `import { signal } from 'what-framework';
      const enabled = true;
      export function A(props) { if (!enabled) return null; return <p>{props.x}</p>; }
      export function B({ children }) { return children ? <div>{children}</div> : null; }
      export function C(props) { const rows = props.rows; return <ul>{rows.length}</ul>; }`;
    const code = compileJSX(plain);
    assert.doesNotMatch(code, /_\$memo|_\$lazyMemo|_\$untrack/);
  });
});

describe('the shapes it does not lower keep their development warning', () => {
  const H = `import { useState, h } from 'what-framework';\n`;
  for (const [shape, source, code] of [
    ['a return in a loop', `${H}export function A({ items }) { for (const i of items) { if (i.on) return <b />; } return <i />; }`, 'ERR_PROP_READ_ONCE'],
    ['a var after the return', `${H}export function A({ on }) { if (!on) return null; var x = 1; return <b>{x}</b>; }`, 'ERR_PROP_READ_ONCE'],
    ['an arm that runs on into code the other runs', `${H}export function A({ a, b }) { if (a) { if (b) return <b />; } const z = 1; return <i>{z}</i>; }`, 'ERR_PROP_READ_ONCE'],
    ['a switch with a break', `${H}export function A({ s }) { let x; switch (s) { case 1: x = 1; break; default: return null; } return <b>{x}</b>; }`, 'ERR_PROP_READ_ONCE'],
    ['h() code', `${H}export function A({ count }) { return count > 0 ? h('b', null, count) : null; }`, 'ERR_PROP_READ_ONCE'],
    ['state in a loop', `${H}export function A() { const [rows] = useState([]); for (const r of rows()) return <b />; return null; }`, 'ERR_STATE_READ_ONCE'],
  ]) {
    it(shape, () => {
      const { seen } = quietly(() => compileJSX(source, { filename: `/proj/src/${shape.replace(/\W+/g, '-')}.jsx` }));
      assert.equal(seen.filter((w) => w.includes(code)).length, 1, seen.join('\n'));
    });
  }
});

describe('in a DOM', () => {
  it('follows the value: a branch is built when it is shown, updated in place while it stays', async () => {
    const mod = await loadCompiled(SOURCE);
    reset(mod);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const stop = mount(h(mod.Page, {}), host);
    flushSync();
    const text = (cls) => host.querySelector(`.${cls}`)?.textContent ?? null;
    assert.equal(text('badge'), 'a');
    assert.equal(text('tern'), 'a');
    assert.equal(text('and'), 'a');
    assert.equal(text('status'), 'loading');
    assert.equal(text('panel'), 'a/1/7');
    const badge = host.querySelector('.badge');

    mod.value('bb'); flushSync();
    assert.equal(text('badge'), 'bb');
    assert.equal(host.querySelector('.badge'), badge, 'the same branch updates in place');
    assert.equal(text('panel'), 'bb/1/7', 'the branch is not built again for a new value of the same branch');
    assert.deepEqual(mod.log.made, ['a']);

    mod.value(''); flushSync();
    assert.equal(host.querySelector('.badge'), null, 'the early return shows nothing');
    assert.equal(host.querySelector('em.tern').textContent, 'none');
    assert.equal(host.querySelector('.and'), null);
    assert.equal(text('panel'), 'empty');
    assert.deepEqual(mod.log.cleaned, ['a'], 'the branch left is disposed');

    mod.value('ccc'); flushSync();
    assert.equal(text('badge'), 'ccc');
    assert.notEqual(host.querySelector('.badge'), badge);
    assert.equal(text('panel'), 'ccc/3/7', 'the branch shown again runs its statements and hooks again');
    assert.deepEqual(mod.log.made, ['a', 'ccc']);
    assert.equal(mod.log.body, 1, 'the code before the branch ran once');

    mod.status('fail'); flushSync();
    assert.equal(text('status'), 'failed: ccc');
    mod.value('d'); flushSync();
    assert.equal(text('status'), 'failed: d');
    mod.status('done'); flushSync();
    assert.equal(text('status'), 'ok');

    assert.equal(text('loader'), 'Loading');
    mod.loading(false); flushSync();
    assert.equal(host.querySelector('ul.loader').textContent, 'done', 'a return decided by the component\'s state follows it');
    stop();
    assert.deepEqual(mod.log.cleaned, ['a', 'ccc']);
    host.remove();
  });
});

describe('a return decided by a data hook\'s accessor', () => {
  it('follows the query', async () => {
    const mod = await loadCompiled(`
      import { useSWR, useQuery } from 'what-framework/data';
      export const pending = [];
      const load = () => new Promise((resolve) => pending.push(resolve));
      export function Profile() {
        const { data, isLoading } = useSWR('live-returns-user', load);
        if (isLoading()) return <p class="profile">Loading</p>;
        return <h1 class="profile">{data().name}</h1>;
      }
      export function Team() {
        const team = useQuery({ queryKey: ['live-returns-team'], queryFn: load });
        if (team.isLoading()) return <p class="team">Loading</p>;
        return <h2 class="team">{team.data().name}</h2>;
      }
      export const Page = () => <div><Profile /><Team /></div>;
    `);
    const host = document.createElement('div');
    const stop = mount(h(mod.Page, {}), host);
    flushSync();
    assert.equal(host.querySelector('p.profile').textContent, 'Loading');
    assert.equal(host.querySelector('p.team').textContent, 'Loading');
    for (const resolve of mod.pending) resolve({ name: 'ada' });
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    flushSync();
    assert.equal(host.querySelector('h1.profile').textContent, 'ada');
    assert.equal(host.querySelector('h2.team').textContent, 'ada');
    stop();
  });
});

describe('server render and hydration', () => {
  it('the server renders the branch the value picks', async () => {
    const server = await loadCompiled(SOURCE, ssr);
    const html = renderToString(h(server.Page, {}));
    assert.match(html, /<i class="badge">a<\/i><b class="tern">a<\/b><u class="and">a<\/u><p class="status">loading<\/p><p class="panel">a\/1\/7<\/p><p class="loader">Loading<\/p>/);
    server.value(''); server.status('err');
    const empty = renderToString(h(server.Page, {}));
    assert.match(empty, /<em class="tern">none<\/em><p class="status">failed: <\/p><p class="panel">empty<\/p>/);
    assert.doesNotMatch(empty, /badge|class="and"/);
  });

  it('hydration adopts the server\'s branch with no mismatch, and follows the value after it', async () => {
    const server = await loadCompiled(SOURCE, ssr);
    const client = await loadCompiled(SOURCE, hydratable);
    reset(client);
    const html = renderToHydratableString(h(server.Page, {}));
    const host = document.createElement('div');
    host.innerHTML = html;
    document.body.appendChild(host);
    const before = [...host.querySelectorAll('*')];
    clearDiagnostics();
    const errors = [];
    const stop = hydrate(h(client.Page, {}), host, { onHydrationError: (e) => errors.push(e) });
    flushSync();
    assert.deepEqual(errors, []);
    assert.deepEqual(getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH'), []);
    assert.deepEqual([...host.querySelectorAll('*')], before, 'every server node adopted');
    const badge = host.querySelector('.badge');
    client.value('b'); flushSync();
    assert.equal(host.querySelector('.badge'), badge);
    assert.equal(badge.textContent, 'b');
    client.value(''); flushSync();
    assert.equal(host.querySelector('.badge'), null);
    assert.equal(host.querySelector('.panel').textContent, 'empty');
    client.value('zz'); flushSync();
    assert.equal(host.querySelector('.badge').textContent, 'zz');
    assert.equal(host.querySelector('.panel').textContent, 'zz/2/7');
    client.loading(false); flushSync();
    assert.equal(host.querySelector('ul.loader').textContent, 'done');
    stop();
    host.remove();
  });
});
