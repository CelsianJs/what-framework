// Reactive return lowering, branch value memoization, and hook result markers.

import { t } from './types.js';
import { helper, uniqueName } from './generated-names.js';
import { propKey } from './markup.js';
import { isComponentFunction, unwrapExpr, propertyName } from './what-imports.js';
import { returnReader, readsLive, holdsReturn, branchTests, movable, liveReader, callsHookOrWhat, seedsOnce, propReadIn, returnTests, returnedValues, hookNames } from './live-analysis.js';
import { isRowFunction, componentOutput, TEXT } from './component-analysis.js';
import { warnHookSnapshots } from './live-state.js';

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
function lowerLiveReturns(fnPath, state) {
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
function memoBranchValues(fnPath, state) {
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
function markHookResults(fnPath, state) {
  if (state.frameworkFile) return;
  for (const name of hookNames(fnPath).results.keys()) {
    const binding = fnPath.scope.getBinding(name);
    if (binding !== undefined && binding.scope === fnPath.scope && binding.path.isVariableDeclarator()) binding.path.node._whatHookResult = true;
  }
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

// Whether the statement always ends the component's run.
function exits(stmt) {
  if (t.isReturnStatement(stmt) || t.isThrowStatement(stmt)) return true;
  if (t.isBlockStatement(stmt)) return stmt.body.some(exits);
  return t.isIfStatement(stmt) && stmt.alternate != null && exits(stmt.consequent) && exits(stmt.alternate);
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

export { lowerLiveReturns, memoBranchValues, markHookResults };
