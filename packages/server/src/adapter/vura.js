// Vura adapter. A What app deploys to Vura as static files plus ONE
// scale-to-zero Function: the CDN serves dist/static/**, and a catch-all
// serverless route ('/*') runs the same Web-Fetch core handler every other
// adapter uses, so pages (SSR + ISR), server actions, CSRF and the revalidate
// webhook behave exactly as they do under `node server.js`.
//
// Vura runs that Function as one Cloudflare Worker in its Workers for
// Platforms namespace (nodejs_compat on). createVuraHandler is the Cloudflare
// adapter's Worker entry (`export default { fetch(request, env, ctx) }`) with
// the public URL rebuilt first. buildVuraOutput writes the deploy directory:
// dist/static/**, the Function bundled for Workers at
// dist/functions/_/index.js, and dist/manifest.json (Vura manifest v1, the
// shape @celsian/vura-contract validates).

import { createRequestHandler } from './core.js';
import { workerEntry } from './cloudflare.js';
import { isHost } from '../request-url.js';

// Vura manifest v1 constants. They mirror @celsian/vura-contract, which is a
// test-time dependency only: what-server must not pull a deploy target's
// package into every app's runtime.
const SCHEMA_VERSION = 1;
const FUNCTION_PATTERN = '/*';
const FUNCTION_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];
const FUNCTION_MEMORY = ['1gb', '4gb', '6gb', '8gb', '12gb'];
// Workers for Platforms refuses a script over 10 MiB gzipped (the platform's
// WFP_SCRIPT_MAX_COMPRESSED_BYTES). Checked here so the build fails, not the
// deploy.
const WORKER_MAX_GZIP_BYTES = 10 * 1024 * 1024;

function firstValue(header) {
  return header ? header.split(',')[0].trim() : '';
}

/**
 * The URL the visitor actually requested. On Workers for Platforms the Worker
 * gets the visitor's own https URL, and the edge sets x-forwarded-host to its
 * hostname. Behind a proxy that hands over an internal URL
 * (http://<internal-host>/path), x-forwarded-host and x-forwarded-proto name
 * the public one. Rebuilding the URL from them means absolute URLs, Secure
 * cookies and origin checks see the public origin.
 *
 * A request that reached the Worker over https stays https. The WfP edge does
 * not set x-forwarded-proto, so a value there came from the client. The
 * request handler reads that header again (requestScheme: the ISR cache key,
 * the action origin check), so the rebuilt request carries
 * `x-forwarded-proto: https` too, not only an https URL.
 *
 * Trust note: this believes x-forwarded-host because on Vura the edge sets it.
 * Do not put this handler behind a proxy that forwards a client-supplied
 * X-Forwarded-Host unchanged.
 *
 * @param {Request} request
 * @returns {Request}
 */
function toPublicRequest(request) {
  const internal = new URL(request.url);
  const overHttps = internal.protocol === 'https:';
  const forwardedProto = request.headers.get('x-forwarded-proto');
  const host = firstValue(request.headers.get('x-forwarded-host'));
  // Anything but a host (userinfo, a path, whitespace: request-url.js) means
  // the edge did not set it, so the request keeps its own host.
  const publicHost = isHost(host) ? host : null;

  let proto = 'https';
  if (!overHttps) {
    if (!publicHost) return request;
    proto = (firstValue(forwardedProto) || 'https').toLowerCase();
    if (proto !== 'https' && proto !== 'http') return request;
  }
  const publicUrl = publicHost ? `${proto}://${publicHost}${internal.pathname}${internal.search}` : request.url;
  const protoAgrees = forwardedProto === null || forwardedProto === proto;
  if (publicUrl === request.url && protoAgrees) return request;

  const headers = new Headers(request.headers);
  if (!protoAgrees) headers.set('x-forwarded-proto', proto);
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD' && request.body !== null;
  /** @type {RequestInit & { duplex?: 'half' }} */
  const init = {
    method: request.method,
    headers,
    redirect: request.redirect,
    signal: request.signal,
  };
  if (hasBody) {
    init.body = request.body;
    // Node's fetch refuses a streamed body without it.
    init.duplex = 'half';
  }
  return new Request(publicUrl, init);
}

