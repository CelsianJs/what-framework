/**
 * Mixed JSX: native What files and React files in one Vite app, both written
 * as plain JSX. Installed by reactCompat() when the app also uses
 * what-compiler's plugin (what() from what-compiler/vite). See MIXED.md.
 *
 * Every .jsx/.tsx file of the app is one of two kinds:
 *
 * - A React file: it imports react or react-dom, carries the
 *   `@jsxImportSource react` pragma, matches the `react` option, or calls a
 *   hook (`useX()`, or `lib.useX()` on a namespace or default import) it
 *   imports from React (a React package or a React file).
 *   Its JSX becomes what-react createElement calls, so it runs with React's
 *   rules. A JSX tag in it that is a native component becomes a native
 *   wrapper, so that component still runs once and keeps its state.
 * - A native file: everything else. what-compiler compiles its JSX. A JSX
 *   element whose tag comes from React (a package that depends on react, or a
 *   React file, also through re-exports) becomes a React island with its
 *   whole subtree; the rest of the file is left to what-compiler untouched.
 *
 * Nothing changes in a native file that uses no React component.
 */

import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { addRefresh } from './refresh-transform.js';
import { analyzeModule, translateModule, TRANSLATED_MODULE } from './translate.js';

const MIXED_MODULE = 'what-react/mixed';
// what-compiler leaves a module carrying this alone: its JSX is already lowered.
export const REACT_SOURCE_MARKER = '/* what-react: react source */';
// What a React file's output ends with. The marker is there twice: Vite 6 and
// earlier run esbuild between this plugin and what-compiler, and esbuild
// drops comments, so a comment alone never reached the compiler, which then
// treated every React file as its own. The string statement before it
// survives esbuild, and a production build removes it as dead code.
const REACT_SOURCE_TAIL = `\n${JSON.stringify(REACT_SOURCE_MARKER)};\n${REACT_SOURCE_MARKER}`;

const REACT_SOURCES = new Set(['react', 'react-dom', 'react-dom/client', 'react-dom/server', 'react-dom/server.browser', 'react-dom/server.node', 'react-dom/server.edge', 'react-dom/static', 'react/jsx-runtime', 'react/jsx-dev-runtime']);
const SCRIPT_RE = /\.[cm]?[jt]sx?$/;
const HOOK_RE = /^use[A-Z0-9]/;
const PRAGMA_RE = /@jsxImportSource\s+(\S+)/;

export function loadBabel(root) {
  const attempts = [path.join(root, 'package.json'), import.meta.url];
  for (const from of attempts) {
    try {
      const require = createRequire(from);
      return require('@babel/core');
    } catch { /* try the next */ }
    try {
      // what-compiler depends on @babel/core; under a strict layout it is
      // reachable from the compiler only.
      const require = createRequire(from);
      return createRequire(require.resolve('what-compiler'))('@babel/core');
    } catch { /* try the next */ }
  }
  throw new Error('[what-react] Mixed JSX needs @babel/core, which what-compiler installs. Install what-compiler (or @babel/core) in this project.');
}

export function parserPlugins(file) {
  return /\.[cm]?tsx?$/.test(file) ? ['jsx', 'typescript'] : ['jsx'];
}

function matches(pattern, value) {
  if (!pattern) return false;
  if (Array.isArray(pattern)) return pattern.some((p) => matches(p, value));
  if (pattern instanceof RegExp) { pattern.lastIndex = 0; return pattern.test(value); }
  if (typeof pattern === 'function') return !!pattern(value);
  if (typeof pattern === 'string') return value.startsWith(pattern);
  return false;
}

function isBare(source) {
  return !source.startsWith('.') && !source.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(source) && !source.startsWith('\0');
}

function packageNameOf(source) {
  const parts = source.split('/');
  return source.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** The nearest package.json above `file` that names a package. */
function packageJsonAbove(file) {
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (path.basename(dir) === 'node_modules') return null;
    const f = path.join(dir, 'package.json');
    if (fs.existsSync(f)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (pkg.name) return pkg;
      } catch { /* unreadable: keep looking */ }
    }
  }
  return null;
}

/** A package's package.json, looked up the way Node finds `name` from `fromDir`. */
function packageJsonByName(name, fromDir) {
  for (let dir = fromDir; ; dir = path.dirname(dir)) {
    const f = path.join(dir, 'node_modules', name, 'package.json');
    if (fs.existsSync(f)) {
      try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; }
    }
    if (dir === path.dirname(dir)) return null;
  }
}

/** Whether a package is React code: react itself, or a package that depends on it. */
export function isReactPackage(pkg) {
  if (!pkg || !pkg.name) return false;
  if (pkg.name === 'react' || pkg.name === 'react-dom') return true;
  if (pkg.name === 'what-react') return false;
  const deps = { ...pkg.dependencies, ...pkg.peerDependencies };
  return 'react' in deps || 'react-dom' in deps;
}

/**
 * Decides which JSX tags are React components. `resolve(source, importer)`
 * resolves an import to a file path (Vite's resolver), or null.
 */
