// The browser half of a buildless app: which framework packages the page
// loads as native ES modules, the import map that resolves their bare
// specifiers, and the modulepreload hints for the client entry's static
// import graph. Node only (reads node_modules).

import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

// In development the page also loads the two devtools entries the client
// entry imports behind __WHAT_DEV__ (the rest of what-devtools-mcp is the Node
// MCP server). They are devDependencies, so a production install lacks them.
const DEVTOOLS = { 'what-devtools': ['.'], 'what-devtools-mcp': ['./client'] };

/**
 * The packages the browser loads: what-framework and the packages its
 * entries re-export, with every subpath they export, each found the way Node
 * finds it from `root` and served at /node_modules/<name>/. For production
 * each export maps to the package's production build (dist/*.min.js) and
 * `dirs` lists only that build's files.
 *
 * @param {{ root: string, dev?: boolean, production?: boolean }} options
 */
export function clientPackages({ root, dev = false, production = false }) {
  const conditions = production ? PRODUCTION_CONDITIONS : BROWSER_CONDITIONS;
  const framework = clientPackage(root, 'what-framework', root, undefined, conditions);
  const packages = [framework, ...['what-core', 'what-router', 'what-server'].map((name) => clientPackage(root, name, framework.dir, undefined, conditions))];
  if (dev) {
    for (const [name, subpaths] of Object.entries(DEVTOOLS)) {
      try {
        packages.push(clientPackage(root, name, root, subpaths, BROWSER_CONDITIONS));
      } catch (err) {
        if (/** @type {any} */ (err).code !== 'MODULE_NOT_FOUND') throw err;
      }
    }
  }
  return packages;
}

/**
 * The import map for clientPackages(). A package's own `#` imports (what-core's
 * `#env`) resolve only inside the package, so they sit in its URL's scope.
 *
 * @param {ReturnType<typeof clientPackages>} packages
 */
export function importMapFor(packages) {
  return {
    imports: Object.fromEntries(packages.flatMap((pkg) => pkg.imports)),
    scopes: Object.fromEntries(packages.filter((pkg) => pkg.scope.length).map((pkg) => [pkg.url, Object.fromEntries(pkg.scope)])),
  };
}

/**
 * @param {string} root
 * @param {string} name
 * @param {string} from
 * @param {string[] | undefined} subpaths
 * @param {Set<string>} conditions
 */
function clientPackage(root, name, from, subpaths, conditions) {
  let dir = dirname(createRequire(join(from, 'package.json')).resolve(name));
  while (!isPackage(dir, name)) {
    if (dirname(dir) === dir) throw new Error(`no package.json names ${name}`);
    dir = dirname(dir);
  }
  // Served and published through the project's node_modules when that path
  // leads to the same package (hoisted, or linked).
  const local = join(root, 'node_modules', name);
  const home = existsSync(local) && realpathSync(local) === realpathSync(dir) ? local : dir;

  const url = `/node_modules/${name}/`;
  const pkg = readPackage(dir);
  /** @type {[string, string][]} */
  const imports = [];
  const tops = new Set();
  for (const [subpath, target] of Object.entries(pkg.exports)) {
    if (subpaths && !subpaths.includes(subpath)) continue;
    const file = browserFile(target, conditions);
    if (!file) continue;
    imports.push([name + subpath.slice(1), url + file.slice(2)]);
    tops.add(file.startsWith(BUILDLESS_DIR) ? BUILDLESS_DIR.slice(2, -1) : file.slice(2).split('/')[0]);
  }
  /** @type {[string, string][]} */
  const scope = [];
  for (const [specifier, target] of Object.entries(pkg.imports ?? {})) {
    const file = browserFile(target, conditions);
    if (!file) continue;
    scope.push([specifier, url + file.slice(2)]);
    tops.add(file.slice(2).split('/')[0]);
  }
  const dirs = [...tops].map((top) => ({ url: `${url}${top}/`, dir: join(home, top) }));
  return { name, dir, url, imports, scope, dirs: conditions === PRODUCTION_CONDITIONS ? dirs.flatMap(productionFiles) : dirs };
}

