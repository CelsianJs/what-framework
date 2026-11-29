/**
 * Translate mode (`reactCompat({ translate: true })`, MIXED.md "Translate
 * mode"): the function components and hooks of the app's React files,
 * compiled as native What components that run once, where the compiler can
 * tell the result behaves as React's does. A component it cannot translate
 * stays a React component on what-react, and a development build reports why
 * (ERR_NOT_TRANSLATED, with the construct's location).
 *
 * React code treats state as values that a render reads; a native component
 * runs once and reads accessors. So a translated component reads each value
 * it renders from where it is used:
 *
 * - `const [count, setCount] = useState(0)`: `count` is What's accessor, and
 *   every read of it is a call, `count()`, where it stands. The setter is
 *   What's: a value or an updater, `Object.is` equality, effects and DOM
 *   updates batched to the end of the task.
 * - A `const` of the body that reads state, a prop, context or another such
 *   value (`const total = count * 2`, `const { name } = user`) is a lazy
 *   memo (`computed`), read with a call where it is used. A destructured prop
 *   is read as `props.<key>` where it is used, the live getter compiled JSX
 *   hands a component.
 * - useMemo, useCallback, useEffect and useLayoutEffect keep React's deps:
 *   the value, the callback or the run is made again when a dependency
 *   changes by `Object.is`. Without deps a memo follows what it reads and an
 *   effect runs again when a value it read changes.
 * - A function the component makes that React would call later (an event
 *   handler, an effect, a callback) sees the values of the render it came
 *   from: React's are the latest render's when it runs, so each such
 *   function reads every value it uses when it starts, and what it makes
 *   (a timer's callback, a promise's continuation, an effect's cleanup) reads
 *   those. `setCount(count + 1)` twice adds one, as in React, and a cleanup
 *   undoes what its run did. A function that renders (JSX, a row of a list)
 *   reads them where they are used, so its bindings follow them.
 * - A custom hook the file declares is translated with the components that
 *   call it: its arguments are handed as accessors and its result is one.
 *
 * What it cannot show to behave the same keeps the component on what-react:
 * a hook it does not translate (a package's, useSyncExternalStore, …), a
 * `let` assigned again, `this`, a statement that runs while it renders, state
 * set while it renders, a ref read while it renders, a tag held in a value,
 * forwardRef, memo() with a comparison, and an effect that hands on a
 * function whose values React keeps from the run that made it (a listener,
 * an interval) while those values are not in its deps.
 */

// React's camelCase SVG props and the SVG attribute each writes: runtime.js
// SVG_ATTR_MAP, which the plugin cannot load in Node (test/translate.test.js
// checks the two agree).
export const SVG_ATTR_NAMES = { tabIndex: 'tabindex' };
for (const name of ('strokeWidth strokeDasharray strokeDashoffset strokeLinecap strokeLinejoin strokeMiterlimit strokeOpacity fillOpacity fillRule clipPath clipRule stopColor stopOpacity textAnchor dominantBaseline alignmentBaseline baselineShift colorInterpolation colorInterpolationFilters floodColor floodOpacity letterSpacing wordSpacing pointerEvents shapeRendering vectorEffect paintOrder markerStart markerMid markerEnd fontSize fontFamily fontWeight fontStyle fontVariant fontStretch textRendering imageRendering writingMode lightingColor').split(' ')) {
  SVG_ATTR_NAMES[name] = name.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase());
}

// Hooks of React this mode translates, by what they become.
const STATE_HOOKS = new Set(['useState', 'useReducer']);
const EFFECT_HOOKS = new Set(['useEffect', 'useLayoutEffect']);
const TRANSLATED_HOOKS = new Set(['useState', 'useReducer', 'useRef', 'useContext', 'useMemo', 'useCallback', 'useEffect', 'useLayoutEffect', 'useId', 'useDebugValue']);
const HOOK_RE = /^use[A-Z0-9]/;
const COMPONENT_RE = /^[A-Z]/;
// Array methods whose callback runs while the call does: it reads values
// where the call stands (a row of `.map()` renders; `.filter()` decides).
const ITERATES = new Set(['map', 'filter', 'reduce', 'reduceRight', 'find', 'findIndex', 'findLast', 'findLastIndex', 'some', 'every', 'forEach', 'flatMap', 'sort', 'toSorted']);
// Methods that change the array, Map or Set they are called on.
const MUTATES = new Set(['push', 'pop', 'shift', 'unshift', 'splice', 'sort', 'reverse', 'fill', 'copyWithin', 'set', 'delete', 'add', 'clear']);
const REACT_MODULES = new Set(['react', 'react-dom']);

/**
 * Why a component or hook stays on what-react, as ERR_NOT_TRANSLATED's
 * `reason`. Each takes the construct's source text (or name).
 */
const WHY = {
  hook: (name) => `it calls \`${name}()\`, a hook translate mode does not translate (a React package's, or one React keeps for its own model)`,
  hookArgs: (name) => `its \`${name}()\` is written in a shape translate mode does not translate (a callback or deps that are not written in the call)`,
  hookResult: (name) => `the result of \`${name}()\` is not destructured into names (\`const [value, setValue] = ${name}(…)\`)`,
  hookPlace: (name) => `it calls \`${name}()\` outside the top level of its body`,
  letAssigned: (name) => `it assigns its local \`${name}\` again while it renders`,
  varDecl: () => 'it declares a `var`',
  statement: (text) => `a statement runs while it renders (\`${text}\`)`,
  mutation: (text) => `it changes a value while it renders (\`${text}\`)`,
  setInRender: (name) => `it sets state while it renders (\`${name}(…)\`)`,
  refInRender: (name) => `it reads \`${name}.current\` while it renders`,
  thisExpr: () => 'it uses `this`',
  args: () => 'it reads `arguments`',
  asyncFn: () => 'it is an `async` function or a generator',
  params: () => 'its parameters are a shape translate mode does not translate (more than the props, or a pattern nested in them)',
  tagValue: (name) => `it renders a tag held in a value (\`<${name} />\`)`,
  forwardRef: () => 'it is wrapped in `forwardRef()`',
  memoCompare: () => 'its `memo()` has a comparison function',
  asyncEffect: (name) => `its \`${name}()\` callback is \`async\``,
  staleClosure: (fn, value) => `an effect or callback hands on \`${fn}\`, which reads \`${value}\`, and React keeps the value of the run that made it while \`${value}\` is not in its dependencies`,
  hookReturn: () => 'it returns from more than one place',
  fieldSwitch: (tag) => `a branch switches between two \`<${tag}>\` elements in one place, which React keeps as one element (its value, focus and selection)`,
  reactApi: (name) => `it calls React's \`${name}()\`, which works on React's elements and tree (a portal's events, cloned children, a transition)`,
  jsxInHandler: (name) => `its event handler \`${name}\` builds JSX`,
};

/**
 * The function components and hooks a module declares at its top level:
 * `[{ name, fn, kind, memo, forwardRef, decl }]`. `fn` is the function's
 * path; `memo` and `forwardRef` the paths of React's wrappers around it;
 * `decl` its declaration or declarator; `kind` 'component' or 'hook'.
 */
