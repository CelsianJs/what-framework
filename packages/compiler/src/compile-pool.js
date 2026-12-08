/**
 * Compile workers for production builds (`what({ workers })`).
 *
 * In `vite build` the plugin's transform hook hands the Babel compile of each
 * module to a pool of worker threads once the build has compiled
 * WORKER_THRESHOLD modules inline, so a large app compiles on several cores
 * while a small one never starts a worker. A worker takes a few hundred
 * milliseconds to load the compiler, so the hook keeps compiling inline until
 * one has (`pool.warm`): no module waits for a worker to start. This one file
 * is both sides: the pool on the main thread, and the worker, which runs this
 * module again with WORKER_FLAG in its workerData.
 *
 * A worker returns the compile's code and map, `metadata.whatBuildsDom`, the
 * server action ids the compile reported (in order) and every line the
 * compiler printed through `console`. The main thread replays the action ids
 * into its registry and prints the lines, so duplicate ids and diagnostics
 * behave as they do inline. A compile that throws in a worker reports only
 * that it failed: the plugin compiles that module again on the main thread,
 * which throws the error the inline path throws (message, code, loc, code
 * frame), because a Babel error does not survive a structured clone.
 */
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import os from 'node:os';
import { format } from 'node:util';
import { compileNative, loadNativeCompiler } from './native.js';

/** @type {any} */
let babelTransformSync = null;
/** @type {any} */
let babelPlugin = null;

async function ensureBabel() {
  if (babelTransformSync && babelPlugin) return;
  const [babel, pluginMod] = await Promise.all([
    import('@babel/core'),
    import('./babel-plugin.js'),
  ]);
  babelTransformSync = babel.transformSync;
  babelPlugin = pluginMod.default;
}

const WORKER_FLAG = 'what-compiler:compile-worker';

// Modules a build compiles inline before it starts the pool, so a build of a
// few hundred modules never pays for starting workers. Measured on generated
// apps: at about 330 modules the pool tied on 8 cores for 35% more CPU time
// and lost on 2; at about 1,100 it built 10% faster on 8 cores.
export const WORKER_THRESHOLD = 512;
// Fewer available cores than this and `workers: true` starts no pool: one
// worker on 2 cores was slower than none at every size measured.
const MIN_CORES = 4;
// Pool size cap for `workers: true`. With the compile off it, the main thread
// spends a pooled build in the bundler (90% busy on the 1,063-module benchmark
// app), so workers past the first few wait for it: 4 built that app as fast as
// 7, and each worker holds its own Babel, about 90 MB at that app's peak.
const DEFAULT_CAP = 4;

/**
 * The pool size for a build: 0 compiles everything inline, and is the
 * default. The pool is opt-in because no app measured won enough wall time to
 * pay for its CPU: 10% faster for 39% more CPU at 1,100 modules on 8 cores, a
 * tie for 23% more at 1,063, and slower or tied below that.
 * `WHAT_COMPILER_WORKERS` (a whole number, 0 is off) overrides the option.
 * @param {boolean | number | undefined} option  what({ workers })
 * @param {string | undefined} env
 */
export function workerCount(option, env = process.env.WHAT_COMPILER_WORKERS) {
  if (env !== undefined && env.trim() !== '') {
    const n = Number(env);
    if (!Number.isInteger(n) || n < 0) {
      throw new TypeError(`[what-compiler] WHAT_COMPILER_WORKERS must be a whole number (0 compiles on the main thread), not "${env}".`);
    }
    return n;
  }
  if (option === undefined || option === false) return 0;
  if (option === true) {
    const cores = os.availableParallelism();
    return cores < MIN_CORES ? 0 : Math.min(DEFAULT_CAP, cores - 1);
  }
  if (!Number.isInteger(option) || option < 0) {
    throw new TypeError(`[what-compiler] what({ workers }) takes true, false or a whole number, not ${JSON.stringify(option)}.`);
  }
  return option;
}

