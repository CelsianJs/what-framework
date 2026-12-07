// Track local state and report values a component reads once.

import { containsJsxInBody } from '../tables/syntax.js';
import { t } from './types.js';
import { helper } from './generated-names.js';
import { importedFrom } from './common.js';
import { componentWithoutJsx, isRowFunction } from './component-analysis.js';
import {
  propReadIn, shownValue, seedsOnce, warnReadOnce, isComponentFunction,
  propertyName,
} from './live-props.js';
import { componentOutput, liveReader, returnReader, unwrapExpr, holdsReturn, returnTests } from './live-returns.js';
import { importedWhatName, warnStateOnce } from './live-cleanups.js';

// --- A `let` the body computes from a prop or from state ---
// `let cls = 'btn'; if (primary) cls += ' primary'; return <button class={cls} />`
// computes `cls` from a prop, as React code does on every render. A component
// runs once, so `cls` kept the class of the first `primary`. It is a lazy
// memo of the statements that compute it instead, read where it is used:
// `const cls = _$lazyMemo(() => { let cls = 'btn'; if (primary) cls += ' primary'; return cls; })`
// with `class={cls()}`, so it follows the prop in JSX, in a handler and in a
// return decided on it. The statements that assign it (statements of the body
// after the `let`) move into the memo, so they may do nothing else that the
// component would see done again: assign no other name of the component and
// no property, call no hook or What primitive, build no JSX (built again on
// each change, it would lose its state: a ternary where it is shown keeps
// it), and return or jump out of nowhere. It is read only after the last of
// them, outside a function declaration (which may run before it), and every
// name of the component they read is assigned nowhere. The server reads it
// once anyway: there the name only counts as live (liveReader), so both
// targets lower the same branch. A `let` the body assigns from a prop or from
// state that cannot be moved, and that JSX shows, keeps its first value:
// development reports ERR_PROP_READ_ONCE or ERR_STATE_READ_ONCE.

/** Make each `let` the component `fnPath` computes from a live value a memo of its statements (see above). */
export function memoLiveLets(fnPath, state) {
  if (state.frameworkFile || fnPath.node.async || fnPath.node.generator || !isComponentFunction(fnPath) || isRowFunction(fnPath, state)) return;
  const body = fnPath.node.body;
  if (componentOutput(fnPath, state) === null || !t.isBlockStatement(body)) return;
  const live = liveReader(fnPath);
  const stmts = fnPath.get('body.body');
  /** @type {{ name: string, at: number, writers: number[] }[]} */
  const lowered = [];
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i];
    if (!stmt.isVariableDeclaration({ kind: 'let' }) || stmt.node.declarations.length !== 1 || !t.isIdentifier(stmt.node.declarations[0].id)) continue;
    const name = stmt.node.declarations[0].id.name;
    const binding = fnPath.scope.getBinding(name);
    if (!binding || binding.scope !== fnPath.scope || binding.constantViolations.length === 0) continue;
    const { writers, elsewhere } = assigningStatements(fnPath, stmts, i, binding);
    const read = [stmt, ...writers.map((j) => stmts[j])].map((s) => propReadIn(s.node, live)).find((r) => r !== null) ?? null;
    if (read === null) continue;
    if (!elsewhere && movableLet(fnPath, stmts, i, writers, binding)) {
      lowered.push({ name, at: i, writers });
      continue;
    }
    // A read in the initializer is reported as a value derived in the body
    // (warnDerivedPropOnce, warnStateReadOnce), and one in a statement that
    // also returns as the branch it decides.
    const late = writers.map((j) => stmts[j]).find((s) => !holdsReturn(s.node) && propReadIn(s.node, live) !== null);
    if (late === undefined || !binding.referencePaths.some((ref) => shownValue(ref, fnPath))) continue;
    const lateRead = /** @type {{ name: string, prop: boolean }} */ (propReadIn(late.node, live));
    const why = `\`${name}\` is assigned from it in the component body and shown in JSX, so it keeps the value of the first run`;
    const fix = `compute it in the JSX where it is shown (\`{${lateRead.name} ? … : …}\`), or make it a function of the body and call it there (\`const ${name} = () => …\`, then \`${name}()\`)`;
    if (lateRead.prop) warnReadOnce(fnPath, state, late.node, lateRead.name, why, fix);
    else if (process.env.NODE_ENV !== 'production' && !state.ssr) warnStateOnce(fnPath, state, late.node, lateRead.name, why, fix);
  }
  if (lowered.length === 0) return;
  const memos = (fnPath.node._whatLiveMemos ??= { names: new Set(), called: !state.ssr });
  for (const { name } of lowered) memos.names.add(name);
  if (state.ssr) return;
  const removed = new Set();
  const placed = new Map();
  for (const { name, at, writers } of lowered) {
    const binding = /** @type {any} */ (fnPath.scope.getBinding(name));
    const inside = [at, ...writers].map((j) => stmts[j]);
    for (const ref of binding.referencePaths) {
      if (inside.some((s) => ref.isDescendant(s))) continue;
      if (ref.parentPath.isObjectProperty({ shorthand: true }) && ref.key === 'value') ref.parent.shorthand = false;
      ref.replaceWith(t.callExpression(t.identifier(name), []));
    }
    const run = [...inside.map((s) => s.node), t.returnStatement(t.identifier(name))];
    const memo = t.variableDeclaration('const', [t.variableDeclarator(t.identifier(name),
      t.callExpression(helper(state, '_$lazyMemo'), [t.arrowFunctionExpression([], t.blockStatement(run))]))]);
    for (const s of inside) removed.add(s.node);
    placed.set(stmts[writers[writers.length - 1]].node, memo);
  }
  body.body = body.body.flatMap((s) => (placed.has(s) ? [placed.get(s)] : removed.has(s) ? [] : [s]));
  fnPath.scope.crawl();
}