// The production build's files under a directory, each as its own entry
// (a URL with no trailing '/' names one file): its *.min.js, which import only
// each other, or under dist/buildless/ every .js file (the entries and the
// core.js they share).
/** @param {{ url: string, dir: string }} at */
function productionFiles({ url, dir }) {
  const buildless = url.endsWith(BUILDLESS_DIR.slice(1));
  const files = [];
  const pending = [''];
  while (pending.length > 0) {
    const at = /** @type {string} */ (pending.pop());
    for (const entry of readdirSync(join(dir, at), { withFileTypes: true })) {
      const path = at + entry.name;
      if (entry.isDirectory()) {
        if (buildless || path !== BUILDLESS_DIR.slice(7, -1)) pending.push(path + '/');
      } else if (buildless ? entry.name.endsWith('.js') : entry.name.endsWith('.min.js')) {
        files.push({ url: url + path, dir: join(dir, path) });
      }
    }
  }
  return files;
}

// The file a browser import of an export resolves to: its `browser`, `import`
// or `default` condition, whichever the package lists first; for production,
// its `buildless` build (what-core's entries bundled over one shared core.js,
// a few requests instead of one per module), else its `production` build.
// `node` is the server's. An import with no production build (what-core's
// `#env`, which the production build does not import) is not mapped for
// production.
const BROWSER_CONDITIONS = new Set(['browser', 'import', 'default']);
const PRODUCTION_CONDITIONS = new Set(['buildless', 'production']);
const BUILDLESS_DIR = './dist/buildless/';

/** @param {any} target @param {Set<string>} conditions @returns {string | null} */
function browserFile(target, conditions) {
  if (typeof target === 'string') return conditions === PRODUCTION_CONDITIONS ? null : target;
  if (conditions === PRODUCTION_CONDITIONS) {
    for (const condition of conditions) {
      const file = condition in target ? browserFile(target[condition], BROWSER_CONDITIONS) : null;
      if (file) return file;
    }
    return null;
  }
  for (const [condition, value] of Object.entries(target)) {
    const file = conditions.has(condition) ? browserFile(value, BROWSER_CONDITIONS) : null;
    if (file) return file;
  }
  return null;
}

/** @param {string} dir */
function readPackage(dir) {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
}

/** @param {string} dir @param {string} name */
function isPackage(dir, name) {
  return existsSync(join(dir, 'package.json')) && readPackage(dir).name === name;
}

// --- modulepreload hints ---

// Static `import ... from 'x'`, `import 'x'` and `export ... from 'x'`, in
// source and in minified output. A dynamic import('x') never matches: the
// character after `import` is `(`.
const STATIC_IMPORT = /(?:^|[;\s}])(?:import|export)\s*(?:[\w$*{}\s,]+?\s*from\s*)?["']([^"'\n]+)["']/g;

// The source with comments and template literal text blanked out, so a code
// example in a doc comment or an error message's template is not taken for an
// import. Quoted strings stay: a specifier is one. A regex literal is told
// from division by the character before it; a misread can only add or lose a
// hint, never a file the server would not serve.
/** @param {string} src */
function codeOf(src) {
  let out = '';
  let i = 0;
  let prev = '';
  /** @type {number[]} */
  const braces = []; // brace depth at each open `${`
  let depth = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      const end = src.indexOf('\n', i);
      i = end === -1 ? src.length : end;
    } else if (c === '/' && n === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? src.length : end + 2;
      out += ' ';
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < src.length && src[j] !== c && src[j] !== '\n') j += src[j] === '\\' ? 2 : 1;
      out += src.slice(i, j + 1);
      i = j + 1;
      prev = c;
    } else if (c === '`' || (c === '}' && braces.length && braces[braces.length - 1] === depth)) {
      if (c === '}') braces.pop();
      let j = i + 1;
      while (j < src.length && src[j] !== '`' && !(src[j] === '$' && src[j + 1] === '{')) j += src[j] === '\\' ? 2 : 1;
      if (src[j] === '$') {
        braces.push(depth);
        j += 1;
      }
      out += ' ';
      i = j + 1;
      prev = '`';
    } else if (c === '/' && (prev === '' || '(,=:[!&|?{};+-*%<>~^'.includes(prev))) {
      let j = i + 1;
      let inClass = false;
      while (j < src.length && src[j] !== '\n' && (inClass || src[j] !== '/')) {
        if (src[j] === '\\') j += 1;
        else if (src[j] === '[') inClass = true;
        else if (src[j] === ']') inClass = false;
        j += 1;
      }
      out += ' ';
      i = j + 1;
      prev = '/';
    } else {
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      if (!/\s/.test(c)) prev = c;
      out += c;
      i += 1;
    }
  }
  return out;
}