function declaredFunctions(t, programPath, react) {
  const found = [];
  // A component renders JSX; a capitalized function that renders none
  // (a provider that returns its children) is left to React.
  const add = (name, fn, wrap, decl) => {
    const kind = HOOK_RE.test(name) ? 'hook' : COMPONENT_RE.test(name) && containsJsx(t, fn.node) ? 'component' : null;
    if (kind === null) return;
    found.push({ name, fn, kind, memo: wrap.memo, forwardRef: wrap.forwardRef, decl });
  };
  // `memo(fn)`, `forwardRef(fn)` and `memo(forwardRef(fn))` of React's.
  const unwrap = (init) => {
    const wrap = { memo: null, forwardRef: null };
    for (;;) {
      if (!init.isCallExpression()) break;
      const which = react.calleeName(init.node.callee);
      if (which === 'memo' && wrap.memo === null) wrap.memo = init;
      else if (which === 'forwardRef' && wrap.forwardRef === null) wrap.forwardRef = init;
      else break;
      const arg = init.get('arguments.0');
      if (!arg || !arg.node) return null;
      init = arg;
    }
    return init.isArrowFunctionExpression() || init.isFunctionExpression() ? { init, wrap } : null;
  };
  for (const stmt of programPath.get('body')) {
    let decl = stmt;
    if (stmt.isExportNamedDeclaration() || stmt.isExportDefaultDeclaration()) decl = stmt.get('declaration');
    if (!decl || !decl.node) continue;
    if (decl.isFunctionDeclaration() && decl.node.id) {
      add(decl.node.id.name, decl, { memo: null, forwardRef: null }, decl);
    } else if (decl.isVariableDeclaration()) {
      for (const d of decl.get('declarations')) {
        if (!d.get('id').isIdentifier() || !d.node.init) continue;
        const got = unwrap(d.get('init'));
        if (got !== null) add(d.node.id.name, got.init, got.wrap, d);
      }
    }
  }
  return found;
}

/**
 * Where React's names are in a module: `calleeName(callee)` names the React
 * export a call's callee is (`useState`, `React.useState`, `memo`), or null.
 */
function reactNames(t, programPath) {
  /** @type {Map<string, string>} local → React export */
  const named = new Map();
  /** @type {Set<string>} namespace or default imports of React */
  const whole = new Set();
  for (const node of programPath.node.body) {
    if (!t.isImportDeclaration(node) || node.importKind === 'type' || !REACT_MODULES.has(node.source.value)) continue;
    for (const s of node.specifiers) {
      if (s.importKind === 'type') continue;
      if (t.isImportSpecifier(s)) named.set(s.local.name, s.imported.name ?? s.imported.value);
      else whole.add(s.local.name);
    }
  }
  const calleeName = (callee) => {
    if (t.isIdentifier(callee)) {
      const name = named.get(callee.name);
      if (name === undefined) return null;
      const binding = programPath.scope.getBinding(callee.name);
      return binding && binding.kind === 'module' ? name : null;
    }
    if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.object) && t.isIdentifier(callee.property) && whole.has(callee.object.name)) {
      const binding = programPath.scope.getBinding(callee.object.name);
      return binding && binding.kind === 'module' ? callee.property.name : null;
    }
    return null;
  };
  return { calleeName };
}

/** The source text of a node, shortened. */
function textOf(node, code) {
  if (typeof code !== 'string' || node == null || node.start == null) return '…';
  const text = code.slice(node.start, node.end).replace(/\s+/g, ' ');
  return text.length > 60 ? text.slice(0, 57) + '…' : text;
}

// The name a hook call's callee gives (`useForm`, `rhf.useForm`), or null.
function hookName(t, callee) {
  if (t.isIdentifier(callee)) return HOOK_RE.test(callee.name) ? callee.name : null;
  if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property) && HOOK_RE.test(callee.property.name)) {
    return t.isIdentifier(callee.object) ? `${callee.object.name}.${callee.property.name}` : callee.property.name;
  }
  return null;
}

/**
 * What translate mode decides for a module: for each top-level function
 * component and hook, `{ ok: true }` or `{ ok: false, why, node }`.
 * `programPath` is the module's Program path; `code` its source; `kept`
 * names components decided already to stay React, with why and where.
 * @param {Map<string, { why: string, node: any }>} [kept]
 * @returns {Map<string, { name: string, kind: string, fn: any, memo: any, decl: any, ok: boolean, why?: string, node?: any }>}
 */