/**
 * Vura Function entry: `export default createVuraHandler(...)`.
 *
 * Accepts either createRequestHandler options (`{ routes, cache, ... }`) or an
 * existing Web-Fetch handler `(request) => Response`, so an app that already
 * builds its handler (the create-what full-stack server.js does) reuses it
 * as-is instead of wiring SSR and ISR a second time.
 *
 * The result is the Cloudflare adapter's Worker entry (createCloudflareHandler)
 * with the public URL rebuilt first. `env` holds the project's environment
 * variables (Vura uploads them as secret text bindings; nodejs_compat also
 * puts them on process.env) and `ctx` is the Worker's ExecutionContext. Both
 * reach the app as `request.__env` and `request.__ctx`, and the core handler
 * hands `ctx.waitUntil` to the ISR engine, so a stale page's background
 * regeneration finishes after the response is sent.
 *
 * @param {object | ((request: Request) => Response | Promise<Response>)} [optionsOrHandler]
 * @returns {{ fetch(request: Request, env?: unknown, ctx?: unknown): Promise<Response> }}
 */
export function createVuraHandler(optionsOrHandler = {}) {
  /** @type {(request: Request) => Response | Promise<Response>} */
  const handle = typeof optionsOrHandler === 'function'
    ? /** @type {(request: Request) => Response | Promise<Response>} */ (optionsOrHandler)
    : createRequestHandler(optionsOrHandler);
  return workerEntry(handle, toPublicRequest);
}

/** The Function's module directory name, derived the way the platform derives it. */
function moduleNameFor(urlPattern) {
  return urlPattern.replace(/[/:*]/g, '_').replace(/^_/, '');
}

function fail(message) {
  return new Error(`[what-server] buildVuraOutput: ${message}`);
}

/**
 * Resolve a project-relative path, refusing absolute paths and `..` segments
 * so nothing outside the project is ever read or written.
 */
function projectPath(path, projectRoot, label, { resolve, isAbsolute }) {
  if (typeof path !== 'string' || path.trim() === '') throw fail(`${label} must be a non-empty project-relative path`);
  if (isAbsolute(path) || /^[A-Za-z]:/.test(path)) throw fail(`${label} "${path}" must be relative to projectRoot`);
  if (path.split(/[\\/]/).includes('..')) throw fail(`${label} "${path}" must not contain ".." segments`);
  return resolve(projectRoot, path);
}

/**
 * Normalize a static target URL path ('/', '/src/pages') into its path
 * segments under dist/static. Rejects relative paths and any segment that is,
 * or decodes to, '.' or '..', or that smuggles a separator.
 */
function urlSegments(to, label) {
  if (typeof to !== 'string' || !to.startsWith('/')) throw fail(`${label} target "${to}" must be a URL path starting with "/"`);
  const segments = to.split('/').filter(Boolean);
  for (const segment of segments) {
    let decoded;
    try { decoded = decodeURIComponent(segment); } catch { throw fail(`${label} target "${to}" is not a valid URL path`); }
    if (decoded === '.' || decoded === '..' || /[\\/\0]/.test(decoded) || segment.includes('\\')) {
      throw fail(`${label} target "${to}" must not contain "." or ".." segments`);
    }
  }
  return segments;
}

/**
 * The manifest is built from constants plus two validated inputs, so this is
 * a cheap local check of the fields the platform rejects, not a second copy of
 * @celsian/vura-contract (the test suite runs the real validator).
 */
