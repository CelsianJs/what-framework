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
import { addRefresh } from './refresh-transform.js';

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
export function createClassifier({ babel, root, react: reactOption, resolve, isOptimized = (id) => id.includes('/node_modules/.vite/') }) {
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
    const local = async (binding) => {
      const imp = imports.get(binding);
      if (imp) return importIsReact(imp.source, file, imp.name, seen);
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
        if (declares(node.declaration)) return reactFile || (HOOK_RE.test(name) && hookIsReact(file, ast, name, seen)) || madeByReact(file, ast, name, seen);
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

  return { parseFile, fileIsReact, importIsReact, exportIsReact, bindingIsReact, invalidate, signature, pragma };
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
      } catch {}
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
export function lowerJsx(babel, ast, { reactFile, reactTags, nativeTags, reactCalls = new Set(), nativeValues = new Set() }) {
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
  const componentTag = (opening, path) => {
    const tag = tagOf(opening.name);
    if (t.isStringLiteral(tag) || t.isThisExpression(tag)) return tag;
    const name = rootName(opening.name);
    if (reactFile) {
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
    const args = [componentTag(opening, path), props.length > 0 ? t.objectExpression(props) : t.nullLiteral(), ...t.react.buildChildren(node)];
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
        wrapValues(p);
        const call = lowerTree(p);
        p.replaceWith(t.isJSXElement(p.parent) || t.isJSXFragment(p.parent) ? t.jsxExpressionContainer(call) : call);
        p.skip();
        changed = true;
      },
    });
  } else {
    babel.traverse(ast, {
      CallExpression(p) {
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
        // the row (and the React state in it) by key.
        const keyAttr = p.node.openingElement.attributes.find((a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name, { name: 'key' }));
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
 * server (refresh.js).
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
  const signatures = new Map();
  /** @type {Map<string, boolean>} Whether each file was a React file when it was last compiled. */
  const kinds = new Map();
  let serving = false;
  // Fast Refresh: the dev server, with hot updates, in development.
  let refresh = false;
  // The .tsx React files already told about the pragma (once each).
  const hinted = new Set();

  const ensure = () => {
    if (babel === null) babel = loadBabel(root);
    if (classifier === null) {
      classifier = createClassifier({ babel, root, react: options.react, resolve: (s, i) => resolving.getStore()?.(s, i) ?? null, isOptimized });
    }
    return classifier;
  };

  return {
    name: 'what-react-mixed-jsx',
    enforce: /** @type {const} */ ('pre'),

    configResolved(config) {
      root = config.root;
      serving = config.command === 'serve';
      refresh = serving && options.refresh !== false && config.isProduction !== true && !(config.server && config.server.hmr === false);
      if (config.cacheDir) cacheDir = path.resolve(config.root, config.cacheDir) + path.sep;
    },

    async transform(code, id, opts) {
      if (id.startsWith('\0') || id.includes('/node_modules/')) return null;
      const file = id.split('?')[0];
      if (!matches(include, file)) return null;
      const c = ensure();
      const ctx = this;
      const resolveImport = async (source, importer) => {
        const r = await ctx.resolve(source, importer, { skipSelf: true });
        if (!r || r.external) return null;
        if (!isOptimized(r.id)) return r.id;
        // A dependency Vite pre-bundles in development resolves to its bundle;
        // the package it comes from is what decides. Resolve as Vite's own
        // dependency scan does, which never answers with a bundle.
        const known = optimizedSource(ctx, r.id);
        if (known) return known;
        const scanned = await ctx.resolve(source, importer, { skipSelf: true, scan: true }).catch(() => null);
        return scanned && !scanned.external && !isOptimized(scanned.id) ? scanned.id : r.id;
      };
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
      // The names a call with JSX in its arguments is made on (`toast.custom(() => <b />)`).
      const callees = new Set();
      if (!reactFile) {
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
      lowerJsx(babel, own, { reactFile, reactTags, nativeTags, reactCalls, nativeValues });
      if (reactFile && refresh && !isServerTransform(this, opts)) {
        addRefresh(babel, own, { code, moduleId: path.relative(root, file).split(path.sep).join('/') });
      }
      // retainLines: each statement stays on its source line, so what-compiler's
      // development locations (diagnostics, devtools) name the line you wrote.
      const out = babel.transformFromAstSync(own, code, {
        filename: id, configFile: false, babelrc: false, sourceMaps: true, cloneInputAst: false, retainLines: true,
        parserOpts: { plugins: parserPlugins(file) },
      });
      return { code: reactFile ? out.code + REACT_SOURCE_TAIL : out.code, map: out.map };
    },

    async handleHotUpdate({ file, server }) {
      if (!signatures.has(file) || classifier === null) return;
      let code;
      try { code = fs.readFileSync(file, 'utf8'); } catch { return; }
      classifier.invalidate(file);
      // Code that does not parse: the compile reports it (Vite's overlay),
      // and what the file is stays what it was until it parses again.
      if (classifier.parseFile(file, code) === null) return;
      const prev = signatures.get(file);
      const next = classifier.signature(file, code);
      if (next === prev) return;
      signatures.set(file, next);
      // A React file that stays one, exporting what it did: what the files
      // that import it decided stands, and the edit is a hot update (Fast
      // Refresh). A new hook import (useReducer) is such an edit.
      if (refresh && kinds.get(file) === true && reexports(prev) === reexports(next) && await classifier.fileIsReact(file, code)) return;
      // Which tags are React components may have changed in the files that
      // import this one: start over.
      server.ws.send({ type: 'full-reload' });
      return [];
    },
  };
}