export function createClassifier({ babel, root, react: reactOption, translate: translateOption = false, resolve, isOptimized = (id) => id.includes('/node_modules/.vite/') }) {
  const t = babel.types;
  /** @type {Map<string, { mtime: number, ast: any, code: string }>} */
  const parsed = new Map();
  /** @type {Map<string, Promise<boolean>>} */
  const fileKinds = new Map();
  /** @type {Map<string, Promise<boolean>>} */
  const exportKinds = new Map();
  /** @type {Map<string, boolean>} */
  const packageKinds = new Map();

  function parseFile(file, code) {
    let mtime = 0;
    try { mtime = fs.statSync(file).mtimeMs; } catch { /* virtual */ }
    const hit = parsed.get(file);
    if (hit && hit.mtime === mtime && (code === undefined || hit.code === code)) return hit.ast;
    if (code === undefined) {
      try { code = fs.readFileSync(file, 'utf8'); } catch { return null; }
    }
    let ast;
    try {
      ast = babel.parseSync(code, {
        filename: file, configFile: false, babelrc: false, sourceType: 'module',
        parserOpts: { plugins: parserPlugins(file) },
      });
    } catch {
      ast = null; // what-compiler reports the syntax error
    }
    parsed.set(file, { mtime, ast, code });
    return ast;
  }

  /** @type {WeakMap<object, { imports: Map<string, { source: string, name: string }>, decls: Map<string, any> }>} */
  const infos = new WeakMap();
  // A file's module-level bindings: what it imports, and what it declares.
  function infoOf(ast) {
    let info = infos.get(ast);
    if (info !== undefined) return info;
    const imports = new Map();
    const decls = new Map();
    for (const node of ast.program.body) {
      if (t.isImportDeclaration(node)) {
        if (node.importKind === 'type') continue;
        for (const s of node.specifiers) {
          if (s.importKind === 'type') continue;
          if (t.isImportSpecifier(s)) imports.set(s.local.name, { source: node.source.value, name: s.imported.name ?? s.imported.value });
          else if (t.isImportDefaultSpecifier(s)) imports.set(s.local.name, { source: node.source.value, name: 'default' });
          else if (t.isImportNamespaceSpecifier(s)) imports.set(s.local.name, { source: node.source.value, name: '*' });
        }
        continue;
      }
      const decl = t.isExportNamedDeclaration(node) || t.isExportDefaultDeclaration(node) ? node.declaration : node;
      if (t.isFunctionDeclaration(decl) && decl.id) decls.set(decl.id.name, decl);
      else if (t.isClassDeclaration(decl) && decl.id) decls.set(decl.id.name, decl);
      else if (t.isVariableDeclaration(decl)) {
        for (const d of decl.declarations) if (t.isIdentifier(d.id)) decls.set(d.id.name, d.init);
      }
    }
    info = { imports, decls };
    infos.set(ast, info);
    return info;
  }

  /** @type {WeakMap<object, Promise<{ names: Set<string>, kept: Map<string, { why: string, node: any }> }>>} */
  const translations = new WeakMap();
  /** @type {Promise<any> | null} */
  let compilerLoad = null;
  /**
   * Translate mode's decision for a React file (translate.js): the
   * components it makes native, by local name, and the ones what-compiler
   * would refuse to compile as native (markup React renders and What's
   * templates refuse: a static `data:` URL, a `<tr>` straight in a
   * `<table>`), which stay React, with what-compiler's reason. The same for
   * the file's importers (exportIsReact) and for its own transform.
   */
  function translation(file, code) {
    const ast = parseFile(file, code);
    if (!ast || !translates(translateOption, root, file)) return Promise.resolve({ names: new Set(), kept: new Map() });
    let hit = translations.get(ast);
    if (hit === undefined) {
      hit = decideTranslation(file, parsed.get(file)?.code ?? code);
      translations.set(ast, hit);
    }
    return hit;
  }

  async function decideTranslation(file, code) {
    compilerLoad ??= loadCompiler(root);
    const compiler = await compilerLoad;
    /** @type {Map<string, { why: string, node: any }>} */
    const kept = new Map();
    for (;;) {
      const ast = babel.parseSync(code, { filename: file, configFile: false, babelrc: false, sourceType: 'module', parserOpts: { plugins: parserPlugins(file) } });
      const names = new Set();
      /** @type {any[]} */
      let located = [];
      /** @type {any} */
      let failure = null;
      babel.traverse(ast, {
        Program(p) {
          p.stop();
          const verdicts = analyzeModule(babel, p, code, kept);
          for (const v of verdicts.values()) if (v.ok && v.kind === 'component') names.add(v.name);
          if (names.size === 0 || compiler === null) return;
          located = [...verdicts.values()].filter((v) => v.ok && v.kind === 'component').map((v) => ({ name: v.name, loc: v.fn.node.loc }));
          const { scopes } = translateModule(babel, p, verdicts, (name) => t.identifier(name));
          // Only the translated code is what-compiler's to compile.
          p.traverse({
            'JSXElement|JSXFragment'(q) {
              if (q.findParent((x) => scopes.has(x.node)) === null) q.replaceWith(t.nullLiteral());
            },
          });
          try {
            babel.transformFromAstSync(ast, code, { filename: file, configFile: false, babelrc: false, code: false, cloneInputAst: false, plugins: [[compiler, { production: true }]] });
          } catch (error) {
            failure = error;
          }
        },
      });
      if (failure === null || !failure.loc) return { names, kept };
      const { line, column } = failure.loc;
      const inside = (loc) => loc && (line > loc.start.line || (line === loc.start.line && column >= loc.start.column))
        && (line < loc.end.line || (line === loc.end.line && column <= loc.end.column));
      const owner = located.find((c) => inside(c.loc));
      // An error outside the translated code is what-compiler's to report.
      if (owner === undefined) return { names, kept };
      const message = String(failure.message).split('\n')[0].replace(/^.*?: (?=ERR_)/, '').replace(/ at [^:]+:\d+:\d+:/, ':');
      kept.set(owner.name, { why: WHY_COMPILER(message), node: { loc: { start: failure.loc } } });
    }
  }

  // The `use*` functions `node` calls by name.
  function hookCalls(node) {
    const names = new Set();
    t.traverseFast(node, (n) => {
      if (t.isCallExpression(n) && t.isIdentifier(n.callee) && HOOK_RE.test(n.callee.name)) names.add(n.callee.name);
    });
    return names;
  }

  // The `use*` functions `node` calls as a member of a variable
  // (`rhf.useForm()`, `Form.useForm()`): [variable, hook name] pairs.
  function memberHookCalls(node) {
    /** @type {Map<string, [string, string]>} */
    const calls = new Map();
    t.traverseFast(node, (n) => {
      if (!t.isCallExpression(n) || !t.isMemberExpression(n.callee) || n.callee.computed) return;
      const { object, property } = n.callee;
      if (t.isIdentifier(object) && t.isIdentifier(property) && HOOK_RE.test(property.name)) calls.set(object.name + '.' + property.name, [object.name, property.name]);
    });
    return [...calls.values()];
  }

  // Whether `object.name()` calls a React hook: `object` is a namespace
  // import (the hook is its export `name`) or a default import (an object
  // of React code) of the file.
  function memberHookIsReact(file, ast, object, name, seen) {
    const imp = infoOf(ast).imports.get(object);
    if (!imp) return false;
    return importIsReact(imp.source, file, imp.name === '*' ? name : imp.name, seen);
  }

  // The identifier a call's callee starts from (`create(...)`, `zustand.create(...)`).
  function calleeRoot(callee) {
    while (t.isMemberExpression(callee)) callee = callee.object;
    return t.isIdentifier(callee) ? callee.name : null;
  }

  // The identifier the value `node` is made from: the library a component is
  // made by calling (`styled.button\`…\``, `styled('span')(…)`,
  // `styled(Base).attrs(…)\`…\``, `motion.create(Box)`), the object it is
  // read from (`lib.Chart`), or the binding it names.
  function madeFrom(node) {
    for (;;) {
      if (t.isTaggedTemplateExpression(node)) node = node.tag;
      else if (t.isCallExpression(node)) node = node.callee;
      else if (t.isMemberExpression(node) && !node.computed) node = node.object;
      else if (t.isTSAsExpression(node) || t.isTSNonNullExpression(node) || t.isTSSatisfiesExpression(node)) node = node.expression;
      else break;
    }
    return t.isIdentifier(node) ? node.name : null;
  }

  /**
   * Whether the module-level binding `name` of `file` is a value React code
   * made: what a React package returns (`const Button = styled.button\`…\``,
   * Emotion's `styled('span')(…)`), a member of a React import
   * (`const Chart = lib.Chart`), or another such binding. A component is
   * React code where it is made, so a tag of it is a React tag.
   */
  function madeByReact(file, ast, name, seen) {
    const key = file + '#made:' + name;
    if (seen.has(key)) return Promise.resolve(false);
    return valueIsReact(file, ast, infoOf(ast).decls.get(name), new Set(seen).add(key));
  }

  // Whether the expression `init` (a module-level value of `file`) is made
  // by React code (madeByReact).
  async function valueIsReact(file, ast, init, seen) {
    if (init == null || !t.isExpression(init) || t.isArrowFunctionExpression(init) || t.isFunctionExpression(init) || t.isClassExpression(init)) return false;
    const root = madeFrom(init);
    if (root === null || HOOK_RE.test(root)) return false;
    const imp = infoOf(ast).imports.get(root);
    // `lib.Chart` of `import * as lib`: the export it names.
    if (imp) return importIsReact(imp.source, file, imp.name === '*' && t.isMemberExpression(init) && t.isIdentifier(init.property) ? init.property.name : imp.name, seen);
    return madeByReact(file, ast, root, seen);
  }

  /**
   * Whether the hook `name` (a module-level binding of `file`) is React's: one
   * imported from React code, one a React package builds (`const useStore =
   * create(...)` with zustand's create), or a custom hook that calls one.
   */
  async function hookIsReact(file, ast, name, seen) {
    const key = file + '#hook:' + name;
    if (seen.has(key)) return false;
    seen = new Set(seen).add(key);
    const { imports, decls } = infoOf(ast);
    const imp = imports.get(name);
    if (imp) return importIsReact(imp.source, file, imp.name, seen);
    if (!decls.has(name)) return false;
    const decl = decls.get(name);
    if (t.isCallExpression(decl)) {
      const root = calleeRoot(decl.callee);
      const from = root !== null ? imports.get(root) : undefined;
      if (from && !HOOK_RE.test(root) && await importIsReact(from.source, file, from.name, seen)) return true;
    }
    const body = t.isFunctionDeclaration(decl) || t.isArrowFunctionExpression(decl) || t.isFunctionExpression(decl) ? decl
      : t.isCallExpression(decl) ? decl : null;
    if (body === null) return false;
    for (const called of hookCalls(body)) {
      if (called !== name && await hookIsReact(file, ast, called, seen)) return true;
    }
    for (const [object, called] of memberHookCalls(body)) {
      if (await memberHookIsReact(file, ast, object, called, seen)) return true;
    }
    return false;
  }

  function invalidate(file) {
    parsed.delete(file);
    // What another file decided through this one can change too.
    fileKinds.clear();
    exportKinds.clear();
  }

  function packageIsReact(resolved, source, importer) {
    /** @type {{ name?: string, [field: string]: unknown } | null} */
    let pkg = null;
    if (resolved && resolved.includes('/node_modules/') && !isOptimized(resolved)) pkg = packageJsonAbove(resolved);
    if (!pkg && isBare(source)) pkg = packageJsonByName(packageNameOf(source), path.dirname(importer));
    // A package.json with no name is not a React package (isReactPackage).
    if (!pkg || !pkg.name) return false;
    let kind = packageKinds.get(pkg.name);
    if (kind === undefined) {
      kind = isReactPackage(pkg);
      packageKinds.set(pkg.name, kind);
    }
    return kind;
  }

  /** Whether `name`, imported from `source` by `importer`, is React code. */
  async function importIsReact(source, importer, name, seen) {
    if (REACT_SOURCES.has(source)) return true;
    let resolved;
    try { resolved = await resolve(source, importer); } catch { resolved = null; }
    if (resolved) resolved = resolved.split('?')[0];
    if (!resolved || resolved.includes('/node_modules/') || isOptimized(resolved) || !path.isAbsolute(resolved)) {
      return isBare(source) || (resolved && (resolved.includes('/node_modules/') || isOptimized(resolved))) ? packageIsReact(resolved, source, importer) : false;
    }
    return exportIsReact(resolved, name, seen);
  }

  /** Whether `file` is a React file (all its JSX follows React's rules). */
  function fileIsReact(file, code, seen = new Set()) {
    const key = file;
    // Asked again while deciding it (an import cycle): not React from here.
    if (seen.has(file)) return Promise.resolve(false);
    if (code === undefined && fileKinds.has(key)) return fileKinds.get(key);
    const result = decideFile(file, code, seen);
    if (code === undefined) fileKinds.set(key, result);
    return result;
  }

  async function decideFile(file, code, seen) {
    if (!SCRIPT_RE.test(file)) return false;
    seen = new Set(seen).add(file);
    const ast = parseFile(file, code);
    if (!ast) return false;
    const pragma = pragmaOf(ast);
    if (pragma === 'react') return true;
    if (pragma !== null) return false;
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (matches(reactOption, rel)) return true;
    for (const node of ast.program.body) {
      if (!t.isImportDeclaration(node) || node.importKind === 'type') continue;
      const values = node.specifiers.filter((s) => s.importKind !== 'type');
      if (REACT_SOURCES.has(node.source.value) && (values.length > 0 || node.specifiers.length === 0)) return true;
    }
    // A file that calls a React hook is React code.
    const { imports, decls } = infoOf(ast);
    for (const called of hookCalls(ast.program)) {
      if (!imports.has(called) && !decls.has(called)) continue;
      if (await hookIsReact(file, ast, called, seen)) return true;
    }
    for (const [object, called] of memberHookCalls(ast.program)) {
      if (await memberHookIsReact(file, ast, object, called, seen)) return true;
    }
    return false;
  }

  function exportIsReact(file, name, seen = new Set()) {
    const key = file + '\0' + name;
    if (seen.has(file + '#' + name)) return Promise.resolve(false);
    if (exportKinds.has(key)) return exportKinds.get(key);
    const result = decideExport(file, name, seen);
    exportKinds.set(key, result);
    return result;
  }

  async function decideExport(file, name, seen) {
    if (!SCRIPT_RE.test(file)) return false;
    // A component a React file declares itself is React; a name it
    // re-exports is whatever it is where it comes from.
    const reactFile = await fileIsReact(file, undefined, seen);
    if (name === '*') return reactFile;
    seen = new Set(seen).add(file + '#' + name);
    const ast = parseFile(file);
    if (!ast) return false;
    const { imports } = infoOf(ast);
    // Translate mode: a component of a React file that translates is native.
    const translated = reactFile ? (await translation(file)).names : new Set();
    const local = async (binding) => {
      const imp = imports.get(binding);
      if (imp) return importIsReact(imp.source, file, imp.name, seen);
      if (translated.has(binding)) return false;
      return reactFile || (HOOK_RE.test(binding) && hookIsReact(file, ast, binding, seen)) || madeByReact(file, ast, binding, seen);
    };
    const declares = (decl) => {
      if (!decl) return false;
      if (t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl)) return decl.id?.name === name;
      if (t.isVariableDeclaration(decl)) return decl.declarations.some((d) => t.isIdentifier(d.id, { name }));
      return false;
    };
    const stars = [];
    for (const node of ast.program.body) {
      if (t.isExportNamedDeclaration(node) && node.exportKind !== 'type') {
        if (declares(node.declaration)) return !translated.has(name) && (reactFile || (HOOK_RE.test(name) && hookIsReact(file, ast, name, seen)) || madeByReact(file, ast, name, seen));
        for (const s of node.specifiers) {
          const exported = s.exported.name ?? s.exported.value;
          if (exported !== name) continue;
          if (node.source) {
            const from = t.isExportNamespaceSpecifier(s) ? '*' : (s.local.name ?? s.local.value);
            return importIsReact(node.source.value, file, from, seen);
          }
          return local(s.local.name);
        }
      } else if (t.isExportDefaultDeclaration(node) && name === 'default') {
        if (t.isIdentifier(node.declaration)) return local(node.declaration.name);
        if (t.isFunctionDeclaration(node.declaration) && node.declaration.id && translated.has(node.declaration.id.name)) return false;
        return reactFile || valueIsReact(file, ast, node.declaration, seen);
      } else if (t.isExportAllDeclaration(node) && node.exportKind !== 'type') {
        if (node.exported) {
          if ((node.exported.name ?? node.exported.value) === name) return importIsReact(node.source.value, file, '*', seen);
        } else {
          stars.push(node.source.value);
        }
      }
    }
    for (const source of stars) {
      if (await importIsReact(source, file, name, seen)) return true;
    }
    return false;
  }

  function pragmaOf(ast) {
    for (const c of ast.comments || []) {
      const m = PRAGMA_RE.exec(c.value);
      if (m) return m[1];
    }
    return null;
  }

  /**
   * The facts a file's kind and its exports' kinds rest on, as a string: a
   * change to them (in development) means files that import it may compile
   * differently.
   */
  function signature(file, code) {
    const ast = parseFile(file, code);
    if (!ast) return '';
    const parts = [pragmaOf(ast) ?? ''];
    // The imports a hook is called on as a member (`rhf.useForm()`).
    const hookObjects = new Set(memberHookCalls(ast.program).map(([object]) => object));
    for (const node of ast.program.body) {
      if (t.isImportDeclaration(node)) {
        parts.push('i:' + node.source.value + ':' + node.specifiers.map((s) => s.local.name).filter((n) => HOOK_RE.test(n) || hookObjects.has(n) || REACT_SOURCES.has(node.source.value)).join(','));
      } else if ((t.isExportNamedDeclaration(node) && (node.source || node.specifiers.length > 0)) || t.isExportAllDeclaration(node)) {
        parts.push('e:' + (node.source ? node.source.value : '') + ':' + (node.specifiers || []).map((s) => s.exported.name ?? s.exported.value).join(','));
      } else if (t.isExportDefaultDeclaration(node) && t.isExpression(node.declaration)) {
        parts.push('m:default:' + (madeFrom(node.declaration) ?? ''));
      }
    }
    // The components it makes from another binding (madeByReact):
    // `const Button = styled.button\`…\``.
    for (const [name, init] of infoOf(ast).decls) {
      if (/^[A-Z]/.test(name) && t.isExpression(init) && !t.isFunction(init) && !t.isClassExpression(init)) {
        const root = madeFrom(init);
        if (root !== null) parts.push('m:' + name + ':' + root);
      }
    }
    return parts.join('|');
  }

  /** The file's `@jsxImportSource` pragma, or null. */
  function pragma(file, code) {
    const ast = parseFile(file, code);
    return ast ? pragmaOf(ast) : null;
  }

  /** Whether the module-level binding `name` of `file` (parsed as `code`) is a value React code made (madeByReact). */
  function bindingIsReact(file, code, name) {
    const ast = parseFile(file, code);
    return ast ? madeByReact(file, ast, name, new Set()) : Promise.resolve(false);
  }

  return { parseFile, fileIsReact, importIsReact, exportIsReact, bindingIsReact, invalidate, signature, pragma, translation };
}