/** The Worker binding Vura gives the project's ISR KV namespace. */
const VURA_ISR_KV_BINDING = 'WHAT_ISR_KV';
const JOB_NAME = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;
/** The longest path or tag Vura's job parser takes. */
const MAX_JOB_ENTRY_LENGTH = 1024;
/** The most jobs Vura's manifest parser takes from one app. */
const MAX_JOBS = 50;
/** @type {Array<[string, number, number]>} */
const CRON_FIELDS = [['minute', 0, 59], ['hour', 0, 23], ['day-of-month', 1, 31], ['month', 1, 12], ['day-of-week', 0, 6]];

/**
 * Why Vura's scheduler would refuse a cron schedule, or null. The same rules
 * as its parser: five fields of numbers, `*`, ranges, steps and lists, each
 * naming at least one value in its field's range.
 */
function cronProblem(schedule) {
  const fields = schedule.trim().split(/\s+/);
  if (fields.length !== 5) return `expected 5 fields, got ${fields.length}`;
  for (let i = 0; i < 5; i++) {
    const [name, min, max] = CRON_FIELDS[i];
    let values = 0;
    for (const part of fields[i].split(',')) {
      const [range, stepText] = part.split('/');
      const step = stepText === undefined ? 1 : Number.parseInt(stepText, 10);
      if (!Number.isInteger(step) || step <= 0) return `the ${name} field has the step "${part}"`;
      let [start, end] = [min, max];
      if (range !== '*') {
        const [from, to = from] = range.split('-').map((n) => Number.parseInt(n, 10));
        if (Number.isNaN(from) || Number.isNaN(to)) return `the ${name} field has the value "${part}"`;
        [start, end] = [Math.max(from, min), Math.min(to, max)];
      }
      if (end >= start) values++;
    }
    if (values === 0) return `the ${name} field names no value from ${min} to ${max}`;
  }
  return null;
}

/**
 * Manifest `jobs` for scheduled revalidation. Vura's scheduler calls
 * POST /__what_revalidate on each schedule with { paths, tags } and the
 * project's WHAT_REVALIDATE_SECRET, which Vura creates when it is unset.
 */
function revalidateJobs(revalidate) {
  if (revalidate === undefined) return [];
  if (!Array.isArray(revalidate)) throw fail('revalidate must be an array');
  if (revalidate.length > MAX_JOBS) throw fail(`revalidate lists ${revalidate.length} jobs; Vura runs at most ${MAX_JOBS} per app`);
  const seen = new Set();
  return revalidate.map((job, index) => {
    const label = `revalidate[${index}]`;
    if (!job || typeof job !== 'object') throw fail(`${label} must be an object`);
    const { name, schedule, paths = [], tags = [] } = job;
    if (typeof name !== 'string' || name.length > 200 || !JOB_NAME.test(name) || /\.(?:ts|tsx|js|jsx)$/.test(name)) {
      throw fail(`${label}.name must use letters, digits, "_" and "-", in segments joined by "."`);
    }
    if (seen.has(name)) throw fail(`two revalidate jobs are named "${name}"`);
    seen.add(name);
    if (typeof schedule !== 'string') throw fail(`${label}.schedule must be a five-field cron expression`);
    const problem = cronProblem(schedule);
    if (problem) throw fail(`${label}.schedule "${schedule}" is not a cron expression Vura runs: ${problem}`);
    const isList = (value) => Array.isArray(value)
      && value.every((item) => typeof item === 'string' && item.length > 0 && item.length <= MAX_JOB_ENTRY_LENGTH);
    if (!isList(paths) || !isList(tags)) {
      throw fail(`${label}.paths and .tags must be arrays of non-empty strings of at most ${MAX_JOB_ENTRY_LENGTH} characters`);
    }
    if (paths.some((p) => !p.startsWith('/'))) throw fail(`${label}.paths must start with "/"`);
    if (paths.length + tags.length === 0) throw fail(`${label} needs at least one path or tag`);
    if (paths.length + tags.length > 100) throw fail(`${label} lists more than 100 paths and tags`);
    return {
      name,
      call: 'what-revalidate',
      schedule: schedule.trim(),
      ...(paths.length > 0 ? { paths } : {}),
      ...(tags.length > 0 ? { tags } : {}),
    };
  });
}

