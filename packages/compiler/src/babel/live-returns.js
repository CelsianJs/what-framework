// Lower reactive return branches and carry live hook values into them.

import { containsJsxInBody } from '../tables/syntax.js';
import { t } from './types.js';
import { uniqueName, helper } from './generated-names.js';
import { propKey } from './markup.js';
import { isWhatModuleSource } from './common.js';
import {
  firstKey, propReadIn, UNREPORTED_PROPS, seedsOnce, returnedCalls,
  callsHelper, collectNames, isComponentFunction, componentName, propertyName,
} from './live-props.js';
import { JSX, callsWhatH, returnsProp, isRowFunction } from './component-analysis.js';
import {
  returnedValues, callsHookOrWhat, hookNames, stateAccessors, isStateSource,
  warnHookSnapshots,
} from './live-state.js';
import { importedWhatName } from './live-cleanups.js';

// --- A branch a component returns ---
// `function Badge({ value }) { if (!value) return null; return <i>{value}</i>; }`
// and `return value ? <i>{value}</i> : null` decide what the component returns
// from a prop, as React code does. A component runs once, so the branch it
// took first would stay. So the body, from the first statement whose return
// depends on a prop or on the component's own state (liveReader), is
// lowered to the branch it means, the one `<>{value ? <i>{value}</i> : null}</>`
// is: `if (T) return A; …; return B` reads `T ? A : B`, with the statements
// between two returns in their branch. The condition is memoized and a branch
// is built when it is shown, as <Show> builds its children, so an update
// inside the shown branch is fine-grained. The code before that statement
// runs once, when the component does; the statements of a branch run each time
// it is shown, untracked, so their hooks and signals are made again then, and
// a value they compute is that moment's. A `switch` whose cases all return is
// lowered the same way. A shape this cannot lower keeps ERR_PROP_READ_ONCE or
// ERR_STATE_READ_ONCE: a return in a loop or a `try`, a `var`, a `break` out
// of a `switch` or of a labeled block, an arm that runs on into code another
// arm runs too, and h() code, which does not compile.
//
// A component with no JSX that the module renders as one and returns text
// (rendersText: `if (!n) return 'none'; return n + ' items'`) is lowered the
// same way, and a text it returns that reads a live value is a fragment's
// hole (`return <>{n + ' items'}</>`), so the text follows it.

/** Lower the branch the component `fnPath` returns, when it depends on a prop or on its state. */
export function lowerLiveReturns(fnPath, state) {
  if (state.frameworkFile || fnPath.node.async || fnPath.node.generator || !isComponentFunction(fnPath) || isRowFunction(fnPath, state)) return;
  const output = componentOutput(fnPath, state);
  if (output === null) return;
  const text = output === TEXT;
  const live = returnReader(fnPath);
  const body = fnPath.node.body;
  // Each condition the branch is decided on, and each text shown, that reads
  // a live value is marked (_whatLive) for the JSX compiler (reactivity.js
  // isPotentiallyReactive), which follows only the reads it sees made: a
  // store's field off a hook another module exports (`const todos =
  // useTodos(); if (todos.remaining === 0)`) is a property of an imported
  // function's result, which it reads once, unless the module hands `todos`
  // where it cannot follow (a branch's `{() => todos.remaining}`). Marked,
  // the condition is a memo on both targets, as for a store of the module.
  if (!t.isBlockStatement(body)) {
    const expr = unwrapExpr(body);
    if (text ? readsLive(expr, live) : isBranch(expr) && liveTest(expr, live)) {
      (text ? expr : t.isConditionalExpression(expr) ? expr.test : expr.left)._whatLive = true;
      fnPath.node.body = branchFragment(body);
      fnPath.scope.crawl();
    }
    return;
  }
  if (!state.ssr && !state.opts?.production && process.env.NODE_ENV !== 'production') warnHookSnapshots(fnPath, state);
  const start = body.body.findIndex((s) => holdsReturn(s) && branchTests(s).some((test) => readsLive(test, live)));
  if (start !== -1) {
    for (const stmt of body.body.slice(start)) for (const test of branchTests(stmt)) if (readsLive(test, live)) test._whatLive = true;
    lowerBody(fnPath, state, start, text);
  }
  if (text) showText(fnPath, live);
}