// The indexes of the body's statements after the `let` declared at `at` that
// assign it in the component's run, in order, and whether it is assigned
// anywhere else too (a function written in the body, a handler).
function assigningStatements(fnPath, stmts, at, binding) {
  const found = new Set();
  let elsewhere = false;
  for (const violation of binding.constantViolations) {
    const index = violation.getFunctionParent() === fnPath ? stmts.findIndex((s) => violation === s || violation.isDescendant(s)) : -1;
    if (index > at) found.add(index);
    else elsewhere = true;
  }
  return { writers: [...found].sort((a, b) => a - b), elsewhere };
}

// Whether the `let` at `at` and the statements `writers` that assign it can
// move into a memo (see above).
function movableLet(fnPath, stmts, at, writers, binding) {
  const last = writers[writers.length - 1];
  const moved = [stmts[at], ...writers.map((j) => stmts[j])];
  for (const ref of binding.referencePaths) {
    // A tag (`<Tag />`) names a component, read where the component runs.
    if (ref.isJSXIdentifier()) return false;
    if (moved.some((s) => ref.isDescendant(s))) continue;
    const index = stmts.findIndex((s) => ref.isDescendant(s));
    if (index <= last || ref.findParent((p) => p.isFunctionDeclaration() && p.isDescendant(fnPath)) !== null) return false;
  }
  for (const s of moved) {
    if (s !== stmts[at] && (s.isDeclaration() || holdsReturn(s.node))) return false;
    let ok = true;
    s.traverse({
      Function(inner) { inner.skip(); },
      'JSXElement|JSXFragment|YieldExpression|AwaitExpression|ThrowStatement'(p) { ok = false; p.stop(); },
      'BreakStatement|ContinueStatement'(p) {
        const target = p.node.label ? p.findParent((q) => q.isLabeledStatement() && q.node.label.name === p.node.label.name)
          : p.findParent((q) => q.isLoop() || (p.isBreakStatement() && q.isSwitchStatement()));
        if (target === null || !target.isDescendant(s)) { ok = false; p.stop(); }
      },
      CallExpression(call) {
        if (seedsOnce(fnPath, call.node)) { ok = false; call.stop(); }
      },
      'AssignmentExpression|UpdateExpression'(p) {
        const target = p.isAssignmentExpression() ? p.node.left : p.node.argument;
        const written = t.isIdentifier(target) ? p.scope.getBinding(target.name) : null;
        if (written === binding || (written != null && written.path.isDescendant(s))) return;
        ok = false;
        p.stop();
      },
      UnaryExpression(p) {
        if (p.node.operator === 'delete') { ok = false; p.stop(); }
      },
      // Children are built where they are read: a memo would build them again.
      MemberExpression(p) {
        if (propertyName(p.node.property, p.node.computed) === 'children') { ok = false; p.stop(); }
      },
      ReferencedIdentifier(ref) {
        const read = ref.scope.getBinding(ref.node.name);
        if (read && read.scope === fnPath.scope && ref.node.name === 'children') { ok = false; ref.stop(); return; }
        if (read && read !== binding && read.scope === fnPath.scope && read.constantViolations.length > 0) { ok = false; ref.stop(); }
      },
    });
    if (!ok) return false;
  }
  return true;
}

