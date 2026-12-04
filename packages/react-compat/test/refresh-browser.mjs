// Fast Refresh in a real browser. Vite's dev server serves two apps written
// here: a mixed one (what-compiler's what() plus reactCompat(): a native page
// with React islands, and a React file that renders a native component) and
// a full-compat one (reactCompat() alone: createRoot at the top). The test
// edits their React files on disk and checks that each edit renders in place
// with the state kept or started again as Fast Refresh's rules say, with no
// reload (a value set on `window` survives). Other apps change a component's
// JSX runtime and check that a reload picks up its importer's new transform.
//
//   node packages/react-compat/test/refresh-browser.mjs                 Chromium, WebKit and Firefox
//   node packages/react-compat/test/refresh-browser.mjs --browser=webkit
//   WHAT_REFRESH_PORT=12600 ...   the dev servers' ports, counting up from it (default: any free port)
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const require = createRequire(path.join(repo, 'package.json'));
const { createServer } = await import(require.resolve('vite'));
const what = (await import(path.join(repo, 'packages/compiler/src/vite-plugin.js'))).default;
const { reactCompat } = await import(path.join(repo, 'packages/react-compat/src/vite-plugin.js'));
const playwright = require('playwright');

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const browsers = arg('browser', 'chromium,webkit,firefox').split(',');
const TIMEOUT = Number(arg('timeout', 20000));
let port = Number(process.env.WHAT_REFRESH_PORT || 0);
// Inside the repo (dist/ is ignored by git), so the apps resolve the
// workspace's packages as an app of the workspace does.
const runDir = path.join(here, 'fixtures', 'dist', `refresh-${process.pid}-${Date.now().toString(36)}`);

// =====================================================================
// The apps' files. Each function is a file's source; its arguments are the
// edits the test makes.
// =====================================================================

const counter = ({ label = 'count', hook = '', fail = false, reset = false, after = '' } = {}) => `${reset ? '// @refresh reset\n' : ''}import { useState, useReducer, useRef, useMemo } from 'react';
import { Badge } from './Badge.jsx';

export function Counter() {
  ${hook}
  const [n, setN] = useState(0);
  const [total, add] = useReducer((sum, step) => sum + step, 0);
  const renders = useRef(0);
  renders.current++;
  ${fail ? "throw new Error('refresh-boom: the edit broke Counter');" : ''}
  return (
    <p>
      <button id="counter" onClick={() => { setN(n + 1); add(2); }}>{'${label} ' + n + ' ' + total}</button>
      <Badge />
    </p>
  );
}
${after}`;

// A React file that exports a value as well as a component: not a refresh
// boundary, so the files that import it take its update.
const badge = ({ tone = 'calm' } = {}) => `import { memo } from 'react';

export const tone = '${tone}';
export const Badge = memo(function Badge() {
  return <em id="badge">{tone}</em>;
});
`;

const ticker = ({ label = 'tick' } = {}) => `import { Component } from 'react';

export class Ticker extends Component {
  constructor(props) {
    super(props);
    this.state = { n: 0 };
  }
  render() {
    return <button id="ticker" onClick={() => this.setState({ n: this.state.n + 1 })}>{'${label} ' + this.state.n}</button>;
  }
}
`;

const wrapped = ({ label = 'fancy' } = {}) => `import { useState, memo, forwardRef } from 'react';

export const Fancy = memo(function Fancy() {
  const [n, setN] = useState(0);
  return <button id="fancy" onClick={() => setN(n + 1)}>{'${label} ' + n}</button>;
});

export const Field = forwardRef(function Field(props, ref) {
  const [v, setV] = useState('initial');
  return <input id="field" ref={ref} data-label="${label}" data-v={v} onClick={() => setV('clicked')} readOnly />;
});
`;

const boundary = () => `import { Component } from 'react';

export class Boundary extends Component {
  constructor(props) {
    super(props);
    this.state = { failed: false };
  }
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? <strong id="fallback">fallback</strong> : this.props.children;
  }
}
`;