function assertManifestShape(manifest) {
  if (manifest.schemaVersion !== SCHEMA_VERSION) throw fail('manifest schemaVersion must be 1');
  for (const route of manifest.api) {
    const segments = route.filePath.split('/');
    const hasControlChar = [...route.filePath].some((c) => c.charCodeAt(0) < 0x20);
    if (hasControlChar || segments.some((s) => s === '' || s === '.' || s === '..')) {
      throw fail(`entry path "${route.filePath}" cannot be expressed as a project-relative manifest path`);
    }
    if (!/^[A-Za-z0-9_]+$/.test(moduleNameFor(route.urlPattern))) throw fail(`invalid function module for ${route.urlPattern}`);
    if (!route.methods.every((m) => FUNCTION_METHODS.includes(m))) throw fail('invalid function methods');
    if (!FUNCTION_MEMORY.includes(route.config.compute.memory)) throw fail('invalid function memory');
  }
}

/**
 * A CommonJS dependency's `require('node:crypto')` (or `require('crypto')`)
 * becomes an ESM import of the builtin, which nodejs_compat provides, so it
 * no longer goes through `require` at run time. A require() of a name the
 * bundler cannot see (`require(name)`) still does: the bundle's banner gives
 * it node:module's createRequire (see buildVuraOutput). A bare builtin import
 * gets its `node:` prefix, the form every Workers compatibility date
 * resolves.
 *
 * @param {readonly string[]} builtinModules
 */
function workerBuiltins(builtinModules) {
  // A name Node lists with its prefix (node:test, node:sqlite) is a builtin
  // only with it: a bare `test` is the npm package of that name.
  const alternation = (names) => names.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const prefixOnly = builtinModules.filter((m) => m.startsWith('node:')).map((m) => m.slice(5));
  const either = builtinModules.filter((m) => !m.startsWith('node:'));
  const filter = new RegExp(`^(?:node:(?:${alternation(prefixOnly)})|(?:node:)?(?:${alternation(either)}))$`);
  const namespace = 'what-vura-builtin';
  return {
    name: 'what-vura-worker-builtins',
    /** @param {any} build */
    setup(build) {
      build.onResolve({ filter }, (/** @type {any} */ args) => {
        const path = args.path.startsWith('node:') ? args.path : `node:${args.path}`;
        if (args.kind === 'require-call') return { path, namespace };
        return { path, external: true };
      });
      build.onLoad({ filter: /.*/, namespace }, (/** @type {any} */ args) => ({
        contents: `import builtin from ${JSON.stringify(args.path)};\nmodule.exports = builtin;\n`,
        loader: 'js',
      }));
    },
  };
}

async function loadEsbuild(projectRoot) {
  const { createRequire } = await import('node:module');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  let resolved;
  try {
    resolved = createRequire(join(projectRoot, 'package.json')).resolve('esbuild');
  } catch {
    throw fail('esbuild is required to bundle the Vura Function but is not installed in this project. Run `npm i -D esbuild`.');
  }
  // A computed specifier on purpose: bundlers must not try to follow it when
  // they bundle an app that imports what-server.
  const mod = await import(pathToFileURL(resolved).href);
  return typeof mod.build === 'function' ? mod : mod.default;
}

