// Mixed JSX plugin: which tags are React components, and what the JSX
// becomes. Run: node --test packages/react-compat/test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createClassifier, lowerJsx, isReactPackage, mixedJsx, REACT_SOURCE_MARKER } from '../src/mixed-plugin.js';
import { detectSsrReactPackages } from '../src/vite-plugin.js';

const require = createRequire(import.meta.url);
const babel = createRequire(require.resolve('what-compiler'))('@babel/core');

// A project on disk: `files` maps relative paths to their text.
function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'what-mixed-'));
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text));
  }
  // Node-like resolution: relative files with extensions, bare names from node_modules.
  const resolve = async (source, importer) => {
    if (source.startsWith('.')) {
      const base = path.resolve(path.dirname(importer), source);
      for (const ext of ['', '.jsx', '.tsx', '.js', '.ts', '/index.js', '/index.jsx']) {
        if (fs.existsSync(base + ext) && fs.statSync(base + ext).isFile()) return base + ext;
      }
      return null;
    }
    const dir = path.join(root, 'node_modules', source);
    return fs.existsSync(path.join(dir, 'index.js')) ? path.join(dir, 'index.js') : null;
  };
  const at = (rel) => path.join(root, rel);
  return { root, resolve, at, classifier: (opts = {}) => createClassifier({ babel, root, resolve, ...opts }) };
}

const PACKAGES = {
  'node_modules/ui-kit/package.json': { name: 'ui-kit', peerDependencies: { react: '>=18' } },
  'node_modules/ui-kit/index.js': 'export function Button() {}\nexport function useToast() {}',
  'node_modules/what-kit/package.json': { name: 'what-kit', dependencies: { 'what-core': '^0.15.0' } },
  'node_modules/what-kit/index.js': 'export function Tabs() {}\nexport function useTabs() {}',
};

test('a package that depends on react is React; what-react and native packages are not', () => {
  assert.equal(isReactPackage({ name: 'recharts', peerDependencies: { react: '^18' } }), true);
  assert.equal(isReactPackage({ name: 'react' }), true);
  assert.equal(isReactPackage({ name: 'lib', dependencies: { 'react-dom': '1' } }), true);
  assert.equal(isReactPackage({ name: 'what-react', peerDependencies: { 'what-core': '1' } }), false);
  assert.equal(isReactPackage({ name: 'what-router', dependencies: { 'what-core': '1' } }), false);
});