const fragile = ({ label = 'fragile', fail = false } = {}) => `import { useState } from 'react';

export function Fragile() {
  const [n, setN] = useState(0);
  ${fail ? "throw new Error('fragile-boom: caught by the boundary');" : ''}
  return <button id="fragile" onClick={() => setN(n + 1)}>{'${label} ' + n}</button>;
}
`;

const shelf = () => `import { useRef, useEffect } from 'react';
import { Boundary } from './Boundary.jsx';
import { Fragile } from './Fragile.jsx';
import { Ticker } from './Ticker.jsx';
import { Fancy, Field } from './Wrapped.jsx';

export function Shelf() {
  const field = useRef(null);
  useEffect(() => { window.fieldRef = field; }, []);
  return (
    <div id="shelf">
      <Boundary><Fragile /></Boundary>
      <Ticker />
      <Fancy />
      <Field ref={field} />
    </div>
  );
}
`;

// A tree an error empties outside a refresh: a click lights the fuse, whose
// render throws with no boundary above it.
const bomb = () => `import { useState } from 'react';
import { Fuse } from './Fuse.jsx';

export function Bomb() {
  const [lit, setLit] = useState(false);
  return <p id="bomb-box"><button id="bomb" onClick={() => setLit(true)}>bomb</button><Fuse lit={lit} /></p>;
}
`;

const fuse = ({ fixed = false } = {}) => `import { useRef } from 'react';

export function Fuse({ lit }) {
  useRef(null);
  ${fixed ? '' : "if (lit) throw new Error('fuse-boom: no boundary takes it');"}
  return <em id="fuse">{lit ? 'defused' : 'unlit'}</em>;
}
`;

// An effect and a memo whose code an edit changes: React's Fast Refresh runs
// the effect again (the last run's cleanup first) and makes the memo again.
const effects = ({ v = 1 } = {}) => `import { useState, useMemo, useEffect } from 'react';

export function Effects() {
  const [n, setN] = useState(0);
  const memo = useMemo(() => 'memo-${v}', []);
  useEffect(() => {
    window.effects.push('effect-${v}');
    return () => window.effects.push('cleanup-${v}');
  }, []);
  return <button id="effects" onClick={() => setN(n + 1)}>{memo + ' ' + n}</button>;
}
`;

// A component with no name, which React keeps no state for: an edit mounts
// it fresh, and nothing else. Its file is not a refresh boundary.
const anon = ({ label = 'anon' } = {}) => `import { useState } from 'react';

export default () => {
  const [n, setN] = useState(0);
  return <button id="anon" onClick={() => setN(n + 1)}>{'${label} ' + n}</button>;
};
`;

// The default export a higher-order component made: it keeps its state.
const hoc = ({ label = 'hoc' } = {}) => `import { useState } from 'react';

const withFrame = (C) => (props) => <span className="frame"><C {...props} /></span>;
function Framed() {
  const [n, setN] = useState(0);
  return <button id="hoc" onClick={() => setN(n + 1)}>{'${label} ' + n}</button>;
}
export default withFrame(Framed);
`;

// A React file the native page imports a component of, which also exports
// a value: not a refresh boundary, so the page takes its update, and the
// component it renders keeps its state.
const tag = ({ label = 'tag' } = {}) => `import { useState } from 'react';

export const TAG_KIND = '${label}';
export function Tag() {
  const [n, setN] = useState(0);
  return <button id="tag" onClick={() => setN(n + 1)}>{TAG_KIND + ' ' + n}</button>;
}
`;

const SHARED = {
  'src/Effects.jsx': effects(),
  'src/Anon.jsx': anon(),
  'src/Hoc.jsx': hoc(),
  'src/Bomb.jsx': bomb(),
  'src/Fuse.jsx': fuse(),
  'src/Counter.jsx': counter(),
  'src/Badge.jsx': badge(),
  'src/Ticker.jsx': ticker(),
  'src/Wrapped.jsx': wrapped(),
  'src/Boundary.jsx': boundary(),
  'src/Fragile.jsx': fragile(),
  'src/Shelf.jsx': shelf(),
};

