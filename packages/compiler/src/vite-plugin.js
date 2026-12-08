/**
 * What Framework Vite Plugin
 *
 * 1. Transforms JSX via the What babel plugin (the server target for SSR transforms)
 * 2. Provides file-based routing via virtual:what-routes (the browser's routes)
 *    and virtual:what-routes/server (the same routes with each page's loader,
 *    getStaticPaths and page config, for the server entry)
 * 3. Watches pages directory for route changes
 * 4. Hot replacement in development (src/hot.js): a saved component is built
 *    again in place, module-scope signals and stores keep their values, and
 *    only a module that runs statements at its top level reloads the page
 */

import path from 'path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import whatBabelPlugin from './babel-plugin.js';

const requireFromHere = createRequire(import.meta.url);
/** @type {any} */
let cachedBabel = null;
function getBabel() {
  if (cachedBabel === null) cachedBabel = requireFromHere('@babel/core');
  return cachedBabel;
}
import whatHotPlugin, { runsStatements } from './hot.js';
import { generateRoutesModule, generateServerRoutesModule } from './file-router.js';
import { IMPORT_CHANGES, SUBPATH_ONLY } from './tables/import-changes.js';
import { runtimeMismatch } from './release.js';
import { isFrameworkFile } from './framework-files.js';
import { createCompilePool, inputSourceMapOption, workerCount, WORKER_THRESHOLD } from './compile-pool.js';
import { compileNative } from './native.js';