// What the statements of a body return, outside the functions written in them.
function returnedValues(body) {
  const out = [];
  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (typeof n.type !== 'string' || t.isFunction(n)) return;
    if (t.isReturnStatement(n)) { if (n.argument) out.push(n.argument); return; }
    for (const key of t.VISITOR_KEYS[n.type] || []) visit(n[key]);
  };
  visit(body.body);
  return out;
}

// Whether `node` calls a hook (`useX()`), a What primitive or builds JSX,
// outside the functions written in it: work a memo must not repeat. With
// `context`, What's useContext does not count: it reads the provider's
// signal, which a memo may read again.
function callsHookOrWhat(fnPath, node, context = false) {
  let found = false;
  const visit = (n) => {
    if (found || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (typeof n.type !== 'string' || t.isFunction(n)) return;
    if (context && t.isCallExpression(n) && importedWhatName(fnPath, n.callee) === 'useContext') { visit(n.arguments); return; }
    if (t.isJSXElement(n) || t.isJSXFragment(n) || (t.isCallExpression(n) && seedsOnce(fnPath, n))) { found = true; return; }
    for (const key of t.VISITOR_KEYS[n.type] || []) visit(n[key]);
  };
  visit(node);
  return found;
}

// What's hooks whose result the component does not read as live state: a
// ref, a callback, an id, an effect, and the route's, as a page's `params`
// and `route` props are not (UNREPORTED_PROPS: a page is built again for
// other params; what-router reports a query read once itself). Its state
// hooks are STATE_SOURCES, and a useContext value is memoBranchValues'.
const UNLIVE_HOOKS = new Set(['useRef', 'useCallback', 'useId', 'useEffect', 'useContext', 'useParams', 'useSearch', 'useRoute', 'useNavigate']);

// The hook the expression calls, `useAuth(…)` (a name that starts with `use`
// and a capital, as React's rules of hooks name one): its name, What's when
// What exports it, whether What's it is, and whether the app's own it is
// (declared in the module, or imported from a relative path). Null for any
// other expression.
function hookCall(fnPath, init) {
  const call = unwrapExpr(init);
  if (!t.isCallExpression(call) || !t.isIdentifier(call.callee) || !/^use[A-Z0-9]/.test(call.callee.name)) return null;
  const what = importedWhatName(fnPath, call.callee);
  const binding = fnPath.scope.getBinding(call.callee.name);
  const own = binding !== undefined && (binding.kind !== 'module' || (t.isImportDeclaration(binding.path.parent) && binding.path.parent.source.value.startsWith('.')));
  return { name: what ?? call.callee.name, local: call.callee.name, what: what !== null, own };
}

// The names of the component's body that hold what a hook returned
// (`const auth = useAuth()`, `const { user } = useAuth()`, `const [on] =
// useToggle()`), What's state hooks and the stateless ones left out:
// `results` hold what it returned as it is (`auth`, `isMobile`), `parts` the
// names destructured from it, each with the hook it came from, and `own`
// tells a hook of the app's.
function hookNames(fnPath) {
  /** @type {Map<string, { hook: string, local: string, own: boolean, keys: string[] }>} */
  const results = new Map();
  /** @type {Map<string, { hook: string, local: string, own: boolean, keys: string[] }>} */
  const parts = new Map();
  for (const stmt of t.isBlockStatement(fnPath.node.body) ? fnPath.node.body.body : []) {
    if (!t.isVariableDeclaration(stmt, { kind: 'const' })) continue;
    for (const decl of stmt.declarations) {
      const hook = hookCall(fnPath, decl.init);
      if (hook === null || (hook.what && (UNLIVE_HOOKS.has(hook.name) || STATE_SOURCES.has(hook.name)))) continue;
      const part = { hook: hook.name, local: hook.local, own: hook.own, keys: [] };
      if (t.isIdentifier(decl.id)) results.set(decl.id.name, part);
      else if (t.isObjectPattern(decl.id)) {
        for (const p of decl.id.properties) {
          if (!t.isObjectProperty(p) || !t.isIdentifier(p.value)) continue;
          const key = propertyName(p.key, p.computed);
          parts.set(p.value.name, { ...part, own: part.own && key !== null, keys: key === null ? [] : [key] });
        }
      } else if (t.isArrayPattern(decl.id)) {
        for (const [i, e] of decl.id.elements.entries()) if (t.isIdentifier(e)) parts.set(e.name, { ...part, keys: [String(i)] });
      }
    }
  }
  return { results, parts };
}

// --- State a component reads once ---
// A component runs once, so state it reads in its body, outside JSX and
// outside a function, is read once: React re-renders and reads it again.
// Two shapes do something else than they would in React, silently:
// - its return decided by the state (`if (loading()) return <Spinner />`,
//   `return open() ? <Dialog /> : null`) keeps the branch it took first;
// - a value derived from it in the body and shown in JSX (`const valid =
//   name().length > 0; … <button disabled={!valid}>`) keeps its first value.
// Both are reported at build time in development as ERR_STATE_READ_ONCE.
// State is what a What hook or primitive returns, declared in the body: the
// accessor `const x = signal()`, or the first element of `const [x, setX] =
// useState()`. A read inside a function written there (`untrack(() => x())`,
// a handler) is not one.

const STATE_SOURCES = new Set(['signal', 'computed', 'useState', 'useReducer', 'useSignal', 'useComputed', 'useMemo', 'useTransition', 'useOptimistic', 'useActionState', 'createResource']);

function stateAccessors(fnPath) {
  const names = new Set();
  const body = fnPath.node.body;
  if (!t.isBlockStatement(body)) return names;
  for (const stmt of body.body) {
    if (!t.isVariableDeclaration(stmt)) continue;
    for (const decl of stmt.declarations) {
      if (!isStateSource(fnPath, decl.init)) continue;
      const id = t.isArrayPattern(decl.id) ? decl.id.elements[0] : decl.id;
      if (t.isIdentifier(id)) names.add(id.name);
    }
  }
  return names;
}

function isStateSource(fnPath, init) {
  if (!t.isCallExpression(init) || !t.isIdentifier(init.callee)) return false;
  const binding = fnPath.scope.getBinding(init.callee.name);
  if (!binding || binding.kind !== 'module' || !t.isImportSpecifier(binding.path.node)) return false;
  const imported = binding.path.node.imported;
  const name = t.isIdentifier(imported) ? imported.name : imported.value;
  return STATE_SOURCES.has(name) && importedFrom(binding, t.isImportSpecifier, name);
}

// The first state accessor `node` calls (`x()`), outside a function written in it.
function stateReadIn(node, names) {
  return propReadIn(node, (n) => (t.isCallExpression(n) && n.arguments.length === 0 && t.isIdentifier(n.callee) && names.has(n.callee.name) ? `${n.callee.name}()` : null));
}

// A return the lowering left is decided by any state the component reads
// (returnReader: its own, a module's, a hook's result, a context's value).
export function warnStateReadOnce(fnPath, state) {
  if (process.env.NODE_ENV === 'production' || state.ssr || state.frameworkFile || !isComponentFunction(fnPath) || isRowFunction(fnPath, state)) return;
  const body = fnPath.node.body;
  if (!t.isBlockStatement(body) || !(containsJsxInBody(fnPath.node, t.VISITOR_KEYS) || componentWithoutJsx(fnPath, state) !== null)) return;
  const live = returnReader(fnPath);
  const stateRead = (n) => {
    const read = live(n);
    return read !== null && !read.prop ? read.name : null;
  };
  const code = state.file?.code;
  for (const test of returnTests(body)) {
    const read = propReadIn(test, stateRead);
    if (read !== null) {
      const text = typeof code === 'string' && test.start != null && test.end - test.start <= 60 ? code.slice(test.start, test.end) : read;
      warnStateOnce(fnPath, state, test, read, 'it decides what the component returns',
        `branch where it renders, \`<>{() => (${text} ? <A /> : <B />)}</>\` or \`<Show when={${text}}>\``);
      break;
    }
  }
  warnStoreHookRead(fnPath, state);
  const names = stateAccessors(fnPath);
  // A derived value the return is decided on (memoBranchValues) is read as state is.
  for (const name of fnPath.node._whatLiveMemos?.names ?? []) names.add(name);
  if (names.size === 0) return;
  for (const stmt of body.body) {
    if (!t.isVariableDeclaration(stmt)) continue;
    for (const decl of stmt.declarations) {
      if (!t.isIdentifier(decl.id) || !decl.init || isStateSource(fnPath, decl.init)) continue;
      const read = stateReadIn(decl.init, names);
      if (read === null) continue;
      const binding = fnPath.scope.getBinding(decl.id.name);
      const shown = binding && binding.referencePaths.some((ref) => ref.findParent((p) => p.isJSXExpressionContainer() || p.isJSXSpreadAttribute() || p === fnPath) !== fnPath);
      if (!shown) continue;
      warnStateOnce(fnPath, state, decl, read, `\`${decl.id.name}\` is computed from it in the component body and shown in JSX, so it keeps its first value`,
        `write the expression in the JSX where it is shown, or derive it with \`computed(() => …)\` (\`useMemo\`) and call it there (\`${decl.id.name}()\`); \`untrack(() => ${read})\` keeps the first value on purpose`);
    }
  }
}

// A hook ran during setup, so a field computed then can be a snapshot even
// if the lowered guard reads it reactively. Inspect the original guard and
// warn only when the hook's return can be traced to a state read.
function warnHookSnapshots(fnPath, state) {
  const { results, parts } = hookNames(fnPath);
  const hooks = new Map([...results, ...parts].filter(([, part]) => part.own));
  if (hooks.size === 0) return;
  for (const test of returnTests(fnPath.node.body)) {
    const snapshot = snapshotGuardRead(test, (node) => {
      let root = node;
      const path = [];
      while (t.isMemberExpression(root) || t.isOptionalMemberExpression(root)) {
        const key = propertyName(root.property, root.computed);
        if (key === null) return null;
        path.unshift(key);
        root = root.object;
      }
      if (!t.isIdentifier(root)) return null;
      const part = hooks.get(root.name);
      if (!part || fnPath.scope.getBinding(root.name)?.scope !== fnPath.scope) return null;
      // The result of calling an accessor is live. The traversal also sees
      // its callee, so filter that use by the identifier's binding references.
      const ref = fnPath.scope.getBinding(root.name).referencePaths.find((ref) => ref.node === root);
      if (!ref || ((ref.parentPath.isCallExpression() || ref.parentPath.isOptionalCallExpression()) && ref.key === 'callee')) return null;
      const hook = snapshotHook(fnPath.scope.getBinding(part.local), state);
      if (!hook || !snapshotReturn(hook, [...part.keys, ...path], part.keys.length > 0, 0, { remaining: 1000 })) return null;
      return { part, name: [root.name, ...path].join('.'), member: path.length > 0 };
    });
    if (snapshot === null) continue;
    const { name, part, member } = snapshot;
    const keep = part.keys.length > 0
      ? `have it return an accessor, or keep its result and read a getter where it is used`
      : `have it return an accessor (\`return () => …\`, or the signal or \`computed\` itself) and call it here (\`${name}()\`)`;
    const fix = member
      ? `return a getter or an accessor for \`${name}\` from \`${part.hook}()\`, so reading it can follow the state`
      : `if \`${name}\` is an accessor, call it (\`${name}()\`), and the return follows it; if \`${part.hook}()\` returns the value itself, ${keep}`;
    warnStateOnce(fnPath, state, test, name, `\`${name}\` is what \`${part.hook}()\` returned when the component ran, and it decides what the component returns`, fix);
    return;
  }
}

function snapshotGuardRead(node, read) {
  if (!node || t.isFunction(node)) return null;
  if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
    return read(node) ?? (node.computed ? snapshotGuardRead(node.property, read) : null);
  }
  if (t.isIdentifier(node)) return read(node);
  for (const key of t.VISITOR_KEYS[node.type] || []) {
    const children = Array.isArray(node[key]) ? node[key] : [node[key]];
    for (const child of children) {
      const result = snapshotGuardRead(child, read);
      if (result !== null) return result;
    }
  }
  return null;
}