const html = '<!doctype html><html><body><div id="main"></div><script type="module" src="/src/main.jsx"></script></body></html>';

// A React file that renders a native component (a native file's).
const panel = ({ label = 'panel' } = {}) => `import { useState } from 'react';
import { NativeTally } from './NativeTally.jsx';

export function Panel() {
  const [n, setN] = useState(0);
  return (
    <section id="panel">
      <button id="panel-btn" onClick={() => setN(n + 1)}>{'${label} ' + n}</button>
      <NativeTally />
    </section>
  );
}
`;

const MIXED = {
  'index.html': html,
  ...SHARED,
  'src/main.jsx': "import { mount } from 'what-framework';\nimport { Page } from './Page.jsx';\n\nwindow.effects = [];\nmount(<Page />, '#main');\nwindow.ready = true;\n",
  // A native page: its own state, and React islands.
  'src/Page.jsx': `import { signal } from 'what-framework';
import { Counter } from './Counter.jsx';
import { Panel } from './Panel.jsx';
import { Shelf } from './Shelf.jsx';
import { Bomb } from './Bomb.jsx';
import { Effects } from './Effects.jsx';
import Anon from './Anon.jsx';
import Hoc from './Hoc.jsx';
import { Tag } from './Tag.jsx';

export function Page() {
  const n = signal(0);
  return (
    <main>
      <button id="native-page" onClick={() => n(n() + 1)}>page {n()}</button>
      <Counter />
      <Panel />
      <Shelf />
      <Bomb />
      <Effects />
      <Anon />
      <Hoc />
      <Tag />
    </main>
  );
}
`,
  'src/Tag.jsx': tag(),
  'src/NativeTally.jsx': "import { signal } from 'what-framework';\n\nexport function NativeTally() {\n  const t = signal(0);\n  return <button id=\"tally\" onClick={() => t(t() + 1)}>tally {t()}</button>;\n}\n",
  'src/Panel.jsx': panel(),
};

const app = ({ label = 'app', hook = '' } = {}) => `import { useState, useId } from 'react';
import { Counter } from './Counter.jsx';
import { Shelf } from './Shelf.jsx';
import { Bomb } from './Bomb.jsx';
import { Effects } from './Effects.jsx';
import Anon from './Anon.jsx';
import Hoc from './Hoc.jsx';

export function App() {
  ${hook}
  const [n, setN] = useState(0);
  return (
    <main>
      <button id="app" onClick={() => setN(n + 1)}>{'${label} ' + n}</button>
      <Counter />
      <Shelf />
      <Bomb />
      <Effects />
      <Anon />
      <Hoc />
    </main>
  );
}
`;

const COMPAT = {
  'index.html': html,
  ...SHARED,
  'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport { App } from './App.jsx';\n\nwindow.effects = [];\ncreateRoot(document.getElementById('main')).render(<App />);\nwindow.ready = true;\n",
  'src/App.jsx': app(),
};

const nativeSwitch = `import { signal } from 'what-framework';
import { useCount } from './useCount.js';
export function Switch() {
  const n = signal(0);
  return <button id="switch" onClick={() => n(n() + 1)}>native {n()}</button>;
}
`;
const reactSwitch = `import { useState } from 'react';
export function Switch() {
  const [n, setN] = useState(0);
  return <button id="switch" onClick={() => setN(n + 1)}>React {n}</button>;
}
`;
const hookSwitch = nativeSwitch.replace('const n = signal(0);', 'const [n, setN] = useCount();')
  .replace('n(n() + 1)}>native {n()}', 'setN(n + 1)}>React {n}');