/**
 * Write a Vura deploy directory:
 *
 *   dist/
 *     manifest.json              Vura manifest v1 (schemaVersion 1)
 *     static/**                  served by the CDN at the same URL path
 *     functions/package.json     {"type":"module"}
 *     functions/_/index.js       `entry` bundled for Workers (one file, ESM)
 *
 * The manifest declares one catch-all serverless route ('/*', all seven HTTP
 * methods, compute class 'function'), so its requiredFeatures are exactly
 * ['api', 'function-compute']: a free-tier deploy with no dedicated compute.
 * It also sets `filesystemFirst: true`, so the edge answers requests for files
 * in dist/static before the catch-all route; everything else (pages,
 * POST /__what_action, POST /__what_revalidate) reaches the Function.
 *
 * Vura uploads functions/_/index.js as one Cloudflare Worker into its Workers
 * for Platforms namespace, with nodejs_compat on and no node_modules, so the
 * bundle inlines every dependency:
 *   - a package's exports resolve to the first key, in the package's own
 *     order, that matches `workerd`, `worker`, `node`, `module`, `import` or
 *     `default`. A package that lists `workerd` before `node` gets its
 *     Workers build; one that lists `node` first gets its Node build, which
 *     runs on nodejs_compat. What's own packages resolve as they did
 *     before;
 *   - Node builtins stay external for nodejs_compat to provide, always as
 *     `node:` imports. A CommonJS `require()` of one by name becomes an
 *     import, and a computed `require(name)` uses node:module's createRequire
 *     (a one-line banner; workerd gives `import.meta.url`);
 *   - `cloudflare:*` modules (cloudflare:workers, cloudflare:sockets) stay
 *     external for the Workers runtime;
 *   - a bundle over 10 MiB gzipped, the Workers for Platforms script limit,
 *     fails the build before dist/ is touched.
 * esbuild is resolved from `projectRoot` (add it as a devDependency); it is
 * never a runtime dependency.
 *
 * A Worker only runs while it serves a request, so the what-isr poll
 * scheduler (createScheduler) never runs inside it, and an in-memory ISR
 * store lives in one isolate. Revalidate with POST /__what_revalidate, which
 * a scheduler or cron calls with the app's secret (see the adapter docs), and
 * use a shared store for a cache every isolate reads.
 *
 * Options:
 *   - projectRoot  default process.cwd(). Every other path is relative to it.
 *   - outDir       default 'dist'. Must be inside projectRoot; it is deleted
 *                  and rewritten on every build.
 *   - entry        required. The Function module: its default export is
 *                  `{ fetch(request, env, ctx) }`, typically
 *                  createVuraHandler(...).
 *   - staticFiles  files and directories to publish. A string 'src/pages'
 *                  is served at '/src/pages'; `{ from: 'public', to: '/' }`
 *                  maps a source to another URL path. Missing sources are
 *                  skipped and listed in the result's `skipped`.
 *   - memory       Function memory: '1gb' (default), '4gb', '6gb', '8gb', '12gb'.
 *                  Written to the manifest, which declares it. Workers for
 *                  Platforms does not read it: a Worker has Cloudflare's
 *                  fixed memory limit.
 *   - isrStore     'kv' asks Vura for a Workers KV namespace for this
 *                  project and environment, bound as WHAT_ISR_KV. Use it with
 *                  what-isr's createKvStore({ namespace: () => env.WHAT_ISR_KV }),
 *                  `env` from 'cloudflare:workers', so every isolate shares
 *                  one cache. Default 'memory': no binding.
 *   - revalidate   scheduled revalidation, as manifest `jobs`:
 *                  [{ name, schedule, paths?, tags? }]. Vura's scheduler
 *                  calls POST /__what_revalidate with the project's
 *                  WHAT_REVALIDATE_SECRET on each five-field cron schedule.
 *
 * The Function's mode is the build's: its bundle reads \`process.env.NODE_ENV\`
 * as "production", whatever its runtime sets, unless the build itself runs
 * with NODE_ENV=development. A deploy built for production never runs as a
 * development server because its host left NODE_ENV unset.
 *
 * Paths are checked and the Function is bundled (in memory) before anything
 * is deleted or written: `..` segments, absolute sources, targets that would
 * leave dist/static, a bundle that fails and one over the size limit are
 * refused with the previous dist/ intact.
 *
 * @param {{ projectRoot?: string, outDir?: string, entry: string, staticFiles?: Array<string | { from: string, to: string }>, memory?: string, isrStore?: 'memory' | 'kv', revalidate?: Array<{ name: string, schedule: string, paths?: string[], tags?: string[] }> }} options
 */
