// A component that decides what it returns from state it does not own follows
// it, as it follows its props and its own state (common.js liveReader,
// lowerLiveReturns, memoBranchValues): a signal of the module or one imported
// from the app's store, what an app's hook returns (`const { user } =
// useAuth(); if (!user())`, a store hook's fields), a function that reads any
// of them, and a context's value (`const theme = useContext(Theme)`). What
// cannot follow is reported in development instead of being silent: a value a
// hook returned, read as it is, and a field read off the hook createStore()
// made. Compiled output, a DOM, a server render that hydrates, and the
// warnings.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, describe, it } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';
import { compileJSX } from '../../../test-utils/compile.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

const { document, cleanup } = installDOM();
after(cleanup);

const { h, mount, flushSync, getDiagnostics, clearDiagnostics } = await import('what-framework');
const { hydrate } = await import('what-core/render');
const { renderToHydratableString, renderToString } = await import('what-server');

const SOURCE = `
  import { signal, computed, useState, useContext, createContext, createStore } from 'what-framework';
  export const session = signal(null);
  export const admin = computed(() => session()?.role === 'admin');
  export const useAuth = createStore({ user: null, login(user) { this.user = user; } });
  export const Theme = createContext('light');
  export const theme = signal('light');
  export const Auth = createContext({ user: null });
  export const auth = signal({ user: null });
  export let toggle = null;
  function useToggle() {
    const [on, setOn] = useState(false);
    toggle = () => setOn(!on());
    return { on, flip: toggle };
  }
  function usePair() { const [on, setOn] = useState(false); return [on, setOn]; }
  export let pair = null;
  const isAdmin = () => admin();

  export function Gate() { if (!session()) return <p class="gate">sign in</p>; return <p class="gate">hello</p>; }
  export function Admin() { return isAdmin() ? <b class="admin">admin</b> : <i class="admin">user</i>; }
  export function Hook() { const { on } = useToggle(); if (!on()) return <p class="hook">off</p>; return <p class="hook">on</p>; }
  export function Pair() { const [on, set] = usePair(); pair = set; return on() ? <p class="pair">on</p> : <p class="pair">off</p>; }
  export function Store() { const state = useAuth(); if (!state.user) return <p class="store">sign in</p>; return <p class="store">hello {state.user}</p>; }
  export function Themed() { const value = useContext(Theme); if (value === 'dark') return <p class="theme">dark</p>; return <p class="theme">light</p>; }
  export function Account() { const { user } = useContext(Auth); if (!user) return <p class="account">sign in</p>; return <p class="account">hello {user}</p>; }
  export function Page() {
    return <div>
      <Gate /><Admin /><Hook /><Pair /><Store />
      <Theme value={theme()}><Themed /></Theme>
      <Auth value={auth()}><Account /></Auth>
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

const readOnce = (seen) => seen.filter((w) => /READ_ONCE/.test(w));

function reset(mod) {
  mod.session(null);
  mod.theme('light');
  mod.auth({ user: null });
  mod.useAuth().login(null);
  flushSync();
}

const text = (host, cls) => host.querySelector(`.${cls}`)?.textContent ?? null;

describe('the compiled branch', () => {
  it('memoizes a return decided by state the component does not own, with no warning', () => {
    const { result: code, seen } = quietly(() => compileJSX(SOURCE, { filename: '/proj/src/state.jsx' }));
    assert.deepEqual(readOnce(seen), []);
    const part = (name, next) => code.slice(code.indexOf(`export function ${name}`), code.indexOf(`export function ${next}`));
    assert.match(part('Gate', 'Admin'), /_\$memo\(\(\) => !!!session\(\)\)/, 'a signal of the module');
    assert.match(part('Admin', 'Hook'), /_\$memo\(\(\) => !!isAdmin\(\)\)/, 'a function that reads one');
    assert.match(part('Hook', 'Pair'), /_\$memo\(\(\) => !!!on\(\)\)/, 'an accessor a hook returned');
    assert.match(part('Store', 'Themed'), /_\$memo\(\(\) => !!!state\.user\)/, 'a store hook\'s field');
    assert.match(part('Themed', 'Account'), /const value = _\$lazyMemo\(\(\) => useContext\(Theme\)\)/, 'a context value is a memo');
    assert.match(part('Account', 'Page'), /const (_\w+) = _\$lazyMemo\(\(\) => useContext\(Auth\)\);[\s\S]*_\$memo\(\(\) => !!!\1\(\)\.user\)/, 'a destructured context value reads a field of one memo');
  });

  it('follows a signal imported from the app\'s store, and a method of an imported object', () => {
    const code = quietly(() => compileJSX(`
      import { session } from './auth.js';
      import * as cart from './cart.js';
      export function Gate() { if (!session()) return <p>sign in</p>; return <p>hello</p>; }
      export function Cart() { return cart.count() > 0 ? <b>items</b> : <i>empty</i>; }
    `)).result;
    assert.match(code, /_\$memo\(\(\) => !!!session\(\)\)/);
    assert.match(code, /_\$memo\(\(\) => !!\(cart\.count\(\) > 0\)\)/);
  });

  it('changes nothing for a return decided by a constant, a route hook or an import read as it is', () => {
    const code = quietly(() => compileJSX(`
      import { useParams } from 'what-framework/router';
      import { FEATURE } from './flags.js';
      const enabled = true;
      export function A() { if (!enabled) return null; return <p />; }
      export function B() { if (!FEATURE) return null; return <p />; }
      export function C() { const params = useParams(); if (!params.id) return null; return <p>{params.id}</p>; }
    `)).result;
    assert.doesNotMatch(code, /_\$memo|_\$lazyMemo/);
  });

  it('lowers the same branch on the server target', () => {
    const code = quietly(() => compileJSX(SOURCE, { pluginOptions: { generate: 'ssr' } })).result;
    assert.match(code, /export function Gate\(\) \{\s+return _\$ssrFragment\(\[\(\) => !session\(\) \?/);
    assert.match(code, /export function Account\(\) \{\s+const \{\s+user\s+\} = useContext\(Auth\);\s+return _\$ssrFragment\(\[\(\) => !user \?/);
    assert.doesNotMatch(code, /lazyMemo|untrack/);
  });
});

describe('in a DOM', () => {
  it('follows each value: the branch changes when the state does', async () => {
    const mod = await loadCompiled(SOURCE);
    reset(mod);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const stop = mount(h(mod.Page, {}), host);
    flushSync();
    for (const [cls, first] of [['gate', 'sign in'], ['admin', 'user'], ['hook', 'off'], ['pair', 'off'], ['store', 'sign in'], ['theme', 'light'], ['account', 'sign in']]) {
      assert.equal(text(host, cls), first, cls);
    }
    mod.session({ role: 'admin' });
    mod.toggle();
    mod.pair(true);
    mod.useAuth().login('ada');
    mod.theme('dark');
    mod.auth({ user: 'bo' });
    flushSync();
    for (const [cls, next] of [['gate', 'hello'], ['admin', 'admin'], ['hook', 'on'], ['pair', 'on'], ['store', 'hello ada'], ['theme', 'dark'], ['account', 'hello bo']]) {
      assert.equal(text(host, cls), next, cls);
    }
    const store = host.querySelector('.store');
    mod.useAuth().login('cy'); flushSync();
    assert.equal(host.querySelector('.store'), store, 'a branch that stays updates in place');
    assert.equal(store.textContent, 'hello cy');
    mod.session(null); mod.auth({ user: null }); flushSync();
    assert.equal(text(host, 'gate'), 'sign in');
    assert.equal(text(host, 'admin'), 'user');
    assert.equal(text(host, 'account'), 'sign in');
    stop();
    host.remove();
  });
});

describe('server render and hydration', () => {
  it('the server renders the branch the state picks', async () => {
    const server = await loadCompiled(SOURCE, { pluginOptions: { generate: 'ssr' } });
    reset(server);
    assert.match(renderToString(h(server.Page, {})), /<p class="gate">sign in<\/p><i class="admin">user<\/i><p class="hook">off<\/p><p class="pair">off<\/p><p class="store">sign in<\/p><p class="theme">light<\/p><p class="account">sign in<\/p>/);
    server.session({ role: 'admin' }); server.theme('dark'); server.auth({ user: 'bo' });
    assert.match(renderToString(h(server.Page, {})), /<p class="gate">hello<\/p><b class="admin">admin<\/b>.*<p class="theme">dark<\/p><p class="account">hello bo<\/p>/);
  });

  it('hydration adopts the server\'s branches with no mismatch, and they follow the state after it', async () => {
    const server = await loadCompiled(SOURCE, { pluginOptions: { generate: 'ssr' } });
    const client = await loadCompiled(SOURCE, { pluginOptions: { hydratable: true } });
    reset(server);
    reset(client);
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
    client.session({ role: 'admin' }); client.useAuth().login('ada'); client.theme('dark'); client.auth({ user: 'bo' }); flushSync();
    assert.equal(text(host, 'gate'), 'hello');
    assert.equal(text(host, 'admin'), 'admin');
    assert.equal(text(host, 'store'), 'hello ada');
    assert.equal(text(host, 'theme'), 'dark');
    assert.equal(text(host, 'account'), 'hello bo');
    stop();
    host.remove();
  });
});

describe('what cannot follow is reported in development', () => {
  const warned = (source, name) => readOnce(quietly(() => compileJSX(source, { filename: `/proj/src/${name}.jsx` })).seen);

  it('a value an app\'s hook returned, read as it is', () => {
    const seen = warned(`
      import { useState } from 'what-framework';
      function useAuth() { const [user] = useState(null); return { user }; }
      export function Gate() { const { user } = useAuth(); if (!user) return <p>sign in</p>; return <p>hello</p>; }
    `, 'hook-value');
    assert.equal(seen.length, 1, seen.join('\n'));
    assert.match(seen[0], /ERR_STATE_READ_ONCE: `user`, state of <Gate>.*`user` is what `useAuth\(\)` returned when the component ran.*call it \(`user\(\)`\)/);
  });

  it('a field read off the hook createStore() made', () => {
    const seen = warned(`
      import { createStore } from 'what-framework';
      export const auth = createStore({ user: null });
      export function Gate() { if (!auth.user) return <p>sign in</p>; return <p>hello</p>; }
    `, 'store-hook');
    assert.equal(seen.length, 1, seen.join('\n'));
    assert.match(seen[0], /ERR_STATE_READ_ONCE: `auth\.user`.*`auth` is the hook createStore\(\) made, not the store's state.*const state = auth\(\);/);
  });

  it('a return in a loop decided by a module\'s signal', () => {
    const seen = warned(`
      import { signal } from 'what-framework';
      export const rows = signal([]);
      export function First() { for (const row of rows()) { if (row.on) return <b>{row.name}</b>; } return null; }
    `, 'loop-signal');
    assert.equal(seen.length, 1, seen.join('\n'));
    assert.match(seen[0], /ERR_STATE_READ_ONCE: `rows\(\)`, state of <First>/);
  });

  it('nothing for a hook of another library, or in a production build', () => {
    assert.deepEqual(warned(`
      import { useSession } from 'some-auth-lib';
      export function Gate() { const { user } = useSession(); if (!user) return <p>sign in</p>; return <p>hello</p>; }
    `, 'library-hook'), []);
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      assert.deepEqual(readOnce(quietly(() => compileJSX(`
        import { createStore } from 'what-framework';
        const auth = createStore({ user: null });
        function useAuth() { return { user: null }; }
        export function Gate() { const { user } = useAuth(); if (!user || !auth.user) return <p>sign in</p>; return <p>hello</p>; }
      `, { production: true })).seen), []);
    } finally {
      process.env.NODE_ENV = env;
    }
  });
});

// The usual layout of an app: the store and the hooks in modules of their
// own. A guard on a store's field (`const todos = useTodos(); if
// (todos.remaining === 0)`) was lowered, but the JSX compiler took the
// lowered condition for a read of an imported function's result, read once,
// unless a branch also read `todos` in a function: the branch it took first
// stayed. The same goes for a `switch` on a field, a text a component
// returns, an accessor a hook returns (`isWide()`) and a context read in the
// condition itself.
const MODULES = {
  'todos.js': `
    import { createStore, derived } from 'what-framework';
    export const useTodos = createStore({
      items: [], filter: 'all', remaining: derived((s) => s.items.length),
      add(t) { this.items = [...this.items, t]; }, clear() { this.items = []; this.filter = 'all'; }, show(f) { this.filter = f; },
    });
  `,
  'hooks.js': `
    import { signal, createContext } from 'what-framework';
    export const wide = signal(false);
    export function useIsWide() { return wide; }
    export const tick = signal(0);
    export function useClock() { return { get now() { return tick(); } }; }
    export const Theme = createContext('light');
    export const mode = signal('light');
  `,
  'App.jsx': `
    import { useContext } from 'what-framework';
    import { useTodos } from './todos.js';
    import { useIsWide, useClock, Theme, mode } from './hooks.js';
    export { useTodos } from './todos.js';
    export { wide, mode, tick } from './hooks.js';
    export function List() { const todos = useTodos(); if (todos.remaining === 0) return <p class="list">empty</p>; return <p class="list">items</p>; }
    export function Status() {
      const todos = useTodos();
      switch (todos.remaining) { case 0: return <p class="status">none</p>; case 1: return <p class="status">one</p>; default: return <p class="status">many</p>; }
    }
    function Left(props) { const todos = useTodos(); return todos.remaining + ' left'; }
    export function Wide() { const isWide = useIsWide(); if (isWide()) return <p class="wide">wide</p>; return <p class="wide">narrow</p>; }
    function Dark() { if (useContext(Theme) === 'dark') return <p class="dark">dark</p>; return <p class="dark">light</p>; }
    function DarkConst() { const isDark = useContext(Theme) === 'dark'; if (isDark) return <p class="dark-const">dark</p>; return <p class="dark-const">light</p>; }
    export function Summary() {
      const todos = useTodos();
      const clock = useClock();
      return <footer>
        <p class={todos.remaining === 0 ? 'summary empty' : 'summary'}>{todos.remaining} left</p>
        <a class={todos.filter === 'all' ? 'all on' : 'all'}>All</a>
        <i class="clock">{clock.now}</i>
      </footer>;
    }
    export function Page() {
      return <div><List /><Status /><span class="left"><Left /></span><Wide /><Theme value={mode()}><Dark /><DarkConst /></Theme><Summary /></div>;
    }
  `,
};