const WHY_COMPILER = (message) => `what-compiler does not compile its JSX as React renders it (${message})`;

// what-compiler's Babel plugin, as the app resolves it (mixed mode means the
// app has it), else the one beside what-react; null without either.
async function loadCompiler(root) {
  for (const from of [path.join(root, 'package.json'), fileURLToPath(import.meta.url)]) {
    try {
      const file = createRequire(from).resolve('what-compiler/babel');
      return (await import(pathToFileURL(file).href)).default;
    } catch { /* try the next */ }
  }
  return null;
}

// The directive what-compiler reads as "React code, leave it": the components
// of a translated file that stay React (what-compiler babel-plugin.js).
const REACT_DIRECTIVE = 'what-react';

/**
 * Mark the top-level functions of a translated React file that stay React
 * code (a component that did not translate, a function that renders JSX)
 * with the `"what-react"` directive, so what-compiler, which compiles the
 * file's translated components, leaves them as they are.
 */
function markReactFunctions(babel, programPath, verdicts) {
  const t = babel.types;
  const translated = new Set([...verdicts.values()].filter((v) => v.ok).map((v) => v.fn.node));
  const mark = (fn) => {
    if (translated.has(fn.node)) return;
    const name = fn.node.id?.name ?? (fn.parentPath.isVariableDeclarator() && t.isIdentifier(fn.parent.id) ? fn.parent.id.name : '');
    let jsx = false;
    t.traverseFast(fn.node.body, (n) => { if (n.type === 'JSXElement' || n.type === 'JSXFragment') jsx = true; });
    if (!jsx && !/^[A-Z]/.test(name)) return;
    if (!t.isBlockStatement(fn.node.body)) fn.get('body').replaceWith(t.blockStatement([t.returnStatement(fn.node.body)]));
    if (!fn.node.body.directives.some((d) => d.value.value === REACT_DIRECTIVE)) fn.node.body.directives.unshift(t.directive(t.directiveLiteral(REACT_DIRECTIVE)));
  };
  for (const stmt of programPath.get('body')) {
    const decl = stmt.isExportNamedDeclaration() || stmt.isExportDefaultDeclaration() ? stmt.get('declaration') : stmt;
    if (!decl || !decl.node) continue;
    if (decl.isFunction()) mark(decl);
    else if (decl.isVariableDeclaration()) {
      for (const d of decl.get('declarations')) {
        let init = d.get('init');
        while (init.node && init.isCallExpression() && init.node.arguments.length > 0) init = init.get('arguments.0');
        if (init.node && init.isFunction()) mark(init);
      }
    } else if (decl.isCallExpression()) {
      let init = decl;
      while (init.node && init.isCallExpression() && init.node.arguments.length > 0) init = init.get('arguments.0');
      if (init.node && init.isFunction()) mark(init);
    }
  }
}