function switchApp(from, to, before, after, edited = 'src/Switch.jsx') {
  return {
    files: {
      'index.html': html,
      'src/main.jsx': `import { mount } from 'what-framework';
import { Switch } from './barrel.js';
mount(<Switch />, '#main');
window.ready = true;
`,
      'src/barrel.js': "export { Switch } from './Switch.jsx';\n",
      'src/Switch.jsx': before,
      'src/useCount.js': "import { useState } from 'react';\nexport const useCount = () => useState(0);\n",
    },
    plugins: () => [what(), reactCompat()],
    clicks: ['switch'],
    ready: shows({ switch: `${from} 1` }),
    steps: [{
      name: `a file switches from ${from} to ${to} through a barrel`,
      file: edited,
      source: after,
      reload: true,
      island: to === 'React',
      until: shows({ switch: `${to} 0` }),
      clicksAfter: ['switch'],
      then: shows({ switch: `${to} 1` }),
    }],
  };
}

const nativeHook = `import { signal } from 'what-framework';
export function useCount() {
  const n = signal(0);
  return [() => 'native ' + n(), () => n(n() + 1)];
}
`;
const reactHook = `import { useState } from 'react';
export function useCount() {
  const [n, setN] = useState(0);
  return [() => 'React ' + n, () => setN(n + 1)];
}
`;

function helperSwitchApp(from, to, before, after, extension) {
  const helper = `src/useCount.${extension}`;
  const spec = switchApp(from, to, '', after, helper);
  Object.assign(spec.files, {
    'src/Switch.jsx': `import { useCount } from './hooks.js';
export function Switch() {
  const [label, increment] = useCount();
  return <button id="switch" onClick={increment}>{label()}</button>;
}
`,
    'src/hooks.js': `export { useCount } from './useCount.${extension}';\n`,
    [helper]: before,
  });
  if (from === 'React') {
    spec.files['src/main.jsx'] = spec.files['src/main.jsx']
      .replace('mount(<Switch />', "import { Unrelated } from './Unrelated.jsx';\nmount(<main><Switch /><Unrelated /></main>");
    spec.files['src/Unrelated.jsx'] = 'export function Unrelated() { return <p id="unrelated">before</p>; }';
    spec.steps.unshift({
      name: 'an unrelated native component edit leaves React state intact',
      file: 'src/Unrelated.jsx',
      source: spec.files['src/Unrelated.jsx'].replace('>before<', '>after<'),
      until: shows({ unrelated: 'after', switch: 'React 1' }),
    }, {
      name: 'a same-runtime edit to the hook keeps React state',
      file: helper,
      source: reactHook.replace("'React '", "'tally '"),
      until: shows({ switch: 'tally 1' }),
      clicksAfter: ['switch'],
      then: shows({ switch: 'tally 2' }),
    });
  }
  return spec;
}

// =====================================================================
// The steps: an edit, and what the page shows once it has taken it.
// =====================================================================

const text = (id) => `document.getElementById(${JSON.stringify(id)})?.textContent`;
const shows = (expected) => Object.entries(expected).map(([id, value]) => `${text(id)} === ${JSON.stringify(value)}`).join(' && ');

/**
 * @typedef {{ name: string, file?: string, source?: string, clicks?: string[], until?: string, logged?: RegExp, errors?: RegExp, clicksAfter?: string[], then?: string, reload?: boolean, island?: boolean }} Step
 * `logged`: what the page logs once it has taken the edit, when nothing on it changes.
 * `errors`: the errors the edit makes the page report (accepted while it and the next step run).
 * Firefox writes an Error that Vite's client logs as `[vite] Error` or `[vite] JSHandle@object`.
 */

/** @returns {Step} The first edit: Counter's label, its hooks the same. `top`: what stays as it is around it. */
const sameHooks = (top) => ({ name: 'the same hooks: Counter keeps its useState, useReducer and useRef state', file: 'src/Counter.jsx', source: counter({ label: 'clicks' }), until: shows({ counter: 'clicks 2 4', ...top }) });

