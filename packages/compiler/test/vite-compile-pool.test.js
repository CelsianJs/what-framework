// In `vite build` the plugin compiles in worker threads once a build has
// compiled WORKER_THRESHOLD modules inline and a worker has loaded the
// compiler (src/compile-pool.js). What a pooled compile returns, throws and
// prints must be what the inline compile returns, throws and prints.

import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { Worker } from 'node:worker_threads';
import { transformSync } from '@babel/core';
import whatVitePlugin from '../src/vite-plugin.js';
import { WORKER_THRESHOLD, createCompilePool, workerCount } from '../src/compile-pool.js';

const ROOT = '/proj';
const filler = (i) => [`export function C${i}() { return <div class="c">{${i}}</div>; }`, `${ROOT}/src/filler/c${i}.jsx`];

// The hook returns a promise only for a pooled compile, and compiles inline
// until a worker has loaded the compiler. Feeds it filler modules, from
// number `from`, until the pool takes one.
function untilPooled(plugin, from) {
  for (let i = from; i < from + 20_000; i++) {
    const out = plugin.transform.call({}, ...filler(i));
    if (out instanceof Promise) return out;
  }
  throw new Error('the compile pool never took a module');
}

// A production build of `plugin`: buildStart, the filler modules that make
// the build large enough for the pool and keep the main thread compiling
// until a worker is ready, then `files`, all in flight at once.
async function build(options, files, config = {}) {
  const plugin = whatVitePlugin(options);
  plugin.configResolved({ root: ROOT, command: 'build', ...config });
  plugin.buildStart();
  try {
    const fill = Array.from({ length: WORKER_THRESHOLD }, (_, i) => plugin.transform.call({}, ...filler(i)));
    if (options.workers !== false) await untilPooled(plugin, WORKER_THRESHOLD);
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

  it('composes a module\'s inline input source map, inline and pooled', async () => {
    delete process.env.WHAT_COMPILER_WORKERS;
    // A module an earlier tool wrote, with its map inline: the output's map
    // points at that tool's source. The plugin skips Babel's search for an
    // input map only in a module that never spells sourceMappingURL.
    const earlier = transformSync('export function Mid() {\n  return <p class="mid">{1}</p>;\n}\n', {
      filename: '/elsewhere/original.jsx', sourceMaps: true, configFile: false, babelrc: false, parserOpts: { plugins: ['jsx'] },
    });
    const withMap = `${earlier.code}\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(JSON.stringify(earlier.map)).toString('base64')}\n`;
    const files = [[withMap, `${ROOT}/src/Mid.jsx`], [earlier.code, `${ROOT}/src/Plain.jsx`]];
    for (const options of [{ workers: false }, { workers: 2 }]) {
      const { results } = await build(options, files);
      assert.deepEqual(results[0].value.map.sources, ['original.jsx'], JSON.stringify(options));
      assert.deepEqual(results[1].value.map.sources, ['Plain.jsx'], JSON.stringify(options));
    }
  });

  it('compiles inline below the threshold, and on until a worker has loaded the compiler', async () => {
    delete process.env.WHAT_COMPILER_WORKERS;
    const plugin = whatVitePlugin({ workers: 2 });
    plugin.configResolved({ root: ROOT, command: 'build' });
    plugin.buildStart();
    try {
      // The module after the threshold starts the pool. No worker can have
      // loaded the compiler yet, so that module does not wait for one.
      for (let i = 0; i <= WORKER_THRESHOLD; i++) assert.ok(!(plugin.transform.call({}, ...filler(i)) instanceof Promise), `module ${i}`);
      const pooled = await untilPooled(plugin, WORKER_THRESHOLD + 1);
      assert.match(pooled.code, /_\$template\("<div class=c>"\)/);
    } finally {
      await plugin.buildEnd();
    }
  });

  it('never pools with workers: false or WHAT_COMPILER_WORKERS=0', async () => {
    const pools = async (options, env) => {
      if (env === undefined) delete process.env.WHAT_COMPILER_WORKERS;
      else process.env.WHAT_COMPILER_WORKERS = env;
      const p = whatVitePlugin(options);
      p.configResolved({ root: ROOT, command: 'build' });
      p.buildStart();
      try {
        if (workerCount(options.workers) > 0) return (await untilPooled(p, 0)) !== undefined;
        // Off: nothing is pooled, however long the build runs. The real
        // builds below count the workers such a build starts: none.
        for (let i = 0; i < WORKER_THRESHOLD + 300; i++) assert.ok(!(p.transform.call({}, ...filler(i)) instanceof Promise), `module ${i}`);
        return false;
      } finally {
        await p.buildEnd();
      }
    };
    for (const [options, env, expected] of [
      [{ workers: 2 }, undefined, true],
      [{ workers: false }, undefined, false],
      [{ workers: 2 }, '0', false],
      [{ workers: false }, '2', true],
    ]) {
      assert.equal(await pools(options, env), expected, `${JSON.stringify(options)} WHAT_COMPILER_WORKERS=${env}`);
    }
    assert.equal(workerCount(undefined, '3'), 3);
    assert.equal(workerCount(4, '0'), 0);
    assert.equal(workerCount(false, ''), 0);
    assert.equal(workerCount(3, ''), 3);
    // true leaves a core to the bundler and stops at 4 workers.
    const cores = os.availableParallelism();
    assert.equal(workerCount(true, ''), cores < 4 ? 0 : Math.min(4, cores - 1));
    assert.throws(() => workerCount(undefined, 'many'), /WHAT_COMPILER_WORKERS must be a whole number/);
    assert.throws(() => workerCount(-1, ''), /takes true, false or a whole number/);
  });

  it('starts no pool unless asked: the default is 0 on any core count', () => {
    const real = os.availableParallelism;
    try {
      for (const cores of [1, 2, 4, 8, 32]) {
        os.availableParallelism = () => cores;
        assert.equal(workerCount(undefined, ''), 0, `${cores} cores`);
      }
    } finally {
      os.availableParallelism = real;
    }
  });

  it('workers: true starts no pool with fewer than 4 available cores; a number or the variable still does', () => {
    const real = os.availableParallelism;
    try {
      for (const [cores, expected] of [[1, 0], [2, 0], [3, 0], [4, 3], [8, 4], [32, 4]]) {
        os.availableParallelism = () => cores;
        assert.equal(workerCount(true, ''), expected, `${cores} cores`);
      }
      os.availableParallelism = () => 2;
      assert.equal(workerCount(2, ''), 2);
      assert.equal(workerCount(undefined, '1'), 1);
    } finally {
      os.availableParallelism = real;
    }
  });
});