const ROOT_SOURCES = new Set(['react-dom/client', 'react-dom']);

/**
 * Translate mode: a React root whose element is native code mounts it as
 * native What mounts a component. In `createRoot(el).render(<App />)`, with
 * `App` a component the file translated or one it imports from native code,
 * React's root would only hand `App` to its native leaf: the statement
 * becomes `_$root(el).render(<App />)` (translated.js), whose JSX is native,
 * so a program whose components all translated carries none of what-react's
 * runtime. Also `ReactDOM.createRoot(el)`, `const root = createRoot(el);
 * root.render(…)` where nothing else uses `root`, and `<StrictMode>` around
 * the element: what-react's StrictMode checks the React components of its
 * tree, and a React root does not reach those inside native code, so it has
 * nothing to check there. A root given options, held, rendered again or
 * unmounted stays React's. `isNative(name)`: whether the module binding
 * `name` is such a component. Returns the render calls, whose JSX is native.
 */
function nativeRoots(babel, programPath, isNative, use) {
  const t = babel.types;
  const createRoots = new Set();
  const domObjects = new Set();
  const stricts = new Set();
  const reactObjects = new Set();
  for (const node of programPath.node.body) {
    if (!t.isImportDeclaration(node) || node.importKind === 'type') continue;
    const source = node.source.value;
    for (const s of node.specifiers) {
      if (s.importKind === 'type') continue;
      const named = t.isImportSpecifier(s) ? (s.imported.name ?? s.imported.value) : null;
      if (ROOT_SOURCES.has(source)) {
        if (named === 'createRoot') createRoots.add(s.local.name);
        else if (named === null) domObjects.add(s.local.name);
      } else if (source === 'react') {
        if (named === 'StrictMode') stricts.add(s.local.name);
        else if (named === null) reactObjects.add(s.local.name);
      }
    }
  }
  if (createRoots.size === 0 && domObjects.size === 0) return [];
  const imported = [...createRoots, ...domObjects, ...stricts, ...reactObjects];
  const readBefore = new Set(imported.filter((name) => programPath.scope.getBinding(name)?.referenced));
  const onObject = (node, objects, name) => t.isMemberExpression(node) && !node.computed && t.isIdentifier(node.object)
    && objects.has(node.object.name) && t.isIdentifier(node.property, { name });
  // `createRoot(el)`: a container and no options.
  const isCreateRoot = (node) => t.isCallExpression(node) && node.arguments.length === 1 && t.isExpression(node.arguments[0])
    && ((t.isIdentifier(node.callee) && createRoots.has(node.callee.name)) || onObject(node.callee, domObjects, 'createRoot'));
  const isStrict = (name) => (t.isJSXIdentifier(name) && stricts.has(name.name))
    || (t.isJSXMemberExpression(name) && t.isJSXIdentifier(name.object) && reactObjects.has(name.object.name) && name.property.name === 'StrictMode');
  const isBlank = (child) => t.isJSXText(child) && child.value.trim() === '';
  // The element `<X />` of `.render(<X />)` (inside one `<StrictMode>`, with
  // nothing else in it), or null where X is not native.
  const rootElement = (arg) => {
    if (!t.isJSXElement(arg)) return null;
    let el = arg;
    if (isStrict(el.openingElement.name)) {
      const kids = el.children.filter((c) => !isBlank(c));
      if (el.openingElement.attributes.length > 0 || kids.length !== 1 || !t.isJSXElement(kids[0])) return null;
      el = kids[0];
    }
    const name = el.openingElement.name;
    return t.isJSXIdentifier(name) && isNative(name.name) ? el : null;
  };
  // `.render(<X />)` on a root: one argument, the element.
  const renderOf = (node) => (t.isCallExpression(node) && t.isMemberExpression(node.callee) && !node.callee.computed
    && t.isIdentifier(node.callee.property, { name: 'render' }) && node.arguments.length === 1 ? node : null);
  const native = [];
  const mountNatively = (render, rootCall) => {
    const el = rootElement(render.arguments[0]);
    if (el === null) return;
    rootCall.callee = use('_$root', TRANSLATED_MODULE);
    render.arguments[0] = el;
    native.push(render);
  };
  for (const stmt of programPath.get('body')) {
    if (stmt.isExpressionStatement()) {
      // createRoot(el).render(<App />)
      const render = renderOf(stmt.node.expression);
      if (render !== null && isCreateRoot(render.callee.object)) mountNatively(render, render.callee.object);
    } else if (stmt.isVariableDeclaration() && stmt.node.declarations.length === 1) {
      // const root = createRoot(el); root.render(<App />);
      const decl = stmt.node.declarations[0];
      if (!t.isIdentifier(decl.id) || !isCreateRoot(decl.init)) continue;
      const binding = programPath.scope.getBinding(decl.id.name);
      if (!binding || binding.constantViolations.length > 0 || binding.referencePaths.length !== 1) continue;
      const member = binding.referencePaths[0].parentPath;
      const call = member.parentPath;
      const render = member.isMemberExpression({ object: binding.referencePaths[0].node }) ? renderOf(call.node) : null;
      if (render !== null && render.callee === member.node && call.parentPath.isExpressionStatement() && call.parentPath.parentPath.isProgram()) {
        mountNatively(render, decl.init);
      }
    }
  }
  if (native.length > 0) {
    // The imports nothing reads now (createRoot, StrictMode) go with them.
    programPath.scope.crawl();
    const unread = new Set([...readBefore].filter((name) => !programPath.scope.getBinding(name)?.referenced));
    for (const stmt of programPath.get('body')) {
      if (!stmt.isImportDeclaration() || !stmt.node.specifiers.some((s) => unread.has(s.local.name))) continue;
      for (const s of stmt.get('specifiers')) if (unread.has(s.node.local.name)) s.remove();
      if (stmt.node.specifiers.length === 0) stmt.remove();
    }
  }
  return native;
}