export function analyzeModule(babel, programPath, code, kept = new Map()) {
  const t = babel.types;
  const react = reactNames(t, programPath);
  const declared = declaredFunctions(t, programPath, react);
  const byName = new Map(declared.map((d) => [d.name, d]));
  /** @type {Map<string, any>} */
  const verdicts = new Map();
  const deciding = new Set();

  const verdictOf = (entry) => {
    if (verdicts.has(entry.name)) return verdicts.get(entry.name);
    if (deciding.has(entry.name)) return { ...entry, ok: false, why: WHY.hook(entry.name), node: entry.fn.node };
    deciding.add(entry.name);
    const fail = kept.get(entry.name) ?? check(entry);
    deciding.delete(entry.name);
    const verdict = fail === null ? { ...entry, ok: true } : { ...entry, ok: false, ...fail };
    verdicts.set(entry.name, verdict);
    return verdict;
  };

  // A hook of the module that translates, by its local name.
  const localHook = (name) => {
    const entry = byName.get(name);
    if (!entry || entry.kind !== 'hook') return null;
    const binding = programPath.scope.getBinding(name);
    if (!binding || binding.kind === 'module' || binding.constantViolations.length > 0) return null;
    return verdictOf(entry).ok ? entry : null;
  };

  function check(entry) {
    const { fn, kind } = entry;
    const fail = (why, node) => ({ why, node: node ?? fn.node });
    if (entry.forwardRef) return fail(WHY.forwardRef(), entry.forwardRef.node);
    if (entry.memo && entry.memo.node.arguments.length > 1) return fail(WHY.memoCompare(), entry.memo.node);
    if (fn.node.async || fn.node.generator) return fail(WHY.asyncFn());
    const params = fn.node.params;
    if (kind === 'component') {
      if (params.length > 1 || (params.length === 1 && !simpleProps(t, params[0]))) return fail(WHY.params(), params[0]);
    } else if (params.some((p) => !(t.isIdentifier(p) || (t.isAssignmentPattern(p) && t.isIdentifier(p.left)) || (t.isObjectPattern(p) && simpleProps(t, p))))) {
      return fail(WHY.params(), params.find((p) => !t.isIdentifier(p)));
    }
    // Names that hold React values: setters and refs.
    const setters = new Set();
    const refs = new Set();
    const scope = fn.scope;
    const body = fn.get('body');
    const stmts = body.isBlockStatement() ? body.get('body') : null;

    // Every function of the component: the hooks and `this` they hold.
    /** @type {any} */
    let bad = null;
    fn.traverse({
      ThisExpression(p) {
        if (bad) return;
        // `this` of the component: not inside a function of its own.
        const owner = p.getFunctionParent();
        if (owner === fn || (owner && owner.isArrowFunctionExpression() && arrowsUpTo(owner, fn))) bad = fail(WHY.thisExpr(), p.node);
      },
      Identifier(p) {
        if (bad || p.node.name !== 'arguments' || !p.isReferencedIdentifier()) return;
        const owner = p.getFunctionParent();
        if (owner === fn || (owner && owner.isArrowFunctionExpression() && arrowsUpTo(owner, fn))) bad = fail(WHY.args(), p.node);
      },
      ClassDeclaration(p) { if (!bad) bad = fail(WHY.statement(textOf(p.node, code)), p.node); },
      ClassExpression(p) { if (!bad) bad = fail(WHY.statement(textOf(p.node, code)), p.node); },
      CallExpression(p) {
        if (bad) return;
        const name = hookName(t, p.node.callee);
        if (name === null) {
          // React's own API other than its hooks (createPortal, cloneElement,
          // Children.map, startTransition, flushSync) works on React's tree.
          const api = react.calleeName(p.node.callee) ?? (t.isMemberExpression(p.node.callee) ? react.calleeName(p.node.callee.object) : null);
          if (api !== null && api !== 'memo') bad = fail(WHY.reactApi(textOf(p.node.callee, code)), p.node);
          return;
        }
        // A hook in a function of the component: React rejects it too.
        const owner = p.getFunctionParent();
        if (owner !== fn) { bad = fail(WHY.hookPlace(name), p.node); return; }
        if (topHookCall(t, p, body) === null) { bad = fail(WHY.hookPlace(name), p.node); return; }
        const which = react.calleeName(p.node.callee);
        if (which !== null) {
          if (!TRANSLATED_HOOKS.has(which)) { bad = fail(WHY.hook(name), p.node); return; }
          const shape = hookShape(t, which, p, scope);
          if (shape !== null) { bad = fail(shape === 'result' ? WHY.hookResult(name) : shape === 'async' ? WHY.asyncEffect(name) : WHY.hookArgs(name), p.node); return; }
          if (STATE_HOOKS.has(which) && t.isVariableDeclarator(p.parent) && t.isArrayPattern(p.parent.id)) {
            const setter = p.parent.id.elements[1];
            if (t.isIdentifier(setter)) setters.add(setter.name);
          }
          if (which === 'useRef' && t.isVariableDeclarator(p.parent) && t.isIdentifier(p.parent.id)) refs.add(p.parent.id.name);
          return;
        }
        if (!t.isIdentifier(p.node.callee) || localHook(p.node.callee.name) === null) {
          const own = t.isIdentifier(p.node.callee) ? byName.get(p.node.callee.name) : undefined;
          const why = own && own.kind === 'hook' && verdicts.get(own.name)?.why;
          bad = fail(why ? `it calls \`${name}()\`, which stays on what-react: ${why}` : WHY.hook(name), p.node);
          return;
        }
        const local = localHook(p.node.callee.name);
        if (p.node.arguments.some((a) => t.isSpreadElement(a)) || (local && local.fn.node.params.length < p.node.arguments.length)) bad = fail(WHY.hookArgs(name), p.node);
      },
    });
    if (bad) return bad;

    // The statements of the body, as React runs them each render.
    if (stmts !== null) {
      const failed = checkStatements(stmts, kind === 'hook');
      if (failed) return failed;
    } else {
      const failed = checkRender(body);
      if (failed) return failed;
    }

    function checkStatements(list, hook) {
      let returns = 0;
      for (let i = 0; i < list.length; i++) {
        const stmt = list[i];
        if (stmt.isVariableDeclaration()) {
          if (stmt.node.kind === 'var') return fail(WHY.varDecl(), stmt.node);
          for (const d of stmt.get('declarations')) {
            for (const name of Object.keys(d.getBindingIdentifiers())) {
              const binding = d.scope.getBinding(name);
              if (binding && binding.constantViolations.length > 0) return fail(WHY.letAssigned(name), binding.constantViolations[0].node);
            }
            if (d.node.init) {
              const failed = checkRender(d.get('init'));
              if (failed) return failed;
            }
          }
        } else if (stmt.isFunctionDeclaration() || stmt.isEmptyStatement()) {
          continue;
        } else if (stmt.isExpressionStatement()) {
          const expr = stmt.node.expression;
          if (t.isCallExpression(expr) && t.isIdentifier(expr.callee) && setters.has(expr.callee.name)) return fail(WHY.setInRender(expr.callee.name), stmt.node);
          if (!(t.isCallExpression(expr) && hookName(t, expr.callee) !== null)) return fail(WHY.statement(textOf(stmt.node, code)), stmt.node);
          const failed = checkRender(stmt.get('expression'));
          if (failed) return failed;
        } else if (stmt.isReturnStatement()) {
          returns++;
          if (hook && (returns > 1 || i !== list.length - 1)) return fail(WHY.hookReturn(), stmt.node);
          if (stmt.node.argument) {
            const failed = checkRender(stmt.get('argument'));
            if (failed) return failed;
          }
        } else if (!hook && (stmt.isIfStatement() || stmt.isSwitchStatement() || stmt.isBlockStatement())) {
          const failed = checkBranch(stmt);
          if (failed) return failed;
        } else {
          return fail(WHY.statement(textOf(stmt.node, code)), stmt.node);
        }
      }
      return null;
    }

    // An `if`, a `switch` or a block of the body: its tests, and the
    // statements of its arms.
    function checkBranch(stmt) {
      if (stmt.isIfStatement()) {
        const failed = checkRender(stmt.get('test'));
        if (failed) return failed;
        for (const arm of [stmt.get('consequent'), stmt.get('alternate')]) {
          if (!arm.node) continue;
          const armFailed = arm.isBlockStatement() ? checkStatements(arm.get('body'), false) : checkStatements([arm], false);
          if (armFailed) return armFailed;
        }
        return null;
      }
      if (stmt.isSwitchStatement()) {
        const failed = checkRender(stmt.get('discriminant'));
        if (failed) return failed;
        for (const c of stmt.get('cases')) {
          if (c.node.test) {
            const testFailed = checkRender(c.get('test'));
            if (testFailed) return testFailed;
          }
          const body = c.get('consequent').filter((s) => !s.isBreakStatement());
          const armFailed = checkStatements(body, false);
          if (armFailed) return armFailed;
        }
        return null;
      }
      return checkStatements(stmt.get('body'), false);
    }

    // What runs while the component renders, outside the functions it
    // makes: no assignment, no change to a value, no state set, no ref read.
    function checkRender(path) {
      /** @type {any} */
      let found = null;
      const visit = {
        Function(p) { p.skip(); },
        AssignmentExpression(p) { found ??= fail(WHY.mutation(textOf(p.node, code)), p.node); },
        UpdateExpression(p) { found ??= fail(WHY.mutation(textOf(p.node, code)), p.node); },
        UnaryExpression(p) { if (p.node.operator === 'delete') found ??= fail(WHY.mutation(textOf(p.node, code)), p.node); },
        AwaitExpression(p) { found ??= fail(WHY.asyncFn(), p.node); },
        YieldExpression(p) { found ??= fail(WHY.asyncFn(), p.node); },
        CallExpression(p) {
          const callee = p.node.callee;
          if (t.isIdentifier(callee) && setters.has(callee.name) && scope.getBinding(callee.name) === p.scope.getBinding(callee.name)) found ??= fail(WHY.setInRender(callee.name), p.node);
          else if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property) && MUTATES.has(callee.property.name) && t.isIdentifier(callee.object)) {
            const binding = p.scope.getBinding(callee.object.name);
            if (binding && binding.kind !== 'module') found ??= fail(WHY.mutation(textOf(p.node, code)), p.node);
          }
        },
        MemberExpression(p) {
          const { object, property, computed } = p.node;
          if (!computed && t.isIdentifier(object) && t.isIdentifier(property, { name: 'current' }) && refs.has(object.name)) found ??= fail(WHY.refInRender(object.name), p.node);
        },
        ConditionalExpression(p) {
          const tag = sameField(t, p.node.consequent, p.node.alternate);
          if (tag !== null) found ??= fail(WHY.fieldSwitch(tag), p.node);
        },
        JSXOpeningElement(p) {
          let tag = p.node.name;
          while (t.isJSXMemberExpression(tag)) tag = tag.object;
          if (!t.isJSXIdentifier(tag) || (t.isJSXIdentifier(p.node.name) && /^[a-z]/.test(tag.name))) return;
          const binding = p.scope.getBinding(tag.name);
          // A tag held in a value of the component (a prop, state).
          if (binding && binding.scope.getFunctionParent() === scope && binding.kind !== 'hoisted' && !isFunctionBinding(t, binding)) found ??= fail(WHY.tagValue(tag.name), p.node);
        },
      };
      if (path.isFunction()) return null;
      // Babel rewrites a visitor it is handed: hand it a copy.
      path.traverse({ ...visit });
      if (found === null) visit[path.node.type]?.(path);
      return found;
    }

    // An event handler of the component that builds JSX: React's element
    // holds the values of the render that made the handler, a native
    // element follows them.
    /** @type {any} */
    let handlerJsx = null;
    fn.traverse({
      JSXAttribute(p) {
        if (handlerJsx || !t.isJSXIdentifier(p.node.name) || !/^on[A-Z]/.test(p.node.name.name)) return;
        const value = p.node.value;
        if (!t.isJSXExpressionContainer(value)) return;
        const expr = value.expression;
        let target = null;
        if (t.isFunction(expr)) target = expr;
        else if (t.isIdentifier(expr)) {
          const binding = p.scope.getBinding(expr.name);
          if (binding && binding.scope === scope) target = binding.path.isVariableDeclarator() ? binding.path.node.init : binding.path.node;
        }
        if (target && t.isFunction(target) && containsJsx(t, target)) handlerJsx = fail(WHY.jsxInHandler(t.isIdentifier(expr) ? expr.name : p.node.name.name), p.node);
      },
    });
    if (handlerJsx) return handlerJsx;

    return staleClosure(t, fn, react, code, fail);
  }

  for (const entry of declared) verdictOf(entry);
  return verdicts;
}