// file -> { mtimeMs, size, specifiers }
const scanned = new Map();

/**
 * The specifiers `file` imports statically, or null when it is not a file
 * (a path `resolveFile` allowed that is missing, or a directory).
 * @param {string} file
 */
function specifiersOf(file) {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) return null;
  const hit = scanned.get(file);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.specifiers;
  const source = codeOf(readFileSync(file, 'utf8'));
  const specifiers = [...new Set([...source.matchAll(STATIC_IMPORT)].map((m) => m[1]))];
  scanned.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, specifiers });
  return specifiers;
}

/**
 * The URL a module at `importer` loads for `specifier`: relative and absolute
 * paths against the importer, bare specifiers through the import map (its
 * scopes first, then exact keys, then the longest `/`-ending prefix). Null for
 * a bare specifier the map does not name or a full URL.
 *
 * @param {string} specifier
 * @param {string} importer
 * @param {{ imports?: Record<string, string>, scopes?: Record<string, Record<string, string>> }} importMap
 */
function resolveSpecifier(specifier, importer, importMap) {
  if (specifier.startsWith('/') || specifier.startsWith('./') || specifier.startsWith('../')) {
    return new URL(specifier, 'http://x' + importer).pathname;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier)) return null;
  const scopes = Object.entries(importMap.scopes || {})
    .filter(([prefix]) => importer.startsWith(prefix))
    .sort((a, b) => b[0].length - a[0].length);
  for (const [, map] of [...scopes, ['', importMap.imports || {}]]) {
    const target = lookup(specifier, /** @type {Record<string, string>} */ (map));
    if (target) return new URL(target, 'http://x' + importer).pathname;
  }
  return null;
}

/** @param {string} specifier @param {Record<string, string>} map */
function lookup(specifier, map) {
  if (Object.hasOwn(map, specifier)) return map[specifier];
  let best = '';
  for (const key of Object.keys(map)) {
    if (key.endsWith('/') && specifier.startsWith(key) && key.length > best.length) best = key;
  }
  return best ? map[best] + specifier.slice(best.length) : null;
}

/**
 * The URLs of every module the client entry imports statically, directly or
 * through other modules (re-exports included, dynamic import() not), resolved
 * through the page's import map. `resolveFile(url)` is the app's own static
 * file check: a URL it refuses (returns a falsy value for) is neither listed
 * nor followed, so a hint never names a file the server would not serve. Nor
 * is a URL whose file is missing: a hint must not fail the page it is on.
 * The entry itself is not listed: its <script> fetches it.
 *
 * @param {string} entry the client entry's URL path, as in the page's <script>
 * @param {{ importMap: { imports?: Record<string, string>, scopes?: Record<string, Record<string, string>> }, resolveFile: (url: string) => string | null | undefined | false }} options
 * @returns {string[]}
 */
export function modulePreloads(entry, { importMap, resolveFile }) {
  const seen = new Set([entry]);
  const order = [];
  const pending = [entry];
  while (pending.length > 0) {
    const url = /** @type {string} */ (pending.shift());
    const file = resolveFile(url);
    const specifiers = file ? specifiersOf(file) : null;
    if (specifiers === null) continue;
    if (url !== entry) order.push(url);
    for (const specifier of specifiers) {
      const next = resolveSpecifier(specifier, url, importMap);
      if (next && !seen.has(next)) {
        seen.add(next);
        pending.push(next);
      }
    }
  }
  return order;
}

/**
 * `<link rel="modulepreload">` tags for a list of URLs (modulePreloads()).
 * Put them after the page's import map (a preload placed before it makes
 * browsers ignore the map) and after its stylesheets (over HTTP/1.1 the
 * render-blocking CSS would otherwise wait behind them).
 *
 * @param {string[]} urls
 */
export function modulePreloadTags(urls) {
  return urls
    .map((url) => `<link rel="modulepreload" href="${url.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')}">`)
    .join('');
}