/**
 * Babel looks for an input source map in every comment of the parsed file,
 * in two walks of the whole tree, unless told there is none. A source whose
 * text never spells `sourceMappingURL` has none to find.
 * @param {string} code
 */
export function inputSourceMapOption(code) {
  return code.includes('sourceMappingURL') ? {} : { inputSourceMap: false };
}

/**
 * The Babel options of a production compile, as the plugin's transform hook
 * builds them when it neither drives hot replacement nor strips types itself
 * (the only compiles the pool takes).
 */
export function productionCompileOptions(code, filename, sourceMaps, pluginOptions) {
  return {
    filename,
    sourceMaps,
    ...inputSourceMapOption(code),
    retainLines: false,
    configFile: false,
    babelrc: false,
    plugins: [[babelPlugin, pluginOptions]],
    parserOpts: { plugins: ['jsx', 'typescript'] },
  };
}

/**
 * Starts one compile worker: this module again, as the worker.
 * @param {{ flag: string, ready: Int32Array }} workerData
 */
function startCompileWorker(workerData) {
  return new Worker(new URL(import.meta.url), {
    workerData,
    // A worker inherits the process's flags but refuses --input-type (a
    // build started with `node --input-type=module -e`). A list passed
    // here is checked strictly, so pass one only to drop that flag.
    execArgv: process.execArgv.some((arg) => arg.startsWith('--input-type'))
      ? process.execArgv.filter((arg) => !arg.startsWith('--input-type'))
      : undefined,
  });
}

/**
 * @param {number} size
 * @param {(workerData: { flag: string, ready: Int32Array }) => Worker} [startWorker]  how the pool starts a worker
 */
export function createCompilePool(size, startWorker = startCompileWorker) {
  // How many workers have loaded the compiler. Shared memory, because the
  // main thread reads it between compiles, when its event loop is not
  // running and a message from a worker would not arrive.
  const ready = new Int32Array(new SharedArrayBuffer(4));
  /** @type {{ worker: Worker, task: any }[]} */
  const slots = [];
  /** @type {any[]} */
  const queue = [];
  /** @type {Error | null} */
  let failure = null;
  let closed = false;

  const pump = () => {
    for (const slot of slots) {
      if (queue.length === 0) return;
      if (slot.task !== null) continue;
      slot.task = queue.shift();
      // Hold the process open only while a worker has work: an idle pool
      // never keeps `vite build` from exiting.
      slot.worker.ref();
      slot.worker.postMessage(slot.task.job);
    }
  };

  const stop = (slot, cause) => {
    if (closed || failure !== null) return;
    const file = slot.task ? slot.task.job.filename : 'a module';
    failure = new Error(
      `[what-compiler] The compile worker running ${file} stopped (${cause}). ` +
      'Set WHAT_COMPILER_WORKERS=0 to compile on the main thread.',
    );
    const pending = [...slots.map((s) => s.task).filter(Boolean), ...queue.splice(0)];
    for (const s of slots) s.task = null;
    for (const task of pending) task.reject(failure);
    for (const s of slots) s.worker.terminate();
  };

  for (let i = 0; i < size; i++) {
    const worker = startWorker({ flag: WORKER_FLAG, ready });
    /** @type {{ worker: Worker, task: any }} */
    const slot = { worker, task: null };
    worker.unref();
    worker.on('message', (result) => {
      const task = slot.task;
      slot.task = null;
      worker.unref();
      if (task) task.resolve(result);
      pump();
    });
    worker.on('error', (/** @type {any} */ error) => stop(slot, error && error.message ? error.message : String(error)));
    worker.on('exit', (code) => stop(slot, `exit code ${code}`));
    slots.push(slot);
  }

  return {
    /** True once a worker has loaded the compiler: a compile sent now starts at once. */
    get warm() {
      return Atomics.load(ready, 0) > 0;
    },
    /**
     * @param {{ code: string, filename: string, sourceMaps: any, pluginOptions: object }} job
     * @returns {Promise<{ failed: true } | { failed: false, code: string | null, map: any, whatBuildsDom: boolean, actionIds: any[], diagnostics: [string, string][] }>}
     */
    compile(job) {
      if (failure !== null) return Promise.reject(failure);
      if (closed) return Promise.reject(new Error('[what-compiler] The compile pool is closed.'));
      return new Promise((resolve, reject) => {
        queue.push({ job, resolve, reject });
        pump();
      });
    },
    /** Ends every worker; resolves once they have exited. */
    async close() {
      if (closed) return;
      closed = true;
      const error = new Error('[what-compiler] The compile pool closed before the compile finished.');
      for (const task of [...slots.map((s) => s.task).filter(Boolean), ...queue.splice(0)]) task.reject(error);
      await Promise.all(slots.map((s) => s.worker.terminate()));
    },
  };
}