export async function buildVuraOutput({
  projectRoot = process.cwd(),
  outDir = 'dist',
  entry,
  staticFiles = [],
  memory = '1gb',
  isrStore = 'memory',
  revalidate,
} = /** @type {any} */ ({})) {
  const { mkdir, writeFile, cp, rm, stat } = await import('node:fs/promises');
  const path = await import('node:path');
  const { join, resolve, relative, isAbsolute, sep } = path;

  const root = resolve(projectRoot);

  // --- Validate everything before touching the filesystem ------------------
  const outAbs = isAbsolute(outDir) ? resolve(outDir) : projectPath(outDir, root, 'outDir', path);
  const outRel = relative(root, outAbs);
  if (!outRel || outRel.startsWith('..') || isAbsolute(outRel)) {
    throw fail(`outDir "${outDir}" must be a directory inside projectRoot (it is deleted on every build)`);
  }

  const entryAbs = projectPath(entry, root, 'entry', path);
  const entryStat = await stat(entryAbs).catch(() => null);
  if (!entryStat || !entryStat.isFile()) throw fail(`entry "${entry}" does not exist (looked for ${entryAbs})`);
  if (entryAbs === outAbs || entryAbs.startsWith(outAbs + sep)) throw fail(`entry "${entry}" must not live inside outDir`);

  if (!FUNCTION_MEMORY.includes(memory)) {
    throw fail(`memory must be one of ${FUNCTION_MEMORY.join(', ')} (got "${memory}")`);
  }
  if (isrStore !== 'memory' && isrStore !== 'kv') throw fail(`isrStore must be "memory" or "kv" (got "${isrStore}")`);
  const jobs = revalidateJobs(revalidate);

  if (!Array.isArray(staticFiles)) throw fail('staticFiles must be an array');
  const staticRoot = join(outAbs, 'static');
  const copies = staticFiles.map((item) => {
    const spec = typeof item === 'string' ? { from: item, to: '/' + item.split(/[\\/]/).filter(Boolean).join('/') } : item;
    if (!spec || typeof spec !== 'object') throw fail('staticFiles entries must be a path string or { from, to }');
    const fromAbs = projectPath(spec.from, root, 'staticFiles', path);
    const dest = resolve(staticRoot, ...urlSegments(spec.to, 'staticFiles'));
    if (dest !== staticRoot && !dest.startsWith(staticRoot + sep)) throw fail(`staticFiles target "${spec.to}" escapes the static directory`);
    if (fromAbs === outAbs || fromAbs.startsWith(outAbs + sep)) throw fail(`staticFiles source "${spec.from}" must not live inside outDir`);
    return { from: spec.from, to: spec.to, fromAbs, dest };
  });

  const esbuild = await loadEsbuild(root);
  const { builtinModules } = await import('node:module');
  const { randomBytes } = await import('node:crypto');
  const buildId = randomBytes(8).toString('hex');
  const { gzipSync } = await import('node:zlib');

  // --- Bundle the Function (in memory) ---------------------------------------
  const moduleName = moduleNameFor(FUNCTION_PATTERN);
  const functionsDir = join(outAbs, 'functions');
  const functionFile = join(functionsDir, moduleName, 'index.js');
  const bundle = await esbuild.build({
    absWorkingDir: root,
    entryPoints: [entryAbs],
    outfile: functionFile,
    write: false,
    bundle: true,
    format: 'esm',
    // `node` keeps the Node export condition (what-server's entry, and any
    // dependency without a Workers build) and Node's builtins external.
    // esbuild takes the first key in a package's own exports order that
    // matches any active condition, so the list's order does not rank them.
    // `module` is esbuild's default, which setting `conditions` would drop.
    platform: 'node',
    conditions: ['workerd', 'worker', 'module'],
    mainFields: ['module', 'main'],
    // Workers run a current V8. es2024 lowers nothing node22 did not.
    target: 'es2024',
    external: ['cloudflare:*'],
    plugins: [workerBuiltins(builtinModules)],
    // A require() of a computed name (`require(name)`), which the plugin
    // cannot turn into an import, needs a real `require` in an ESM bundle.
    banner: { js: "import { createRequire as __whatCreateRequire } from 'node:module'; const require = __whatCreateRequire(import.meta.url);" },
    logLevel: 'warning',
    define: {
      'process.env.NODE_ENV': JSON.stringify(process.env.NODE_ENV === 'development' ? 'development' : 'production'),
      // what-isr's KV store scopes its keys to this build when the platform
      // gives no VURA_DEPLOYMENT_ID, so a new build never serves an old one's pages.
      'process.env.WHAT_BUILD_ID': JSON.stringify(buildId),
    },
  });
  const gzipBytes = bundle.outputFiles.reduce((sum, file) => sum + gzipSync(file.contents).byteLength, 0);
  if (gzipBytes > WORKER_MAX_GZIP_BYTES) {
    throw fail(`the Function bundle is ${(gzipBytes / 1024 / 1024).toFixed(2)} MiB gzipped, over the 10 MiB Workers for Platforms script limit. Trim server dependencies or move large data out of the bundle.`);
  }

  // --- Write ------------------------------------------------------------------
  await rm(outAbs, { recursive: true, force: true });
  await mkdir(staticRoot, { recursive: true });

  /** @type {Array<{ from: string, to: string }>} */
  const copied = [];
  /** @type {string[]} */
  const skipped = [];
  for (const { from, to, fromAbs, dest } of copies) {
    const info = await stat(fromAbs).catch(() => null);
    if (!info) { skipped.push(from); continue; }
    await mkdir(info.isDirectory() ? dest : path.dirname(dest), { recursive: true });
    // dereference: workspace-linked packages publish their files, not links.
    await cp(fromAbs, dest, { recursive: true, dereference: true });
    copied.push({ from, to });
  }

  await mkdir(join(functionsDir, moduleName), { recursive: true });
  await writeFile(join(functionsDir, 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n');
  for (const file of bundle.outputFiles) {
    await mkdir(path.dirname(file.path), { recursive: true });
    await writeFile(file.path, file.contents);
  }

  const route = {
    filePath: relative(root, entryAbs).split(sep).join('/'),
    urlPattern: FUNCTION_PATTERN,
    methods: [...FUNCTION_METHODS],
    kind: 'serverless',
    hasWebsocket: false,
    config: { kind: 'serverless', compute: { class: 'function', memory } },
  };
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    // What @celsian/vura-contract's deriveRequiredFeatures returns for one
    // serverless route on function compute and no pages or layouts.
    requiredFeatures: ['api', 'function-compute'],
    api: [route],
    pages: [],
    layouts: [],
    // The platform edge serves a file from dist/static before it routes to the
    // catch-all Function only when the manifest opts in. Without it, the gated
    // edge sends /src/entry-client.js and the CSS to the Function, which 404s
    // them, and the app loses its client JS and styles.
    filesystemFirst: true,
    ...(isrStore === 'kv' ? { kvNamespaces: [{ binding: VURA_ISR_KV_BINDING }] } : {}),
    ...(jobs.length > 0 ? { jobs } : {}),
    timestamp: new Date().toISOString(),
  };
  assertManifestShape(manifest);
  await writeFile(join(outAbs, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

  return { outDir: outAbs, staticDir: staticRoot, functionFile, manifest, copied, skipped, buildId };
}