function lowerBody(fnPath, state, start, text) {
  const body = fnPath.node.body;
  const prefix = body.body.slice(0, start);
  const tail = body.body.slice(start);
  // A function declared after a return is hoisted: it stays where the code
  // before the branch can call it.
  const hoisted = tail.filter((s) => t.isFunctionDeclaration(s));
  const moved = tail.filter((s) => !t.isFunctionDeclaration(s));
  if (!movable(fnPath, moved)) return;
  const arm = state.ssr
    ? (stmts) => t.callExpression(t.arrowFunctionExpression([], t.blockStatement(stmts)), [])
    : (stmts) => t.callExpression(helper(state, '_$untrack'), [t.arrowFunctionExpression([], t.blockStatement(stmts))]);
  const lowered = lowerTail(moved, arm, state);
  if (lowered === null) return;
  body.body = [...prefix, ...hoisted, t.returnStatement((text && !t.isJSXFragment(lowered) && lowered._whatSwitch !== true) || isBranch(lowered) ? branchFragment(lowered) : lowered)];
  fnPath.scope.crawl();
}

// Each text the component returns, outside a fragment the lowering made,
// that reads a live value, as a fragment's hole.
function showText(fnPath, live) {
  let changed = false;
  fnPath.traverse({
    Function(inner) { inner.skip(); },
    ReturnStatement(ret) {
      const arg = ret.node.argument;
      if (!arg || t.isJSXFragment(arg) || !readsLive(arg, live)) return;
      arg._whatLive = true;
      ret.node.argument = branchFragment(arg);
      changed = true;
    },
  });
  if (changed) fnPath.scope.crawl();
}

// What a component's run builds, for the passes that follow a value it reads:
// JSX (anywhere in it), or text a component with no JSX returns (rendersText),
// else null. Kept on the function, since a lowering adds JSX to it.
const TEXT = 'text';
function componentOutput(fnPath, state) {
  const node = fnPath.node;
  if (node._whatOutput === undefined) node._whatOutput = containsJsxInBody(node, t.VISITOR_KEYS) ? JSX : rendersText(fnPath, state) ? TEXT : null;
  return node._whatOutput;
}

// A function with no JSX that the module renders as a component (`<Count n={…} />`)
// and uses nowhere else: what it returns is the text it shows, as a React
// component's string is. A function called as one (`Count({ n })`), exported
// only, or rendering by other means (What's h(), a prop it returns as it is,
// a JSX helper it returns the call of) is not.
function rendersText(fnPath, state) {
  const params = fnPath.node.params;
  if (state.frameworkFile || params.length === 0 || params.length > 2 || !(t.isObjectPattern(params[0]) || t.isIdentifier(params[0]))) return false;
  if (callsWhatH(fnPath) || returnsProp(fnPath) || returnedCalls(fnPath).some((call) => callsHelper(fnPath, call))) return false;
  const name = componentName(fnPath);
  const binding = fnPath.scope.parent?.getBinding(name);
  if (!binding || binding.constantViolations.length > 0) return false;
  if (binding.path.node !== fnPath.node && !(binding.path.isVariableDeclarator() && binding.path.node.init === fnPath.node)) return false;
  let tag = false;
  for (const ref of binding.referencePaths) {
    if (ref.isJSXIdentifier() && (ref.parentPath.isJSXOpeningElement() || ref.parentPath.isJSXClosingElement())) tag = true;
    else if (!(ref.isExportNamedDeclaration() || ref.isExportDefaultDeclaration() || ref.parentPath.isExportSpecifier() || ref.parentPath.isExportDefaultDeclaration())) return false;
  }
  return tag;
}