// --- The worker ---
if (!isMainThread && workerData && workerData.flag === WORKER_FLAG && parentPort) {
  const port = parentPort;
  /** @type {[string, string][]} */
  let printed = [];
  // The compiler prints its diagnostics with console; they travel back with
  // the result and the main thread prints them, so they never interleave
  // with the bundler's output.
  for (const method of /** @type {const} */ (['log', 'info', 'warn', 'error', 'debug'])) {
    console[method] = (...args) => { printed.push([method, format(...args)]); };
  }
  port.on('message', async ({ code, filename, sourceMaps, pluginOptions }) => {
    printed = [];
    const actionIds = [];
    if (pluginOptions?.native !== false && !pluginOptions?.devMetadata && !pluginOptions?.verbose) {
      const nativeResult = compileNative(code, {
        filename,
        generate: pluginOptions?.generate || 'dom',
        hydratable: Boolean(pluginOptions?.hydratable),
        production: Boolean(pluginOptions?.production),
        devMetadata: false,
        autoSelector: pluginOptions?.autoSelector !== false,
        sourceMaps: Boolean(sourceMaps),
        frameworkFile: false,
      });
      if (nativeResult !== null) {
        port.postMessage({
          failed: false,
          code: nativeResult.code,
          map: nativeResult.map,
          whatBuildsDom: Boolean(nativeResult.metadata && nativeResult.metadata.whatBuildsDom),
          actionIds,
          diagnostics: printed,
        });
        return;
      }
    }
    let result;
    try {
      await ensureBabel();
      result = babelTransformSync(code, productionCompileOptions(code, filename, sourceMaps, {
        ...pluginOptions,
        onActionId: (metadata) => { actionIds.push(metadata); },
      }));
    } catch {
      port.postMessage({ failed: true });
      return;
    }
    port.postMessage({
      failed: false,
      code: result && result.code ? result.code : null,
      map: result ? result.map : null,
      whatBuildsDom: Boolean(result && result.metadata && result.metadata.whatBuildsDom),
      actionIds,
      diagnostics: printed,
    });
  });
  // Warm up whichever backend is active before marking ready: native warms in
  // <1 ms without paying ~250 ms and ~90 MB to load Babel in every worker.
  const warm = 'export const Warm = () => <div class="warm">{1}</div>;';
  const hasNative = process.env.WHAT_COMPILER_JS !== '1' && loadNativeCompiler() !== null;
  if (hasNative) {
    try {
      compileNative(warm, {
        filename: '/warm.jsx',
        generate: 'dom',
        hydratable: false,
        production: true,
        devMetadata: false,
        autoSelector: true,
        sourceMaps: false,
        frameworkFile: false,
      });
    } catch {
      // Fall through; real compiles handle errors individually.
    }
    printed = [];
    Atomics.add(workerData.ready, 0, 1);
  } else {
    ensureBabel().then(() => {
      try {
        babelTransformSync(warm, productionCompileOptions(warm, '/warm.jsx', false, {}));
      } catch {
        // A compile that fails here fails for a real module too, which reports it.
      }
      printed = [];
      Atomics.add(workerData.ready, 0, 1);
    });
  }
}
