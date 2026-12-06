// In `vite build` the plugin compiles in worker threads once a build has
// compiled WORKER_THRESHOLD modules inline (src/compile-pool.js). What a
// pooled compile returns, throws and prints must be what the inline compile
// returns, throws and prints.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import whatVitePlugin from '../src/vite-plugin.js';
import { WORKER_THRESHOLD, workerCount } from '../src/compile-pool.js';

const ROOT = '/proj';
const filler = (i) => [`export function C${i}() { return <div class="c">{${i}}</div>; }`, `${ROOT}/src/filler/c${i}.jsx`];

// A production build of `plugin`: buildStart, the filler modules that make
// the build large enough for the pool, then `files`, all in flight at once.
async function build(options, files, config = {}) {
  const plugin = whatVitePlugin(options);
  plugin.configResolved({ root: ROOT, command: 'build', ...config });
  plugin.buildStart();
  try {
    const fill = Array.from({ length: WORKER_THRESHOLD }, (_, i) => plugin.transform.call({}, ...filler(i)));
    const results = files.map(([code, id, transformOptions]) => {
      try {
        return Promise.resolve(plugin.transform.call({}, code, id, transformOptions)).then(
          (value) => ({ value }), (error) => ({ error }));
      } catch (error) {
        return Promise.resolve({ error });
      }
    });
    return { fill, results: await Promise.all(results) };
  } finally {
    await plugin.buildEnd();
  }
}

const FILES = [
  [`import { signal } from 'what-framework';\nexport function Counter() { const n = signal(0); return <button onClick={() => n(n() + 1)}>{n()}</button>; }`, `${ROOT}/src/Counter.jsx`],
  [`export function List(props) { return <ul>{props.items().map((it) => <li key={it.id}>{it.label}</li>)}</ul>; }`, `${ROOT}/src/List.jsx`],
  [`export function Page(props) { return <main><h1>{props.title}</h1><p>{props.body()}</p></main>; }`, `${ROOT}/src/Page.jsx`, { ssr: true }],
  [`type Props = { name: string };\nexport function Hello(props: Props) { return <p class="hello">Hello {props.name}</p>; }`, `${ROOT}/src/Hello.tsx`],
  [`import { action } from 'what-framework/server';\nexport const save = action(async (data) => data);\nexport const remove = action(async (id) => id);`, `${ROOT}/src/actions.js`],
];