const VIRTUAL_ROUTES_ID = 'virtual:what-routes';
const RESOLVED_VIRTUAL_ID = '\0' + VIRTUAL_ROUTES_ID;
const VIRTUAL_SERVER_ROUTES_ID = 'virtual:what-routes/server';
const RESOLVED_VIRTUAL_SERVER_ID = '\0' + VIRTUAL_SERVER_ROUTES_ID;
const SERVER_ACTION_MODULE_RE = /(?:from\s*['"](?:what-framework\/server|what-server(?:\/actions)?)['"]|import\s*['"](?:what-framework\/server|what-server(?:\/actions)?)['"])/;
const SCRIPT_MODULE_RE = /\.[cm]?[jt]sx?$/;
const JSX_MODULE_RE = /\.[jt]sx$/;
// what-react's mixed JSX plugin ends a React file's output with this comment.
const REACT_SOURCE_MARKER = '/* what-react: react source */';

function patternMatches(pattern, value) {
  if (!pattern) return false;
  if (Array.isArray(pattern)) return pattern.some((entry) => patternMatches(entry, value));
  if (pattern instanceof RegExp) {
    pattern.lastIndex = 0;
    return pattern.test(value);
  }
  return typeof pattern === 'function' ? pattern(value) : false;
}

/**
 * Shape the "preserve JSX" transform config for the running Vite version.
 *
 * Vite ≤7 transforms with esbuild and takes `esbuild: { jsx: 'preserve' }`.
 * Vite 8 (rolldown-based) transforms with oxc; the `esbuild` key still works
 * but prints a deprecation warning on every dev/build run
 * ("'esbuild' option ... is deprecated, please use 'oxc' instead"), so we
 * emit `oxc: { jsx: 'preserve' }` there instead.
 *
 * Detection (either signal selects oxc):
 *  - feature: rolldown-vite exposes `this.meta.rolldownVersion` to plugins —
 *    the most reliable signal, also covers `rolldown-vite` aliased as vite 7.
 *  - version: `import('vite')` exports `version`; major ≥ 8 means rolldown.
 *
 * Exported for unit tests.
 *
 * @param {object} [signals]
 * @param {string|number} [signals.rolldownVersion]
 * @param {string|number} [signals.viteVersion]
 */
export function jsxPreserveConfig({ rolldownVersion, viteVersion } = {}) {
  const major = parseInt(String(viteVersion ?? ''), 10);
  const useOxc = Boolean(rolldownVersion) || (Number.isFinite(major) && major >= 8);
  return useOxc
    ? { oxc: { jsx: 'preserve' } }
    : { esbuild: { jsx: 'preserve' } };
}

async function detectViteVersion(root) {
  // A workspace-linked compiler can resolve a different Vite than its consumer.
  // Multiple apps may also build with different versions in the same process.
  try {
    const require = createRequire(path.resolve(root || process.cwd(), 'package.json'));
    return require('vite/package.json').version || '';
  } catch {
    // Keep programmatic/global Vite use working when the app has no local copy.
    return import('vite').then((vite) => vite.version || '').catch(() => '');
  }
}

// --- Server builds ---
//
// When Vite transforms a module for the server (SSR or the 'ssr' environment),
// JSX is compiled with what-compiler's server target (`generate: "ssr"`):
// string templates rendered by what-server/ssr-runtime, which every
// what-server renderer accepts. Two options change that:
//   - `ssr: false` keeps compiled JSX out of server bundles: a server transform
//     whose output would build DOM is refused with ERR_COMPILED_JSX_IN_SSR,
//     naming the file, instead of shipping a module that throws "document is
//     not defined" the first time it renders.
//   - `ssrGuard: false` compiles every server transform for the DOM, with or
//     without `ssr: false`, for a process that installs a DOM on purpose. The likeliest one is a test runner:
//     Vitest applies an SSR transform under `environment: 'node'`, so a
//     component test that mounts compiled JSX into a DOM shim needs it.
// Whether output builds DOM is reported by the compiler itself
// (`metadata.whatBuildsDom`: a template clone or a component call), so a
// JSX-free server-action module and a hydrate()-only module still compile.

// --- Hydration ---
//
// A page the server rendered is adopted by hydrate() only when the client's
// JSX is compiled for it (what-compiler's `hydratable` option: templates that
// claim the server's nodes instead of cloning). Its cost is client code that
// steps through each template rather than walking it by path, so the plugin
// compiles that way only for a project that renders on the server: one whose
// Vite config says so (`appType: 'custom'`, the shape of every SSR setup in
// Vite's guide; an SSR build; or a client build that writes an SSR manifest,
// `vite build --ssrManifest`, as the guide's production client build does),
// unless `hydratable` is set. A client build with none of these (a project
// whose dev server passes `appType: 'custom'` inline but whose `vite build`
// does not) needs `hydratable: true`. Hydrating
// server markup with JSX compiled without it reports an ERR_HYDRATION_MISMATCH
// of kind not-hydratable and renders the page again on the client.

// --- What it compiles ---
//
// App JSX and scripts with server actions or development metadata, plus
// dependency JSX when its package declares What or compileDependencies opts
// it in. Framework sources retain their separate rules (framework-files.js).

/**
 * @param {string} file
 * @param {string} root
 * @param {Map<string, { name: string, declaresWhat: boolean } | null>} cache
 */
function dependencyPackage(file, root, cache) {
  if (!path.isAbsolute(file)) return null;
  const inModules = file.includes('/node_modules/');
  if (!inModules && (!root || file.startsWith(root + '/'))) return null;
  let dir = path.dirname(file);
  const visited = [];
  /** @type {{ name: string, declaresWhat: boolean } | null} */
  let found = null;
  while (dir !== path.dirname(dir) && !dir.endsWith('/node_modules')) {
    const known = cache.get(dir);
    if (known !== undefined) {
      found = known;
      break;
    }
    visited.push(dir);
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      if (typeof pkg.name === 'string') {
        const declaresWhat = [pkg.dependencies, pkg.peerDependencies].some(
          (deps) => deps && (Object.hasOwn(deps, 'what-framework') || Object.hasOwn(deps, 'what-core')),
        );
        found = { name: pkg.name, declaresWhat };
        break;
      }
    } catch { /* A module can be nested below its package manifest. */ }
    dir = path.dirname(dir);
  }
  for (const dir of visited) cache.set(dir, found);
  return found;
}

/** @returns {{ line: number, column: number } | null} */
function dependencyJsx(code) {
  if (!/<\s*(?:[\p{ID_Start}$]|>)/u.test(code)) return null;
  /** @type {{ line: number, column: number } | null} */
  let location = null;
  try {
    getBabel().transformSync(code, {
      ast: false, code: false, configFile: false, babelrc: false,
      parserOpts: { plugins: ['jsx', 'typescript'] },
      plugins: [() => ({
        visitor: {
          'JSXElement|JSXFragment'(jsx) {
            location = jsx.node.loc?.start ?? null;
            jsx.stop();
          },
        },
      })],
    });
  } catch { /* Leave syntax errors in the dependency to the bundler. */ }
  return location;
}

// --- Development locations ---
//
// Vite transforms .jsx/.tsx with esbuild (oxc on Vite 8) before this plugin
// runs, and that reprints the file: comments go, TypeScript is stripped, lines
// move. A development location (a diagnostic's `at`, what devtools show) is
// mapped back through the transforms' combined source map to the line and
// column as written.
let traceMapping;
function loadTraceMapping() {
  if (traceMapping !== undefined) return traceMapping;
  const here = createRequire(import.meta.url);
  const attempts = [
    () => here('@jridgewell/trace-mapping'),
    // @babel/core depends on it (through @jridgewell/remapping), reachable
    // from there under a strict layout.
    () => createRequire(createRequire(here.resolve('@babel/core')).resolve('@jridgewell/remapping'))('@jridgewell/trace-mapping'),
  ];
  traceMapping = null;
  for (const attempt of attempts) {
    try { traceMapping = attempt(); break; } catch { /* next */ }
  }
  return traceMapping;
}

function sourceLocFor(ctx) {
  const tm = loadTraceMapping();
  if (tm === null || typeof ctx?.getCombinedSourcemap !== 'function') return undefined;
  let map;
  try { map = ctx.getCombinedSourcemap(); } catch { return undefined; }
  if (!map || !map.mappings) return undefined;
  const traced = new tm.TraceMap(map);
  return (line, column) => {
    const at = tm.originalPositionFor(traced, { line, column });
    return at && at.line != null ? { line: at.line, column: at.column } : null;
  };
}

// In development a .tsx file is served as this plugin prints it too, its
// lines where the source has them, when @babel/plugin-transform-typescript
// (or @babel/preset-typescript, which depends on it) is installed: the types
// are stripped in the same Babel pass as the JSX, so the bundler's
// transformer, which would reprint the file first, skips .tsx as it skips
// .jsx. Without it, .tsx goes through the bundler's transformer.
function loadTypeScriptPlugin(root) {
  const attempts = [
    () => createRequire(path.resolve(root, 'package.json'))('@babel/plugin-transform-typescript'),
    () => {
      const fromApp = createRequire(path.resolve(root, 'package.json'));
      return createRequire(fromApp.resolve('@babel/preset-typescript'))('@babel/plugin-transform-typescript');
    },
  ];
  for (const attempt of attempts) {
    try {
      const mod = attempt();
      return mod.default ?? mod;
    } catch { /* next */ }
  }
  return null;
}

function rendersOnServer(config) {
  return config.appType === 'custom' || Boolean(config.build && (config.build.ssr || config.build.ssrManifest));
}

function ssrGuardError(id) {
  // ERROR_CODES.COMPILED_JSX_IN_SSR
  return Object.assign(
    new Error(
      `[what-compiler] ${id} is being compiled for the server with ssr: false, so ` +
      "what-compiler emits its client output, which builds DOM: _$template() calls that " +
      'parse their markup with document.createElement(), so this module throws ' +
      '"document is not defined" the first time a server renders it.\n\n' +
      'Remove ssr: false to compile server modules with what-compiler\'s server ' +
      'target, which what-server renders directly. Or author server views with h() ' +
      'from what-framework, or compile them with the automatic JSX runtime ' +
      '(jsxImportSource: "what-framework").\n\n' +
      'If a DOM already exists in this process on purpose (a test runner such as ' +
      "Vitest applies an SSR transform under `environment: 'node'`), set " +
      'ssrGuard: false to compile server transforms for the DOM.'
    ),
    { code: 'ERR_COMPILED_JSX_IN_SSR', id, plugin: 'vite-plugin-what' },
  );
}

// --- Vnode adoption ---
//
// Compiled JSX makes no vnode but the component one a hydrate() root lowers
// to. Every other kind (an h() element, <Suspense>, <ErrorBoundary>, a
// <Portal>) is made by what-core's vnode producers (h.js), and hydrate()
// reaches their adoption (render.js _adoptVNodeKinds, and _adoptVNodeRows for
// a region's keyed rows) through src/vnode-adoption.js, so every program that
// hydrates carries it. So it does the carrying of what the user changed in a
// form before hydration into the fields built before the walk reached them
// (render.js _carryFields), which that file applies once a compiled module
// whose JSX can build a field (`_$carryFields()`) or a vnode producer is in
// the program. In a client build compiled for hydration, this stand-in takes
// that file's place (in any copy of what-core, from its source or either
// dist tier): installing the vnode renderer, which every producer does when
// it is defined, installs the adoption and the carrying, and `_$carryFields()`
// installs the carrying. A program whose code makes no such vnode and builds
// no field bundles none of it, and one that does adopts its vnodes and
// carries its fields as before. Both are vars: a producer installs them while
// the import cycle this module is in may not have evaluated the module yet.
const VNODE_ADOPTION_FILE = /[\\/](?:src|dist)[\\/]vnode-adoption(\.min)?\.js$/;

function vnodeAdoptionStandIn(id) {
  const file = id.replace(/[?#].*$/, '');
  const match = VNODE_ADOPTION_FILE.exec(file);
  if (match === null || !isFrameworkFile(file, fs, 'what-core')) return null;
  const ext = match[1] ? '.min.js' : '.js';
  return `import { _adoptVNodeKinds, _adoptVNodeRows, _carryFields } from './render${ext}';
import { _installVNodeRuntime } from './vnode-renderer${ext}';
export var adoptVNodeKinds, adoptVNodeRows, fieldCarry;
export function installFieldCarry() {
  fieldCarry = _carryFields;
}
export function installVNodeRuntime(render, keyedRows, setProp, refuses) {
  adoptVNodeKinds = _adoptVNodeKinds;
  adoptVNodeRows = _adoptVNodeRows;
  fieldCarry = _carryFields;
  _installVNodeRuntime(render, keyedRows, setProp, refuses);
}
`;
}

// Vite reports "this transform is for the server" in two ways depending on its
// major: the third `transform` argument (`{ ssr: true }`) on every version, and
// the Environment API (`this.environment.name === 'ssr'`) from Vite 6. Read both
// — a plugin that checked only one would silently stop guarding on the other.
function isSsrTransform(transformOptions, ctx) {
  if (transformOptions && transformOptions.ssr) return true;
  const env = ctx && ctx.environment;
  return !!(env && env.name === 'ssr');
}

export default function whatVitePlugin(options = {}) {
  const {
    // File extensions to process
    include = /\.[jt]sx$/,
    // Files to exclude: a node_modules directory, not a name that holds the
    // word (`my_node_modules_backup/`)
    exclude = /\/node_modules\//,
    // A dependency's files to compile as the app's: under node_modules, or of
    // one of What's own packages. See "What it compiles".
    compileDependencies = null,
    // Enable source maps
    sourceMaps = true,
    // Production optimizations
    production = process.env.NODE_ENV === 'production',
    // Pages directory (relative to project root)
    pages = 'src/pages',
    // HMR: enabled by default in dev, disabled in production
    hot = !production,
    // Resolve the `production` exports condition (dist/*.min.js — pre-minified,
    // dev warnings compiled out) during `vite build`. Set to false to build
    // against package sources instead — needed e.g. in a monorepo where
    // workspace-linked dist/ output may be stale or absent. See config() below.
    prodBundles = true,
    // Compile server transforms with the server target. See "Server builds".
    ssr = true,
    // With ssr: false, refuse server transforms whose output builds DOM; false
    // compiles them for the DOM instead (a process that installs a DOM).
    ssrGuard = true,
    // Rewrite `selected() === row.id` in keyed .map() rows to a createSelector
    // lookup. Set to false to keep every comparison as written.
    autoSelector = true,
    // Compile client JSX so that hydrate() adopts server-rendered markup.
    // 'auto' does when the project renders on the server. See "Hydration".
    hydratable = 'auto',
    // Print the compiler's notes on correct code (what the auto-selector
    // rewrote, that <For> and a keyed .map() compile alike). Warnings about
    // code that misbehaves print either way.
    verbose = false,
    // Compile in worker threads during `vite build`: true or a number starts
    // a pool, false (the default) compiles on the main thread.
    // WHAT_COMPILER_WORKERS overrides it (0 is off). See src/compile-pool.js.
    workers,
    // Use the native Rust/OXC compiler backend when available, falling back
    // automatically to Babel for unsupported constructs or missing binaries.
    // Set to false (or WHAT_COMPILER_JS=1) to force Babel.
    native = true,
  } = options;

  let rootDir = '';
  let pagesDir = '';
  let isDevMode = false;
  // Hot replacement: a dev server whose HMR is on (src/hot.js).
  let hotServer = false;
  // @babel/plugin-transform-typescript, in development (loadTypeScriptPlugin).
  let typeScriptPlugin = null;
  let hydratableOutput = hydratable === true;
  const actionIdRegistry = new Map();
  // Production builds: the compile pool (src/compile-pool.js), started once a
  // build has compiled WORKER_THRESHOLD modules inline, used once a worker
  // has loaded the compiler, ended by buildEnd.
  let poolSize = 0;
  /** @type {ReturnType<typeof createCompilePool> | null} */
  let pool = null;
  let compiledInline = 0;
  let activeBuilds = 0;
  const dependencyPackages = new Map();
  // Development: each browser module's hot mode (src/hot.js), by file.
  /** @type {Map<string, string>} */
  const hotModes = new Map();
  // Whether an update of `mod` runs a module that runs statements at its top
  // level again, on its way up to the modules that accept it.
  const reachesStatements = (mod, seen) => {
    if (mod.isSelfAccepting || seen.has(mod)) return false;
    seen.add(mod);
    for (const importer of mod.importers) {
      if (importer.isSelfAccepting) continue;
      if (importer.file && hotModes.get(importer.file) === 'reload') return true;
      if (reachesStatements(importer, seen)) return true;
    }
    return false;
  };

  function registerActionId(metadata) {
    const existing = actionIdRegistry.get(metadata.id);
    if (existing && existing.key !== metadata.key) {
      // ERROR_CODES.DUPLICATE_ACTION_ID
      throw Object.assign(
        new Error(
          `Duplicate server action ID "${metadata.id}". ` +
          `First declared by "${existing.bindingName}" at ${existing.source}; ` +
          `conflicts with "${metadata.bindingName}" at ${metadata.source}.`
        ),
        { code: 'ERR_DUPLICATE_ACTION_ID' },
      );
    }
    actionIdRegistry.set(metadata.id, metadata);
  }

  function clearActionIdsForFile(filename) {
    for (const [id, metadata] of actionIdRegistry) {
      if (metadata.filename === filename) actionIdRegistry.delete(id);
    }
  }

  function actionFilenameForFile(filename) {
    const cleanFilename = filename.replace(/[?#].*$/, '');
    return rootDir
      ? path.relative(rootDir, cleanFilename).split(path.sep).join('/')
      : cleanFilename;
  }

  // A dependency pre-bundled in development no longer has its source package
  // path by the time Vite runs ordinary transforms. Compile it in the
  // optimizer while package metadata and the original location are available.
  /** @this {object | undefined} */
  function optimizeDependency(code, id) {
    if (!SCRIPT_MODULE_RE.test(id) || !dependencyPackage(id, rootDir, dependencyPackages)) return null;
    return plugin.transform.call(this, code, id, { optimizer: true });
  }

  const plugin = {
    name: 'vite-plugin-what',

    configResolved(config) {
      // What the app's compiled modules will import: the runtime of this
      // compiler's release, or ERR_COMPILER_RUNTIME_MISMATCH before any build.
      const mismatch = runtimeMismatch(config.root, fs);
      if (mismatch) throw mismatch;
      rootDir = config.root;
      dependencyPackages.clear();
      pagesDir = path.resolve(rootDir, pages);
      isDevMode = config.command === 'serve';
      hotServer = hot && isDevMode && !production && !(config.server && config.server.hmr === false);
      hydratableOutput = hydratable === 'auto' ? rendersOnServer(config) : hydratable === true;
      poolSize = isDevMode ? 0 : workerCount(workers);
    },

    buildStart() {
      activeBuilds++;
    },

    // The pool ends with the build that started it (each rebuild of
    // `vite build --watch` starts inline again), and its workers have exited
    // before the bundle is written.
    async buildEnd() {
      activeBuilds = Math.max(0, activeBuilds - 1);
      if (activeBuilds > 0) return;
      compiledInline = 0;
      if (pool === null) return;
      const ending = pool;
      pool = null;
      await ending.close();
    },

    configureServer(devServer) {
      // A page added or removed changes both routes modules.
      const pagesChanged = () => {
        let loaded = false;
        for (const id of [RESOLVED_VIRTUAL_ID, RESOLVED_VIRTUAL_SERVER_ID]) {
          const mod = devServer.moduleGraph.getModuleById(id);
          if (mod) {
            devServer.moduleGraph.invalidateModule(mod);
            loaded = true;
          }
        }
        if (loaded) devServer.ws.send({ type: 'full-reload' });
      };
      // Watch the pages directory for file additions/removals
      devServer.watcher.on('add', (file) => {
        if (file.startsWith(pagesDir)) pagesChanged();
      });

      devServer.watcher.on('unlink', (file) => {
        // Vite will never transform an unlinked module again, so explicitly
        // release its IDs before handling the narrower pages refresh path.
        clearActionIdsForFile(actionFilenameForFile(file));
        if (file.startsWith(pagesDir)) pagesChanged();
      });
    },

    // Resolve the virtual routes modules
    resolveId(id) {
      if (id === VIRTUAL_ROUTES_ID) {
        return RESOLVED_VIRTUAL_ID;
      }
      if (id === VIRTUAL_SERVER_ROUTES_ID) {
        return RESOLVED_VIRTUAL_SERVER_ID;
      }
    },

    // Generate the routes modules; in a client build compiled for hydration,
    // what-core's vnode adoption stands in (see "Vnode adoption").
    load(id, loadOptions) {
      if (id === RESOLVED_VIRTUAL_ID) {
        return generateRoutesModule(pagesDir, rootDir);
      }
      if (id === RESOLVED_VIRTUAL_SERVER_ID) {
        return generateServerRoutesModule(pagesDir, rootDir);
      }
      if (hydratableOutput && !isSsrTransform(loadOptions, this)) return vnodeAdoptionStandIn(id);
    },

    // Transform JSX files
    transform(code, id, transformOptions) {
      const cleanId = id.replace(/[?#].*$/, '');
      const optedIn = compileDependencies !== null && patternMatches(compileDependencies, cleanId);
      // A React file of a mixed app is lowered by what-react already.
      // A React file of a mixed app (what-react's plugin, MIXED.md): its JSX
      // is lowered to what-react already and follows React's rules. Its hot
      // updates are what-react's (handleHotUpdate leaves them alone).
      if (code.includes(REACT_SOURCE_MARKER)) {
        hotModes.delete(cleanId);
        return null;
      }
      if (!optedIn && options.exclude !== undefined && patternMatches(exclude, cleanId)) return null;

      const inModules = cleanId.includes('/node_modules/');
      const frameworkFile = !optedIn && isFrameworkFile(cleanId, fs);
      if (frameworkFile && (inModules || !JSX_MODULE_RE.test(cleanId))) return null;

      const isScriptModule = !frameworkFile && SCRIPT_MODULE_RE.test(cleanId);
      const dependency = isScriptModule ? dependencyPackage(cleanId, rootDir, dependencyPackages) : null;
      const jsxLocation = isScriptModule && (dependency || inModules || optedIn) ? dependencyJsx(code) : null;
      const autoCompile = jsxLocation !== null && dependency?.declaresWhat === true;
      if (!optedIn && !autoCompile && (dependency || inModules)) {
        if (jsxLocation === null) return null;
        // ERROR_CODES.DEPENDENCY_JSX
        throw Object.assign(
          new Error(
            `[what-compiler] ERR_DEPENDENCY_JSX: ${dependency?.name ?? cleanId} ships JSX in ${cleanId}. ` +
            'Declare what-framework or what-core in the package manifest, or opt the file into what({ compileDependencies: … }).'
          ),
          { code: 'ERR_DEPENDENCY_JSX', id, plugin: 'vite-plugin-what', loc: { file: cleanId, line: jsxLocation.line, column: jsxLocation.column } },
        );
      }
      const hasJsx = patternMatches(include, cleanId) || jsxLocation !== null;
      const hasServerActions = isScriptModule && SERVER_ACTION_MODULE_RE.test(code);

      // A name the root entry (what-framework, what-core) no longer exports
      // fails here with the answer IMPORT_CHANGES records for it
      // (ERR_MOVED_IMPORT), not later with the bundler's "is not exported", and
      // so does a name only a subpath exports (SUBPATH_ONLY: the router's). The
      // regex only picks candidates and Babel's parse decides, so an import
      // statement quoted in a string never fails a build.
      const changeFor = (name) => IMPORT_CHANGES.find((c) => (c.name === name && !c.onRoot) || c.as === name)
        || SUBPATH_ONLY.find((c) => c.name === name);
      const rootClauses = isScriptModule ? [...code.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*['"]what-(?:framework|core)['"]/g)] : [];
      if (rootClauses.some(([, names]) => names.split(',').some((n) => changeFor(n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0])))) {
        let body = [];
        try {
          body = getBabel().transformSync(code, { ast: true, code: false, configFile: false, babelrc: false, parserOpts: { plugins: ['jsx', 'typescript'] } }).ast.program.body;
        } catch {
          // Unparseable here; the rest of the pipeline reports the syntax error.
        }
        const moved = [];
        for (const node of body) {
          const source = node.source && node.source.value;
          if ((source !== 'what-framework' && source !== 'what-core') || node.importKind === 'type' || node.exportKind === 'type') continue;
          for (const spec of node.specifiers || []) {
            const remote = spec.type === 'ImportSpecifier' ? spec.imported : spec.type === 'ExportSpecifier' ? spec.local : null;
            const name = remote && spec.importKind !== 'type' && spec.exportKind !== 'type' ? remote.name ?? remote.value : null;
            const change = name && changeFor(name);
            if (change) moved.push({ start: spec.loc.start, text: `"${name}" is not exported by ${source}. ${change.answer}`, changed: IMPORT_CHANGES.includes(change) });
          }
        }
        if (moved.length) {
          throw Object.assign(
            new Error(
              `[what-compiler] ERR_MOVED_IMPORT in ${path.relative(rootDir || process.cwd(), cleanId)}:\n` +
              moved.map((m) => `  ${m.text}`).join('\n') +
              (moved.some((m) => m.changed) ? "\neslint --fix with eslint-plugin-what's no-moved-imports rule rewrites the moved names; UPGRADING.md lists every change." : '')
            ),
            { code: 'ERR_MOVED_IMPORT', id, plugin: 'vite-plugin-what', loc: { file: cleanId, line: moved[0].start.line, column: moved[0].start.column } },
          );
        }
      }

      // Clear before either transforming the replacement or returning early.
      // Otherwise a .ts/.js module that removes its final action import leaves
      // an ID reserved forever and produces false duplicate-ID failures.
      if (isScriptModule) clearActionIdsForFile(actionFilenameForFile(cleanId));
      // Server action metadata is required in plain .js/.ts modules too, so
      // those modules pass through the same hermetic Babel transform even when
      // they contain no JSX.
      const hasDevMetadata = isScriptModule && isDevMode && !production && /['"]what-(?:core|framework)['"]/.test(code);
      if (!hasJsx && !hasServerActions && !hasDevMetadata) return null;

      const serverTransform = isSsrTransform(transformOptions, this);
      const generate = serverTransform && ssr !== false && ssrGuard !== false ? 'ssr' : 'dom';
      const guardSsr = serverTransform && ssr === false && ssrGuard !== false;
      // Hot replacement drives the browser: a server module never gets it.
      const hotModule = hotServer && !serverTransform && !frameworkFile && !transformOptions?.optimizer;

      const whatOptions = {
        generate,
        hydratable: generate === 'dom' && hydratableOutput,
        production,
        devMetadata: isDevMode && !production,
        sourceLoc: isDevMode && !production ? sourceLocFor(this) : undefined,
        autoSelector,
        verbose,
        projectRoot: rootDir || process.cwd(),
        onActionId: registerActionId,
        appSource: optedIn || autoCompile,
      };

      const finish = (result) => {
        if (!result || !result.code) {
          return null;
        }

        // Decided from the OUTPUT, not the filename: `.jsx` in the include
        // pattern says the file MAY contain JSX, not that any was lowered.
        if (guardSsr && result.metadata && result.metadata.whatBuildsDom) {
          throw ssrGuardError(cleanId);
        }

        return {
          code: result.code,
          map: result.map
        };
      };

      const compileInline = () => {
        if (native !== false && !hotModule && !whatOptions.devMetadata && !whatOptions.verbose) {
          const nativeResult = compileNative(code, {
            filename: id,
            generate,
            hydratable: whatOptions.hydratable,
            production,
            devMetadata: false,
            autoSelector,
            sourceMaps: Boolean(sourceMaps),
            frameworkFile: !whatOptions.appSource && frameworkFile,
          });
          if (nativeResult !== null) {
            return finish(nativeResult);
          }
        }
        try {
          return finish(getBabel().transformSync(code, {
            filename: id,
            sourceMaps,
            ...inputSourceMapOption(code),
            // Each statement on its source line in development (see config()).
            retainLines: isDevMode && !production,
            // Hermetic transform: never load the project's
            // babel.config.js/.babelrc. A user's React preset or unrelated
            // plugins corrupting What's JSX output is a debugging nightmare —
            // and scanning the disk for config files on every transform is
            // wasted I/O in dev.
            configFile: false,
            babelrc: false,
            plugins: [
              ...(hotModule ? [[whatHotPlugin, { file: actionFilenameForFile(cleanId), onMode: (mode) => hotModes.set(cleanId, mode) }]] : []),
              ...(typeScriptPlugin !== null && cleanId.endsWith('.tsx') ? [[typeScriptPlugin, { isTSX: true, allowDeclareFields: true }]] : []),
              [whatBabelPlugin, whatOptions]
            ],
            parserOpts: {
              plugins: ['jsx', 'typescript']
            }
          }));
        } catch (error) {
          // The SSR guard is a verdict on a transform that SUCCEEDED, not a Babel
          // failure. Passing it through the enrichment below would log "[what]
          // Error transforming <file>" over it, which says the compile broke when
          // it did not, and buries the part the developer has to read.
          if (error && error.code === 'ERR_COMPILED_JSX_IN_SSR') throw error;
          // Enrich Babel errors with file context for the error overlay
          error.plugin = 'vite-plugin-what';
          if (!error.id) error.id = id;
          if (error.loc === undefined && error._loc) {
            error.loc = { file: id, line: error._loc.line, column: error._loc.column };
          }
          console.error(`[what] Error transforming ${id}:`, error.message);
          throw error;
        }
      };

      // A production build compiles in the pool once it has shown it is
      // large (src/compile-pool.js). Only the production compile goes there:
      // no hot replacement, no type stripping, no development locations.
      const pooled = poolSize > 0 && !isDevMode && !hotModule && typeScriptPlugin === null && whatOptions.sourceLoc === undefined
        && (pool !== null || ++compiledInline > WORKER_THRESHOLD);
      if (!pooled) return compileInline();
      const active = pool ??= createCompilePool(poolSize);
      // Until a worker has loaded the compiler the main thread keeps
      // compiling: a module never waits for a worker to start.
      if (!active.warm) return compileInline();
      const pluginOptions = { ...whatOptions, onActionId: undefined, native };
      return active.compile({ code, filename: id, sourceMaps, pluginOptions }).then((out) => {
        // The main thread compiles a failed module again: it throws the
        // error the inline path throws, with its code frame and log line.
        if (out.failed) return compileInline();
        try {
          for (const metadata of out.actionIds) registerActionId(metadata);
        } catch (error) {
          // A duplicate id: compile inline from the registry as it was, so
          // the build fails with the inline error at the same call.
          if (error?.code !== 'ERR_DUPLICATE_ACTION_ID') throw error;
          clearActionIdsForFile(actionFilenameForFile(cleanId));
          return compileInline();
        }
        for (const [method, text] of out.diagnostics) console[method](text);
        return finish({ code: out.code, map: out.map, metadata: { whatBuildsDom: out.whatBuildsDom } });
      });
    },

    // Hot replacement: Vite updates the modules that accept the edit (each
    // module's mode, src/hot.js). A module that runs statements at its top
    // level, edited or run again on the way to the modules that accept the
    // update, reloads the page instead: running it again would run them twice.
    async handleHotUpdate({ file, modules, read, server: devServer }) {
      if (!hotServer || !hotModes.has(file)) return;
      const reload = runsStatements(getBabel(), await read(), file) || modules.some((mod) => reachesStatements(mod, new Set()));
      if (!reload) return;
      devServer.ws.send({ type: 'full-reload' });
      return [];
    },

    // Configure for development
    async config(config, { mode, command }) {
      // Make the `production` exports condition reachable.
      // what-framework/what-core ship pre-minified production bundles behind
      // the `production` condition in their exports maps, but Vite's default
      // resolve conditions never include `production` — so production builds
      // silently shipped the dev source (larger, with dev-only warnings).
      //
      // Guard rationale (documented choice):
      //  - Only during `vite build` in production mode — dev always uses src
      //    so the dev server, HMR, and devtools see un-minified modules.
      //  - Opt-out via `what({ prodBundles: false })` — in a monorepo with
      //    workspace-linked packages, dist/ can be stale (or missing before
      //    the first `npm run build`), and resolving `production` there would
      //    bundle outdated framework code. Apps installing from npm always
      //    have dist/ in sync with the published package, so the default is on.
      //  - `resolve.conditions` is ADDITIVE in Vite (extra conditions on top
      //    of the defaults), so import/browser/default resolution for other
      //    packages is unaffected.
      const useProdCondition = command === 'build' && mode === 'production' && prodBundles;
      // Every build except `--mode development` is What's production tier,
      // whichever files it resolves: defining __WHAT_DEV__ folds the
      // development flag (what-core/src/env.js) to false, so source builds and
      // aliased checkouts lose their dev branches exactly as dist/*.min.js does.
      const productionBuild = command === 'build' && mode !== 'development';
      // Preserve JSX so our babel plugin handles it — don't let the bundler's
      // built-in transformer (esbuild on Vite ≤7, oxc on Vite 8+) touch it.
      // jsxPreserveConfig picks the right option key for the running version.
      const jsxPreserve = jsxPreserveConfig({
        rolldownVersion: this?.meta?.rolldownVersion,
        viteVersion: await detectViteVersion(config.root),
      });
      // The dev server serves a .jsx file as this plugin prints it, lines
      // kept where the source has them (retainLines in transform): a stack
      // trace, and a location the runtime reads from one (ERR_MISSING_SIGNAL_READ,
      // an effect's call site), then names the line written. The bundler's
      // transformer would reprint the file first, without its blank lines,
      // and it has nothing else to do for one (no types, JSX preserved), so
      // it skips .jsx here, unless the app sets what it skips. A .tsx file
      // skips it too when this plugin strips its types (loadTypeScriptPlugin).
      const transformer = jsxPreserve.oxc ? 'oxc' : 'esbuild';
      if (command === 'serve' && !production) {
        typeScriptPlugin = loadTypeScriptPlugin(config.root || process.cwd());
        if (!(config[transformer] && 'exclude' in config[transformer])) {
          /** @type {any} */ (jsxPreserve)[transformer].exclude = typeScriptPlugin !== null ? /\.(?:jsx?|tsx)$/ : /\.jsx?$/;
        } else {
          typeScriptPlugin = null;
        }
      }
      // Vite's modulepreload polyfill (about 710 bytes in every entry chunk)
      // only helps browsers without native modulepreload (Safari before 17,
      // Firefox before 115), and those still load every chunk without it,
      // only later. Off unless the app sets build.modulePreload or its
      // `polyfill` key itself.
      const modulePreload = config.build?.modulePreload;
      const dropPreloadPolyfill = command === 'build'
        && (modulePreload === undefined || (typeof modulePreload === 'object' && modulePreload !== null && !('polyfill' in modulePreload)));
      return {
        ...(useProdCondition ? { resolve: { conditions: ['production'] } } : {}),
        ...(productionBuild ? { define: { __WHAT_DEV__: 'false' } } : {}),
        ...(dropPreloadPolyfill ? { build: { modulePreload: { polyfill: false } } } : {}),
        ...jsxPreserve,
        optimizeDeps: {
          // Vite 8's dependency scan transforms .jsx with these options, not
          // `oxc`, and defaults to React's automatic runtime: it would look for
          // react/jsx-dev-runtime and print "Failed to run dependency scan".
          ...(jsxPreserve.oxc ? {
            rolldownOptions: {
              transform: { jsx: 'preserve' },
              plugins: [{ name: 'what-dependency-jsx', transform: optimizeDependency }],
            },
          } : {
            esbuildOptions: {
              plugins: [{
                name: 'what-dependency-jsx',
                setup(build) {
                  build.onLoad({ filter: SCRIPT_MODULE_RE }, async ({ path: id }) => {
                    const file = id.replace(/\\/g, '/');
                    if (!dependencyPackage(file, rootDir, dependencyPackages)) return undefined;
                    // The dev server never compiles in the pool, so this settles at once.
                    const result = await optimizeDependency.call(undefined, await fs.promises.readFile(id, 'utf8'), file);
                    if (result === null) return undefined;
                    const ext = /\.([jt]sx?)$/.exec(id)?.[1];
                    return { contents: result.code, loader: ext ?? (/\.[cm]ts$/.test(id) ? 'ts' : 'js') };
                  });
                },
              }],
            },
          }),
          // Exclude framework packages from Vite's dependency pre-bundling.
          //
          // Bug class this prevents — "dual module instance":
          //   The compiler emits `import { ... } from 'what-framework/render'`
          //   (a subpath resolved to the source file). Meanwhile user code
          //   imports `'what-framework'` (the package entry). If Vite
          //   pre-bundles `'what-framework'` into an esbuild chunk under
          //   node_modules/.vite, those two import paths resolve to two
          //   *different* module instances. Module-scoped state — the
          //   current owner that components and hooks resolve through,
          //   the signal subscriber registry — is duplicated, so a signal
          //   created in user code never notifies effects created via the
          //   compiler-emitted path, and `getCurrentComponent()` returns
          //   undefined inside components mounted through compiler output.
          //
          // Why `exclude` is the right knob:
          //   `include` would force pre-bundling of the package entry, which
          //   does not resolve the subpath import the compiler emits — so the
          //   split persists. Using `exclude` tells Vite to skip the optimizer
          //   for these packages and serve them via the normal module graph,
          //   where both the package entry and the `/render` subpath share
          //   a single ESM module record.
          //
          // Regression symptom if this is removed:
          //   Components mount but lifecycle hooks (onMount, onCleanup) and
          //   shared store state silently no-op; effects don't re-run on
          //   signal writes from user code; SSR/CSR hydration mismatches.
          exclude: ['what-framework', 'what-core', 'what-compiler', 'what-router'],
        }
      };
    }
  };
  return plugin;
}


// Named export for compatibility
export { whatVitePlugin as what };