// A `const` of the body derived from a prop or from the component's state
// that decides its return (`const empty = items.length === 0; if
// (empty) return <Empty />`) must stay current. Lower it to a lazy memo,
// `const empty =
// _$lazyMemo(() => items.length === 0)` with `if (empty())`, and so is each
// such `const` it reads: lowerLiveReturns then lowers the branch on it, and a
// read of it in JSX or in a handler sees its current value. The server reads
// it once anyway: there the names only count as live, so both targets lower
// the same branch. An initializer that calls a hook or a What primitive, or
// builds JSX, is not moved into a memo. Two more are, for the same reason:
// - a pattern destructured from such a value (`const { length } = value`),
//   read as a field of one memo of it (`_value().length`);
// - a context's value (`const theme = useContext(Theme)`, `const { user } =
//   useContext(Auth)`), and one computed from it with no other hook (`const
//   isDark = useContext(Theme) === 'dark'`): useContext reads the provider's
//   signal, so the memo follows the provider's value.
// A component that returns text (rendersText) has each `const` its returned
// text reads chosen too: there the returned value is what it shows.
export function memoBranchValues(fnPath, state) {
  if (state.frameworkFile || fnPath.node.async || fnPath.node.generator || !isComponentFunction(fnPath) || isRowFunction(fnPath, state)) return;
  const output = componentOutput(fnPath, state);
  const body = fnPath.node.body;
  if (output === null || !t.isBlockStatement(body)) return;
  const live = liveReader(fnPath);
  /** @type {Map<string, { decl: any, reads: Set<string>, bound: { name: string, key: string | null }[] }>} */
  const derived = new Map();
  const ownConst = (node) => t.isIdentifier(node) && derived.has(node.name) && fnPath.scope.getBinding(node.name)?.scope === fnPath.scope;
  for (const stmt of fnPath.get('body.body')) {
    if (!stmt.isVariableDeclaration({ kind: 'const' })) continue;
    for (const decl of stmt.get('declarations')) {
      const { id, init } = decl.node;
      if (!init || t.isFunction(init)) continue;
      const context = callsHookOrWhat(fnPath, init) && !callsHookOrWhat(fnPath, init, true);
      if (!context && (seedsOnce(fnPath, init) || callsHookOrWhat(fnPath, init))) continue;
      const bound = t.isIdentifier(id) ? [{ name: id.name, key: null }] : plainPattern(id);
      // A name used as a tag (`const Icon = useContext(Icons)`, `<Icon />`) names a component.
      if (bound === null || bound.some(({ name }) => fnPath.scope.getBinding(name)?.referencePaths.some((ref) => ref.isJSXIdentifier()))) continue;
      const reads = new Set();
      propReadIn(init, (n) => { if (ownConst(n)) reads.add(n.name); return null; });
      if (context || reads.size > 0 || readsLive(init, live)) for (const { name } of bound) derived.set(name, { decl, reads, bound });
    }
  }
  if (derived.size === 0) return;
  // The consts the return is decided on, and the consts they read.
  const chosen = new Set();
  const choose = (name) => {
    if (chosen.has(name)) return;
    const entry = /** @type {any} */ (derived.get(name));
    for (const { name: other } of entry.bound) chosen.add(other);
    for (const read of entry.reads) choose(read);
  };
  const decided = [...returnTests(body), ...(output === TEXT ? returnedValues(body) : [])];
  for (const node of decided) propReadIn(node, (n) => { if (ownConst(n)) choose(n.name); return null; });
  if (chosen.size === 0) return;
  const memos = (fnPath.node._whatLiveMemos ??= { names: new Set(), called: !state.ssr });
  if (state.ssr) {
    for (const name of chosen) memos.names.add(name);
    return;
  }
  const done = new Set();
  for (const name of chosen) {
    const { decl, bound } = /** @type {any} */ (derived.get(name));
    if (done.has(decl)) continue;
    done.add(decl);
    const memo = bound[0].key === null ? t.identifier(name) : fnPath.scope.generateUidIdentifier(bound[0].name);
    memos.names.add(memo.name);
    for (const { name: local, key } of bound) {
      const binding = fnPath.scope.getBinding(local);
      for (const ref of binding ? binding.referencePaths : []) {
        if (ref.parentPath.isObjectProperty({ shorthand: true }) && ref.key === 'value') ref.parent.shorthand = false;
        const value = t.callExpression(t.identifier(memo.name), []);
        ref.replaceWith(key === null ? value : t.memberExpression(value, propKey(key), !t.isIdentifier(propKey(key))));
      }
    }
    if (bound[0].key !== null) decl.get('id').replaceWith(memo);
    decl.get('init').replaceWith(t.callExpression(helper(state, '_$lazyMemo'), [t.arrowFunctionExpression([], decl.node.init)]));
  }
  fnPath.scope.crawl();
}