/**
 * Whether translate mode applies to `file`: `translate` is true, or names it
 * (path prefixes from the root, RegExps or functions, as the `react` option).
 */
export function translates(translate, root, file) {
  if (translate === true) return true;
  if (!translate) return false;
  return matches(translate, path.relative(root, file).split(path.sep).join('/'));
}

// Whether the tsconfig.json nearest a file, inside the app, sets
// `jsxImportSource: "react"`: the scaffold's referenced React project.
const tsconfigImportSource = new Map();
function reactTsconfig(file) {
  let dir = path.dirname(file);
  for (;;) {
    let source = tsconfigImportSource.get(dir);
    if (source === undefined) {
      source = null;
      try {
        const text = fs.readFileSync(path.join(dir, 'tsconfig.json'), 'utf8');
        const found = /"jsxImportSource"\s*:\s*"([^"]*)"/.exec(text);
        source = found ? found[1] : '';
      } catch {
        // No readable tsconfig.json in this directory: look in the parent.
      }
      tsconfigImportSource.set(dir, source);
    }
    if (source !== null) return source === 'react';
    const up = path.dirname(dir);
    if (up === dir || fs.existsSync(path.join(dir, 'package.json'))) return false;
    dir = up;
  }
}

// =====================================================================
// Transform
// =====================================================================

// A name what-compiler and React read as a component's.
const COMPONENT_RE = /^[A-Z]/;

// The identifier a call is made on (`toast(…)`, `toast.custom(…)`), or null.
function calleeName(t, callee) {
  while (t.isMemberExpression(callee) && !callee.computed) callee = callee.object;
  return t.isIdentifier(callee) ? callee.name : null;
}


/**
 * Lower the JSX of `ast`. `reactFile`: every element becomes a createElement
 * call. Otherwise only elements whose tag is in `reactTags` (local names of
 * React components) become islands, with their subtrees, and the JSX in the
 * arguments of a call on a name in `reactCalls` (a React package's function,
 * `toast.custom(() => <b />)`) becomes createElement calls: React code reads
 * it. Inside React code, a name in `nativeValues` (a native component of the
 * app) handed over as a value (`components={{ a: Link }}`) is wrapped so
 * React renders it as the native component it is.
 * Returns whether anything changed.
 */