// Fields that hold what the user did to them.
const FIELDS = new Set(['input', 'textarea', 'select']);

// The tag of the field both arms of a conditional render (`on ? <input
// value="a" /> : <input />`), or null: React reconciles them as one element.
function sameField(t, a, b) {
  const tag = (n) => (t.isJSXElement(n) && t.isJSXIdentifier(n.openingElement.name) ? n.openingElement.name.name : null);
  const ta = tag(a);
  return ta !== null && FIELDS.has(ta) && ta === tag(b) ? ta : null;
}

// Whether every function from `inner` up to `outer` is an arrow (so `this`
// and `arguments` in `inner` are `outer`'s).
function arrowsUpTo(inner, outer) {
  for (let p = inner; p && p !== outer; p = p.getFunctionParent()) {
    if (!p.isArrowFunctionExpression()) return false;
  }
  return true;
}

function isFunctionBinding(t, binding) {
  const node = binding.path.node;
  return t.isFunctionDeclaration(node) || (t.isVariableDeclarator(node) && t.isFunction(node.init));
}

// Props as a pattern translate mode reads: names, literal or computed
// defaults and a rest element, one level deep, with static keys.
function simpleProps(t, param) {
  if (t.isIdentifier(param)) return true;
  if (!t.isObjectPattern(param)) return false;
  return param.properties.every((p) => {
    if (t.isRestElement(p)) return t.isIdentifier(p.argument);
    if (!t.isObjectProperty(p) || (p.computed && !t.isStringLiteral(p.key))) return false;
    return t.isIdentifier(p.value) || (t.isAssignmentPattern(p.value) && t.isIdentifier(p.value.left));
  });
}

function containsJsx(t, fn) {
  let found = false;
  t.traverseFast(fn.body ?? fn, (node) => {
    if (node.type === 'JSXElement' || node.type === 'JSXFragment') found = true;
  });
  return found;
}

// The hook call `p` written where translate mode reads one: the init of a
// `const` of the body, an expression statement of it, or what a hook
// returns. Null otherwise.
function topHookCall(t, p, body) {
  const parent = p.parentPath;
  if (parent.isVariableDeclarator() && p.key === 'init') {
    return parent.parentPath.parentPath === body ? p : null;
  }
  if (parent.isExpressionStatement()) return parent.parentPath === body ? p : null;
  if (parent.isReturnStatement()) return parent.parentPath === body ? p : null;
  return null;
}

// Whether React's hook `which` is written as this mode translates it; else
// why not: 'args', 'result' or 'async'.
function hookShape(t, which, p, scope) {
  const args = p.node.arguments;
  const declarator = p.parentPath.isVariableDeclarator() ? p.parent : null;
  if (args.some((a) => t.isSpreadElement(a))) return 'args';
  const deps = (node) => node === undefined || t.isArrayExpression(node) && node.elements.every((e) => e !== null && !t.isSpreadElement(e));
  const callback = (node) => t.isArrowFunctionExpression(node) || t.isFunctionExpression(node)
    || (t.isIdentifier(node) && isLocalFunction(t, scope, node.name));
  switch (which) {
    case 'useState':
    case 'useReducer':
      if (declarator === null) return p.parentPath.isExpressionStatement() ? null : 'result';
      return t.isArrayPattern(declarator.id) && declarator.id.elements.length <= 2 && declarator.id.elements.every((e) => e === null || t.isIdentifier(e)) ? null : 'result';
    case 'useMemo':
      return callback(args[0]) && deps(args[1]) ? null : 'args';
    case 'useCallback':
      return callback(args[0]) && deps(args[1]) ? null : 'args';
    case 'useEffect':
    case 'useLayoutEffect':
      if (!callback(args[0]) || !deps(args[1])) return 'args';
      return t.isFunction(args[0]) && (args[0].async || args[0].generator) ? 'async' : null;
    case 'useContext':
      return args.length === 1 ? null : 'args';
    default:
      return null;
  }
}

function isLocalFunction(t, scope, name) {
  const binding = scope.getBinding(name);
  return !!binding && binding.scope === scope && binding.constantViolations.length === 0 && isFunctionBinding(t, binding);
}

/**
 * The effects and callbacks of `fn` with deps that hand on a function of the
 * component reading a value missing from those deps, to be called later (a
 * listener, an interval): React's keeps the values of the render that made
 * the effect. Translated, the function reads the latest. Null when none.
 */
function staleClosure(t, fn, react, code, fail) {
  const scope = fn.scope;
  const body = fn.get('body');
  if (!body.isBlockStatement()) return null;
  // The functions the component declares, and the values each reads.
  /** @type {Map<string, any>} */
  const fns = new Map();
  const values = new Set();
  for (const stmt of body.get('body')) {
    if (stmt.isFunctionDeclaration() && stmt.node.id) fns.set(stmt.node.id.name, stmt);
    else if (stmt.isVariableDeclaration()) {
      for (const d of stmt.get('declarations')) {
        if (t.isIdentifier(d.node.id) && t.isFunction(d.node.init)) { fns.set(d.node.id.name, d.get('init')); continue; }
        // A setter, a dispatch and a ref are the same every render.
        const which = t.isCallExpression(d.node.init) ? react.calleeName(d.node.init.callee) : null;
        if (which === 'useRef') continue;
        const setter = STATE_HOOKS.has(which) && t.isArrayPattern(d.node.id) ? d.node.id.elements[1] : null;
        for (const name of Object.keys(d.getBindingIdentifiers())) if (!(t.isIdentifier(setter) && setter.name === name)) values.add(name);
      }
    }
  }
  const param = fn.node.params[0];
  const propNames = new Set();
  if (t.isObjectPattern(param)) {
    for (const p of param.properties) if (t.isObjectProperty(p)) propNames.add(t.isIdentifier(p.value) ? p.value.name : p.value.left.name);
  }
  const propsId = t.isIdentifier(param) ? param.name : null;
  // What a function of the component reads: values and props, through the
  // functions it calls.
  const memo = new Map();
  const readsOf = (name, seen = new Set()) => {
    if (memo.has(name)) return memo.get(name);
    if (seen.has(name)) return new Set();
    seen.add(name);
    const out = new Set();
    fns.get(name).traverse({
      Identifier(p) {
        if (!p.isReferencedIdentifier()) return;
        const binding = p.scope.getBinding(p.node.name);
        if (!binding || binding.scope !== scope) return;
        if (fns.has(p.node.name)) for (const n of readsOf(p.node.name, seen)) out.add(n);
        else if (values.has(p.node.name) || propNames.has(p.node.name)) out.add(p.node.name);
      },
      MemberExpression(p) {
        if (propsId !== null && t.isIdentifier(p.node.object, { name: propsId }) && !p.node.computed && t.isIdentifier(p.node.property)) out.add(`${propsId}.${p.node.property.name}`);
      },
    });
    memo.set(name, out);
    return out;
  };
  for (const stmt of body.get('body')) {
    const call = stmt.isExpressionStatement() ? stmt.get('expression') : stmt.isVariableDeclaration() && stmt.node.declarations.length === 1 ? stmt.get('declarations.0.init') : null;
    if (!call || !call.isCallExpression()) continue;
    const which = react.calleeName(call.node.callee);
    if (!(EFFECT_HOOKS.has(which) || which === 'useCallback' || which === 'useMemo')) continue;
    const depsNode = call.node.arguments[1];
    if (!t.isArrayExpression(depsNode)) continue;
    const listed = new Set();
    for (const e of depsNode.elements) {
      if (t.isIdentifier(e)) listed.add(e.name);
      else if (t.isMemberExpression(e) && propsId !== null && t.isIdentifier(e.object, { name: propsId }) && t.isIdentifier(e.property)) listed.add(`${propsId}.${e.property.name}`);
    }
    const cb = call.get('arguments.0');
    if (!cb.isFunction()) continue;
    /** @type {any} */
    let found = null;
    cb.traverse({
      Identifier(p) {
        if (found || !p.isReferencedIdentifier() || !fns.has(p.node.name)) return;
        const binding = p.scope.getBinding(p.node.name);
        if (!binding || binding.scope !== scope) return;
        // A call where the effect runs reads the values of now; a function
        // handed on (or called later, in a function of the effect) reads them
        // when it is called.
        const direct = p.parentPath.isCallExpression() && p.key === 'callee' && p.getFunctionParent() === cb;
        if (direct || listed.has(p.node.name)) return;
        for (const value of readsOf(p.node.name)) {
          if (!listed.has(value)) { found = fail(WHY.staleClosure(p.node.name, value), p.node); return; }
        }
      },
    });
    if (found) return found;
  }
  return null;
}