// A worker that stops while the build waits on it. The stand-ins start
// through the pool's own parameter: one never answers, one exits on its first
// job, one throws on it.
describe('compile pool: a worker that stops', () => {
  const standIn = (onMessage) => () => new Worker(
    `require('node:worker_threads').parentPort.on('message', () => { ${onMessage} });`, { eval: true });
  const silent = standIn('');
  const job = (name) => ({ code: '', filename: `${ROOT}/src/${name}.jsx`, sourceMaps: false, pluginOptions: {} });
  // `promise`, or false after five seconds: a wait a broken pool never ends
  // must fail the test, not hold the process open.
  const settled = (promise) => {
    let timer;
    return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, 5000, false); })])
      .finally(() => clearTimeout(timer));
  };

  for (const [title, dying, cause] of [
    ['exits', standIn('process.exit(7);'), 'exit code 7'],
    ['throws', standIn(`throw new Error('boom');`), 'boom'],
  ]) {
    it(`rejects every compile and ends the other workers when one ${title}`, async () => {
      const workers = [];
      const start = [dying, silent];
      const pool = createCompilePool(2, () => {
        const worker = start[workers.length]();
        workers.push(worker);
        return worker;
      });
      try {
        const exited = workers.map((worker) => new Promise((resolve) => worker.once('exit', resolve)));
        // a goes to the worker that stops, b to the one that never answers,
        // c waits in the queue.
        const results = await settled(Promise.allSettled(['a', 'b', 'c'].map((name) => pool.compile(job(name)))));
        assert.ok(results, 'every compile settles');
        for (const result of results) {
          assert.equal(result.status, 'rejected');
          assert.equal(result.reason, results[0].reason);
        }
        assert.equal(results[0].reason.message,
          `[what-compiler] The compile worker running ${ROOT}/src/a.jsx stopped (${cause}). Set WHAT_COMPILER_WORKERS=0 to compile on the main thread.`);
        assert.ok(await settled(Promise.all(exited)), 'the worker still holding b is ended with the build');
        await assert.rejects(pool.compile(job('d')), results[0].reason);
        await pool.close();
      } finally {
        for (const worker of workers) await worker.terminate();
      }
    });
  }
});