// The names a pattern of static keys binds, each with its key (`{ length, a: b }`),
// else null: a default, a rest element, a nested pattern or a computed key
// would need more than a field read.
function plainPattern(pattern) {
  if (!t.isObjectPattern(pattern) || pattern.properties.length === 0) return null;
  const bound = [];
  for (const p of pattern.properties) {
    const key = t.isObjectProperty(p) ? propertyName(p.key, p.computed) : null;
    if (key === null || !t.isIdentifier(p.value)) return null;
    bound.push({ name: p.value.name, key });
  }
  return bound;
}

// --- What a hook returns, read in JSX ---
// `const todos = useTodos()`, then `{todos.remaining}` or `class={todos.filter
// === 'all' ? 'on' : ''}`: a store's fields are getters, and a field or a
// method of any hook's object (the app's or a package's) may read state. The
// compiler may not see the getters of a store made in another module.
// Mark each declarator that holds a hook result (hookNames: What's state hooks, its
// ref, effect, context and route hooks left out) is marked, so a property
// read or a method call off it is reactive in JSX (reactivity.js
// isHookResultRead), on both targets, as a return decided on it is
// (liveReader). An object whose fields are plain costs one effect that runs
// once.

/** Mark what the function's hooks return as read live in JSX (see above). */
export function markHookResults(fnPath, state) {
  if (state.frameworkFile) return;
  for (const name of hookNames(fnPath).results.keys()) {
    const binding = fnPath.scope.getBinding(name);
    if (binding !== undefined && binding.scope === fnPath.scope && binding.path.isVariableDeclarator()) binding.path.node._whatHookResult = true;
  }
}

// A name of the module whose call reads state the component does not own: a
// `const` at module scope made by one of What's state primitives (`const
// session = signal(null)`), or a function imported from a module that is not
// What's, which may be a store's accessor (`import { session } from
// './auth'`), as compiled JSX takes `{session()}` to be.
function moduleAccessor(binding) {
  if (!binding) return false;
  if (binding.kind === 'module') {
    const spec = binding.path.node;
    return (t.isImportSpecifier(spec) || t.isImportDefaultSpecifier(spec)) && t.isImportDeclaration(binding.path.parent)
      && !isWhatModuleSource(binding.path.parent.source.value);
  }
  return binding.kind === 'const' && binding.scope.path.isProgram() && binding.path.isVariableDeclarator()
    && t.isIdentifier(binding.path.node.id) && isStateSource(binding.path, binding.path.node.init);
}

// An object imported from a module that is not What's (`import * as auth`,
// `import auth`, `import { auth }`), whose methods may read a store.
function importedObject(binding) {
  return binding?.kind === 'module' && t.isImportDeclaration(binding.path.parent) && !isWhatModuleSource(binding.path.parent.source.value);
}

// The function a name of the module or of the component holds, written once:
// `function isAdmin() { … }`, `const isEmpty = () => …`. Else null.
function declaredFunction(fnPath, binding) {
  if (!binding || binding.constantViolations.length > 0 || (binding.scope !== fnPath.scope && !binding.scope.path.isProgram())) return null;
  const path = binding.path;
  const fn = path.isFunctionDeclaration() ? path : path.isVariableDeclarator() && binding.kind === 'const' ? path.get('init') : null;
  return fn?.isFunction() && !fn.node.async && !fn.node.generator ? fn : null;
}