// =====================================================================
// The rewrite
// =====================================================================

/**
 * Translate the components and hooks `verdicts` passes (analyzeModule) in
 * the module at `programPath`, in place. Returns the local names of the
 * translated components (they are native components now: what-compiler
 * compiles their JSX) and the function nodes whose JSX is native.
 * `use(name, from)` gives the local identifier of an import the output needs.
 */
export function translateModule(babel, programPath, verdicts, use) {
  const t = babel.types;
  const react = reactNames(t, programPath);
  /** @type {Set<string>} */
  const components = new Set();
  /** @type {Set<any>} */
  const scopes = new Set();
  /** @type {Map<string, string>} hook → the name of its translated copy */
  const hookCopies = new Map();

  // A translated copy of each hook that translates, beside the hook (React
  // components of the module still call the hook itself).
  for (const verdict of verdicts.values()) {
    if (!verdict.ok || verdict.kind !== 'hook') continue;
    const copy = programPath.scope.generateUidIdentifier(verdict.name);
    hookCopies.set(verdict.name, copy.name);
  }
  for (const verdict of verdicts.values()) {
    if (!verdict.ok || verdict.kind !== 'hook') continue;
    const clone = t.cloneNode(verdict.fn.node, true);
    const copy = t.functionDeclaration(t.identifier(/** @type {string} */ (hookCopies.get(verdict.name))), clone.params,
      t.isBlockStatement(clone.body) ? clone.body : t.blockStatement([t.returnStatement(clone.body)]));
    const top = verdict.decl.isVariableDeclarator() ? verdict.decl.parentPath : verdict.decl;
    const stmt = top.parentPath.isExportNamedDeclaration() || top.parentPath.isExportDefaultDeclaration() ? top.parentPath : top;
    const [inserted] = stmt.insertAfter(copy);
    programPath.scope.crawl();
    translateFunction(t, inserted, 'hook', { react, use, hookCopies });
    scopes.add(inserted.node);
  }
  /** @type {any[]} */
  const marks = [];
  for (const verdict of verdicts.values()) {
    if (!verdict.ok || verdict.kind !== 'component') continue;
    const fnPath = verdict.fn;
    translateFunction(t, fnPath, 'component', { react, use, hookCopies });
    scopes.add(fnPath.node);
    components.add(verdict.name);
    // What-react renders it natively wherever React code renders it: the
    // first statement hands it to its native leaf, and the mark tells the
    // server renderer and hydration.
    const props = fnPath.node.params[0];
    const self = t.identifier(verdict.name);
    fnPath.get('body').unshiftContainer('body', t.ifStatement(t.callExpression(use('_$inReact', 'what-react/mixed'), [self]),
      t.returnStatement(t.callExpression(use('_$renderNative', 'what-react/mixed'), [t.identifier(verdict.name), t.identifier(props.name)]))));
    if (fnPath.isFunctionDeclaration()) {
      // Hoisted, as it was: marked before the module's code runs.
      marks.push(t.expressionStatement(t.callExpression(use('_$translated', 'what-react/mixed'), [t.identifier(verdict.name)])));
    } else {
      // `memo(Row)`: a native component renders once, so memo() has nothing
      // to skip.
      (verdict.memo ?? fnPath).replaceWith(t.callExpression(use('_$translated', 'what-react/mixed'), [fnPath.node]));
    }
  }
  if (marks.length > 0) {
    const body = programPath.get('body');
    const firstCode = body.find((s) => !s.isImportDeclaration());
    if (firstCode) firstCode.insertBefore(marks);
    else programPath.pushContainer('body', marks);
  }
  programPath.scope.crawl();
  return { components, scopes };
}

/**
 * Translate one component or hook in place. Every read of a value the body
 * renders from becomes a read where it is used (see the module comment).
 */