function snapshotFunction(path) {
  return path?.isFunction() ? path : path?.isVariableDeclarator() && path.get('init').isFunction() ? path.get('init') : null;
}

function snapshotHook(binding, state) {
  if (!binding || binding.constantViolations.length > 0) return null;
  const path = binding.path;
  if (!path.isImportSpecifier() && !path.isImportDefaultSpecifier()) return snapshotFunction(path);
  const source = path.parent.source.value;
  if (!source.startsWith('./') && !source.startsWith('../')) return null;
  const filename = state.file?.opts.filename;
  const host = /** @type {any} */ (globalThis).process;
  if (!filename || typeof host?.getBuiltinModule !== 'function') return null;
  const builtin = host.getBuiltinModule.bind(host);
  const paths = builtin('node:path');
  const target = paths.resolve(paths.dirname(filename), source);
  const modules = state._whatHookModules ??= new Map();
  if (!modules.has(target)) modules.set(target, snapshotExports(target, paths, builtin));
  const name = path.isImportDefaultSpecifier() ? 'default' : path.node.imported.name ?? path.node.imported.value;
  return modules.get(target).get(name) ?? null;
}

function snapshotExports(target, paths, builtin) {
  const exports = new Map();
  const { readFileSync } = builtin('node:fs');
  const candidates = paths.extname(target) ? [target] : [target, ...['.js', '.mjs', '.jsx', '.ts', '.tsx'].map((ext) => target + ext)];
  for (const filename of candidates) {
    try {
      const source = readFileSync(filename, 'utf8');
      const load = builtin('node:module').createRequire(import.meta.url);
      const { parseSync, traverse } = load('@babel/core');
      const ext = paths.extname(filename);
      const plugins = ext === '.ts' || ext === '.mts' ? ['typescript'] : ext === '.tsx' ? ['typescript', 'jsx'] : ['jsx'];
      const ast = parseSync(source, {
        filename, configFile: false, babelrc: false, parserOpts: { plugins },
      });
      traverse(ast, {
        ExportNamedDeclaration(path) {
          if (path.node.source) return;
          const declaration = path.get('declaration');
          for (const name of Object.keys(declaration.getOuterBindingIdentifiers())) {
            exports.set(name, snapshotFunction(path.scope.getBinding(name)?.path));
          }
          for (const spec of path.node.specifiers) {
            if (t.isExportSpecifier(spec)) exports.set(spec.exported.name ?? spec.exported.value, snapshotFunction(path.scope.getBinding(spec.local.name)?.path));
          }
        },
        ExportDefaultDeclaration(path) {
          const declaration = path.get('declaration');
          exports.set('default', snapshotFunction(declaration.isIdentifier() ? declaration.scope.getBinding(declaration.node.name)?.path : declaration));
        },
      });
      break;
    } catch {
      // Virtual modules and source this parser cannot read carry no evidence.
    }
  }
  return exports;
}