/** @returns {Step[]} Edits React's Fast Refresh renders by its own rules, with `kept`: what stays as it is around them. */
const reactRules = (kept) => [
  { name: 'an edited effect runs, after the last run\'s cleanup, and an edited memo is made again: their deps count as changed', file: 'src/Effects.jsx', source: effects({ v: 2 }), until: `${shows({ effects: 'memo-2 1', ...kept })} && window.effects.join() === 'effect-1,cleanup-1,effect-2'` },
  { name: 'a component with no name mounts fresh, and the components beside it keep their state', file: 'src/Anon.jsx', source: anon({ label: 'nameless' }), until: shows({ anon: 'nameless 0', hoc: 'hoc 1', effects: 'memo-2 1', ...kept }) },
  { name: 'the default export of a higher-order component keeps its state', file: 'src/Hoc.jsx', source: hoc({ label: 'framed' }), until: shows({ hoc: 'framed 1', anon: 'nameless 0', effects: 'memo-2 1', ...kept }) },
];

/** @returns {Step[]} The edits both apps make after it. `counted`: what Counter shows before them. */
const laterSteps = (top, counted) => [
  { name: 'a React file that also exports a value is not a boundary: its importer takes the update, with its state', file: 'src/Badge.jsx', source: badge({ tone: 'loud' }), until: shows({ badge: 'loud', counter: counted }) },
  { name: 'a hook added: Counter mounts fresh', file: 'src/Counter.jsx', source: counter({ label: 'clicks', hook: 'useMemo(() => 1, []);' }), until: shows({ counter: 'clicks 0 0', ...top }) },
  { name: '`// @refresh reset`: Counter mounts fresh with the same hooks', clicks: ['counter'], file: 'src/Counter.jsx', source: counter({ label: 'reset', hook: 'useMemo(() => 1, []);', reset: true }), until: shows({ counter: 'reset 0 0' }) },
  { name: 'a class component mounts fresh', file: 'src/Ticker.jsx', source: ticker({ label: 'tock' }), until: shows({ ticker: 'tock 0', fancy: 'fancy 1' }) },
  { name: 'memo and forwardRef refresh their inner component and keep its state and the ref', file: 'src/Wrapped.jsx', source: wrapped({ label: 'fancier' }), until: `${shows({ fancy: 'fancier 1' })} && document.getElementById('field').dataset.label === 'fancier' && document.getElementById('field').dataset.v === 'clicked' && window.fieldRef.current === document.getElementById('field')` },
  { name: 'a render error after an edit shows in the overlay', errors: /refresh-boom/, file: 'src/Counter.jsx', source: counter({ label: 'broken', hook: 'useMemo(() => 1, []);', fail: true }), until: "document.querySelector('vite-error-overlay')?.shadowRoot?.querySelector('.message-body')?.textContent.includes('refresh-boom') === true" },
  { name: 'the next good save recovers, without a reload', file: 'src/Counter.jsx', source: counter({ label: 'fixed', hook: 'useMemo(() => 1, []);' }), until: `${shows({ counter: 'fixed 0 0', ...top })} && document.querySelector('vite-error-overlay') === null` },
  // A page with native files has what-core's hot runtime, which reports the
  // compile error too (ERR_HOT_UPDATE_FAILED).
  { name: 'a syntax error shows in the overlay', errors: /Failed to reload|Internal Server Error|disallowed MIME type|dynamically imported module|Importing a module script failed|Failed to fetch|^console: \[vite\] (?:Error|JSHandle@object)$|^console: \[what\] ERR_HOT_UPDATE_FAILED The edit to \S+ was not applied: compiling it threw/, clicks: ['counter'], file: 'src/Counter.jsx', source: counter({ label: 'fixed', hook: 'useMemo(() => 1, []);' }).replace('</p>', '</q>'), until: "document.querySelector('vite-error-overlay') !== null" },
  { name: 'its fix refreshes, with the state kept', file: 'src/Counter.jsx', source: counter({ label: 'syntax', hook: 'useMemo(() => 1, []);' }), until: `${shows({ counter: 'syntax 1 2' })} && document.querySelector('vite-error-overlay') === null` },
  { name: 'a module that throws as it runs leaves the page as it was', errors: /eval-boom|Failed to reload|^console: \[vite\] (?:Error|JSHandle@object)$/, file: 'src/Counter.jsx', source: counter({ label: 'thrown', hook: 'useMemo(() => 1, []);', after: "throw new Error('eval-boom: the module threw as it ran');\n" }), logged: /Failed to reload/, until: shows({ counter: 'syntax 1 2' }) },
  { name: 'the next save that runs refreshes it, with the state kept', file: 'src/Counter.jsx', source: counter({ label: 'ran', hook: 'useMemo(() => 1, []);' }), until: shows({ counter: 'ran 1 2' }) },
  { name: 'an error from the edited component is caught by its boundary', errors: /fragile-boom/, file: 'src/Fragile.jsx', source: fragile({ fail: true }), until: shows({ fallback: 'fallback' }) },
  { name: 'the boundary retries after the next save', file: 'src/Fragile.jsx', source: fragile({ label: 'mended' }), until: `${shows({ fragile: 'mended 0' })} && document.getElementById('fallback') === null` },
  { name: 'an error no boundary takes, outside a refresh, empties the tree it was rendered in', errors: /fuse-boom/, clicks: ['bomb'], until: "document.getElementById('bomb-box') === null" },
  { name: 'the next save renders that tree again, with its state', file: 'src/Fuse.jsx', source: fuse({ fixed: true }), until: shows({ fuse: 'defused' }) },
];