describe('vite plugin: compile workers', () => {
  const saved = process.env.WHAT_COMPILER_WORKERS;
  afterEach(() => {
    if (saved === undefined) delete process.env.WHAT_COMPILER_WORKERS;
    else process.env.WHAT_COMPILER_WORKERS = saved;
  });

  it('compiles client, hydratable, SSR, TSX and server action modules in workers exactly as inline', async () => {
    delete process.env.WHAT_COMPILER_WORKERS;
    for (const config of [{}, { appType: 'custom' }]) {
      const inline = await build({ workers: false }, FILES, config);
      const pooled = await build({ workers: 2 }, FILES, config);
      for (let i = 0; i < FILES.length; i++) {
        assert.equal(pooled.results[i].error, undefined, `${FILES[i][1]} compiled`);
        assert.ok(pooled.results[i].value.code.length > 0);
        assert.deepEqual(pooled.results[i].value, inline.results[i].value, `${FILES[i][1]} (${JSON.stringify(config)})`);
      }
    }
  });

  it('throws the inline syntax error, with its code, loc and log line, from a pooled compile', async () => {
    delete process.env.WHAT_COMPILER_WORKERS;
    const broken = [[`export function Broken() { return <div>; }`, `${ROOT}/src/Broken.jsx`]];
    const logged = [];
    const original = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    let inline, pooled;
    try {
      inline = (await build({ workers: false }, broken)).results[0].error;
      pooled = (await build({ workers: 2 }, broken)).results[0].error;
    } finally {
      console.error = original;
    }
    assert.ok(pooled instanceof Error);
    for (const key of ['message', 'code', 'reasonCode', 'id', 'plugin']) assert.equal(pooled[key], inline[key], key);
    assert.deepEqual(pooled.loc, inline.loc);
    assert.deepEqual(pooled._loc, inline._loc);
    assert.match(pooled.message, /Broken\.jsx: Unterminated JSX contents/);
    assert.deepEqual(logged.filter((l) => l.includes('Broken.jsx')), [logged[0], logged[0]]);
    assert.match(logged[0], /^\[what\] Error transforming \/proj\/src\/Broken\.jsx:/);
  });

  it('fails the build on a server action id two pooled modules both declare', async () => {
    delete process.env.WHAT_COMPILER_WORKERS;
    const twice = [
      [`import { action } from 'what-framework/server';\nexport const save = action(async () => 1, { id: 'shared' });`, `${ROOT}/src/a.js`],
      [`import { action } from 'what-framework/server';\nexport const store = action(async () => 2, { id: 'shared' });`, `${ROOT}/src/b.js`],
    ];
    const original = console.error;
    console.error = () => {};
    try {
      const { results } = await build({ workers: 2 }, twice);
      const errors = results.map((r) => r.error).filter(Boolean);
      assert.equal(errors.length, 1);
      assert.equal(errors[0].code, 'ERR_DUPLICATE_ACTION_ID');
      assert.match(errors[0].message, /Duplicate server action ID "shared"\. First declared by "(save|store)" at src\/[ab]\.js:2:\d+; conflicts with "(store|save)"/);
      // The code frame Babel builds at the call, as inline. Babel colours it
      // when the terminal takes colour, as CI's does.
      assert.match(stripVTControlCharacters(errors[0].message), /> 2 \| export const/);
    } finally {
      console.error = original;
    }
  });

  it('prints the compiler diagnostics a pooled compile reports, on the main thread', async () => {
    delete process.env.WHAT_COMPILER_WORKERS;
    const unkeyed = [[`export function L(props) { return <ul>{props.items().map((it) => <li>{it}</li>)}</ul>; }`, `${ROOT}/src/Unkeyed.jsx`]];
    const capture = async (options) => {
      const warned = [];
      const original = console.warn;
      console.warn = (...args) => warned.push(args.join(' '));
      try {
        const { results } = await build(options, unkeyed);
        assert.equal(results[0].error, undefined);
      } finally {
        console.warn = original;
      }
      return warned.filter((w) => w.includes('Unkeyed.jsx'));
    };
    const inline = await capture({ workers: false });
    assert.equal(inline.length, 1);
    assert.match(inline[0], /ERR_MISSING_KEY/);
    assert.deepEqual(await capture({ workers: 2 }), inline);
  });

  it('compiles inline with workers: false or WHAT_COMPILER_WORKERS=0, and below the threshold', async () => {
    // The hook returns a promise only for a pooled compile.
    const plugin = (options, env) => {
      if (env === undefined) delete process.env.WHAT_COMPILER_WORKERS;
      else process.env.WHAT_COMPILER_WORKERS = env;
      const p = whatVitePlugin(options);
      p.configResolved({ root: ROOT, command: 'build' });
      p.buildStart();
      for (let i = 0; i < WORKER_THRESHOLD; i++) assert.ok(!(p.transform.call({}, ...filler(i)) instanceof Promise));
      const last = p.transform.call({}, ...filler(WORKER_THRESHOLD));
      return { pooled: last instanceof Promise, last, end: () => p.buildEnd() };
    };
    for (const [options, env, expected] of [
      [{ workers: 2 }, undefined, true],
      [{ workers: false }, undefined, false],
      [{ workers: 2 }, '0', false],
      [{ workers: false }, '2', true],
    ]) {
      const run = plugin(options, env);
      assert.equal(run.pooled, expected, `${JSON.stringify(options)} WHAT_COMPILER_WORKERS=${env}`);
      await run.last;
      await run.end();
    }
    assert.equal(workerCount(undefined, '3'), 3);
    assert.equal(workerCount(4, '0'), 0);
    assert.equal(workerCount(false, ''), 0);
    assert.equal(workerCount(3, ''), 3);
    // The default leaves a core to the bundler and stops at 4 workers.
    assert.equal(workerCount(undefined, ''), Math.max(0, Math.min(4, os.availableParallelism() - 1)));
    assert.equal(workerCount(true, ''), workerCount(undefined, ''));
    assert.throws(() => workerCount(undefined, 'many'), /WHAT_COMPILER_WORKERS must be a whole number/);
    assert.throws(() => workerCount(-1, ''), /takes false or a whole number/);
  });
});