test('which files are React files', async () => {
  const p = project({
    ...PACKAGES,
    'src/imports-react.jsx': "import { useState } from 'react';\nexport const A = () => <div />;",
    'src/imports-react-dom.jsx': "import { createPortal } from 'react-dom';\nexport const A = () => <div />;",
    'src/type-only.tsx': "import type { ReactNode } from 'react';\nexport const A = (p: { c: ReactNode }) => <div />;",
    'src/pragma.jsx': '/** @jsxImportSource react */\nexport const A = () => <div />;',
    'src/forced-native.jsx': "/** @jsxImportSource what-framework */\nimport { useState } from 'react';\nexport const A = () => <div />;",
    'src/calls-react-hook.jsx': "import { useToast } from 'ui-kit';\nexport function A() { const t = useToast(); return <div />; }",
    'src/imports-react-hook-unused.jsx': "import { useToast } from 'ui-kit';\nexport const hook = useToast;\nexport const A = () => <div />;",
    'src/calls-native-hook.jsx': "import { useTabs } from 'what-kit';\nimport { useState } from 'what-framework';\nexport function A() { useTabs(); useState(0); return <div />; }",
    'src/uses-react-component.jsx': "import { Button } from 'ui-kit';\nexport const A = () => <Button />;",
    'src/hooks.js': "import { useState } from 'react';\nexport function useCount() { return useState(0); }",
    'src/calls-local-react-hook.jsx': "import { useCount } from './hooks.js';\nexport function A() { useCount(); return <div />; }",
    'src/legacy/old.jsx': 'export const A = () => <div />;',
    'node_modules/zustand/package.json': { name: 'zustand', peerDependencies: { react: '>=18' } },
    'node_modules/zustand/index.js': 'export function create() {}',
    'src/store-and-component.jsx': "import { create } from 'zustand';\nexport const useStore = create(() => ({ n: 0 }));\nexport function A() { const n = useStore((s) => s.n); return <p>{n}</p>; }",
    'src/store.js': "import { create } from 'zustand';\nexport const useStore = create(() => ({ n: 0 }));",
    'src/uses-store.jsx': "import { useStore } from './store.js';\nexport function A() { return <p>{useStore((s) => s.n)}</p>; }",
    'src/reads-store-outside-render.jsx': "import { useStore } from './store.js';\nexport const A = () => <p>{useStore.getState().n}</p>;",
    'src/custom-hook.jsx': "import { useToast } from 'ui-kit';\nfunction useNotify() { return useToast(); }\nexport function A() { useNotify(); return <div />; }",
    'src/native-custom-hook.jsx': "import { signal } from 'what-framework';\nfunction useCounter() { return signal(0); }\nexport function A() { const c = useCounter(); return <div>{c()}</div>; }",
    'src/namespace-hook.jsx': "import * as kit from 'ui-kit';\nexport function A() { const t = kit.useToast(); return <div />; }",
    'src/namespace-unused.jsx': "import * as kit from 'ui-kit';\nexport const A = () => <div>{kit.version}</div>;",
    'src/default-hook.jsx': "import kit from 'ui-kit';\nexport function A() { kit.useToast(); return <div />; }",
    'src/namespace-native-hook.jsx': "import * as tabs from 'what-kit';\nexport function A() { tabs.useTabs(); return <div />; }",
    'src/namespace-local-hook.jsx': "import * as hooks from './hooks.js';\nexport function A() { hooks.useCount(); return <div />; }",
    'src/namespace-in-custom-hook.jsx': "import * as kit from 'ui-kit';\nfunction useNotify() { return kit.useToast(); }\nexport function A() { useNotify(); return <div />; }",
    'src/local-object-hook.jsx': "const api = { useThing() { return 1; } };\nexport function A() { api.useThing(); return <div />; }",
  });
  const c = p.classifier({ react: 'src/legacy/' });
  const kind = async (rel) => (await c.fileIsReact(p.at(rel))) ? 'react' : 'native';
  assert.equal(await kind('src/imports-react.jsx'), 'react');
  assert.equal(await kind('src/imports-react-dom.jsx'), 'react');
  assert.equal(await kind('src/type-only.tsx'), 'native', 'a type-only import of react is not React code');
  assert.equal(await kind('src/pragma.jsx'), 'react');
  assert.equal(await kind('src/forced-native.jsx'), 'native', 'the pragma names the file kind');
  assert.equal(await kind('src/calls-react-hook.jsx'), 'react', 'a file calling a React package hook');
  assert.equal(await kind('src/imports-react-hook-unused.jsx'), 'native', 'importing a hook without calling it');
  assert.equal(await kind('src/calls-native-hook.jsx'), 'native', "What's own hooks and native packages");
  assert.equal(await kind('src/uses-react-component.jsx'), 'native', 'a React component as a tag makes an island, not a React file');
  assert.equal(await kind('src/calls-local-react-hook.jsx'), 'react', 'a hook from a React file of the app');
  assert.equal(await kind('src/legacy/old.jsx'), 'react', 'the react option');
  assert.equal(await kind('src/store-and-component.jsx'), 'react', 'a hook a React package builds in the file (zustand create)');
  assert.equal(await kind('src/store.js'), 'native', 'a store file with no hook call');
  assert.equal(await kind('src/uses-store.jsx'), 'react', 'a hook a React package built in another file');
  assert.equal(await kind('src/reads-store-outside-render.jsx'), 'native', 'reading the store without calling the hook');
  assert.equal(await kind('src/custom-hook.jsx'), 'react', 'a custom hook that calls a React hook');
  assert.equal(await kind('src/native-custom-hook.jsx'), 'native', 'a custom hook built on signals');
  // A hook called on an import: `import * as rhf from 'react-hook-form'; rhf.useForm()`.
  assert.equal(await kind('src/namespace-hook.jsx'), 'react', 'a hook called on a namespace import of a React package');
  assert.equal(await kind('src/namespace-unused.jsx'), 'native', 'a namespace import with no hook call');
  assert.equal(await kind('src/default-hook.jsx'), 'react', 'a hook called on a default import of a React package');
  assert.equal(await kind('src/namespace-native-hook.jsx'), 'native', 'a hook called on a namespace import of a native package');
  assert.equal(await kind('src/namespace-local-hook.jsx'), 'react', 'a hook called on a namespace import of a file of the app');
  assert.equal(await kind('src/namespace-in-custom-hook.jsx'), 'react', 'a custom hook that calls one');
  assert.equal(await kind('src/local-object-hook.jsx'), 'native', 'a use* method of an object the file made');
  // The facts a file's kind rests on (development: a change reloads the page).
  assert.notEqual(c.signature(p.at('src/namespace-hook.jsx'), "import * as kit from 'ui-kit';\nexport function A() { const t = kit.useToast(); return <div />; }"),
    c.signature(p.at('src/namespace-hook.jsx'), "import * as other from 'ui-kit';\nexport function A() { return <div />; }"));
});