// Real builds with the repo's Vite, each in its own process, of an app large
// enough for the pool. The process must exit on its own: a worker left
// running, or one the pool still holds open, hangs it until the timeout.
describe('vite build with compile workers', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const repo = path.resolve(here, '../../..');
  // Enough modules past the threshold that some are still to compile when
  // the workers have loaded the compiler.
  const count = WORKER_THRESHOLD + 600;
  const component = (i, cls = `c${i}`) => `import { signal } from 'what-framework';\nexport function C${i}() { const n = signal(${i}); return <button class="${cls}" onClick={() => n(n() + 1)}>{n()}</button>; }\n`;

  function makeApp() {
    const app = fs.mkdtempSync(path.join(os.tmpdir(), 'what-pool-'));
    fs.mkdirSync(path.join(app, 'src'));
    const imports = [];
    for (let i = 0; i < count; i++) {
      fs.writeFileSync(path.join(app, 'src', `c${i}.jsx`), component(i));
      imports.push(`import { C${i} } from './c${i}.jsx';`);
    }
    fs.writeFileSync(path.join(app, 'src', 'main.jsx'), `import { mount } from 'what-framework';\n${imports.join('\n')}\nmount(<div>${Array.from({ length: count }, (_, i) => `<C${i} />`).join('')}</div>, '#app');\n`);
    fs.writeFileSync(path.join(app, 'index.html'), '<!doctype html><div id="app"></div><script type="module" src="/src/main.jsx"></script>\n');
    return app;
  }

  // The head of each build script. It counts the compile workers the process
  // starts, the ones still running and the modules sent to them, then loads
  // Vite and the plugin.
  const head = (app) => `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import workerThreads from 'node:worker_threads';
    const RealWorker = workerThreads.Worker;
    const running = new Set();
    let started = 0;
    let sent = 0;
    workerThreads.Worker = class extends RealWorker {
      constructor(file, options) {
        super(file, options);
        if (!String(file).endsWith('/compile-pool.js')) return;
        started++;
        running.add(this);
        this.on('exit', () => running.delete(this));
      }
      postMessage(...args) {
        if (running.has(this)) sent++;
        return super.postMessage(...args);
      }
    };
    syncBuiltinESMExports();
    const { build } = await import('vite');
    const { default: what } = await import(${JSON.stringify(path.join(repo, 'packages/compiler/src/vite-plugin.js'))});
    const root = ${JSON.stringify(app)};
    const alias = [
      { find: /^what-framework\\/render$/, replacement: ${JSON.stringify(path.join(repo, 'packages/what/src/render.js'))} },
      { find: /^what-framework$/, replacement: ${JSON.stringify(path.join(repo, 'packages/what/src/index.js'))} },
    ];
    const config = (outDir, extra = {}) => ({ root, logLevel: 'silent', resolve: { alias }, plugins: [...(extra.plugins || []), what({ prodBundles: false })], build: { outDir, minify: false, ...extra.build } });
  `;
  const run = (script, workers) => spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: repo, encoding: 'utf8', timeout: 60_000, env: { ...process.env, WHAT_COMPILER_WORKERS: workers },
  });
  const report = (result) => {
    assert.equal(result.status, 0, result.stderr || `ended by ${result.signal || result.error}`);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };

  it('writes the inline output and exits promptly, twice in one process', () => {
    const app = makeApp();
    try {
      const script = `${head(app)}
        for (const outDir of ['dist-a', 'dist-b']) await build(config(outDir));
        console.log(JSON.stringify({ started, running: running.size, pooled: sent > 0 }));
      `;
      assert.deepEqual(report(run(script, '2')), { started: 4, running: 0, pooled: true }, 'each build starts its own two workers, compiles in them and ends them');
      const inlineDir = path.join(app, 'dist-a');
      const pooledFiles = snapshot(inlineDir);
      assert.deepEqual(snapshot(path.join(app, 'dist-b')), pooledFiles, 'the second build in the process writes the same output');
      assert.deepEqual(report(run(script, '0')), { started: 0, running: 0, pooled: false });
      assert.deepEqual(snapshot(inlineDir), pooledFiles, 'pooled output equals inline output');
    } finally {
      fs.rmSync(app, { recursive: true, force: true });
    }
  });

  it('rebuilds in watch mode to the inline output, with no worker left between builds', () => {
    const app = makeApp();
    const edited = path.join(app, 'src', 'c5.jsx');
    try {
      // The first build, an edit to one module, the rebuild. Each finished
      // build is copied aside with the workers then running.
      const script = `${head(app)}
        const watcher = await build(config('dist', { build: { watch: {} } }));
        const builds = [];
        let poke;
        await new Promise((resolve, reject) => {
          watcher.on('event', (event) => {
            if (event.code === 'BUNDLE_END') event.result.close();
            if (event.code === 'ERROR') reject(event.error);
            if (event.code === 'START') clearInterval(poke);
            if (event.code !== 'END' || builds.length === 2) return;
            builds.push({ started, running: running.size, sent });
            fs.cpSync(root + '/dist', root + '/dist-' + builds.length, { recursive: true });
            if (builds.length === 2) return resolve();
            // Written again until the watcher reports the rebuild: an edit
            // made before the watcher is listening is one it never sees.
            const edit = () => fs.writeFileSync(${JSON.stringify(edited)}, ${JSON.stringify(component(5, 'edited'))});
            edit();
            poke = setInterval(edit, 250);
          });
        });
        clearInterval(poke);
        await watcher.close();
        console.log(JSON.stringify(builds));
      `;
      const pooled = report(run(script, '2'));
      assert.ok(pooled[0].started === 2 && pooled[0].sent > 0, 'the first build compiled in the pool');
      assert.deepEqual(pooled.map((b) => b.running), [0, 0], 'no worker outlives the build that started it');
      const first = snapshot(path.join(app, 'dist-1'));
      const second = snapshot(path.join(app, 'dist-2'));
      const holdsEdit = (files) => Object.values(files).some((text) => text.includes('edited'));
      assert.deepEqual([holdsEdit(first), holdsEdit(second)], [false, true], 'only the rebuild holds the edit');

      fs.writeFileSync(edited, component(5));
      for (const dir of ['dist', 'dist-1', 'dist-2']) fs.rmSync(path.join(app, dir), { recursive: true });
      assert.deepEqual(report(run(script, '0')).map((b) => b.started), [0, 0]);
      assert.deepEqual(snapshot(path.join(app, 'dist-1')), first, 'the pooled first build equals the inline one');
      assert.deepEqual(snapshot(path.join(app, 'dist-2')), second, 'the pooled rebuild equals the inline one');
    } finally {
      fs.rmSync(app, { recursive: true, force: true });
    }
  });

  it('fails with another plugin\'s error, ends its workers and exits', () => {
    const app = makeApp();
    try {
      // The other plugin throws on the first module it sees once a module
      // has gone to a worker, while pooled compiles are in flight.
      const script = `${head(app)}
        let thrown = false;
        const failing = { name: 'fails', transform() { if (sent > 0 && !thrown) { thrown = true; throw new Error('not the compiler'); } } };
        let message = null;
        try {
          await build(config('dist', { plugins: [failing] }));
        } catch (error) {
          message = error.message;
        }
        console.log(JSON.stringify({ message, started, running: running.size }));
      `;
      const failed = report(run(script, '2'));
      assert.match(failed.message, /not the compiler/);
      assert.deepEqual([failed.started, failed.running], [2, 0]);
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