function translateFunction(t, fn, kind, env) {
  const { react, use } = env;
  if (!t.isBlockStatement(fn.node.body)) {
    fn.get('body').replaceWith(t.blockStatement([t.returnStatement(fn.node.body)]));
  }
  const scope = fn.scope;
  /** @type {Map<any, string>} function node → 'C' (a callback), 'R' (renders) or 'inner' */
  const roles = new Map();
  /** @type {Map<string, { read: () => any }>} name → how a read of it is written */
  const values = new Map();
  /** @type {string | null} */
  let propsId = null;
  // A name of the function's own scope (no clash with what it already spells).
  const uid = (name) => scope.generateUidIdentifier(name);
  const prelude = [];

  const accessor = (name) => ({ read: () => t.callExpression(t.identifier(name), []) });
  // A memo's function reads values where they are used: it renders.
  const computed = (arrow) => {
    if (t.isFunction(arrow)) roles.set(arrow, 'R');
    return t.callExpression(use('computed', 'what-framework'), [arrow]);
  };
  const propRead = (key, dflt) => {
    const member = () => t.memberExpression(t.identifier(/** @type {string} */ (propsId)), t.isValidIdentifier(key) ? t.identifier(key) : t.stringLiteral(key), !t.isValidIdentifier(key));
    if (dflt === null) return member();
    // React's default stands in for undefined only.
    return t.conditionalExpression(t.binaryExpression('===', member(), t.identifier('undefined')), t.cloneNode(dflt, true), member());
  };

  // --- Props: destructured names read `props.<key>` where they are used.
  /** @type {Map<string, { key: string, dflt: any }>} */
  const propsOf = new Map();
  const params = fn.node.params;
  if (kind === 'component' && params.length === 0) params.push(uid('props'));
  if (kind === 'component') {
    if (t.isIdentifier(params[0])) propsId = params[0].name;
    else {
      const id = uid('props');
      propsId = id.name;
      takePattern(params[0], id.name);
      params[0] = id;
    }
  } else if (kind === 'hook') {
    // A hook's arguments are accessors: each parameter is read with a call.
    fn.node.params = params.map((p, i) => {
      if (t.isIdentifier(p)) { values.set(p.name, accessor(p.name)); return p; }
      const id = uid('arg' + i);
      if (t.isAssignmentPattern(p)) {
        const name = p.left.name;
        const v = uid('v');
        prelude.push(t.variableDeclaration('const', [t.variableDeclarator(t.identifier(name), computed(t.arrowFunctionExpression([], t.blockStatement([
          t.variableDeclaration('const', [t.variableDeclarator(v, t.callExpression(t.identifier(id.name), []))]),
          t.returnStatement(t.conditionalExpression(t.binaryExpression('===', t.identifier(v.name), t.identifier('undefined')), p.right, t.identifier(v.name))),
        ]))))]));
        values.set(name, accessor(name));
      } else {
        for (const name of patternNames(t, p)) {
          prelude.push(t.variableDeclaration('const', [t.variableDeclarator(t.identifier(name), computed(t.arrowFunctionExpression([], t.blockStatement([
            t.variableDeclaration('const', [t.variableDeclarator(t.cloneNode(p, true), t.callExpression(t.identifier(id.name), []))]),
            t.returnStatement(t.identifier(name)),
          ]))))]));
          values.set(name, accessor(name));
        }
      }
      return id;
    });
  }

  // `{ a, b = 1, ...rest }` of `from`: reads of `props.<key>`, and the rest
  // as what-core's live copy without the named keys.
  function takePattern(pattern, from) {
    const keys = [];
    for (const p of pattern.properties) {
      if (t.isRestElement(p)) {
        prelude.push(t.variableDeclaration('const', [t.variableDeclarator(t.identifier(p.argument.name),
          t.callExpression(use('_$omit', 'what-framework/render'), [t.identifier(from), t.arrayExpression(keys.map((k) => t.stringLiteral(k)))]))]));
        continue;
      }
      const key = t.isIdentifier(p.key) && !p.computed ? p.key.name : p.key.value;
      keys.push(key);
      const local = t.isIdentifier(p.value) ? p.value.name : p.value.left.name;
      const dflt = t.isAssignmentPattern(p.value) ? p.value.right : null;
      propsOf.set(local, { key, dflt });
    }
  }

  const body = fn.get('body');
  // `const { a, b } = props` in the body: props too.
  if (propsId !== null) {
    for (const stmt of body.get('body')) {
      if (!stmt.isVariableDeclaration({ kind: 'const' })) continue;
      for (const d of stmt.get('declarations')) {
        if (t.isObjectPattern(d.node.id) && t.isIdentifier(d.node.init, { name: propsId }) && simpleProps(t, d.node.id)) {
          takePattern(d.node.id, propsId);
          d.remove();
        }
      }
      if (stmt.node && stmt.node.declarations.length === 0) stmt.remove();
    }
  }
  for (const [local, info] of propsOf) values.set(local, { read: () => propRead(info.key, info.dflt) });

  // --- The hooks and values of the body, in the order React runs them.
  const reads = (node) => readsValues(t, node, values, propsId, scope);

  const visitStatements = (list) => {
    for (const stmt of list) {
      if (!stmt.node) continue;
      if (stmt.isVariableDeclaration()) {
        for (const d of stmt.get('declarations')) declare(d);
      } else if (stmt.isExpressionStatement() && stmt.get('expression').isCallExpression()) {
        hookStatement(stmt.get('expression'));
      } else if (stmt.isReturnStatement() && stmt.get('argument').isCallExpression() && hookName(t, stmt.node.argument.callee) !== null) {
        // `return useMemo(…)`: a value of its own, returned.
        const id = uid('result');
        const [decl] = stmt.insertBefore(t.variableDeclaration('const', [t.variableDeclarator(id, stmt.node.argument)]));
        stmt.get('argument').replaceWith(t.identifier(id.name));
        scope.crawl();
        declare(decl.get('declarations.0'));
      } else if (stmt.isIfStatement()) {
        for (const arm of [stmt.get('consequent'), stmt.get('alternate')]) {
          if (arm.node && arm.isBlockStatement()) visitStatements(arm.get('body'));
        }
      } else if (stmt.isSwitchStatement()) {
        for (const c of stmt.get('cases')) visitStatements(c.get('consequent'));
      } else if (stmt.isBlockStatement()) {
        visitStatements(stmt.get('body'));
      }
    }
  };

  function declare(d) {
    const init = d.get('init');
    if (!init.node) return;
    if (init.isCallExpression()) {
      const which = react.calleeName(init.node.callee);
      if (which !== null) return reactHook(which, init, d);
      if (t.isIdentifier(init.node.callee) && env.hookCopies.has(init.node.callee.name)) return customHook(init, d);
    }
    if (init.isFunction()) {
      if (t.isIdentifier(d.node.id)) roles.set(init.node, roleOfDeclared(d.node.id.name, init.node));
      return;
    }
    if (!reads(init.node)) return;
    // A value derived while rendering: a memo, read where it is used.
    deriveFrom(d, init.node);
  }

  // `const <pattern> = <expr>`, `expr` reading a value: one memo, and one
  // more for each name a pattern takes from it.
  function deriveFrom(d, expr) {
    const id = d.node.id;
    if (t.isIdentifier(id)) {
      d.get('init').replaceWith(computed(t.arrowFunctionExpression([], expr)));
      values.set(id.name, accessor(id.name));
      return;
    }
    const whole = uid('value');
    const decls = [t.variableDeclarator(whole, computed(t.arrowFunctionExpression([], expr)))];
    for (const name of patternNames(t, id)) {
      // `const { name } = user` reads `user().name`, and keeps the default
      // and the rest a pattern gives.
      const simple = t.isObjectPattern(id) && id.properties.find((p) => t.isObjectProperty(p) && t.isIdentifier(p.value, { name }) && !p.computed && t.isIdentifier(p.key));
      const read = simple
        ? t.memberExpression(t.callExpression(t.identifier(whole.name), []), t.identifier(simple.key.name))
        : null;
      decls.push(t.variableDeclarator(t.identifier(name), computed(t.arrowFunctionExpression([], read ?? t.blockStatement([
        t.variableDeclaration('const', [t.variableDeclarator(t.cloneNode(id, true), t.callExpression(t.identifier(whole.name), []))]),
        t.returnStatement(t.identifier(name)),
      ])))));
      values.set(name, accessor(name));
    }
    d.parentPath.replaceWith(t.variableDeclaration('const', decls));
    scope.crawl();
  }

  // `const <pattern> = <hook>(…)`: the hook's accessor in a `const` of its
  // own, run once where the hook stands, and the names the pattern takes
  // read from it.
  function hoistPattern(d, accessorExpr) {
    const held = uid('hook');
    const decl = d.parentPath;
    decl.insertBefore(t.variableDeclaration('const', [t.variableDeclarator(held, accessorExpr)]));
    d.get('init').replaceWith(t.callExpression(t.identifier(held.name), []));
    scope.crawl();
    deriveFrom(d, d.node.init);
  }

  function reactHook(which, call, d) {
    const args = call.node.arguments;
    switch (which) {
      case 'useState':
      case 'useReducer': {
        call.get('callee').replaceWith(use(which, 'what-framework'));
        const first = d && t.isArrayPattern(d.node.id) ? d.node.id.elements[0] : null;
        if (t.isIdentifier(first)) values.set(first.name, accessor(first.name));
        for (const a of call.get('arguments')) if (a.isFunction()) roles.set(a.node, 'C');
        // React runs a reducer while it renders, so what it throws reaches an
        // error boundary: dispatch hands it to React's, inside a React tree.
        const second = which === 'useReducer' && d && t.isArrayPattern(d.node.id) ? d.node.id.elements[1] : null;
        if (t.isIdentifier(second)) {
          const own = uid(second.name);
          d.node.id.elements[1] = own;
          d.parentPath.insertAfter(t.variableDeclaration('const', [t.variableDeclarator(t.identifier(second.name),
            t.callExpression(use('_$dispatch', 'what-react/mixed'), [t.identifier(own.name)]))]));
          scope.crawl();
        }
        return;
      }
      case 'useRef':
      case 'useId':
        call.get('callee').replaceWith(use(which, 'what-framework'));
        return;
      case 'useDebugValue':
        (d ? d.parentPath : call.parentPath).remove();
        return;
      case 'useContext': {
        const read = t.callExpression(use('_$context', 'what-react/mixed'), [args[0]]);
        if (t.isIdentifier(d.node.id)) {
          call.replaceWith(computed(read));
          values.set(d.node.id.name, accessor(d.node.id.name));
        } else {
          hoistPattern(d, computed(read));
        }
        return;
      }
      case 'useMemo': {
        const fnArg = call.get('arguments.0');
        if (fnArg.isFunction()) roles.set(fnArg.node, 'R');
        const memo = args[1] === undefined ? fnArg.node
          : t.callExpression(use('_$memo', 'what-react/mixed'), [fnArg.node, depsThunk(args[1])]);
        if (t.isIdentifier(d.node.id)) {
          call.replaceWith(computed(memo));
          values.set(d.node.id.name, accessor(d.node.id.name));
        } else {
          hoistPattern(d, computed(memo));
        }
        return;
      }
      case 'useCallback': {
        const fnArg = call.get('arguments.0');
        if (args[1] === undefined) {
          if (fnArg.isFunction()) roles.set(fnArg.node, 'C');
          call.replaceWith(fnArg.node);
          return;
        }
        // The callback of the render where its deps changed: made again,
        // with that moment's values, when one of them changes.
        const make = t.arrowFunctionExpression([], fnArg.node);
        roles.set(make, 'C');
        if (t.isFunction(fnArg.node)) roles.set(fnArg.node, 'inner');
        call.replaceWith(t.callExpression(use('_$callback', 'what-react/mixed'), [make, depsThunk(args[1])]));
        return;
      }
      case 'useEffect':
      case 'useLayoutEffect': {
        const fnArg = call.get('arguments.0');
        if (fnArg.isFunction()) roles.set(fnArg.node, 'C');
        const deps = args[1] === undefined ? [] : t.isArrayExpression(args[1]) && args[1].elements.length === 0 ? [t.nullLiteral()] : [depsThunk(args[1])];
        call.replaceWith(t.callExpression(use('_$effect', 'what-react/mixed'), [fnArg.node, ...deps]));
        return;
      }
      default:
    }
  }

  function customHook(call, d) {
    const name = call.node.callee.name;
    call.get('callee').replaceWith(t.identifier(/** @type {string} */ (env.hookCopies.get(name))));
    // Each argument as an accessor; one that reads no value is the value.
    call.node.arguments = call.node.arguments.map((arg) => {
      if (t.isFunction(arg)) {
        const held = uid('arg');
        const [decl] = (d ? d.parentPath : call.parentPath).insertBefore(t.variableDeclaration('const', [t.variableDeclarator(held, arg)]));
        roles.set(decl.node.declarations[0].init, containsJsx(t, arg) ? 'R' : 'C');
        return t.arrowFunctionExpression([], t.identifier(held.name));
      }
      const thunk = t.arrowFunctionExpression([], arg);
      roles.set(thunk, 'R');
      return thunk;
    });
    scope.crawl();
    if (!d) return;
    if (t.isIdentifier(d.node.id)) {
      d.get('init').replaceWith(computed(d.node.init));
      values.set(d.node.id.name, accessor(d.node.id.name));
    } else {
      hoistPattern(d, computed(d.node.init));
    }
  }

  function hookStatement(call) {
    const which = react.calleeName(call.node.callee);
    if (which !== null) return reactHook(which, call, null);
    if (t.isIdentifier(call.node.callee) && env.hookCopies.has(call.node.callee.name)) return customHook(call, null);
  }

  // `[a, b]` as a thunk the effect, memo or callback compares.
  function depsThunk(array) {
    const thunk = t.arrowFunctionExpression([], array);
    roles.set(thunk, 'R');
    return thunk;
  }

  // A function the body declares: one that builds JSX renders (read where
  // used), unless it is only handed on as an event handler; any other is a
  // callback.
  function roleOfDeclared(name, node) {
    if (!containsJsx(t, node)) return 'C';
    const binding = scope.getBinding(name);
    const handler = binding && binding.referencePaths.length > 0 && binding.referencePaths.every((ref) => {
      const attr = ref.parentPath.parentPath;
      return ref.parentPath.isJSXExpressionContainer() && attr.isJSXAttribute() && /^on[A-Z]/.test(attr.node.name.name);
    });
    return handler ? 'C' : 'R';
  }

  visitStatements(body.get('body'));
  for (const stmt of body.get('body')) {
    if (stmt.isFunctionDeclaration() && stmt.node.id) roles.set(stmt.node, roleOfDeclared(stmt.node.id.name, stmt.node));
  }
  if (prelude.length > 0) {
    body.unshiftContainer('body', prelude);
  }
  scope.crawl();

  // A hook returns its result as an accessor.
  if (kind === 'hook') {
    const last = body.get('body').at(-1);
    let result = t.identifier('undefined');
    if (last && last.isReturnStatement()) {
      if (last.node.argument) result = last.node.argument;
      last.remove();
    }
    const thunk = t.arrowFunctionExpression([], result);
    roles.set(thunk, 'R');
    body.pushContainer('body', t.returnStatement(thunk));
    scope.crawl();
  }

  // --- Roles of the functions written inline.
  fn.traverse({
    Function(p) {
      if (roles.has(p.node)) return;
      const parent = p.parentPath;
      // An event handler, written in the attribute.
      if (parent.isJSXExpressionContainer() && parent.parentPath.isJSXAttribute() && /^on[A-Z]/.test(parent.parentPath.node.name.name)) {
        roles.set(p.node, 'C');
        return;
      }
      // A callback of an array method, run where the call stands.
      if (parent.isCallExpression() && p.listKey === 'arguments' && t.isMemberExpression(parent.node.callee) && !parent.node.callee.computed
          && t.isIdentifier(parent.node.callee.property) && ITERATES.has(parent.node.callee.property.name)) {
        roles.set(p.node, 'R');
        return;
      }
      roles.set(p.node, containsJsx(t, p.node) ? 'R' : 'C');
    },
  });

  // --- Each read of a value: a call where it is used, or, in a callback,
  // the value its outermost callback read when it started.
  /** @type {Map<any, Map<string, { id: string, read: () => any }>>} callback node → value → its local */
  const snapshots = new Map();
  const ownerOf = (path) => {
    let owner = null;
    for (let p = path.getFunctionParent(); p && p !== fn; p = p.getFunctionParent()) {
      const role = roles.get(p.node);
      if (role === 'C') owner = p;
    }
    return owner;
  };
  const snapshotOf = (owner, key, read) => {
    let names = snapshots.get(owner.node);
    if (names === undefined) {
      names = new Map();
      snapshots.set(owner.node, names);
    }
    let entry = names.get(key);
    if (entry === undefined) {
      entry = { id: owner.scope.generateUidIdentifier(key.replace(/\W/g, '_')).name, read };
      names.set(key, entry);
    }
    return t.identifier(entry.id);
  };
  /** @type {Array<() => void>} */
  const rewrites = [];
  fn.traverse({
    Identifier(p) {
      const info = values.get(p.node.name);
      if (info === undefined || !p.isReferencedIdentifier()) return;
      const binding = p.scope.getBinding(p.node.name);
      const own = scope.getBinding(p.node.name);
      if (binding !== own && !(own === undefined && propsOf.has(p.node.name))) return;
      if (p.parentPath.isVariableDeclarator() && p.key === 'id') return;
      const owner = ownerOf(p);
      rewrites.push(() => {
        const expr = owner === null ? info.read() : snapshotOf(owner, p.node.name, info.read);
        if (p.parentPath.isObjectProperty({ shorthand: true }) && p.key === 'value') p.parent.shorthand = false;
        p.replaceWith(expr);
      });
    },
    MemberExpression(p) {
      if (propsId === null || p.node.computed || !t.isIdentifier(p.node.object, { name: propsId }) || !t.isIdentifier(p.node.property)) return;
      if (scope.getBinding(propsId) !== p.scope.getBinding(propsId)) return;
      // A write or a call of `props.x()` keeps the read as it is.
      if ((p.parentPath.isCallExpression() || p.parentPath.isOptionalCallExpression()) && p.key === 'callee') return;
      if (p.parentPath.isAssignmentExpression() && p.key === 'left') return;
      const owner = ownerOf(p);
      if (owner === null) return;
      const key = `${propsId}.${p.node.property.name}`;
      const node = p.node;
      rewrites.push(() => p.replaceWith(snapshotOf(owner, key, () => t.cloneNode(node, true))));
    },
  });
  // Inside out, so a replaced node never holds another pending replacement.
  for (let i = rewrites.length - 1; i >= 0; i--) rewrites[i]();
  for (const [node, names] of snapshots) {
    const owner = findPath(fn, node);
    if (!owner) continue;
    if (!t.isBlockStatement(owner.node.body)) owner.get('body').replaceWith(t.blockStatement([t.returnStatement(owner.node.body)]));
    owner.get('body').unshiftContainer('body', t.variableDeclaration('const', [...names.values()].map(({ id, read }) => t.variableDeclarator(t.identifier(id), read()))));
  }

  // --- On host elements: React's style numbers (`height: 240` is 240px),
  // and React's event methods for a handler that hands its event on.
  fn.traverse({
    // The props a spread hands the element get the same rules, when it runs
    // (translated.js _$hostProps).
    JSXSpreadAttribute(p) {
      const el = p.parentPath;
      if (!t.isJSXIdentifier(el.node.name) || !/^[a-z]/.test(el.node.name.name)) return;
      p.node.argument = t.callExpression(use('_$hostProps', 'what-react/mixed'), inSvg(t, el) ? [p.node.argument, t.booleanLiteral(true)] : [p.node.argument]);
    },
    JSXAttribute(p) {
      const el = p.parentPath;
      if (!t.isJSXIdentifier(el.node.name) || !/^[a-z]/.test(el.node.name.name)) return;
      // React's camelCase SVG prop is the SVG attribute (`strokeWidth` is stroke-width).
      if (t.isJSXIdentifier(p.node.name) && Object.hasOwn(SVG_ATTR_NAMES, p.node.name.name) && inSvg(t, el)) {
        p.node.name = t.jsxIdentifier(SVG_ATTR_NAMES[p.node.name.name]);
      }
      if (t.isJSXIdentifier(p.node.name, { name: 'ref' }) && t.isJSXExpressionContainer(p.node.value) && !t.isJSXEmptyExpression(p.node.value.expression)) {
        p.node.value.expression = t.callExpression(use('_$ref', 'what-react/mixed'), [p.node.value.expression]);
        return;
      }
      if (t.isJSXIdentifier(p.node.name) && /^on[A-Z]/.test(p.node.name.name) && t.isJSXExpressionContainer(p.node.value)) {
        const handler = p.node.value.expression;
        if (t.isJSXEmptyExpression(handler)) return;
        // React's onFocus and onBlur bubble (the DOM's focusin and focusout)
        // and are typed `focus` and `blur`.
        const focus = FOCUS_EVENTS[p.node.name.name];
        if (focus !== undefined) {
          p.node.name = t.jsxIdentifier(focus[0]);
          p.node.value.expression = t.callExpression(use('_$handler', 'what-react/mixed'), [handler, t.stringLiteral(focus[1])]);
        } else if (handsEventOn(t, handler)) {
          p.node.value.expression = t.callExpression(use('_$handler', 'what-react/mixed'), [handler]);
        }
        return;
      }
      if (!t.isJSXIdentifier(p.node.name, { name: 'style' })) return;
      const value = p.node.value;
      if (!t.isJSXExpressionContainer(value) || t.isStringLiteral(value.expression) || t.isTemplateLiteral(value.expression)) return;
      value.expression = t.callExpression(use('_$style', 'what-react/mixed'), [value.expression]);
    },
  });
  scope.crawl();
}