// A real `vite build` (the repo's Vite) of an app large enough for the pool:
// the output equals the inline build's, and the process exits on its own.
describe('vite build with compile workers', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repo = path.resolve(here, '../../..');

  it('writes the inline output and exits promptly, twice in one process', () => {
    const app = fs.mkdtempSync(path.join(os.tmpdir(), 'what-pool-'));
    try {
      fs.mkdirSync(path.join(app, 'src'));
      const count = WORKER_THRESHOLD + 40;
      const imports = [];
      for (let i = 0; i < count; i++) {
        fs.writeFileSync(path.join(app, 'src', `c${i}.jsx`), `import { signal } from 'what-framework';\nexport function C${i}() { const n = signal(${i}); return <button class="c${i}" onClick={() => n(n() + 1)}>{n()}</button>; }\n`);
        imports.push(`import { C${i} } from './c${i}.jsx';`);
      }
      fs.writeFileSync(path.join(app, 'src', 'main.jsx'), `import { mount } from 'what-framework';\n${imports.join('\n')}\nmount(<div>${Array.from({ length: count }, (_, i) => `<C${i} />`).join('')}</div>, '#app');\n`);
      fs.writeFileSync(path.join(app, 'index.html'), '<!doctype html><div id="app"></div><script type="module" src="/src/main.jsx"></script>\n');
      const script = `
        import { build } from 'vite';
        import what from ${JSON.stringify(path.join(repo, 'packages/compiler/src/vite-plugin.js'))};
        const alias = [
          { find: /^what-framework\\/render$/, replacement: ${JSON.stringify(path.join(repo, 'packages/what/src/render.js'))} },
          { find: /^what-framework$/, replacement: ${JSON.stringify(path.join(repo, 'packages/what/src/index.js'))} },
        ];
        for (const outDir of ['dist-a', 'dist-b']) {
          await build({ root: ${JSON.stringify(app)}, logLevel: 'silent', resolve: { alias }, plugins: [what({ prodBundles: false })], build: { outDir, minify: false } });
        }
        console.log('built');
      `;
      const run = (env) => spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: repo, encoding: 'utf8', timeout: 60_000, env: { ...process.env, ...env },
      });
      const pooled = run({ WHAT_COMPILER_WORKERS: '2' });
      assert.equal(pooled.status, 0, pooled.stderr);
      assert.match(pooled.stdout, /built/);
      const inlineDir = path.join(app, 'dist-a');
      const pooledFiles = snapshot(inlineDir);
      assert.deepEqual(snapshot(path.join(app, 'dist-b')), pooledFiles, 'the second build in the process writes the same output');
      const inline = run({ WHAT_COMPILER_WORKERS: '0' });
      assert.equal(inline.status, 0, inline.stderr);
      assert.deepEqual(snapshot(inlineDir), pooledFiles, 'pooled output equals inline output');
    } finally {
      fs.rmSync(app, { recursive: true, force: true });
    }
  });
});

function snapshot(dir) {
  const out = {};
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) {
      const file = path.join(entry.parentPath, entry.name);
      out[path.relative(dir, file)] = fs.readFileSync(file, 'utf8');
    }
  }
  return out;
}