export function lowerJsx(babel, ast, { reactFile, reactTags, nativeTags, reactCalls = new Set(), nativeValues = new Set(), nativeScopes = new Set() }) {
  const t = babel.types;
  const program = ast.program;
  // The Program's path: the traversal below always visits it, synchronously.
  /** @type {{ scope: { generateUidIdentifier(name: string): unknown, hasBinding(name: string): boolean, hasGlobal(name: string): boolean, references: Record<string, boolean> } }} */
  let programPath;
  babel.traverse(ast, { Program(p) { programPath = p; p.stop(); } });
  const uid = (name) => programPath.scope.generateUidIdentifier(name);
  // A JSX tag what-compiler reads as a component starts with a capital.
  const componentUid = (name) => {
    let n = name;
    for (let i = 2; programPath.scope.hasBinding(n) || programPath.scope.hasGlobal(n); i++) n = name + i;
    programPath.scope.references[n] = true;
    return t.identifier(n);
  };
  const ids = {};
  const id = (name) => (ids[name] ??= uid(name));
  // The island's tag: a function of the module's own, an arrow that renders
  // what-react's ReactIsland, not the import itself. what-compiler calls a
  // component the module defines as an arrow with its call for plain
  // functions; an imported one could be a class component, and its general
  // call also looks for one and for a tag held in a binding (render.js
  // asComponent), which would bring what-core's element-from-tag code (props
  // spread, every field type) into every page with an island.
  /** @type {any} */
  let islandTag = null;
  const islandName = () => (islandTag ??= componentUid('WhatReactIsland')).name;
  const natives = new Map();

  const rootName = (n) => (t.isJSXMemberExpression(n) ? rootName(n.object) : t.isJSXIdentifier(n) ? n.name : null);
  // `member`: the name starts a member expression (<motion.div>,
  // <table.FlexRender>), where it is a variable whatever its case.
  const tagOf = (n, member = false) => {
    if (t.isJSXNamespacedName(n)) return t.stringLiteral(`${n.namespace.name}:${n.name.name}`);
    if (t.isJSXMemberExpression(n)) return t.memberExpression(tagOf(n.object, true), t.identifier(n.property.name));
    if (n.name === 'this') return t.thisExpression();
    return !member && t.react.isCompatTag(n.name) ? t.stringLiteral(n.name) : t.identifier(n.name);
  };

  // A component tag inside React code. In a React file: a native component
  // imported from native code is wrapped; React components and the file's own
  // components are React. In a native file's island: React tags stay, every
  // other component is native and is wrapped.
  // A translated component of a React file (translate.js) is native code:
  // its JSX is lowered as a native file's.
  const inNative = (path) => nativeScopes.size > 0 && path.findParent((q) => nativeScopes.has(q.node)) !== null;
  const componentTag = (opening, path) => {
    const tag = tagOf(opening.name);
    if (t.isStringLiteral(tag) || t.isThisExpression(tag)) return tag;
    const name = rootName(opening.name);
    if (reactFile && !inNative(path)) {
      if (!nativeTags.has(name)) return tag;
      // A React file reads the import when the element renders (nativeRef).
      const key = generateKey(opening.name);
      let alias = natives.get(key);
      if (alias === undefined) {
        alias = uid('n$' + key.replace(/\W/g, '_'));
        natives.set(key, alias);
        nativeDecls.push(t.variableDeclaration('const', [t.variableDeclarator(alias,
          t.callExpression(id('nativeRef'), [t.arrowFunctionExpression([], tagOf(opening.name)), t.stringLiteral(key)]))]));
      }
      return t.identifier(alias.name);
    }
    if (reactTags.has(name)) return tag;
    const binding = path.scope.getBinding(name);
    if (!binding && !nativeTags.has(name)) return tag;
    return t.callExpression(id('native'), [tag]);
  };
  const generateKey = (n) => (t.isJSXMemberExpression(n) ? generateKey(n.object) + '.' + n.property.name : n.name);
  // Whether the element is what the callback of a `.map()` returns.
  const isMapRow = (path) => {
    let at = path;
    while (at.parentPath.isParenthesizedExpression() || at.parentPath.isConditionalExpression() || at.parentPath.isLogicalExpression()) at = at.parentPath;
    const fn = at.parentPath.isReturnStatement() ? at.parentPath.getFunctionParent() : at.parentPath.isArrowFunctionExpression() && at.key === 'body' ? at.parentPath : null;
    if (fn === null || !fn.parentPath.isCallExpression() || fn.listKey !== 'arguments') return false;
    const callee = fn.parent.callee;
    return (t.isMemberExpression(callee) || t.isOptionalMemberExpression(callee)) && !callee.computed && t.isIdentifier(callee.property, { name: 'map' });
  };
  const isChildrenRead = (c) => t.isMemberExpression(c) && !c.computed && t.isIdentifier(c.property, { name: 'children' }) && t.isIdentifier(c.object);
  const nativeDecls = [];

  const attrKey = (name) => (t.isJSXNamespacedName(name) ? `${name.namespace.name}:${name.name.name}` : name.name);
  const attrValue = (value) => {
    if (value == null) return t.booleanLiteral(true);
    if (t.isJSXExpressionContainer(value)) return t.isJSXEmptyExpression(value.expression) ? t.identifier('undefined') : value.expression;
    if (t.isStringLiteral(value)) {
      // JSX attribute strings keep their characters; only line breaks with
      // indentation collapse to one space, as React's JSX transform does.
      return t.stringLiteral(value.value.replace(/\s*\n\s*/g, ' '));
    }
    return value; // an element, lowered already
  };

  const toCall = (node, path) => {
    if (t.isJSXFragment(node)) {
      return t.callExpression(id('createElement'), [id('Fragment'), t.nullLiteral(), ...t.react.buildChildren(node)]);
    }
    const opening = node.openingElement;
    const props = opening.attributes.map((a) => (t.isJSXSpreadAttribute(a)
      ? t.spreadElement(a.argument)
      : t.objectProperty(t.stringLiteral(attrKey(a.name)), attrValue(a.value))));
    // The children a translated component hands a React tag (`{children}` of
    // a provider): built where React places them, under the React tree, so
    // what they render finds its context.
    const children = t.react.buildChildren(node).map((c) => (isChildrenRead(c) && inNative(path)
      ? t.callExpression(id('_$children'), [t.arrowFunctionExpression([], c)]) : c));
    const args = [componentTag(opening, path), props.length > 0 ? t.objectExpression(props) : t.nullLiteral(), ...children];
    return t.callExpression(id('createElement'), args);
  };

  // A native component named in `path`'s subtree as a value, for React code
  // to render (`components={{ a: Link }}`, `rowComponent={Row}`): what-react
  // renders it through nativeValue(), as the native component it is, which
  // a library may also call as the plain function it is.
  const wrapValues = (path) => {
    if (nativeValues.size === 0) return;
    path.traverse({
      Identifier(q) {
        const name = q.node.name;
        if (!nativeValues.has(name) || !q.isReferencedIdentifier()) return;
        const parent = q.parent;
        if ((t.isCallExpression(parent) || t.isNewExpression(parent)) && parent.callee === q.node) return;
        if (t.isMemberExpression(parent) && parent.object === q.node) return;
        if (t.isUnaryExpression(parent) || t.isBinaryExpression(parent) || t.isUpdateExpression(parent)) return;
        const binding = q.scope.getBinding(name);
        if (binding === undefined || binding.scope.block !== program) return;
        q.replaceWith(t.callExpression(id('nativeValue'), [q.node]));
        q.skip();
        changed = true;
      },
    });
  };

  // Lower every element of `root`'s subtree to a createElement call, inside
  // out, returning the call for `root`.
  const lowerTree = (rootPath) => {
    const replace = (p) => {
      const call = toCall(p.node, p);
      if (p === rootPath) return;
      p.replaceWith(t.isJSXElement(p.parent) || t.isJSXFragment(p.parent) ? t.jsxExpressionContainer(call) : call);
    };
    rootPath.traverse({ JSXElement: { exit: replace }, JSXFragment: { exit: replace } });
    return toCall(rootPath.node, rootPath);
  };

  let changed = false;
  if (reactFile) {
    babel.traverse(ast, {
      'JSXElement|JSXFragment'(p) {
        if (inNative(p)) return;
        wrapValues(p);
        const call = lowerTree(p);
        p.replaceWith(t.isJSXElement(p.parent) || t.isJSXFragment(p.parent) ? t.jsxExpressionContainer(call) : call);
        p.skip();
        changed = true;
      },
    });
  }
  if (!reactFile || nativeScopes.size > 0) {
    babel.traverse(ast, {
      CallExpression(p) {
        if (reactFile && !inNative(p)) return;
        const root = calleeName(t, p.node.callee);
        if (root === null || !reactCalls.has(root)) return;
        const binding = p.scope.getBinding(root);
        if (binding === undefined || binding.kind !== 'module') return;
        // JSX handed to React code: React elements, as a React file makes them.
        const lower = (q) => {
          wrapValues(q);
          q.replaceWith(lowerTree(q));
          q.skip();
          changed = true;
        };
        for (const arg of p.get('arguments')) {
          if (arg.isJSXElement() || arg.isJSXFragment()) lower(arg);
          else arg.traverse({ 'JSXElement|JSXFragment': lower });
        }
      },
      JSXElement(p) {
        if (reactFile && !inNative(p)) return;
        const tagNode = p.node.openingElement.name;
        // A bare lowercase tag is a host element, whatever variable shares its name.
        if (t.isJSXIdentifier(tagNode) && t.react.isCompatTag(tagNode.name)) return;
        const name = rootName(tagNode);
        // A React import, or a component the module makes with one: not a
        // local binding of the same name.
        const binding = name === null ? undefined : p.scope.getBinding(name);
        if (name === null || !reactTags.has(name) || (binding !== undefined && binding.scope.block !== program)) return;
        const svg = p.findParent((q) => q.isJSXElement() && t.isJSXIdentifier(q.node.openingElement.name, { name: 'svg' })) !== null;
        // A row of a native .map() list keeps its key, so what-compiler keeps
        // the row (and the React state in it) by key. Anywhere else the key is
        // React's to read: a new one remounts the element in the island's
        // next commit, as in React.
        const keyAttr = isMapRow(p) ? p.node.openingElement.attributes.find((a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name: 'key' })) : undefined;
        wrapValues(p);
        const call = lowerTree(p);
        const attrs = [t.jsxAttribute(t.jsxIdentifier('view'), t.jsxExpressionContainer(t.arrowFunctionExpression([], call)))];
        if (keyAttr) attrs.unshift(t.jsxAttribute(t.jsxIdentifier('key'), t.cloneNode(keyAttr.value, true)));
        if (svg) attrs.push(t.jsxAttribute(t.jsxIdentifier('svg')));
        const island = t.jsxElement(t.jsxOpeningElement(t.jsxIdentifier(islandName()), attrs, true), null, [], true);
        // Where the React tag was written: what-compiler's development
        // location for the island names it.
        island.loc = p.node.loc;
        island.openingElement.loc = p.node.openingElement.loc;
        p.replaceWith(island);
        p.skip();
        changed = true;
      },
    });
  }
  if (!changed) return false;

  if (islandTag !== null) {
    // const WhatReactIsland = (props) => ReactIsland(props);
    const props = uid('props');
    nativeDecls.unshift(t.variableDeclaration('const', [t.variableDeclarator(islandTag, t.arrowFunctionExpression([props], t.callExpression(id('ReactIsland'), [props])))]));
  }
  const specifiers = Object.entries(ids).map(([name, local]) => t.importSpecifier(local, t.identifier(name)));
  program.body.unshift(t.importDeclaration(specifiers, t.stringLiteral(MIXED_MODULE)));
  // After the imports: each alias reads its import only when it renders.
  let at = 0;
  while (at < program.body.length && t.isImportDeclaration(program.body[at])) at++;
  program.body.splice(at, 0, ...nativeDecls);
  return true;
}

/**
 * The file a dependency Vite pre-bundled in development (node_modules/.vite)
 * was built from, so the package it belongs to can be read.
 */
function optimizedSource(ctx, id) {
  const file = id.split('?')[0];
  const optimizer = ctx.environment?.depsOptimizer ?? null;
  const meta = optimizer?.metadata;
  if (!meta) return null;
  for (const group of [meta.optimized, meta.discovered, meta.chunks]) {
    if (!group) continue;
    for (const dep of Object.values(group)) {
      if (dep && dep.file === file && dep.src) return dep.src;
    }
  }
  return null;
}