// Tags only SVG has (not `a`, `title`, `style`, `script`, which HTML shares).
const SVG_ONLY = new Set(['svg', 'g', 'path', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'rect', 'text', 'tspan', 'textPath', 'defs', 'use', 'symbol', 'marker', 'mask', 'pattern', 'clipPath', 'linearGradient', 'radialGradient', 'stop', 'filter', 'foreignObject']);

// Whether the opening element `el` (a path) is an SVG element: an SVG-only
// tag, or inside an `<svg>` of the same JSX.
function inSvg(t, el) {
  if (SVG_ONLY.has(el.node.name.name)) return true;
  for (let p = el.parentPath.parentPath; p && (p.isJSXElement() || p.isJSXFragment() || p.isJSXExpressionContainer()); p = p.parentPath) {
    if (p.isJSXElement() && t.isJSXIdentifier(p.node.openingElement.name)) {
      const name = p.node.openingElement.name.name;
      if (name === 'svg') return true;
      if (name === 'foreignObject') return false;
    }
  }
  return false;
}

// React's focus events, as the DOM's events that bubble, with React's type
// (translated.js FOCUS_PROPS gives a spread's the same).
export const FOCUS_EVENTS = {
  onFocus: ['onFocusIn', 'focus'],
  onBlur: ['onFocusOut', 'blur'],
  onFocusCapture: ['onFocusInCapture', 'focus'],
  onBlurCapture: ['onFocusOutCapture', 'blur'],
};