// What the component reads as live, the way compiled JSX reads it: a read of
// a prop (a name the parameter list or the body destructures from the props,
// `props.<key>`, an alias `const v = props.value`), and a read of state:
// - a call of one of the component's state accessors (STATE_SOURCES);
// - a call of a module's state: a signal or computed of the module, a
//   function imported from outside What (moduleAccessor), a method of an
//   object imported so (`auth.session()`);
// - what a hook returned (hookNames): a call of it, an accessor (`const
//   isMobile = useMediaQuery(q)` with `isMobile()`), a call of a name
//   destructured from it (`const { user } = useAuth()` with `user()`), and a
//   call of a method or a read of a field of the object (`auth.user()`,
//   `todos.remaining`: a store's fields are getters);
// - a call of a function of the module or of the component whose body reads
//   any of these (`const isEmpty = () => items().length === 0`).
// `children`, a route's `params` and `route` are not live: reading children
// builds them, and a page is built again for other params. The reader returns
// the read as { name, prop }, else null.
function liveReader(fnPath) {
  const param = fnPath.node.params[0];
  const props = t.isIdentifier(param) && fnPath.scope.getBinding(param.name)?.kind === 'param' ? param.name : null;
  const names = new Set();
  const accessors = stateAccessors(fnPath);
  const { results, parts } = hookNames(fnPath);
  for (const name of [...results.keys(), ...parts.keys()]) accessors.add(name);
  const add = (pattern) => {
    for (const p of pattern.properties) {
      const key = t.isRestElement(p) ? null : propertyName(p.key, p.computed);
      if (key === null || UNREPORTED_PROPS.has(key)) continue;
      for (const name of collectNames(p.value)) names.add(name);
    }
  };
  if (t.isObjectPattern(param)) add(param);
  // The values memoLiveLets and memoBranchValues made memos (called) or, on
  // the server, kept as names.
  const memos = fnPath.node._whatLiveMemos;
  if (memos !== undefined) for (const name of memos.names) (memos.called ? accessors : names).add(name);
  for (const stmt of t.isBlockStatement(fnPath.node.body) ? fnPath.node.body.body : []) {
    if (!t.isVariableDeclaration(stmt, { kind: 'const' })) continue;
    for (const decl of stmt.declarations) {
      if (props !== null && t.isObjectPattern(decl.id) && t.isIdentifier(decl.init, { name: props })) add(decl.id);
      else if (props !== null && t.isIdentifier(decl.id) && (t.isMemberExpression(decl.init) || t.isOptionalMemberExpression(decl.init))) {
        let root = decl.init;
        while (t.isMemberExpression(root) || t.isOptionalMemberExpression(root)) root = root.object;
        const first = firstKey(decl.init);
        if (t.isIdentifier(root, { name: props }) && first !== null && !UNREPORTED_PROPS.has(first)) names.add(decl.id.name);
      }
    }
  }
  /** @type {Map<any, boolean>} */
  const functions = new Map();
  const callsLive = (binding) => {
    const fn = declaredFunction(fnPath, binding);
    if (fn === null) return false;
    if (!functions.has(binding)) {
      functions.set(binding, false);
      const body = fn.get('body');
      let found = read(body.node, body.scope) !== null;
      if (!found && !body.isFunction()) body.traverse({
        enter(path) {
          if (path.isFunction()) path.skip();
          else if (read(path.node, path.scope) !== null) { found = true; path.stop(); }
        },
      });
      functions.set(binding, found);
    }
    return /** @type {boolean} */ (functions.get(binding));
  };
  const read = (node, scope = fnPath.scope) => {
    const own = (name) => scope.getBinding(name)?.scope === fnPath.scope;
    if (t.isIdentifier(node)) return names.has(node.name) && own(node.name) ? { name: node.name, prop: true } : null;
    if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
      if (!t.isIdentifier(node.object)) return null;
      const key = propertyName(node.property, node.computed);
      if (key === null || !own(node.object.name)) return null;
      if (node.object.name === props && !UNREPORTED_PROPS.has(key)) return { name: `props.${key}`, prop: true };
      return results.has(node.object.name) ? { name: `${node.object.name}.${key}`, prop: false } : null;
    }
    if (!t.isCallExpression(node) && !t.isOptionalCallExpression(node)) return null;
    const callee = node.callee;
    if (t.isIdentifier(callee)) {
      const binding = scope.getBinding(callee.name);
      const accessor = node.arguments.length === 0 && ((accessors.has(callee.name) && own(callee.name)) || moduleAccessor(binding));
      return accessor || callsLive(binding) ? { name: `${callee.name}()`, prop: false } : null;
    }
    if ((!t.isMemberExpression(callee) && !t.isOptionalMemberExpression(callee)) || !t.isIdentifier(callee.object)) return null;
    const key = propertyName(callee.property, callee.computed);
    if (key === null) return null;
    const live = (results.has(callee.object.name) && own(callee.object.name)) || importedObject(scope.getBinding(callee.object.name));
    return live ? { name: `${callee.object.name}.${key}()`, prop: false } : null;
  };
  return read;
}