test('React components through re-exports', async () => {
  const p = project({
    ...PACKAGES,
    'src/Old.jsx': "import { useState } from 'react';\nexport function Old() {}\nexport default Old;",
    'src/Native.jsx': 'export function Native() {}',
    'src/ui/index.js': [
      "export { Button, Button as Btn } from 'ui-kit';",
      "export { Tabs } from 'what-kit';",
      "export * from '../Old.jsx';",
      "export * from '../Native.jsx';",
      "import { Button as B2 } from 'ui-kit';",
      'export { B2 };',
      "import OldDefault from '../Old.jsx';",
      'export { OldDefault };',
      "export { default as OldAgain } from '../Old.jsx';",
      'export function Local() {}',
    ].join('\n'),
    'src/ui/deep.js': "export * from './index.js';",
  });
  const c = p.classifier();
  const kind = async (name, file = 'src/ui/index.js') => (await c.exportIsReact(p.at(file), name)) ? 'react' : 'native';
  assert.equal(await kind('Button'), 'react');
  assert.equal(await kind('Btn'), 'react');
  assert.equal(await kind('Tabs'), 'native');
  assert.equal(await kind('Old'), 'react');
  assert.equal(await kind('Native'), 'native');
  assert.equal(await kind('B2'), 'react');
  assert.equal(await kind('OldDefault'), 'react');
  assert.equal(await kind('OldAgain'), 'react');
  assert.equal(await kind('Local'), 'native');
  assert.equal(await kind('Button', 'src/ui/deep.js'), 'react', 'two barrels deep');
  assert.equal(await kind('Missing'), 'native');
});

test('an import cycle between barrels terminates', async () => {
  const p = project({
    'src/a.js': "export * from './b.js';\nexport function A() {}",
    'src/b.js': "export * from './a.js';\nexport function B() {}",
  });
  const c = p.classifier();
  assert.equal(await c.exportIsReact(p.at('src/a.js'), 'Nope'), false);
});

// --- what the JSX becomes ---

function lower(code, opts, file = '/app/src/x.jsx') {
  const ast = babel.parseSync(code, { filename: file, configFile: false, babelrc: false, parserOpts: { plugins: ['jsx'] } });
  const changed = lowerJsx(babel, ast, { reactFile: false, reactTags: new Set(), nativeTags: new Set(), ...opts });
  return { changed, code: babel.transformFromAstSync(ast, code, { configFile: false, babelrc: false }).code };
}