// React's SyntheticEvent members a DOM event lacks.
const SYNTHETIC_ONLY = new Set(['persist', 'isDefaultPrevented', 'isPropagationStopped', 'nativeEvent']);

// Whether an event handler written on a host element may need React's
// event: a handler handed in (a prop, a React package's callback), or a
// function that hands its event on or reads a member only React's has.
function handsEventOn(t, handler) {
  if (!t.isFunction(handler)) return true;
  const param = handler.params[0];
  if (!param) return false;
  if (!t.isIdentifier(param)) return true;
  let found = false;
  t.traverseFast(handler.body, (n) => {
    if (found) return;
    if ((t.isCallExpression(n) || t.isNewExpression(n)) && n.arguments.some((a) => t.isIdentifier(a, { name: param.name }))) found = true;
    else if (t.isMemberExpression(n) && t.isIdentifier(n.object, { name: param.name }) && !n.computed && t.isIdentifier(n.property) && SYNTHETIC_ONLY.has(n.property.name)) found = true;
    else if ((t.isReturnStatement(n) || t.isAssignmentExpression(n)) && t.isIdentifier(t.isReturnStatement(n) ? n.argument : n.right, { name: param.name })) found = true;
  });
  return found || t.isIdentifier(handler.body, { name: param.name });
}

// The path of the function `node` inside `root`, or null.
function findPath(root, node) {
  /** @type {any} */
  let found = null;
  root.traverse({
    Function(p) {
      if (found) return p.stop();
      if (p.node === node) { found = p; p.stop(); }
    },
  });
  return found;
}

function patternNames(t, pattern) {
  return Object.keys(t.getBindingIdentifiers(pattern));
}

// Whether `node` reads one of the component's values, a prop, or a function
// of the component that does.
function readsValues(t, node, values, propsId, scope, seen = new Set()) {
  let found = false;
  const visit = (n) => {
    if (found || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { for (const c of n) visit(c); return; }
    if (typeof n.type !== 'string') return;
    if (t.isIdentifier(n)) {
      if (values.has(n.name) || n.name === propsId) { found = true; return; }
      const binding = scope.hasOwnBinding(n.name) ? scope.getBinding(n.name) : null;
      if (binding && isFunctionBinding(t, binding) && !seen.has(binding)) {
        seen.add(binding);
        const fnNode = t.isVariableDeclarator(binding.path.node) ? binding.path.node.init : binding.path.node;
        if (readsValues(t, fnNode.body, values, propsId, scope, seen)) { found = true; return; }
      }
    }
    for (const key of t.VISITOR_KEYS[n.type] || []) {
      if ((t.isMemberExpression(n) || t.isOptionalMemberExpression(n)) && key === 'property' && !n.computed) continue;
      if ((t.isObjectProperty(n) || t.isObjectMethod(n)) && key === 'key' && !n.computed) continue;
      visit(n[key]);
    }
  };
  visit(node);
  return found;
}