let modulesDir = null;
let loads = 0;
async function loadModules(options = {}) {
  if (modulesDir === null) {
    const created = mkdtempSync(join(tmpdir(), 'what-guards-'));
    modulesDir = created;
    process.on('exit', () => rmSync(created, { recursive: true, force: true }));
  }
  const dir = join(modulesDir, String(++loads));
  mkdirSync(dir);
  const { seen } = quietly(() => {
    for (const [name, source] of Object.entries(MODULES)) {
      const code = compileJSX(source, { ...options, filename: `/proj/src/${name}` })
        .replace(/(['"])(what-framework(?:\/[\w-]+)?)\1/g, (_m, _q, entry) => JSON.stringify(import.meta.resolve(entry)))
        .replace(/from (['"])\.\/(\w+)\.jsx?\1/g, "from './$2.mjs'");
      writeFileSync(join(dir, name.replace(/\.jsx?$/, '.mjs')), code);
    }
  });
  return { mod: await import(pathToFileURL(join(dir, 'App.mjs')).href), seen };
}

function resetModules(mod) {
  mod.useTodos().clear();
  mod.wide(false);
  mod.mode('light');
  mod.tick(0);
  flushSync();
}

const shown = (host) => ['list', 'status', 'left', 'wide', 'dark', 'dark-const'].map((cls) => text(host, cls));

describe('state from the app\'s other modules', () => {
  it('compiles a guard on an imported store\'s field to a memo, as for a store of the module', async () => {
    const { seen } = await loadModules();
    assert.deepEqual(readOnce(seen), []);
    const code = compileJSX(MODULES['App.jsx'], { filename: '/proj/src/App.jsx' });
    assert.match(code, /_\$memo\(\(\) => !!\(todos\.remaining === 0\)\);\s+return \(\) => _c\$\d+\(\) \?/);
    const server = compileJSX(MODULES['App.jsx'], { filename: '/proj/src/App.jsx', pluginOptions: { generate: 'ssr' } });
    assert.match(server, /return _\$ssrFragment\(\[\(\) => todos\.remaining === 0 \?/);
  });

  it('follows the store, an accessor a hook returns and a context read in the condition', async () => {
    const { mod } = await loadModules();
    resetModules(mod);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const stop = mount(h(mod.Page, {}), host);
    flushSync();
    assert.deepEqual(shown(host), ['empty', 'none', '0 left', 'narrow', 'light', 'light']);
    mod.useTodos().add('a');
    mod.wide(true);
    mod.mode('dark');
    flushSync();
    assert.deepEqual(shown(host), ['items', 'one', '1 left', 'wide', 'dark', 'dark']);
    mod.useTodos().add('b');
    flushSync();
    const status = host.querySelector('.status');
    const list = host.querySelector('.list');
    assert.deepEqual(shown(host), ['items', 'many', '2 left', 'wide', 'dark', 'dark']);
    mod.useTodos().add('c');
    flushSync();
    assert.equal(host.querySelector('.status'), status, 'a branch that stays is kept');
    assert.equal(host.querySelector('.list'), list);
    mod.useTodos().clear();
    mod.mode('light');
    flushSync();
    assert.deepEqual(shown(host), ['empty', 'none', '0 left', 'wide', 'light', 'light']);
    stop();
    host.remove();
  });

  it('the server renders the branches the state picks, a context under its provider included', async () => {
    const { mod: server } = await loadModules({ pluginOptions: { generate: 'ssr' } });
    resetModules(server);
    assert.match(renderToString(h(server.Page, {})), /<p class="list">empty<\/p><p class="status">none<\/p><span class="left">0 left<\/span><p class="wide">narrow<\/p><p class="dark">light<\/p><p class="dark-const">light<\/p>/);
    server.useTodos().add('a');
    server.wide(true);
    server.mode('dark');
    const html = quietly(() => renderToString(h(server.Page, {})));
    assert.deepEqual(readOnce(html.seen), []);
    assert.match(html.result, /<p class="list">items<\/p><p class="status">one<\/p><span class="left">1 left<\/span><p class="wide">wide<\/p><p class="dark">dark<\/p><p class="dark-const">dark<\/p>/);
  });

  it('hydration adopts every server node, and the branches follow the state after it', async () => {
    const { mod: server } = await loadModules({ pluginOptions: { generate: 'ssr' } });
    const { mod: client } = await loadModules({ pluginOptions: { hydratable: true } });
    resetModules(server);
    resetModules(client);
    const host = document.createElement('div');
    host.innerHTML = renderToHydratableString(h(server.Page, {}));
    document.body.appendChild(host);
    const before = [...host.querySelectorAll('*')];
    clearDiagnostics();
    const errors = [];
    const stop = hydrate(h(client.Page, {}), host, { onHydrationError: (e) => errors.push(e) });
    flushSync();
    assert.deepEqual(errors, []);
    assert.deepEqual(getDiagnostics().events.filter((e) => /HYDRATION|HOOK_OUTSIDE/.test(e.code)), []);
    assert.deepEqual([...host.querySelectorAll('*')], before, 'every server node adopted');
    client.useTodos().add('a');
    client.wide(true);
    client.mode('dark');
    flushSync();
    assert.deepEqual(shown(host), ['items', 'one', '1 left', 'wide', 'dark', 'dark']);
    stop();
    host.remove();
  });

  it('reports a hook\'s plain value read as it is, with the fix: return an accessor', () => {
    const { seen } = quietly(() => compileJSX(`
      import { useState } from 'what-framework';
      function useIsWide() { const [wide] = useState(false); return wide(); }
      export function Layout() { const isWide = useIsWide(); if (isWide) return <p>wide</p>; return <p>narrow</p>; }
      export function Fine() { const auth = useAuth(); if (!auth.user) return <p>sign in</p>; return <p>hello</p>; }
      function useAuth() { const [user] = useState(null); return { get user() { return user(); } }; }
    `, { filename: '/proj/src/layout.jsx' }));
    const reports = readOnce(seen);
    assert.equal(reports.length, 1, reports.join('\n'));
    assert.match(reports[0], /ERR_STATE_READ_ONCE: `isWide`, state of <Layout>.*`isWide` is what `useIsWide\(\)` returned when the component ran.*have it return an accessor \(`return \(\) => …`, or the signal or `computed` itself\) and call it here \(`isWide\(\)`\)/);
  });
});

// A field of what a hook returned, read in JSX where it renders (`{todos.remaining}`,
// `class={todos.filter === 'all' ? 'on' : ''}`), follows it as a return decided on it
// does, with the store in a module of its own (common.js markHookResults).
const footer = (host) => ({
  summary: [host.querySelector('.summary')?.className, text(host, 'summary')],
  all: host.querySelector('.all')?.className,
  clock: text(host, 'clock'),
});

describe('a hook\'s fields read in JSX, with the store in another module', () => {
  it('compiles the text and the class to bindings, and leaves handlers and an object read as it is alone', () => {
    const { result: code } = quietly(() => compileJSX(`
      import { useTodos } from './todos.js';
      import { useRef } from 'what-framework';
      export function Bar() {
        const todos = useTodos();
        const box = useRef(null);
        return <p ref={box} class={todos.filter === 'all' ? 'on' : ''} onClick={todos.clear} data-box={box.current}>{todos.remaining} left</p>;
      }
    `, { filename: '/proj/src/Bar.jsx' }));
    assert.match(code, /_\$effect\(\(\) => _\$className\(_el\$\d+, todos\.filter === 'all' \? 'on' : ''\)\)/);
    assert.match(code, /_\$plain\(_el\$\d+, \(\) => todos\.remaining/);
    assert.match(code, /\$\$click = todos\.clear;/);
    assert.match(code, /\n {2}_\$setAttr\(_el\$\d+, "data-box", box\.current\);/, 'a ref is not state: set once');
  });

  it('spreads a method\'s result once, as `{...register(\'title\')}`, and again for arguments that read state', () => {
    const { result: code } = quietly(() => compileJSX(`
      import { signal } from 'what-framework';
      import { useForm } from './form.js';
      const field = signal('title');
      export function Once() { const form = useForm(); return <input {...form.register('title')} />; }
      export function Again() { const form = useForm(); return <input {...form.register(field())} />; }
    `, { filename: '/proj/src/Form.jsx' }));
    const part = (name) => code.slice(code.indexOf(`export function ${name}`));
    assert.match(part('Once'), /_\$spread\(_\$controlled\(_el\$\d+\), form\.register\('title'\)\)/);
    assert.match(part('Again'), /_\$spreads\(_\$controlled\(_el\$\d+\), \(\) => \[form\.register\(field\(\)\)\]\)/);
  });

  it('follows the store and a getter object another hook returns, in a DOM', async () => {
    const { mod } = await loadModules();
    resetModules(mod);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const stop = mount(h(mod.Summary, {}), host);
    flushSync();
    assert.deepEqual(footer(host), { summary: ['summary empty', '0 left'], all: 'all on', clock: '0' });
    const p = host.querySelector('.summary');
    mod.useTodos().add('a');
    mod.useTodos().show('done');
    mod.tick(5);
    flushSync();
    assert.deepEqual(footer(host), { summary: ['summary', '1 left'], all: 'all', clock: '5' });
    assert.equal(host.querySelector('.summary'), p, 'updated in place');
    stop();
    host.remove();
  });

  it('the server renders the current values, and hydration adopts them and follows', async () => {
    const { mod: server } = await loadModules({ pluginOptions: { generate: 'ssr' } });
    const { mod: client } = await loadModules({ pluginOptions: { hydratable: true } });
    resetModules(server);
    resetModules(client);
    server.useTodos().add('a');
    server.tick(2);
    client.useTodos().add('a');
    client.tick(2);
    assert.match(renderToString(h(server.Summary, {})), /<p class="summary">1 left<\/p><a class="all on">All<\/a><i class="clock">2<\/i>/);
    const host = document.createElement('div');
    host.innerHTML = renderToHydratableString(h(server.Summary, {}));
    document.body.appendChild(host);
    const before = [...host.querySelectorAll('*')];
    clearDiagnostics();
    const errors = [];
    const stop = hydrate(h(client.Summary, {}), host, { onHydrationError: (e) => errors.push(e) });
    flushSync();
    assert.deepEqual(errors, []);
    assert.deepEqual(getDiagnostics().events.filter((e) => /HYDRATION/.test(e.code)), []);
    assert.deepEqual([...host.querySelectorAll('*')], before, 'every server node adopted');
    assert.deepEqual(footer(host), { summary: ['summary', '1 left'], all: 'all on', clock: '2' });
    client.useTodos().clear();
    client.useTodos().show('active');
    client.tick(3);
    flushSync();
    assert.deepEqual(footer(host), { summary: ['summary empty', '0 left'], all: 'all', clock: '3' });
    stop();
    host.remove();
  });
});