// The re-exports in a classifier signature (createClassifier signature()).
const reexports = (signature) => signature.split('|').filter((part) => part.startsWith('e:')).join('|');

// Whether a transform is for the server (a server render): no hot updates there.
function isServerTransform(ctx, opts) {
  if (opts && opts.ssr) return true;
  const env = ctx && ctx.environment;
  return Boolean(env && env.config && env.config.consumer === 'server');
}

/**
 * The Vite plugin. `react`: files (paths relative to the root: a prefix
 * string, a RegExp, a function, or a list of them) that are React files
 * whatever they import. `refresh`: Fast Refresh for React files in the dev
 * server (refresh.js). `translate`: translate mode (translate.js), true or
 * the React files it applies to, in the `react` option's terms.
 */
export function mixedJsx(options = {}) {
  const include = options.include ?? /\.[jt]sx$/;
  /** @type {ReturnType<typeof loadBabel> | null} */
  let babel = null;
  let root = process.cwd();
  /** @type {ReturnType<typeof createClassifier> | null} */
  let classifier = null;
  // How the classification running now resolves an import: through the
  // context of the transform that started it (Vite's `this.resolve`, valid
  // while that transform's hook runs). The classifier's decisions are shared:
  // one a transform started and another awaits goes on resolving through the
  // first, which awaits it too. Every transform sets its own, and runs at
  // once beside the others.
  /** @type {AsyncLocalStorage<(source: string, importer: string) => Promise<string | null>>} */
  const resolving = new AsyncLocalStorage();
  /** @type {string | null} */
  let cacheDir = null;
  // A module Vite pre-bundled (its dependency cache, node_modules/.vite by default).
  const isOptimized = (id) => (cacheDir !== null && id.startsWith(cacheDir)) || id.includes('/node_modules/.vite/');
  const importResolver = (ctx, resolve) => async (source, importer) => {
    const r = await resolve(source, importer, { skipSelf: true });
    if (!r || r.external) return null;
    if (!isOptimized(r.id)) return r.id;
    // Resolve a pre-bundled dependency to the package it came from.
    const known = optimizedSource(ctx, r.id);
    if (known) return known;
    const scanned = await resolve(source, importer, { skipSelf: true, scan: true }).catch(() => null);
    return scanned && !scanned.external && !isOptimized(scanned.id) ? scanned.id : r.id;
  };
  const signatures = new Map();
  /** @type {Map<string, boolean>} Whether each file was a React file when it was last compiled. */
  const kinds = new Map();
  /** @type {Map<string, string>} The components translate mode made native in each file when it was last compiled. */
  const translatedIn = new Map();
  let serving = false;
  // A development build: translate mode reports the components it keeps on
  // what-react (ERR_NOT_TRANSLATED).
  let development = true;
  // Fast Refresh: the dev server, with hot updates, in development.
  let refresh = false;
  // The .tsx React files already told about the pragma (once each).
  const hinted = new Set();

  const ensure = () => {
    if (babel === null) babel = loadBabel(root);
    if (classifier === null) {
      classifier = createClassifier({ babel, root, react: options.react, translate: options.translate, resolve: (s, i) => resolving.getStore()?.(s, i) ?? null, isOptimized });
    }
    return classifier;
  };

  return {
    name: 'what-react-mixed-jsx',
    enforce: /** @type {const} */ ('pre'),

    configResolved(config) {
      root = config.root;
      serving = config.command === 'serve';
      development = config.isProduction !== true;
      refresh = serving && options.refresh !== false && config.isProduction !== true && !(config.server && config.server.hmr === false);
      if (config.cacheDir) cacheDir = path.resolve(config.root, config.cacheDir) + path.sep;
    },

    async transform(code, id, opts) {
      if (id.startsWith('\0') || id.includes('/node_modules/')) return null;
      const file = id.split('?')[0];
      if (!matches(include, file)) return null;
      const c = ensure();
      const resolveImport = importResolver(this, this.resolve.bind(this));
      // From here on, and in what the classification awaits.
      resolving.enterWith(resolveImport);
      // Whether `source` imported by `importer` is a file of the app (not a package).
      const isAppFile = async (source, importer) => {
        const r = await resolveImport(source, importer).catch(() => null);
        const resolved = r === null ? null : r.split('?')[0];
        return resolved !== null && path.isAbsolute(resolved) && !resolved.includes('/node_modules/') && !isOptimized(resolved);
      };
      const ast = c.parseFile(file, code);
      if (!ast) return null; // what-compiler reports the syntax error
      signatures.set(file, c.signature(file, code));
      const t = babel.types;

      const reactFile = await c.fileIsReact(file, code);
      kinds.set(file, reactFile === true);
      translatedIn.delete(file);
      // TypeScript knows one thing about a file's JSX: the tsconfig's
      // jsxImportSource (What's, for native files) or the file's own pragma.
      // A React file in TypeScript without the pragma compiles here, and tsc
      // then reports its refs, styles and event handlers against What's types.
      if (serving && reactFile && /\.[cm]?tsx$/.test(file) && c.pragma(file, code) !== 'react' && !reactTsconfig(file) && !hinted.has(file)) {
        hinted.add(file);
        this.warn(`${path.relative(root, file)} is a React file written in TypeScript. Start it with /** @jsxImportSource react */ so that tsc checks its JSX with React's types (MIXED.md, "TypeScript").`);
      }
      const reactTags = new Set();
      const nativeTags = new Set();
      const tagNames = new Set();
      babel.traverse(ast, {
        JSXOpeningElement(p) {
          let n = p.node.name;
          // The object of a member tag is a variable, lowercase or not
          // (<motion.div>): only a bare lowercase name is a host element.
          const member = t.isJSXMemberExpression(n);
          while (t.isJSXMemberExpression(n)) n = n.object;
          if (t.isJSXIdentifier(n) && n.name !== 'this' && (member || !t.react.isCompatTag(n.name))) tagNames.add(n.name);
        },
      });
      const translating = reactFile && translates(options.translate, root, file);
      // The names a call with JSX in its arguments is made on (`toast.custom(() => <b />)`).
      const callees = new Set();
      if (!reactFile || translating) {
        babel.traverse(ast, {
          'JSXElement|JSXFragment'(p) {
            for (let child = p, q = p.parentPath; q !== null; child = q, q = q.parentPath) {
              if (q.isCallExpression() && child.listKey === 'arguments') {
                const root = calleeName(t, q.node.callee);
                if (root !== null) callees.add(root);
              }
            }
          },
        });
      }
      if (!reactFile && tagNames.size === 0 && callees.size === 0) return null;
      if (reactFile && !/<[A-Za-z>]/.test(code)) return { code: code + REACT_SOURCE_TAIL, map: null };
      const reactCalls = new Set();
      // Native components the file may hand React code as values
      // (`components={{ a: Link }}`): its own (in a native file) and the ones
      // it imports from native files of the app.
      const nativeValues = new Set();
      for (const node of ast.program.body) {
        if (!t.isImportDeclaration(node) || node.importKind === 'type') continue;
        for (const s of node.specifiers) {
          const name = s.local.name;
          const tag = tagNames.has(name);
          if (s.importKind === 'type' || (!tag && !callees.has(name) && !COMPONENT_RE.test(name))) continue;
          const imported = t.isImportSpecifier(s) ? (s.imported.name ?? s.imported.value) : t.isImportDefaultSpecifier(s) ? 'default' : '*';
          const isReact = await c.importIsReact(node.source.value, file, imported, new Set());
          if (tag) (isReact ? reactTags : nativeTags).add(name);
          if (isReact && callees.has(name)) reactCalls.add(name);
          if (!isReact && imported !== '*' && COMPONENT_RE.test(name) && await isAppFile(node.source.value, file)) nativeValues.add(name);
        }
      }
      // A component the file makes with a React package (`const Button =
      // styled.button\`…\``) is React code, like one it imports.
      for (const name of tagNames) {
        if (!reactTags.has(name) && !nativeTags.has(name) && await c.bindingIsReact(file, code, name)) reactTags.add(name);
      }
      if (!reactFile) {
        for (const node of ast.program.body) {
          const decl = t.isExportNamedDeclaration(node) || t.isExportDefaultDeclaration(node) ? node.declaration : node;
          if (t.isFunctionDeclaration(decl) && decl.id && COMPONENT_RE.test(decl.id.name)) nativeValues.add(decl.id.name);
          else if (t.isVariableDeclaration(decl)) {
            for (const d of decl.declarations) {
              if (t.isIdentifier(d.id) && COMPONENT_RE.test(d.id.name) && (t.isArrowFunctionExpression(d.init) || t.isFunctionExpression(d.init))) nativeValues.add(d.id.name);
            }
          }
        }
      }
      if (!reactFile && reactTags.size === 0 && reactCalls.size === 0) return null;

      // The classifier's parse is shared (another environment's transform of
      // this file reads it too): lower a parse of this transform's own.
      const own = babel.parseSync(code, {
        filename: file, configFile: false, babelrc: false, sourceType: 'module',
        parserOpts: { plugins: parserPlugins(file) },
      });
      // The code of the file that is native: its translated components, and
      // a React root it mounts natively (nativeRoots).
      const nativeScopes = new Set();
      /** @type {Map<string, Map<string, any>>} what the translated code imports: module → name → local */
      const imports = new Map();
      /** @type {any[]} */
      const kept = [];
      /** @type {any} */
      let programPath = null;
      if (translating) {
        babel.traverse(own, { Program(p) { programPath = p; p.stop(); } });
        const verdicts = analyzeModule(babel, programPath, code, (await c.translation(file, code)).kept);
        const use = (name, from) => {
          let names = imports.get(from);
          if (names === undefined) imports.set(from, names = new Map());
          let local = names.get(name);
          if (local === undefined) names.set(name, local = programPath.scope.generateUidIdentifier(name.startsWith('_$') ? name.slice(2) : name));
          return t.identifier(local.name);
        };
        const components = new Set();
        for (const v of verdicts.values()) {
          if (v.kind !== 'component') continue;
          if (v.ok) components.add(v.name);
          else kept.push(v);
        }
        translatedIn.set(file, [...components].sort().join(','));
        const isNative = (name) => components.has(name) || nativeTags.has(name);
        for (const render of nativeRoots(babel, programPath, isNative, use)) nativeScopes.add(render);
        // What stays React in the file: what-compiler leaves it alone.
        if (components.size > 0 || nativeScopes.size > 0) markReactFunctions(babel, programPath, verdicts);
        if (components.size > 0) {
          const translated = translateModule(babel, programPath, verdicts, use, isServerTransform(this, opts));
          for (const scope of translated.scopes) nativeScopes.add(scope);
          // In translated code, a tag of the file that is not a translated
          // component is React code (it is a React file's); a translated one
          // is native, `memo()` of React's around it or not.
          for (const name of tagNames) {
            const binding = programPath.scope.getBinding(name);
            if (translated.components.has(name)) reactTags.delete(name);
            else if (binding && binding.kind !== 'module') reactTags.add(name);
          }
        }
      }
      // A React file with native code in it is what-compiler's to compile.
      const nativeCode = nativeScopes.size > 0;
      lowerJsx(babel, own, { reactFile, reactTags, nativeTags, reactCalls, nativeValues, nativeScopes });
      if (imports.size > 0) {
        own.program.body.unshift(...[...imports].map(([from, names]) => t.importDeclaration(
          [...names].map(([name, local]) => t.importSpecifier(t.identifier(local.name), t.identifier(name))), t.stringLiteral(from))));
      }
      if (development && kept.length > 0) {
        const rel = path.relative(root, file).split(path.sep).join('/');
        const records = kept.map((v) => t.objectExpression([
          t.objectProperty(t.identifier('code'), t.stringLiteral('ERR_NOT_TRANSLATED')),
          t.objectProperty(t.identifier('data'), t.objectExpression([
            t.objectProperty(t.identifier('component'), t.stringLiteral(v.name)),
            t.objectProperty(t.identifier('reason'), t.stringLiteral(v.why)),
          ])),
          t.objectProperty(t.identifier('loc'), t.stringLiteral(`${rel}:${v.node.loc?.start.line ?? 1}:${(v.node.loc?.start.column ?? 0) + 1}`)),
        ]));
        const report = programPath.scope.generateUidIdentifier('buildDiagnostics');
        own.program.body.unshift(t.importDeclaration([t.importSpecifier(report, t.identifier('_$buildDiagnostics'))], t.stringLiteral('what-framework/render')));
        own.program.body.push(t.expressionStatement(t.callExpression(t.identifier(report.name), [t.arrayExpression(records)])));
      }
      // A file translate mode made native is what-compiler's to hot-update.
      if (reactFile && !nativeCode && refresh && !isServerTransform(this, opts)) {
        addRefresh(babel, own, { code, moduleId: path.relative(root, file).split(path.sep).join('/') });
      }
      // retainLines: each statement stays on its source line, so what-compiler's
      // development locations (diagnostics, devtools) name the line you wrote.
      const out = babel.transformFromAstSync(own, code, {
        filename: id, configFile: false, babelrc: false, sourceMaps: true, cloneInputAst: false, retainLines: true,
        parserOpts: { plugins: parserPlugins(file) },
      });
      return { code: reactFile && !nativeCode ? out.code + REACT_SOURCE_TAIL : out.code, map: out.map };
    },

    /** @param {import('vite').HmrContext} ctx */
    async handleHotUpdate({ file, modules, server }) {
      const c = classifier;
      if (c === null || !SCRIPT_RE.test(file)) return;
      const prev = signatures.get(file);
      // A plain JS/TS helper can change the runtime of JSX files that call
      // its hooks. Follow Vite's importers through barrels to find them.
      const importers = new Map();
      const visited = new Set(modules);
      for (const mod of visited) {
        if (mod.file && mod.file !== file && kinds.has(mod.file)) importers.set(mod.file, kinds.get(mod.file));
        for (const importer of mod.importers) visited.add(importer);
      }
      if (prev === undefined && importers.size === 0) return;
      let code;
      try { code = fs.readFileSync(file, 'utf8'); } catch { return; }
      c.invalidate(file);
      // Code that does not parse: the compile reports it (Vite's overlay),
      // and what the file is stays what it was until it parses again.
      if (c.parseFile(file, code) === null) return;
      const next = prev === undefined ? undefined : c.signature(file, code);
      // Adding or removing a call to an already-imported React hook can
      // switch the file's runtime even when the signature is unchanged.
      const previousKind = kinds.get(file);
      const previousTranslation = translatedIn.get(file);
      const environment = server.environments?.client;
      const container = environment?.pluginContainer ?? server.pluginContainer;
      const resolveImport = importResolver({ environment }, container.resolveId.bind(container));
      const { reactFile, kindChanged } = await resolving.run(resolveImport, async () => {
        const reactFile = previousKind !== undefined && await c.fileIsReact(file, code) === true;
        if (previousKind !== undefined && reactFile !== previousKind) return { reactFile, kindChanged: true };
        for (const [importer, kind] of importers) {
          if ((await c.fileIsReact(importer) === true) !== kind) return { reactFile, kindChanged: true };
        }
        return { reactFile, kindChanged: false };
      });
      let translationChanged = false;
      if (!kindChanged && previousTranslation !== undefined) {
        const { names } = await c.translation(file, code);
        translationChanged = [...names].sort().join(',') !== previousTranslation;
      }
      if (next !== undefined) signatures.set(file, next);
      if (!kindChanged && !translationChanged) {
        if (prev === undefined || next === undefined || next === prev) return;
        // A React file that stays one, exporting what it did: what the files
        // that import it decided stands, and the edit is a Fast Refresh.
        if (refresh && reactFile && reexports(prev) === reexports(next)) return;
      }
      // Vite can reuse an importer's old transform on a reload. Discard those
      // transforms too, including importers that reach this file via barrels.
      server.moduleGraph.invalidateAll();
      server.ws.send({ type: 'full-reload' });
      return [];
    },
  };
}