const APPS = {
  'native-to-react': switchApp('native', 'React', nativeSwitch, reactSwitch),
  'native-to-react-hook': switchApp('native', 'React', nativeSwitch, hookSwitch),
  'react-to-native': switchApp('React', 'native', reactSwitch, nativeSwitch),
  'js-helper-to-react': helperSwitchApp('native', 'React', nativeHook, reactHook, 'js'),
  'ts-helper-to-native': helperSwitchApp('React', 'native', reactHook, nativeHook, 'ts'),
  mixed: {
    files: MIXED,
    plugins: () => [what(), reactCompat()],
    clicks: ['counter', 'counter', 'native-page', 'tally', 'panel-btn', 'ticker', 'fancy', 'field', 'fragile', 'effects', 'anon', 'hoc', 'tag'],
    ready: shows({ counter: 'count 2 4', 'native-page': 'page 1', tally: 'tally 1', 'panel-btn': 'panel 1', ticker: 'tick 1', fancy: 'fancy 1', fragile: 'fragile 1', effects: 'memo-1 1', anon: 'anon 1', hoc: 'hoc 1', tag: 'tag 1' }),
    steps: [
      sameHooks({ 'native-page': 'page 1', tally: 'tally 1' }),
      // Each React tag of the native page is an island of its own.
      ...reactRules({ counter: 'clicks 2 4', 'native-page': 'page 1', tally: 'tally 1', tag: 'tag 1' }),
      { name: 'the native page takes the update of a React file it renders a component of, and every island keeps its state', file: 'src/Tag.jsx', source: tag({ label: 'label' }), until: shows({ tag: 'label 1', counter: 'clicks 2 4', hoc: 'framed 1', effects: 'memo-2 1', 'native-page': 'page 1', tally: 'tally 1' }) },
      { name: 'a native child inside the edited React tree keeps its state and works', file: 'src/Panel.jsx', source: panel({ label: 'drawer' }), until: shows({ 'panel-btn': 'drawer 1', tally: 'tally 1' }), clicksAfter: ['tally'], then: shows({ tally: 'tally 2' }) },
      { name: 'the React islands inside the native page keep working', clicks: ['native-page', 'counter'], until: shows({ 'native-page': 'page 2', counter: 'clicks 3 6' }) },
      ...laterSteps({ 'native-page': 'page 2', tally: 'tally 2' }, 'clicks 3 6'),
    ],
  },
  compat: {
    files: COMPAT,
    plugins: () => [reactCompat()],
    clicks: ['app', 'counter', 'counter', 'ticker', 'fancy', 'field', 'fragile', 'effects', 'anon', 'hoc'],
    ready: shows({ app: 'app 1', counter: 'count 2 4', ticker: 'tick 1', fancy: 'fancy 1', fragile: 'fragile 1', effects: 'memo-1 1', anon: 'anon 1', hoc: 'hoc 1' }),
    steps: [
      { name: 'the component at the top of the root keeps its state', file: 'src/App.jsx', source: app({ label: 'top' }), until: shows({ app: 'top 1', counter: 'count 2 4' }) },
      sameHooks({ app: 'top 1' }),
      ...reactRules({ counter: 'clicks 2 4', app: 'top 1' }),
      ...laterSteps({ app: 'top 1' }, 'clicks 2 4'),
      { name: 'the component at the top of the root mounts fresh when its hooks change', file: 'src/App.jsx', source: app({ label: 'fresh', hook: 'useId();' }), until: shows({ app: 'fresh 0', counter: 'ran 0 0', ticker: 'tock 0' }) },
    ],
  },
};