function snapshotReturn(fn, keys, readGetter, depth, budget) {
  if (budget.remaining <= 0 || depth > 50 || fn.node.async || fn.node.generator) return false;
  const body = fn.get('body');
  if (!body.isBlockStatement()) return snapshotValue(body, keys, readGetter, depth + 1, budget);
  let found = false;
  body.traverse({
    Function(path) { path.skip(); },
    ReturnStatement(path) {
      if (snapshotValue(path.get('argument'), keys, readGetter, depth + 1, budget)) { found = true; path.stop(); }
    },
  });
  return found;
}

// Follow the used field through object and tuple literals and const
// aliases. A getter is read during setup only when it was destructured.
function snapshotValue(value, keys, readGetter, depth, budget) {
  if (!value.node || depth > 50 || budget.remaining-- <= 0) return false;
  const next = (path, rest = keys) => snapshotValue(path, rest, readGetter, depth + 1, budget);
  if (value.isIdentifier()) {
    const binding = value.scope.getBinding(value.node.name);
    const declaration = binding?.path;
    if (!declaration?.isVariableDeclarator()) return false;
    if (isStateSource(declaration, declaration.node.init)) {
      const id = declaration.node.id;
      return keys.length === 0 && (t.isIdentifier(id) || t.isArrayPattern(id) && id.elements[0] === binding.identifier);
    }
    return binding.constantViolations.length === 0 && t.isIdentifier(declaration.node.id) && next(declaration.get('init'));
  }
  if (value.isObjectExpression()) {
    if (keys.length === 0) return false;
    for (const prop of value.get('properties').reverse()) {
      if (prop.isSpreadElement()) continue;
      if (propertyName(prop.node.key, prop.node.computed) !== keys[0]) continue;
      return prop.isObjectProperty() ? next(prop.get('value'), keys.slice(1))
        : readGetter && prop.node.kind === 'get' && snapshotReturn(prop, keys.slice(1), false, depth + 1, budget);
    }
    return false;
  }
  if (value.isArrayExpression()) {
    const element = /^\d+$/.test(keys[0]) ? value.get('elements')[Number(keys[0])] : null;
    return element != null && next(element, keys.slice(1));
  }
  if (value.isConditionalExpression()) {
    return next(value.get('test'), []) || next(value.get('consequent')) || next(value.get('alternate'));
  }
  if (value.isCallExpression() || value.isOptionalCallExpression()) {
    const callee = value.node.callee;
    const what = importedWhatName(value, callee);
    if (what === 'untrack' || STATE_SOURCES.has(what)) return false;
    if (what === 'useContext') return true;
    if (t.isIdentifier(callee)) {
      if (next(value.get('callee'), [])) return true;
      const binding = value.scope.getBinding(callee.name);
      const fn = binding?.constantViolations.length === 0 ? snapshotFunction(binding.path) : null;
      if (fn && snapshotReturn(fn, keys, readGetter, depth + 1, budget)) return true;
    }
    return value.get('arguments').some((arg) => next(arg, []));
  }
  if (value.isFunction() || value.isClass()) return false;
  for (const key of t.VISITOR_KEYS[value.node.type] || []) {
    const child = value.get(key);
    if (Array.isArray(child) ? child.some((path) => next(path)) : next(child)) return true;
  }
  return false;
}