test('a native file: a React tag becomes an island with its whole subtree; the rest stays JSX', () => {
  const { changed, code } = lower(`
import { BarChart, Bar } from 'recharts';
import { Panel } from './Panel.jsx';
function Local() { return <p />; }
export function App() {
  return (
    <main class="m">
      <h1>{n()}</h1>
      <BarChart data={rows()} width={300}>
        <Bar dataKey="v" />
        <Panel title={t()}><b>{n()}</b></Panel>
        <Local />
        <>{items().map((i) => <li key={i.id}>{i.name}</li>)}</>
      </BarChart>
      <svg><BarChart /></svg>
    </main>
  );
}`, { reactTags: new Set(['BarChart', 'Bar']), nativeTags: new Set(['Panel']) });
  assert.equal(changed, true);
  const imported = code.match(/import \{([^}]*)\} from "what-react\/mixed";/)[1].split(',').map((x) => x.trim()).sort();
  assert.deepEqual(imported, ['Fragment as _Fragment', 'ReactIsland as _ReactIsland', 'createElement as _createElement', 'native as _native']);
  // The island's tag is an arrow the module defines, which what-compiler
  // calls as a plain function (no class component or tag held in a binding
  // to look for).
  assert.match(code, /const WhatReactIsland = _props => _ReactIsland\(_props\);/);
  // Native JSX around the island is untouched.
  assert.match(code, /<main class="m">\s*<h1>\{n\(\)\}<\/h1>/);
  assert.match(code, /<WhatReactIsland view=\{\(\) => _createElement\(BarChart, \{\s*"data": rows\(\),\s*"width": 300\s*\}/);
  assert.match(code, /_createElement\(Bar, \{\s*"dataKey": "v"\s*\}\)/);
  assert.match(code, /_createElement\(_native\(Panel\), \{\s*"title": t\(\)\s*\}, _createElement\("b", null, n\(\)\)\)/);
  assert.match(code, /_createElement\(_native\(Local\), null\)/, "the native file's own component");
  assert.match(code, /_createElement\(_Fragment, null, items\(\)\.map\(i => _createElement\("li", \{\s*"key": i\.id\s*\}, i\.name\)\)\)/);
  assert.match(code, /<svg><WhatReactIsland view=\{\(\) => _createElement\(BarChart, null\)\} svg \/><\/svg>/);
  assert.doesNotMatch(code, /<Bar\b|<Panel\b/);
});

test('a React tag in a native keyed list keeps its key on the island', () => {
  const { code } = lower(`export const L = () => <ul>{rows().map((r) => <Chip key={r.id} label={r.name} />)}</ul>;`, { reactTags: new Set(['Chip']) });
  assert.match(code, /rows\(\)\.map\(r => <WhatReactIsland key=\{r\.id\} view=\{\(\) => _createElement\(Chip, \{\s*"key": r\.id,\s*"label": r\.name\s*\}\)\} \/>\)/);
});

test('a native file without React tags is not changed', () => {
  const { changed } = lower('export const A = () => <div><Panel /></div>;', { nativeTags: new Set(['Panel']) });
  assert.equal(changed, false);
});

test('a React file: all JSX is createElement; a native import becomes a wrapper read at render', () => {
  const { code } = lower(`
import { useState } from 'react';
import { Counter } from './Counter.jsx';
import * as Kit from 'what-kit';
export function Old({ n }) {
  const [c, setC] = useState(0);
  return <div id="x" hidden {...rest} data-a="1&amp;2">
    hello
       world
    <Counter label={c} /><Kit.Tabs /><Old n={1} />
  </div>;
}`, { reactFile: true, nativeTags: new Set(['Counter', 'Kit']) });
  assert.match(code, /const _n\$Counter = _nativeRef\(\(\) => Counter, "Counter"\);/);
  assert.match(code, /const _n\$Kit_Tabs = _nativeRef\(\(\) => Kit\.Tabs, "Kit\.Tabs"\);/);
  assert.match(code, /_createElement\("div", \{\s*"id": "x",\s*"hidden": true,\s*\.\.\.rest,\s*"data-a": "1&2"\s*\}, "hello world"/);
  assert.match(code, /_createElement\(_n\$Counter, \{\s*"label": c\s*\}\)/);
  assert.match(code, /_createElement\(_n\$Kit_Tabs, null\)/);
  assert.match(code, /_createElement\(Old, \{\s*"n": 1\s*\}\)/, "the file's own components are React components");
  assert.doesNotMatch(code, /<div|<Counter/);
});

test('the plugin marks React files for what-compiler and leaves native files without React tags alone', async () => {
  const p = project({
    ...PACKAGES,
    'src/Old.jsx': "import { useState } from 'react';\nexport function Old() { return <div />; }",
    'src/Plain.jsx': "import { Tabs } from 'what-kit';\nexport const P = () => <Tabs />;",
    'src/Mixed.jsx': "import { Button } from 'ui-kit';\nexport const M = () => <section><Button /></section>;",
  });
  const plugin = mixedJsx();
  plugin.configResolved({ root: p.root });
  const ctx = { resolve: async (s, i) => ({ id: await p.resolve(s, i) }), environment: null };
  const run = (rel) => plugin.transform.call(ctx, fs.readFileSync(p.at(rel), 'utf8'), p.at(rel));
  const old = await run('src/Old.jsx');
  assert.ok(old.code.endsWith(REACT_SOURCE_MARKER));
  assert.match(old.code, /_createElement\("div", null\)/);
  assert.equal(await run('src/Plain.jsx'), null);
  const mixed = await run('src/Mixed.jsx');
  assert.match(mixed.code, /<section><WhatReactIsland view=\{\(\) => _createElement\(Button, null\)\} \/><\/section>/);
  assert.ok(!mixed.code.includes(REACT_SOURCE_MARKER));
});

// Found by the package matrix: framer-motion's <motion.div> and TanStack
// Table's <table.FlexRender> were read as the host elements "motion" and
// "table" with a property, so the tag was undefined.
test('a member tag whose object is lowercase is a component, never a host element (<motion.div>, <table.FlexRender>)', () => {
  const react = lower(`
import { motion } from 'ui-kit';
export const A = ({ table }) => <motion.div><table.FlexRender cell={1} /><table /></motion.div>;`, { reactFile: true });
  assert.match(react.code, /_createElement\(motion\.div, null, _createElement\(table\.FlexRender, \{\s*"cell": 1\s*\}\), _createElement\("table", null\)\)/);

  const native = lower(`
import { motion } from 'ui-kit';
export const A = () => <section><motion.div animate={x()} /><motion /></section>;`, { reactTags: new Set(['motion']) });
  assert.match(native.code, /<section><WhatReactIsland view=\{\(\) => _createElement\(motion\.div, \{\s*"animate": x\(\)\s*\}\)\} \/><motion \/><\/section>/, 'the member tag is an island; a bare lowercase tag stays a host element');
});

test('the plugin finds a React package behind a lowercase member tag in a native file', async () => {
  const p = project({
    ...PACKAGES,
    'node_modules/ui-kit/index.js': 'export const motion = { div() {} };',
    'src/Animated.jsx': "import { motion } from 'ui-kit';\nexport const A = () => <section><motion.div /></section>;",
  });
  const plugin = mixedJsx();
  plugin.configResolved({ root: p.root });
  const ctx = { resolve: async (s, i) => ({ id: await p.resolve(s, i) }), environment: null };
  const out = await plugin.transform.call(ctx, fs.readFileSync(p.at('src/Animated.jsx'), 'utf8'), p.at('src/Animated.jsx'));
  assert.match(out.code, /<section><WhatReactIsland view=\{\(\) => _createElement\(motion\.div, null\)\} \/><\/section>/);
});

test('a component made with a React package is React code where it is made: in the file, behind an export, a member of a React import', async () => {
  const p = project({
    ...PACKAGES,
    'node_modules/ui-kit/index.js': 'export default function styled() {}\nexport const lib = { Chart() {} };\nexport function create() {}',
    'src/styles.js': "import styled from 'ui-kit';\nexport const Fancy = styled.div`a`;\nexport default styled('span')({});",
    'src/charts.js': "import * as kit from 'ui-kit';\nexport const Chart = kit.lib;\nexport const Native = () => null;",
    'src/own.jsx': "import { signal } from 'what-framework';\nconst made = signal(0);\nexport const Counter = () => <i>{made()}</i>;",
  });
  const c = p.classifier();
  assert.equal(await c.exportIsReact(p.at('src/styles.js'), 'Fancy'), true, 'styled.div`…` exported by a file of the app');
  assert.equal(await c.exportIsReact(p.at('src/styles.js'), 'default'), true, "export default styled('span')({})");
  assert.equal(await c.exportIsReact(p.at('src/charts.js'), 'Chart'), true, 'a member of a React import');
  assert.equal(await c.exportIsReact(p.at('src/charts.js'), 'Native'), false, 'a function the file declares');
  const own = 'import styled from "ui-kit";\nimport { signal } from "what-framework";\nconst Button = styled.button`x`;\nconst Big = styled(Button)`y`;\nconst Alias = Button;\nconst count = signal(0);';
  for (const name of ['Button', 'Big', 'Alias']) assert.equal(await c.bindingIsReact(p.at('src/x.jsx'), own, name), true, name);
  assert.equal(await c.bindingIsReact(p.at('src/x.jsx'), own, 'count'), false, "a What signal is no React component");
  // In development, what such a component is made from is in the file's
  // signature: an edit that makes it another way reloads the page.
  const styles = p.at('src/styles.js');
  const sig = (code) => c.signature(styles, "import styled from 'ui-kit';\nimport { mine } from './mine.js';\n" + code);
  assert.notEqual(sig('export const Fancy = styled.div`a`;'), sig('export const Fancy = mine.div`a`;'), 'a component made from another import');
  assert.notEqual(sig("export default styled('span')({});"), sig("export default mine('span')({});"), 'the default export');
  assert.equal(sig('export const Fancy = styled.div`a`;'), sig('export const Fancy = styled.section`b`;'), 'made by the same import');
  assert.equal(sig('export const count = mine(0);'), sig('export const count = mine(1);'));
});

test('inside React code, a native component named as a value is wrapped; other uses of the name are not', () => {
  const { code } = lower(`
import { Grid } from 'ui-kit';
function Cell(props) { return <i>{props.v}</i>; }
export function App() {
  const Local = () => null;
  return <Grid cell={Cell} first={Cell({ v: 1 })} kind={typeof Cell} name={Cell.name} local={Local} list={[Cell]} />;
}`, { reactTags: new Set(['Grid']), nativeValues: new Set(['Cell', 'Local']) });
  assert.match(code, /"cell": _nativeValue\(Cell\)/);
  assert.match(code, /"list": \[_nativeValue\(Cell\)\]/);
  assert.match(code, /"first": Cell\(\{/, 'a call of it');
  assert.match(code, /"kind": typeof Cell/, 'typeof it');
  assert.match(code, /"name": Cell\.name/, 'a member of it');
  assert.match(code, /"local": Local/, 'a local binding of the same kind is not the module one');
});

test('JSX in the arguments of a React package\'s function is React elements; JSX in any other call stays native', () => {
  const { code } = lower(`
import { toast } from 'ui-kit';
import { mount, Show } from 'what-framework';
function Count() { return <b />; }
export const notify = () => toast.custom((t) => <p id={t.id}>hi <Count /></p>);
export const plain = () => toast(<span>x</span>);
mount(<main><Show when={1}>{() => <i />}</Show></main>, '#app');`, { reactCalls: new Set(['toast']), nativeTags: new Set(['Count']) });
  assert.match(code, /toast\.custom\(t => _createElement\("p", \{\s*"id": t\.id\s*\}, "hi ", _createElement\(_native\(Count\), null\)\)\)/);
  assert.match(code, /toast\(_createElement\("span", null, "x"\)\)/);
  assert.match(code, /mount\(<main><Show when=\{1\}>\{\(\) => <i \/>\}<\/Show><\/main>, '#app'\)/, 'a native call keeps its JSX');
});

// Found by lane hmrr: on a cold dev server, modules transform at once, and
// a classification a transform started went on resolving its imports through
// whichever transform had started last, whose Vite context resolves nothing
// once its own hook is over (its active plugin has moved on): a React class
// component a React file imports was compiled as a native component.
test('concurrent transforms of a cold classifier each resolve through their own transform', async () => {
  const p = project({
    ...PACKAGES,
    'src/Ticker.jsx': "import { Component } from 'react';\nexport class Ticker extends Component { render() { return <b>tick</b>; } }",
    'src/Badge.jsx': "import { useState } from 'react';\nexport function Badge() { const [n] = useState(0); return <i>{n}</i>; }",
    'src/Shelf.jsx': "import { useState } from 'react';\nimport { Badge } from './Badge.jsx';\nimport { Ticker } from './Ticker.jsx';\nexport function Shelf() { useState(0); return <div><Badge /><Ticker /></div>; }",
    'src/Plain.jsx': "import { Badge } from './Badge.jsx';\nexport const Plain = () => <p><Badge /></p>;",
  });
  const plugin = mixedJsx();
  plugin.configResolved({ root: p.root, command: 'serve' });
  // A transform's context resolves while its hook runs, as Vite's does (its
  // `this.resolve` skips the plugin active on it, which has moved on after).
  // Shelf's first resolution waits, so Plain's transform starts and ends
  // in between.
  let release;
  const waiting = new Promise((r) => { release = r; });
  const context = (slow) => {
    const ctx = {
      active: true,
      environment: null,
      warn() {},
      async resolve(source, importer) {
        if (slow && source === './Badge.jsx') await waiting;
        return ctx.active ? { id: await p.resolve(source, importer) } : null;
      },
    };
    return ctx;
  };
  const run = async (rel, ctx) => {
    const out = await plugin.transform.call(ctx, fs.readFileSync(p.at(rel), 'utf8'), p.at(rel));
    ctx.active = false;
    return out;
  };
  const shelf = run('src/Shelf.jsx', context(true));
  await new Promise((r) => setTimeout(r, 0));
  const plain = await run('src/Plain.jsx', context(false));
  release();
  const out = await shelf;
  assert.match(plain.code, /WhatReactIsland view=\{\(\) => _createElement\(Badge, null\)\}/);
  assert.match(out.code, /_createElement\(Ticker, null\)/, 'the class component is React');
  assert.doesNotMatch(out.code, /nativeRef\(\(\) => Ticker/);
});

test('a server build bundles the React packages the app depends on, with their React dependencies', () => {
  const p = project({
    'package.json': { name: 'app', dependencies: { 'chart-kit': '1', 'plain-util': '1', 'cjs-react-thing': '1', 'what-router': '1' } },
    'node_modules/chart-kit/package.json': { name: 'chart-kit', type: 'module', peerDependencies: { react: '*' }, dependencies: { 'store-bindings': '1', 'tiny-cjs': '1' } },
    'node_modules/store-bindings/package.json': { name: 'store-bindings', module: 'index.mjs', peerDependencies: { react: '*' } },
    'node_modules/chart-kit/index.js': 'export default null;',
    'node_modules/store-bindings/index.mjs': 'export default null;',
    'node_modules/tiny-cjs/package.json': { name: 'tiny-cjs', main: 'index.js' },
    'node_modules/plain-util/package.json': { name: 'plain-util', type: 'module' },
    'node_modules/cjs-react-thing/package.json': { name: 'cjs-react-thing', main: 'index.js', peerDependencies: { react: '*' } },
    'node_modules/what-router/package.json': { name: 'what-router', type: 'module', dependencies: { 'what-core': '1' } },
  });
  assert.deepEqual(detectSsrReactPackages(p.root).sort(), ['chart-kit', 'store-bindings']);
});

test('the dev server names a React .tsx file without the pragma, unless its tsconfig sets jsxImportSource react', async () => {
  const p = project({
    ...PACKAGES,
    'package.json': { name: 'app' },
    'tsconfig.json': '{ "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "what-framework" } }',
    'src/Old.tsx': "import { useState } from 'react';\nexport function Old() { return <div />; }",
    'src/react/tsconfig.json': '{\n  // the referenced React project\n  "compilerOptions": { "jsx": "react-jsx", "jsxImportSource": "react" }\n}',
    'src/react/Card.tsx': "import { useState } from 'react';\nexport function Card() { return <div />; }",
  });
  const plugin = mixedJsx();
  plugin.configResolved({ root: p.root, command: 'serve' });
  const warnings = [];
  const ctx = { resolve: async (s, i) => ({ id: await p.resolve(s, i) }), environment: null, warn: (m) => warnings.push(m) };
  const run = (rel) => plugin.transform.call(ctx, fs.readFileSync(p.at(rel), 'utf8'), p.at(rel));
  await run('src/Old.tsx');
  await run('src/Old.tsx');
  await run('src/react/Card.tsx');
  assert.equal(warnings.length, 1, warnings.join('\n'));
  assert.match(warnings[0], /src\/Old\.tsx is a React file written in TypeScript/);
});