// What a return is decided on: what liveReader reads, and a context's value
// read in the condition itself (`if (useContext(Theme) === 'dark')`). The
// lowered condition is a memo, which calls What's useContext again when the
// provider's value changes, as the memo of `const theme = useContext(Theme)`
// does (memoBranchValues).
function returnReader(fnPath) {
  const live = liveReader(fnPath);
  return (node) => live(node) ?? (t.isCallExpression(node) && importedWhatName(fnPath, node.callee) === 'useContext'
    ? { name: `useContext(${t.isIdentifier(node.arguments[0]) ? node.arguments[0].name : '…'})`, prop: false } : null);
}

function readsLive(node, live) {
  return propReadIn(node, (n) => (live(n) ? '' : null)) !== null;
}

function unwrapExpr(expr) {
  while (t.isParenthesizedExpression(expr) || t.isTSAsExpression(expr) || t.isTSSatisfiesExpression(expr) || t.isTSNonNullExpression(expr)) expr = expr.expression;
  return expr;
}

// Whether the conditional or logical expression decides on a live value.
function liveTest(expr, live) {
  return readsLive(t.isConditionalExpression(expr) ? expr.test : expr.left, live);
}

function isBranch(expr) {
  const inner = unwrapExpr(expr);
  return t.isConditionalExpression(inner) || t.isLogicalExpression(inner);
}

function branchFragment(expr) {
  return t.jsxFragment(t.jsxOpeningFragment(), t.jsxClosingFragment(), [t.jsxExpressionContainer(expr)]);
}

// Whether the node holds a return statement outside the functions written in it.
function holdsReturn(node) {
  let found = false;
  const visit = (n) => {
    if (found || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (typeof n.type !== 'string' || t.isFunction(n) || t.isClass(n)) return;
    if (t.isReturnStatement(n)) { found = true; return; }
    for (const key of t.VISITOR_KEYS[n.type] || []) visit(n[key]);
  };
  visit(node);
  return found;
}

// The conditions the statement decides its return on: an `if`'s and a
// `switch`'s that hold a return, a loop's (what it iterates, its test), an
// `if`'s that leaves a labeled block holding a return (`out: { if (!v) break
// out; return <b />; }`), and the test of a returned conditional or logical
// expression, in the statement and in its branches.
function branchTests(stmt, out = []) {
  if (!stmt) return out;
  if (t.isReturnStatement(stmt)) {
    const expr = unwrapExpr(stmt.argument);
    if (t.isConditionalExpression(expr)) out.push(expr.test);
    else if (t.isLogicalExpression(expr)) out.push(expr.left);
  } else if (t.isIfStatement(stmt)) {
    if (holdsReturn(stmt)) out.push(stmt.test);
    branchTests(stmt.consequent, out);
    branchTests(stmt.alternate, out);
  } else if (t.isBlockStatement(stmt)) {
    for (const s of stmt.body) branchTests(s, out);
  } else if (t.isSwitchStatement(stmt) && holdsReturn(stmt)) {
    out.push(stmt.discriminant);
    for (const c of stmt.cases) for (const s of c.consequent) branchTests(s, out);
  } else if (t.isLoop(stmt) && holdsReturn(stmt)) {
    out.push(t.isForXStatement(stmt) ? stmt.right : stmt.test);
    branchTests(stmt.body, out);
  } else if (t.isTryStatement(stmt)) {
    branchTests(stmt.block, out);
    branchTests(stmt.handler?.body, out);
    branchTests(stmt.finalizer, out);
  } else if (t.isLabeledStatement(stmt)) {
    branchTests(stmt.body, out);
    if (holdsReturn(stmt.body)) leavingTests(stmt.body, stmt.label.name, out);
  }
  return out;
}

// The tests of the `if`s in `node` that hold a `break` out of the label.
function leavingTests(node, label, out) {
  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (typeof n.type !== 'string' || t.isFunction(n)) return;
    if (t.isIfStatement(n) && !out.includes(n.test) && breaksTo(n, label)) out.push(n.test);
    for (const key of t.VISITOR_KEYS[n.type] || []) visit(n[key]);
  };
  visit(node);
}