// =====================================================================
// Run
// =====================================================================

function writeApp(dir, files) {
  for (const [rel, source] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
}

let failures = 0;
const results = [];

// Start-up is tried up to three times, each in a new copy of the app with a
// new dev server, before any edit: a cold dev server sometimes compiles a
// React component a React file imports as a native one (the mixed plugin's
// classifier gets no answer from Vite's resolver, also at 4c10ba18), and the
// page then cannot start the way the steps expect.
const STARTS = 3;

async function runApp(browserName, appName) {
  for (let attempt = 1; attempt <= STARTS; attempt++) {
    if (await runOnce(browserName, appName, attempt)) return;
  }
}

// One start of the app and, once it has started, its steps. False when it did
// not start and another attempt is left.
async function runOnce(browserName, appName, attempt) {
  const spec = APPS[appName];
  const dir = path.join(runDir, `${browserName}-${appName}-${attempt}`);
  writeApp(dir, spec.files);
  const log = console.log;
  console.log = () => {};
  const server = await createServer({
    configFile: false, root: dir, logLevel: 'error',
    plugins: spec.plugins(),
    cacheDir: path.join(dir, '.vite'),
    optimizeDeps: { noDiscovery: true, include: [] },
    server: {
      host: '127.0.0.1', port, strictPort: port !== 0,
      // The runner checks browser errors. Chokidar's default change throttle
      // can drop the next scripted save when the browser reacts within 50 ms.
      forwardConsole: false,
      watch: { awaitWriteFinish: { stabilityThreshold: 50, pollInterval: 10 } },
    },
  }).finally(() => { console.log = log; });
  if (port !== 0) port++;
  const browser = await playwright[browserName].launch();
  const problems = [];
  // What the dev server logs (the compile error of a step that writes one),
  // shown when a step fails.
  const serverLog = [];
  const error = console.error;
  console.error = (...args) => { serverLog.push(args.map(String).join(' ').slice(0, 400)); };
  try {
    await server.listen();
    const page = await browser.newPage();
    // What the page reported, apart from the errors a step causes on purpose
    // (its `errors`, while it or the next step runs).
    let at = -1;
    const reported = (text) => {
      const steps = spec.steps;
      const own = [steps[at], steps[at - 1]].some((step) => step && step.errors && step.errors.test(text));
      if (!own) problems.push(text.slice(0, 300));
    };
    /** @type {string[]} */
    const messages = [];
    page.on('pageerror', (e) => reported('pageerror: ' + String(e)));
    page.on('console', (m) => {
      messages.push(m.text());
      if (m.type() === 'error') reported('console: ' + m.text());
    });
    let loads = 0;
    page.on('load', () => { loads++; });
    try {
      await page.goto(`http://127.0.0.1:${server.httpServer.address().port}/`);
      await page.waitForFunction('window.ready === true', null, { timeout: TIMEOUT });
      await page.evaluate(() => { window.__kept = 'no reload'; });
      for (const id of spec.clicks) await page.click('#' + id, { timeout: TIMEOUT });
      await page.waitForFunction(spec.ready, null, { timeout: TIMEOUT });
    } catch (e) {
      const last = attempt === STARTS;
      if (last) failures++;
      const shown = await page.evaluate(() => document.getElementById('main')?.innerHTML.slice(0, 800)).catch(() => '(no page)');
      console.log(last ? 'FAIL' : 'retry', `${browserName} ${appName}: the app did not start (attempt ${attempt} of ${STARTS})`, '\n     ', String(e.message).split('\n')[0], '\n      page:', shown, '\n      reported:', problems.join('\n      '));
      return last;
    }

    // Counted from here: Firefox can report the blank page's load after the
    // listener is attached.
    const started = loads;
    for (const step of spec.steps) {
      at++;
      const name = `${browserName} ${appName}: ${step.name}`;
      try {
        for (const id of step.clicks || []) await page.click('#' + id, { timeout: TIMEOUT });
        const logged = messages.length;
        const reloaded = step.reload && page.waitForEvent('load', { timeout: TIMEOUT });
        if (step.file) fs.writeFileSync(path.join(dir, step.file), step.source);
        if (reloaded) await reloaded;
        if (step.logged) {
          const pattern = step.logged;
          for (const end = Date.now() + TIMEOUT; !messages.slice(logged).some((m) => pattern.test(m)); await new Promise((r) => setTimeout(r, 50))) {
            if (Date.now() > end) throw new Error(`the page never logged ${pattern}`);
          }
        }
        if (step.until) await page.waitForFunction(step.until, null, { timeout: TIMEOUT });
        for (const id of step.clicksAfter || []) await page.click('#' + id, { timeout: TIMEOUT });
        if (step.then) await page.waitForFunction(step.then, null, { timeout: TIMEOUT });
        if (step.island !== undefined) {
          const { code } = await server.transformRequest('/src/main.jsx');
          assert.equal(/\bReactIsland\b/.test(code), step.island, 'the unchanged importer uses the new runtime');
        }
        const kept = await page.evaluate(() => window.__kept);
        if (step.reload) {
          if (kept !== undefined || loads !== started + 1) throw new Error(`expected one reload (${loads - started} loads)`);
        } else if (kept !== 'no reload' || loads !== started) {
          throw new Error(`the page reloaded (${loads - started} loads)`);
        }
        console.log('ok  ', name);
        results.push({ name, ok: true });
      } catch (e) {
        failures++;
        const shown = await page.evaluate(() => document.getElementById('main')?.innerHTML.slice(0, 600)).catch(() => '(no page)');
        console.log('FAIL', name, '\n     ', String(e.message).split('\n')[0], '\n      page:', shown, '\n      dev server:', serverLog.slice(-3).join('\n      '));
        results.push({ name, ok: false });
      }
    }
    if (problems.length > 0) {
      failures++;
      console.log('FAIL', `${browserName} ${appName}: the page reported errors no step caused:\n      ${problems.join('\n      ')}`);
    }
    return true;
  } finally {
    console.error = error;
    await browser.close();
    await server.close();
  }
}

try {
  for (const browserName of browsers) {
    for (const appName of Object.keys(APPS)) await runApp(browserName, appName);
  }
} finally {
  fs.rmSync(runDir, { recursive: true, force: true });
  try {
    fs.rmdirSync(path.dirname(runDir));
  } catch {
    // Another run's apps are in it.
  }
}

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} steps passed in ${browsers.join(', ')}${failures ? `, ${failures} failure(s)` : ''}`);
process.exit(failures ? 1 : 0);
