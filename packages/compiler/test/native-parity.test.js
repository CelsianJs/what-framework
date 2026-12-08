/**
 * Differential parity tests: Rust/OXC native backend vs Babel reference compiler.
 * Verifies identical runtime DOM, compiled SSR HTML, auto-selector behavior,
 * TypeScript stripping, source maps, batch compilation, and sound Babel fallbacks.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { transformSync } from '@babel/core';
import whatBabelPlugin from '../src/babel-plugin.js';
import whatVitePlugin from '../src/vite-plugin.js';
import { compileNative, loadNativeCompiler } from '../src/native.js';
import { installDOM } from '../../../test-utils/dom.js';
import { renderToString, renderToHydratableString } from '../../server/src/index.js';

const nativeAddon = loadNativeCompiler();

const REWRITE_SPECIFIERS = [
  ['what-framework/render', new URL('../../core/src/render.js', import.meta.url).href],
  ['what-core/render', new URL('../../core/src/render.js', import.meta.url).href],
  ['what-framework/ssr-runtime', new URL('../../server/src/ssr-runtime.js', import.meta.url).href],
  ['what-server/ssr-runtime', new URL('../../server/src/ssr-runtime.js', import.meta.url).href],
  ['what-framework', new URL('../../core/src/index.js', import.meta.url).href],
  ['what-core', new URL('../../core/src/index.js', import.meta.url).href],
];

function rewriteImports(code) {
  let out = code;
  for (const [spec, url] of REWRITE_SPECIFIERS) {
    out = out.replaceAll(`"${spec}"`, JSON.stringify(url)).replaceAll(`'${spec}'`, JSON.stringify(url));
  }
  return out;
}

async function importCode(code, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `what-native-parity-${tag}-`));
  const file = path.join(dir, 'mod.mjs');
  fs.writeFileSync(file, rewriteImports(code));
  try {
    return await import(`${pathToFileURL(file).href}?t=${Date.now()}_${Math.random()}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function compileWithBabel(source, filename, opts) {
  return transformSync(source, {
    filename,
    configFile: false,
    babelrc: false,
    sourceMaps: false,
    plugins: [[whatBabelPlugin, opts]],
    parserOpts: { plugins: ['jsx', 'typescript'] },
  }).code;
}

const skipNative = !nativeAddon && process.env.WHAT_REQUIRE_NATIVE !== '1'
  ? 'native binary not built (run npm run build:native or set WHAT_REQUIRE_NATIVE=1)'
  : false;

describe('native Rust/OXC compiler backend', { skip: skipNative }, () => {
  const runNative = (src, opts) => {
    const prev = process.env.WHAT_COMPILER_JS;
    delete process.env.WHAT_COMPILER_JS;
    try {
      return compileNative(src, opts);
    } finally {
      if (prev !== undefined) process.env.WHAT_COMPILER_JS = prev;
    }
  };

  it('loads the native binary and honors WHAT_COMPILER_JS=1 opt-out', () => {
    assert.ok(nativeAddon, 'expected compiled native binary in workspace');
    const src = 'export function Hi() { return <div class="hi">Hello</div>; }';
    const opts = {
      filename: 'Hi.jsx',
      generate: 'dom',
      hydratable: false,
      production: true,
      devMetadata: false,
      autoSelector: true,
      sourceMaps: false,
      frameworkFile: false,
    };
    const nativeRes = runNative(src, opts);
    assert.ok(nativeRes && nativeRes.code.includes('_$template'));
    assert.equal(nativeRes.metadata.whatBuildsDom, true);

    const prev = process.env.WHAT_COMPILER_JS;
    process.env.WHAT_COMPILER_JS = '1';
    try {
      assert.equal(compileNative(src, opts), null);
    } finally {
      if (prev === undefined) delete process.env.WHAT_COMPILER_JS;
      else process.env.WHAT_COMPILER_JS = prev;
    }
  });

  it('produces identical live DOM before and after reactive updates (Babel vs Rust)', async () => {
    const source = `
import { signal, computed } from 'what-framework';

export function Badge(props) {
  return <span class={props.value > 2 ? 'badge hot' : 'badge'}>{props.value}</span>;
}

export function App() {
  const count = signal(1);
  const selected = signal(2);
  const items = signal([
    { id: 1, text: 'Alpha' },
    { id: 2, text: 'Beta' },
    { id: 3, text: 'Gamma' },
  ]);
  const doubled = computed(() => count() * 2);

  const root = (
    <section class="app" data-count={count()}>
      <header>
        <h1>Count: {count()} ({doubled()})</h1>
        <Badge value={count()} />
      </header>
      <button type="button" id="inc" onClick={() => count((c) => c + 1)}>+</button>
      <button type="button" id="sel" onClick={() => selected(3)}>Select 3</button>
      <ul class="items">
        {items().map((item) => (
          <li key={item.id} class={selected() === item.id ? 'row active' : 'row'}>
            <span>{item.text}</span>
          </li>
        ))}
      </ul>
      {count() > 1 ? <p class="gt1">More than one</p> : <p class="le1">One or less</p>}
    </section>
  );
  return { root, count, selected, items };
}
`;
    const opts = {
      filename: 'App.jsx',
      generate: 'dom',
      hydratable: false,
      production: true,
      devMetadata: false,
      autoSelector: true,
      sourceMaps: false,
      frameworkFile: false,
    };
    const nativeRes = runNative(source, opts);
    assert.ok(nativeRes, 'App.jsx should compile natively');
    assert.ok(nativeRes.metadata.whatAutoSelectors.length >= 1, 'auto-selector should trigger');
    const babelCode = compileWithBabel(source, 'App.jsx', { generate: 'dom', hydratable: false, production: true });

    async function run(code, label) {
      const env = installDOM();
      try {
        const mod = await importCode(code, label);
        const container = env.document.getElementById('app');
        const { root, count, selected, items } = mod.App();
        container.appendChild(root);
        await Promise.resolve();
        const snap0 = container.innerHTML;
        count(3);
        await Promise.resolve();
        const snap1 = container.innerHTML;
        selected(3);
        await Promise.resolve();
        const snap2 = container.innerHTML;
        items([{ id: 3, text: 'Gamma!' }, { id: 1, text: 'Alpha!' }]);
        await Promise.resolve();
        const snap3 = container.innerHTML;
        return [snap0, snap1, snap2, snap3];
      } finally {
        env.cleanup();
      }
    }

    const babelSnaps = await run(babelCode, 'babel');
    const nativeSnaps = await run(nativeRes.code, 'native');
    assert.deepEqual(nativeSnaps, babelSnaps);
    assert.ok(nativeSnaps[1].includes('More than one'));
    assert.ok(nativeSnaps[2].includes('class="row active"><span>Gamma</span>'));
    assert.ok(nativeSnaps[3].includes('Gamma!'));
  });

  it('produces byte-identical SSR and hydratable SSR HTML (Babel vs Rust)', async () => {
    const source = `
import { signal } from 'what-framework';

function Card(props) {
  return (
    <article class={\`card \${props.tone || 'plain'}\`}>
      <h2>{props.title}</h2>
      <div class="body">{props.children}</div>
    </article>
  );
}

export function Page() {
  const count = signal(5);
  const items = [
    { id: 'a', label: 'First & <Best>' },
    { id: 'b', label: 'Second' },
  ];
  return (
    <main>
      <Card title="Dashboard" tone="accent">
        <p>Total: {count()}</p>
        <ul>
          {items.map((item) => <li key={item.id}>{item.label}</li>)}
        </ul>
      </Card>
    </main>
  );
}
`;
    const opts = {
      filename: 'Page.jsx',
      generate: 'ssr',
      hydratable: false,
      production: true,
      devMetadata: false,
      autoSelector: true,
      sourceMaps: false,
      frameworkFile: false,
    };
    const nativeRes = runNative(source, opts);
    assert.ok(nativeRes, 'Page.jsx should compile natively in SSR mode');
    assert.equal(nativeRes.metadata.whatBuildsDom, false);
    const babelCode = compileWithBabel(source, 'Page.jsx', { generate: 'ssr', production: true });

    const [babelMod, nativeMod] = await Promise.all([
      importCode(babelCode, 'ssr-babel'),
      importCode(nativeRes.code, 'ssr-native'),
    ]);

    const htmlBabel = renderToString(babelMod.Page());
    const htmlNative = renderToString(nativeMod.Page());
    assert.equal(htmlNative, htmlBabel);

    // Normalize per-render random row-key digest salt (`<!--k:SALT:DIGEST-->`)
    const stripSalt = (html) => html.replace(/<!--k:[^:]+:[^>]+-->/g, '<!--k:KEY-->');
    const hydBabel = renderToHydratableString(babelMod.Page());
    const hydNative = renderToHydratableString(nativeMod.Page());
    assert.equal(stripSalt(hydNative), stripSalt(hydBabel));
  });

  it('hydrates Rust-compiled SSR HTML with Rust-compiled hydratable DOM with zero mismatches', async () => {
    const source = `
import { signal } from 'what-framework';

export function CounterApp() {
  const count = signal(10);
  const rows = signal([
    { id: 'x', name: 'One' },
    { id: 'y', name: 'Two' },
  ]);
  return (
    <main class="shell">
      <h1>Count: {count()}</h1>
      <button type="button" id="bump" onClick={() => count((c) => c + 1)}>Inc</button>
      <ul>
        {rows().map((r) => <li key={r.id}>{r.name}</li>)}
      </ul>
    </main>
  );
}
`;
    const ssrRes = runNative(source, {
      filename: 'CounterApp.jsx',
      generate: 'ssr',
      hydratable: false,
      production: true,
      devMetadata: false,
      autoSelector: true,
      sourceMaps: false,
      frameworkFile: false,
    });
    const clientRes = runNative(source, {
      filename: 'CounterApp.jsx',
      generate: 'dom',
      hydratable: true,
      production: true,
      devMetadata: false,
      autoSelector: true,
      sourceMaps: false,
      frameworkFile: false,
    });
    assert.ok(ssrRes && clientRes);

    const ssrMod = await importCode(ssrRes.code, 'rt-ssr');
    const serverHtml = renderToHydratableString(ssrMod.CounterApp());

    const env = installDOM();
    try {
      const container = env.document.getElementById('app');
      container.innerHTML = serverHtml;
      const origH1 = container.querySelector('h1');
      const origBtn = container.querySelector('#bump');
      const clientMod = await importCode(clientRes.code, 'rt-client');
      const { hydrate, h } = await import('../../core/src/index.js');
      const mismatches = [];
      hydrate(h(clientMod.CounterApp, null), container, {
        onHydrationError: (info) => mismatches.push(info),
      });
      assert.deepEqual(mismatches, []);
      assert.equal(container.querySelector('h1'), origH1, 'reused server <h1> node');
      assert.equal(container.querySelector('#bump'), origBtn, 'reused server <button> node');
      origBtn.dispatchEvent(new env.window.MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
      assert.equal(origH1.textContent, 'Count: 11');
    } finally {
      env.cleanup();
    }
  });

  it('strips TypeScript syntax and emits valid V3 source maps', () => {
    const source = `
type Props = { name: string; count?: number };
export function Greeting(props: Props): any {
  const label: string = (props.name as string);
  return <div class="greet">{label}</div>;
}
`;
    const res = runNative(source, {
      filename: '/proj/src/Greeting.tsx',
      generate: 'dom',
      hydratable: false,
      production: true,
      devMetadata: false,
      autoSelector: true,
      sourceMaps: true,
      frameworkFile: false,
    });
    assert.ok(res);
    assert.ok(!res.code.includes('type Props'));
    assert.ok(!res.code.includes(': Props'));
    assert.ok(!res.code.includes('as string'));
    assert.equal(res.map.version, 3);
    assert.deepEqual(res.map.sources, ['Greeting.tsx']);
    assert.ok(res.map.mappings.length > 0);
  });

  it('compiles batches identically to single-file compile', () => {
    const files = [
      { filename: 'A.jsx', code: 'export function A() { return <div class="a">A</div>; }' },
      { filename: 'B.jsx', code: 'export function B(props) { return <span>{props.x}</span>; }' },
    ];
    const opts = { generate: 'dom', hydratable: false, production: true };
    const batch = nativeAddon.compileBatch(files, opts);
    assert.equal(batch.length, 2);
    for (let i = 0; i < files.length; i++) {
      const single = nativeAddon.compile(files[i].code, { ...opts, filename: files[i].filename });
      assert.equal(batch[i].handled, single.handled);
      assert.equal(batch[i].code, single.code);
    }
  });

  it('lowers custom hooks, hook-prop lazy memos, prop fields, prop aliases, useContext, callback lets, and merged host spreads natively with Babel parity', async () => {
    const baseOpts = {
      generate: 'dom',
      hydratable: false,
      production: true,
      devMetadata: false,
      autoSelector: true,
      sourceMaps: false,
      frameworkFile: false,
    };

    // 1. Custom hook result reactivity + _$lazyMemo component prop + static hook method spread
    const hookSrc = `
import { signal } from 'what-framework';
function useCounterStore() {
  const n = signal(1);
  return {
    get count() { return n(); },
    inc() { n(n() + 1); },
    field(name) { return { name, 'data-bound': 'yes' }; },
  };
}
function Badge(props) {
  return <span class="badge">{props.label}</span>;
}
export function App() {
  const store = useCounterStore();
  return {
    store,
    root: (
      <div>
        <p class="out">{store.count}</p>
        <Badge label={store.count > 1 ? 'many' : 'one'} />
        <input class="inp" type="text" {...store.field('title')} />
      </div>
    ),
  };
}
`;
    const hookNative = runNative(hookSrc, { ...baseOpts, filename: 'HookApp.jsx' });
    assert.ok(hookNative, 'custom hook component should compile natively');
    assert.ok(hookNative.code.includes('_$lazyMemo('), 'hook-reading component prop should emit _$lazyMemo');
    assert.ok(hookNative.code.includes('_$spread('), 'hook method spread with static arg should use _$spread');
    const hookBabel = compileWithBabel(hookSrc, 'HookApp.jsx', { generate: 'dom', hydratable: false, production: true });

    async function runHook(code, label) {
      const env = installDOM();
      try {
        const mod = await importCode(code, label);
        const container = env.document.getElementById('app');
        const { root, store } = mod.App();
        container.appendChild(root);
        await Promise.resolve();
        const before = container.innerHTML;
        store.inc();
        await Promise.resolve();
        const after = container.innerHTML;
        return [before, after];
      } finally {
        env.cleanup();
      }
    }
    const [hb, hn] = await Promise.all([runHook(hookBabel, 'hook-babel'), runHook(hookNative.code, 'hook-native')]);
    assert.deepEqual(hn, hb);
    assert.ok(hn[1].includes('>2</p>') && hn[1].includes('>many</span>'));

    // 2. Prop field reads (_$propField) + simple inline prop alias (const id = props.params.id)
    const propFieldSrc = `
export function Detail(props) {
  const id = props.params.id;
  const label = String(id);
  if (!label) return <p>missing</p>;
  return <div data-id={id}><h1>{label}</h1><span>{id}</span></div>;
}
export function Row({ item }) {
  const code = item.code.toUpperCase();
  return <li>{code}: {item.name}</li>;
}
`;
    const pfNative = runNative(propFieldSrc, { ...baseOpts, filename: 'Detail.jsx' });
    assert.ok(pfNative, 'prop field reads and inline prop alias should compile natively');
    assert.ok(pfNative.code.includes('_$propField(props, "params", "id")'));
    assert.ok(pfNative.code.includes('_$propField(_props$0, "item", "code")'));
    assert.ok(!pfNative.code.includes('const id = props.params.id'));

    // 3. Inline JSX conditional arrow + ErrorBoundary fallback + useContext + callback-only let + merged host spread + hydratable multi-host fragment
    const comboSrc = `
import { useContext, useEffect, onCleanup, signal } from 'what-framework';
const Ctx = { _default: 'light' };
export function Panel(props) {
  const theme = useContext(Ctx);
  const open = signal(false);
  let refEl;
  onCleanup(() => { refEl = null; });
  useEffect(() => {
    const fn = () => {};
    return () => fn();
  }, []);
  const extra = { 'data-x': '1' };
  return (
    <>
      <header ref={(el) => { refEl = el; }}>{theme}</header>
      <section data-kind={props.kind} {...extra}>
        {() => (open() ? <b>on</b> : <i>off</i>)}
      </section>
    </>
  );
}
`;
    const comboDom = runNative(comboSrc, { ...baseOpts, filename: 'Panel.jsx' });
    assert.ok(comboDom, 'combo component should compile natively in DOM mode');
    assert.ok(comboDom.code.includes('_$spreads('), 'attr before spread should use _$spreads');
    const comboHyd = runNative(comboSrc, { ...baseOpts, hydratable: true, filename: 'Panel.jsx' });
    assert.ok(comboHyd, 'all-host-element multi-child fragment should compile natively in hydratable mode');
  });

  it('bails cleanly to Babel on unsupported constructs and preserves Vite errors', () => {
    const baseOpts = {
      generate: 'dom',
      hydratable: false,
      production: true,
      devMetadata: false,
      autoSelector: true,
      sourceMaps: false,
      frameworkFile: false,
    };

    // Syntax error -> bails cleanly so Babel formats exact error
    assert.equal(compileNative('export function X() { return <div>; }', { ...baseOpts, filename: 'X.jsx' }), null);
    // Server actions -> bails to Babel
    assert.equal(
      compileNative("import { action } from 'what-framework/server'; export const f = action(async () => 1);", { ...baseOpts, filename: 'a.js' }),
      null,
    );
    // Unsafe static URL -> bails to Babel to throw ERR_UNSAFE_STATIC_MARKUP
    assert.equal(
      compileNative('export function Bad() { return <a href="javascript:alert(1)">x</a>; }', { ...baseOpts, filename: 'Bad.jsx' }),
      null,
    );
    // Invalid HTML nesting -> bails to Babel to throw ERR_INVALID_HTML_NESTING
    assert.equal(
      compileNative('export function BadNest() { return <p><div>hi</div></p>; }', { ...baseOpts, filename: 'BadNest.jsx' }),
      null,
    );

    // Vite plugin still throws exact Babel error for unsafe URL via fallback
    const plugin = whatVitePlugin({ production: true });
    plugin.configResolved({ root: '/proj', command: 'build' });
    const origErr = console.error;
    console.error = () => {};
    try {
      assert.throws(
        () => plugin.transform.call({}, 'export function Bad() { return <a href="javascript:alert(1)">x</a>; }', '/proj/src/Bad.jsx'),
        /javascript:/i,
      );
    } finally {
      console.error = origErr;
    }
  });
});