// `const auth = createStore({ user: null })` makes a hook: what the hook
// returns holds the store's fields (`const state = auth()`, `state.user`). A
// field read off the hook itself (`auth.user`) is a property of the function,
// which no write to the store changes. Reported once per component, for a
// read in its body or its JSX (a call, `auth.login()`, throws by itself).
function warnStoreHookRead(fnPath, state) {
  // Only a binding of an import of createStore can make such a hook.
  state.importsCreateStore ??= fnPath.scope.getProgramParent().path.node.body.some((stmt) => t.isImportDeclaration(stmt)
    && stmt.specifiers.some((spec) => t.isImportSpecifier(spec) && (t.isIdentifier(spec.imported) ? spec.imported.name : spec.imported.value) === 'createStore'));
  if (!state.importsCreateStore) return;
  /** @type {any} */
  let found = null;
  fnPath.traverse({
    Function(inner) { if (isComponentFunction(inner)) inner.skip(); },
    MemberExpression(member) {
      const { object, property } = member.node;
      if (found !== null || member.node.computed || !t.isIdentifier(object) || !t.isIdentifier(property) || (member.parentPath.isCallExpression() && member.key === 'callee')) return;
      const binding = member.scope.getBinding(object.name);
      const init = binding?.kind === 'const' && binding.scope.path.isProgram() && binding.path.isVariableDeclarator() ? binding.path.node.init : null;
      if (t.isCallExpression(init) && importedWhatName(fnPath, init.callee) === 'createStore') found = member.node;
    },
  });
  if (found === null) return;
  const hook = found.object.name;
  const name = `${hook}.${found.property.name}`;
  warnStateOnce(fnPath, state, found, name, `\`${hook}\` is the hook createStore() made, not the store's state, so \`${name}\` is a property of that function, which no write to the store changes`,
    `call the hook in the component and read the field from what it returns (\`const state = ${hook}();\`, then \`state.${found.property.name}\`), which follows the store`);
}

export { returnedValues, callsHookOrWhat, hookNames, stateAccessors, isStateSource, warnHookSnapshots };