function breaksTo(node, label) {
  let found = false;
  t.traverseFast(node, (n) => {
    if (t.isBreakStatement(n) && n.label?.name === label) found = true;
  });
  return found;
}

// The conditions a component's body decides its return on (branchTests), in
// every statement of it that holds a return.
function returnTests(body) {
  if (!t.isBlockStatement(body)) return branchTests(t.returnStatement(body));
  return body.body.flatMap((stmt) => (t.isReturnStatement(stmt) || holdsReturn(stmt) ? branchTests(stmt) : []));
}

// Whether the statement always ends the component's run.
function exits(stmt) {
  if (t.isReturnStatement(stmt) || t.isThrowStatement(stmt)) return true;
  if (t.isBlockStatement(stmt)) return stmt.body.some(exits);
  return t.isIfStatement(stmt) && stmt.alternate != null && exits(stmt.consequent) && exits(stmt.alternate);
}

// Whether the statements after the branch can move into functions: no `var`
// (it belongs to the component's scope), and no name they declare read or
// written by the code that stays (the code before them, a hoisted function).
function movable(fnPath, moved) {
  let declaresVar = false;
  const visit = (n) => {
    if (declaresVar || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (typeof n.type !== 'string' || t.isFunction(n)) return;
    if (t.isVariableDeclaration(n, { kind: 'var' })) { declaresVar = true; return; }
    for (const key of t.VISITOR_KEYS[n.type] || []) visit(n[key]);
  };
  visit(moved);
  if (declaresVar) return false;
  const stays = (path) => !moved.some((s) => path.node === s || path.findParent((p) => p.node === s) !== null);
  for (const stmt of moved) {
    const names = t.isVariableDeclaration(stmt) ? stmt.declarations.flatMap((d) => [...collectNames(d.id)])
      : t.isClassDeclaration(stmt) && stmt.id ? [stmt.id.name] : [];
    for (const name of names) {
      const binding = fnPath.scope.getBinding(name);
      if (binding && (binding.referencePaths.some(stays) || binding.constantViolations.some(stays))) return false;
    }
  }
  return true;
}

const VOID = () => t.unaryExpression('void', t.numericLiteral(0));

// The output of the statements `list`, which end the component, as one
// expression (`arm(stmts)` builds a branch that runs statements), or null
// when their shape is not one this lowers.
function lowerTail(list, arm, state) {
  const at = list.findIndex(holdsReturn);
  const head = at === -1 ? list : list.slice(0, at);
  let core = null;
  if (at !== -1) {
    core = lowerStatement(list[at], list.slice(at + 1), arm, state);
    if (core === null) return null;
  }
  if (head.length === 0) return core ?? VOID();
  return arm(core === null ? head : [...head, t.returnStatement(isBranch(core) ? branchFragment(core) : core)]);
}

// A statement that holds a return, followed by `rest`, as one expression.
// Code is never written twice: an `if` neither arm of which ends the run, with
// code after it, is not lowered.
function lowerStatement(stmt, rest, arm, state) {
  if (t.isReturnStatement(stmt)) return stmt.argument ?? VOID();
  if (t.isBlockStatement(stmt)) {
    if (exits(stmt)) return lowerTail(stmt.body, arm, state);
    return declaresNames(stmt.body) && rest.length > 0 ? null : lowerTail([...stmt.body, ...rest], arm, state);
  }
  if (t.isIfStatement(stmt)) {
    const runsOn = !exits(stmt.consequent);
    if (runsOn && rest.length > 0 && !(stmt.alternate && exits(stmt.alternate))) return null;
    const yes = lowerTail(branchList(stmt.consequent, rest), arm, state);
    const no = lowerTail(stmt.alternate ? branchList(stmt.alternate, rest) : rest, arm, state);
    return yes === null || no === null ? null : t.conditionalExpression(stmt.test, yes, no);
  }
  if (t.isSwitchStatement(stmt)) return lowerSwitch(stmt, rest, arm, state);
  return null;
}

// The statements an arm of an `if` runs: its own, then, when it can run on
// past the `if`, the code after it, which must not read a name the arm's
// block declares.
function branchList(arm, rest) {
  const own = t.isBlockStatement(arm) ? arm.body : [arm];
  if (exits(arm) || rest.length === 0) return own;
  return t.isBlockStatement(arm) && declaresNames(own) ? [t.blockStatement(own), ...rest] : [...own, ...rest];
}

function declaresNames(stmts) {
  return stmts.some((s) => t.isVariableDeclaration(s) || t.isFunctionDeclaration(s) || t.isClassDeclaration(s));
}

// The switch selects a branch index, using JS's own discriminant and
// case evaluation order. The DOM memo keeps a shown branch when the index
// stays equal. The server selects once inside the corresponding region.
function lowerSwitch(stmt, rest, arm, state) {
  const plainRead = (node) => t.isIdentifier(node)
    || ((t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) && (!node.computed || t.isStringLiteral(node.property) || t.isNumericLiteral(node.property)) && plainRead(node.object))
    || (t.isCallExpression(node) && node.arguments.length === 0 && t.isIdentifier(node.callee));
  const constant = (node) => t.isStringLiteral(node) || t.isNumericLiteral(node) || t.isBooleanLiteral(node) || t.isNullLiteral(node)
    || (t.isTemplateLiteral(node) && node.expressions.length === 0) || (!t.isCallExpression(node) && plainRead(node));
  const cases = stmt.cases;
  const last = cases.findIndex((c) => c.test === null);
  if ((last !== -1 && last !== cases.length - 1) || cases.some((c) => c.test !== null && !constant(c.test)) || breaksOut(stmt)) return null;
  const end = last === -1 ? cases.length : last;
  if (cases.slice(0, end).some((c) => c.consequent.length > 0 && !c.consequent.some(exits))) return null;

  const branches = [];
  const tests = [];
  for (const c of cases.slice(0, end)) {
    const body = [];
    if (c.consequent.length > 0) {
      const branch = lowerTail(c.consequent, arm, state);
      if (branch === null) return null;
      body.push(t.returnStatement(t.numericLiteral(branches.length)));
      branches.push(branch);
    }
    tests.push(t.switchCase(c.test, body));
  }
  let output = lowerTail(last === -1 ? rest : branchList(t.blockStatement(cases[last].consequent), rest), arm, state);
  if (output === null) return null;
  if (isBranch(output)) output = branchFragment(output);
  const selector = t.arrowFunctionExpression([], t.blockStatement([t.switchStatement(stmt.discriminant, tests)]));
  const selected = uniqueName(state, '_switch$');
  for (let i = branches.length - 1; i >= 0; i--) {
    const index = state.ssr ? t.identifier(selected) : t.callExpression(t.identifier(selected), []);
    const branch = branches[i];
    output = t.conditionalExpression(t.binaryExpression('===', index, t.numericLiteral(i)),
      isBranch(branch) ? branchFragment(branch) : branch, output);
  }
  const declaration = t.variableDeclaration('const', [t.variableDeclarator(t.identifier(selected), state.ssr
    ? t.callExpression(selector, [])
    : t.callExpression(helper(state, '_$lazyMemo'), [selector]))]);
  const region = branchFragment(state.ssr
    ? t.arrowFunctionExpression([], t.blockStatement([declaration, t.returnStatement(output)]))
    : t.arrowFunctionExpression([], output));
  if (state.ssr) return region;
  const result = t.callExpression(t.arrowFunctionExpression([], t.blockStatement([declaration, t.returnStatement(region)])), []);
  result._whatSwitch = true;
  return result;
}

// Whether a `break` in the switch leaves it (one outside a loop or a switch
// written in it, or one with a label).
function breaksOut(stmt) {
  let found = false;
  const visit = (n, nested) => {
    if (found || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach((c) => visit(c, nested)); return; }
    if (typeof n.type !== 'string' || t.isFunction(n)) return;
    if (t.isBreakStatement(n) && (!nested || n.label)) { found = true; return; }
    if (t.isContinueStatement(n) && !nested) { found = true; return; }
    const inner = nested || (n !== stmt && (t.isLoop(n) || t.isSwitchStatement(n)));
    for (const key of t.VISITOR_KEYS[n.type] || []) visit(n[key], inner);
  };
  for (const c of stmt.cases) visit(c.consequent, false);
  return found;
}

export { componentOutput, importedObject, liveReader, returnReader, unwrapExpr, holdsReturn, returnTests };
