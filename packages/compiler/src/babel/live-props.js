// Live prop forwarding, prop-field reads, and prop read-once diagnostics.

import { containsJsxInBody } from '../tables/syntax.js';
import { t } from './types.js';
import { helper } from './generated-names.js';
import { propKey, isComponentElement } from './markup.js';
import { collectNames, propertyName, placesValue, placingRead, firstKey, isComponentFunction, componentName } from './what-imports.js';
import { warnReadOnce, diagnosticRecord, propReader, returnTests, propReadIn, seedsOnce, shownValue, diagnosticOf, UNREPORTED_PROPS, liveReader, returnedCalls, callsHelper, readsLiveValue, isPropsObject } from './live-analysis.js';
import { isRowFunction, JSX, componentWithoutJsx, H, PROP, placedProps, namedAsComponent } from './component-analysis.js';

// --- Props a component reads where it uses them ---
// Compiled JSX hands a component JSX as a getter that builds it when read:
// its children (dom.js _installLazyChildren), and the JSX it passes in any
// other prop (`header={<Nav />}`, _$slots). It hands a prop whose value reads
// a signal (`on={count() > 0}`) as a getter too, a live prop (what-core
// dom.js _isLiveProp), which reads the expression again wherever it is read.
// Destructuring a prop, in the parameter list or from props in the body,
// reads its getter there, once, before the component's output exists: a
// live prop would freeze at its first value, and JSX would be built before a
// boundary or a provider it is forwarded into is entered (the boundary never
// catches, the provider publishes too late) and, while hydrating, off the
// walk, taking the place of the server's nodes for it.
//
// So a destructured prop is read where it is used instead:
// - when every read of it places it, each read becomes a placing read of
//   `props.<key>` where it stands, which builds JSX where it renders, as
//   `props.children` written there does (and places a live prop as a
//   reactive child);
// - otherwise, in a function that renders JSX, each read becomes the read
//   `props.<key>` where it stands, which the JSX bindings around it track
//   (reactivity.js isPropsRead).
// A binding that is reassigned, one with a default that is not a plain
// literal (`items = []` would be a new array at every read), a nested
// pattern, one used as a JSX tag (`<Icon />`) and a computed key keep their
// destructuring, read once.
//
// The DOM back end also marks a read of `props.<key>` written by hand where
// it is placed. A placing read is `_$place(props, "key")` (render.js), which
// the reactivity analysis treats as the property read it is; the server back
// end renders vnodes, which build where they are placed, and reads
// `props.<key>`.
function deferPlacedProps(fnPath, state) {
  const params = fnPath.node.params;
  if (params.length === 0 && fnPath.isClassMethod({ kind: 'method' }) && !fnPath.node.computed && t.isIdentifier(fnPath.node.key, { name: 'render' })) {
    readThisPropsWhereUsed(fnPath, state);
    return;
  }
  // A second parameter that is a name is forwardRef's render function's ref
  // (`({ as: Tag, ...rest }, ref) => …`): the first is still the props.
  if (params.length === 0 || params.length > 2 || (params.length === 2 && !t.isIdentifier(params[1])) || isRowFunction(fnPath, state)) return;
  const param = params[0];
  const rendersJsx = containsJsxInBody(fnPath.node, t.VISITOR_KEYS);
  const builds = rendersJsx ? JSX : componentWithoutJsx(fnPath, state);
  if (builds !== H && builds !== PROP) warnDelegatedRender(fnPath, state);
  if (builds === null) return;
  if (builds !== PROP) warnBranchedReturn(fnPath, state);
  // A component that renders JSX or calls h() reads a destructured prop as
  // `props.<key>` where it is used, so a binding or an h() thunk over it
  // (`h('i', {}, () => value)`) follows the parent's state.
  const readsLive = builds !== PROP;
  if (t.isObjectPattern(param)) {
    const found = placedProps(fnPath, param, fnPath.scope, state, readsLive);
    if (found === null || !movesIntoBody(fnPath, found.others)) return;
    const propsId = fnPath.scope.generateUidIdentifier('props');
    if (param.typeAnnotation) propsId.typeAnnotation = param.typeAnnotation;
    readAtUse(fnPath, found, propsId, state);
    params[0] = propsId;
    if (rendersJsx) fnPath.node._whatPropsParam = propsId.name;
    // The parameter was a pattern: `props.<key>()` is a destructured
    // accessor prop's call (auto-selector.js sourceOf).
    fnPath.node._whatPropsPattern = true;
    const declarators = otherProps(fnPath, found, propsId, state);
    if (declarators.length > 0) {
      if (!t.isBlockStatement(fnPath.node.body)) {
        fnPath.node.body = t.blockStatement([t.returnStatement(fnPath.node.body)]);
      }
      fnPath.node.body.body.unshift(t.variableDeclaration('const', declarators));
      // collectSignalNamesFromScope classifies a component's props by reading
      // the parameter list, so the moved pattern has to stay visible to it or
      // every sibling prop silently stops being treated as reactive.
      fnPath.node._whatMovedProps = t.objectPattern(found.others);
    }
  } else if (t.isIdentifier(param)) {
    let binding = fnPath.scope.getBinding(param.name);
    if (!binding || binding.constantViolations.length > 0) return;
    // Its reads `props.<key>` in JSX are bindings (reactivity.js isPropsRead).
    if (rendersJsx) fnPath.node._whatPropsParam = param.name;
    if (rendersJsx && inlinePropAliases(fnPath, binding)) {
      fnPath.scope.crawl();
      binding = fnPath.scope.getBinding(param.name);
      if (!binding) return;
    }
    if (!readPropsWhereUsed(fnPath, binding, param, state, readsLive)) return;
  } else {
    return;
  }
  fnPath.scope.crawl();
  readRestsWhereUsed(fnPath, state, readsLive);
}

// The reads of the props object `binding` (named `id`) where they are used:
// a pattern destructured from it in the body (`const { children } = props`)
// and a read `props.<key>` where it is placed. Whether any was rewritten.
function readPropsWhereUsed(fnPath, binding, id, state, rendersJsx) {
  const rewrites = [];
  const reads = [];
  const merges = [];
  for (const ref of binding.referencePaths) {
    const decl = ref.parentPath;
    if (!state.ssr && rendersJsx && decl.isSpreadElement() && decl.parentPath.isObjectExpression()) {
      if (!merges.includes(decl.parentPath) && mergesLive(decl.parentPath, fnPath)) merges.push(decl.parentPath);
    } else if (decl.isVariableDeclarator() && ref.key === 'init' && t.isObjectPattern(decl.node.id)) {
      // `const { children } = props` in the body, or in a function of it
      // that renders JSX (`const row = () => { const { a, ...rest } = props; … }`).
      const inner = ref.getFunctionParent();
      if (inner !== fnPath && !containsJsxInBody(inner.node, t.VISITOR_KEYS)) continue;
      if (decl.parent.kind === 'var') {
        if (rendersJsx) warnReadOnce(fnPath, state, decl.node.id, `{ ${[...collectNames(decl.node.id)].join(', ')} }`, 'it is declared with `var`', 'declare it with `const`');
        continue;
      }
      const found = placedProps(fnPath, decl.node.id, decl.scope, state, rendersJsx);
      if (found !== null) rewrites.push([decl, found]);
    } else if (!state.ssr && decl.isMemberExpression() && ref.key === 'object' && !t.isNumericLiteral(decl.node.property)
        && propertyName(decl.node.property, decl.node.computed) !== null && placesValue(decl, fnPath, state)) {
      reads.push(decl);
    }
  }
  if (rewrites.length === 0 && reads.length === 0 && merges.length === 0) return false;
  for (const obj of merges) {
    // `{ ...rest, className: 'fixed' }`: the sources merged in order, getters
    // kept (render.js _$merge), where object spread would read each getter
    // once. A name it is declared as is read as the props are (readRestsWhereUsed).
    const parts = [];
    for (const prop of obj.node.properties) {
      if (t.isSpreadElement(prop)) parts.push(prop.argument);
      else if (parts.length > 0 && t.isObjectExpression(parts[parts.length - 1]) && !parts[parts.length - 1]._whatSource) parts[parts.length - 1].properties.push(prop);
      else parts.push(t.objectExpression([prop]));
    }
    for (const part of parts) if (!t.isObjectExpression(part) || part.properties.some((p) => t.isSpreadElement(p))) part._whatSource = true;
    const declarator = obj.parentPath;
    obj.replaceWith(t.callExpression(helper(state, '_$merge'), parts));
    if (declarator.isVariableDeclarator() && t.isIdentifier(declarator.node.id)) {
      declarator.node._whatPropsRest = true;
      state.propsRestMarks = (state.propsRestMarks ?? 0) + 1;
      (fnPath.node._whatPropsRests ||= []).push(declarator.node.id.name);
    }
  }
  for (const [decl, found] of rewrites) {
    readAtUse(fnPath, found, id, state);
    const declarators = otherProps(fnPath, found, id, state);
    if (declarators.length > 0) decl.replaceWithMultiple(declarators);
    else decl.remove();
  }
  for (const read of reads) read.replaceWith(placingRead(id, propertyName(read.node.property, read.node.computed), state));
  return true;
}

// Whether the object literal at `obj`, which spreads a props object, can be
// that object merged with the rest of the literal and still be what the code
// reads: plain properties and spreads only, either spread straight onto JSX
// (`<a {...{ ...rest, id }} />`) or the value of a `const` in the component
// that is only spread (onto JSX or into another literal) and read by key. An
// object the code hands elsewhere, writes or calls a method of keeps object
// spread's plain copy.
function mergesLive(obj, fnPath) {
  if (!obj.node.properties.every((p) => t.isSpreadElement(p)
      || (t.isObjectProperty(p) && !(propertyName(p.key, p.computed) === '__proto__' && !p.computed)))) return false;
  const parent = obj.parentPath;
  if (parent.isJSXSpreadAttribute()) return true;
  if (!parent.isVariableDeclarator() || obj.key !== 'init' || !t.isIdentifier(parent.node.id)) return false;
  if (parent.parent.kind !== 'const' || parent.getFunctionParent() !== fnPath) return false;
  const binding = parent.scope.getBinding(parent.node.id.name);
  if (!binding || binding.constantViolations.length > 0 || binding.referencePaths.length === 0) return false;
  return binding.referencePaths.every((ref) => {
    const at = ref.parentPath;
    if (at.isJSXSpreadAttribute()) return true;
    if (at.isSpreadElement()) return at.parentPath.isObjectExpression();
    if (!(at.isMemberExpression() && ref.key === 'object' && propertyName(at.node.property, at.node.computed) !== null)) return false;
    const use = at.parentPath;
    return !(use.isAssignmentExpression() && at.key === 'left') && !use.isUpdateExpression()
      && !(use.isUnaryExpression({ operator: 'delete' })) && !(use.isCallExpression() && at.key === 'callee');
  });
}

// A rest element of the props (otherProps marks its declarator,
// `_whatPropsRest`) holds the props' getters, so it is read the way the props
// are: destructured again (`const { href, ...more } = rest`), read by key
// (`rest.href`, a binding in JSX: reactivity.js isPropsRead) and placed
// (`{rest.children}`). Its own rest elements are, in turn.
function readRestsWhereUsed(fnPath, state, rendersJsx) {
  // No declarator of the file is marked yet (state.propsRestMarks counts the
  // marks), so this function has none to read.
  if (!state.propsRestMarks) return;
  const done = new Set();
  for (let pass = 0; pass < 8; pass++) {
    const pending = [];
    fnPath.traverse({
      Function(inner) { inner.skip(); },
      VariableDeclarator(decl) {
        if (decl.node._whatPropsRest === true && !done.has(decl.node)) pending.push(decl);
      },
    });
    if (pending.length === 0) return;
    let changed = false;
    for (const decl of pending) {
      done.add(decl.node);
      const binding = decl.scope.getBinding(decl.node.id.name);
      if (!binding || binding.constantViolations.length > 0) continue;
      if (readPropsWhereUsed(fnPath, binding, t.identifier(decl.node.id.name), state, rendersJsx)) changed = true;
    }
    if (!changed) return;
    fnPath.scope.crawl();
  }
}

// A class component's render() that destructures its props
// (`const { value } = this.props`) reads each name as `this.props.<key>`
// where it is used: what-core runs a class component once, with the live
// props object as `this.props`, so a destructured name kept its first value
// where `{this.props.value}` follows the parent. Only plain names with a
// static key, read where `this` is the method's (the method itself or arrow
// functions in it); anything else keeps its destructuring.
function readThisPropsWhereUsed(fnPath, state) {
  if (state.frameworkFile || !containsJsxInBody(fnPath.node, t.VISITOR_KEYS)) return;
  for (const stmt of fnPath.get('body.body')) {
    if (!stmt.isVariableDeclaration({ kind: 'const' })) continue;
    for (const decl of stmt.get('declarations')) {
      const { id, init } = decl.node;
      if (!t.isObjectPattern(id) || !t.isMemberExpression(init) || init.computed || !t.isThisExpression(init.object) || !t.isIdentifier(init.property, { name: 'props' })) continue;
      // A rest element would take in the names moved out of the pattern.
      if (id.properties.some((p) => t.isRestElement(p))) continue;
      const keep = [];
      for (const prop of id.properties) {
        const key = t.isObjectProperty(prop) ? propertyName(prop.key, prop.computed) : null;
        const binding = key !== null && t.isIdentifier(prop.value) ? decl.scope.getBinding(prop.value.name) : null;
        const movable = binding && binding.constantViolations.length === 0 && binding.referencePaths.every((ref) => {
          if (ref.isJSXIdentifier()) return false;
          for (let fn = ref.getFunctionParent(); fn !== fnPath; fn = fn.getFunctionParent()) if (!fn || !fn.isArrowFunctionExpression()) return false;
          return true;
        });
        if (!movable) { keep.push(prop); continue; }
        for (const ref of binding.referencePaths) {
          if (ref.parentPath.isObjectProperty({ shorthand: true }) && ref.key === 'value') ref.parent.shorthand = false;
          const read = t.memberExpression(t.memberExpression(t.thisExpression(), t.identifier('props')), propKey(key), !t.isIdentifier(propKey(key)));
          // A name called as it is (`format()`, a tag, `new`) is called with
          // no receiver: `(0, this.props.format)()`, never with the props as `this`.
          const called = (ref.key === 'callee' && (ref.parentPath.isCallExpression() || ref.parentPath.isOptionalCallExpression() || ref.parentPath.isNewExpression()))
            || (ref.key === 'tag' && ref.parentPath.isTaggedTemplateExpression());
          ref.replaceWith(called ? t.sequenceExpression([t.numericLiteral(0), read]) : read);
        }
      }
      if (keep.length === id.properties.length) continue;
      if (keep.length === 0) decl.remove();
      else id.properties = keep;
    }
  }
}

// --- Aliases of a prop ---
//
// `const ev = props.ev;` and then `{ev.label}` read the prop's getter once,
// where the alias is declared, so the JSX showed the first value forever (in
// a keyed row, the row's first item). React evaluates it on every render. An
// alias that is a `const` holding a member chain off props (`props.ev`,
// `props.ev.item`, `props.ev?.item`, literal keys only), declared in the
// component's own body and never reassigned, is read as that chain where
// each read stands: the way a destructured prop is (readAtUse), so a read in
// JSX is a live binding. An alias of an alias resolves the same way. Any
// other initializer (a call, arithmetic, `let`) is read once, as before.

/** Rewrite the prop aliases of the component `fnPath` whose props are `binding`; whether any was. */
function inlinePropAliases(fnPath, binding) {
  let changed = false;
  for (let pass = 0; pass < 8; pass++) {
    const aliases = [];
    for (const ref of binding.referencePaths) {
      const alias = propAlias(ref, fnPath);
      if (alias !== null && !aliases.some((a) => a.binding === alias.binding)) aliases.push(alias);
    }
    if (aliases.length === 0) break;
    for (const { decl, binding: alias, init } of aliases) {
      for (const read of alias.referencePaths) {
        if (read.parentPath.isObjectProperty({ shorthand: true }) && read.key === 'value') read.parent.shorthand = false;
        read.replaceWith(t.cloneNode(init, true));
      }
      decl.remove();
    }
    changed = true;
    fnPath.scope.crawl();
    const next = fnPath.scope.getBinding(/** @type {any} */ (binding.identifier).name);
    if (!next) break;
    binding = next;
  }
  return changed;
}

// The alias `const name = <ref>.a.b` that the props reference `ref` starts,
// as { decl, binding, init }, or null.
function propAlias(ref, fnPath) {
  let top = ref;
  for (;;) {
    const parent = top.parentPath;
    if (!(parent.isMemberExpression() || parent.isOptionalMemberExpression()) || top.key !== 'object') break;
    if (parent.node.computed && propertyName(parent.node.property, true) === null) return null;
    top = parent;
  }
  if (top === ref) return null;
  const decl = top.parentPath;
  if (!decl.isVariableDeclarator() || top.key !== 'init' || !t.isIdentifier(decl.node.id)) return null;
  if (decl.parent.kind !== 'const' || decl.getFunctionParent() !== fnPath) return null;
  const alias = decl.scope.getBinding(decl.node.id.name);
  if (!alias || alias.constantViolations.length > 0 || alias.referencePaths.length === 0) return null;
  // A tag (`<ev.Icon />`) names a component, not a value to read live.
  if (alias.referencePaths.some((read) => read.isJSXIdentifier())) return null;
  // JSX handed in a prop is built when it is read (render.js _$slots): an
  // alias of it, read in the run, is that build, which a thunk running later
  // indexes (`{() => panels[at()]}`, core test lazy-props). So `children`,
  // which is always JSX, and an alias read with a computed key keep the
  // value they read in the run.
  const first = t.isMemberExpression(top.node) || t.isOptionalMemberExpression(top.node) ? firstKey(top.node) : null;
  if (first === 'children') return null;
  if (alias.referencePaths.some((read) => (read.parentPath.isMemberExpression() || read.parentPath.isOptionalMemberExpression())
      && read.key === 'object' && read.parent.computed && propertyName(read.parent.property, true) === null)) return null;
  return { decl, binding: alias, init: top.node };
}

// --- Fields of props read in a component's run ---
//
// A keyed `.map()` row hands a component its item through a getter
// (`get item() { return _$item(cell) }`). A read of the item by the code that
// builds the row records what it read (what-core reactive.js _rowItem), and a
// getter cannot tell which field the component goes on to read: `props.item.id`
// in the body recorded the whole item, so any replacement under the key built
// the row again, with the component's state. So a member read of a prop,
// `props.<name>.<key>` with both keys static (`item.id` for a destructured
// `item`), reads as `_$propField(props, "name", "key")` (render.js), which
// records the field `key` when the getter returns the row's item as it is:
// - where the component's run reads it: its body, and functions of it, which
//   read the item once when they run during the build and plainly after;
// - in a prop it hands a component (`<Title text={props.item.title} />`),
//   whose getter the child's body reads.
// A read in the JSX that builds elements is a binding, which follows the
// item, and stays as it is. A call (`props.item.format()`), a write, an
// optional chain and the server back end keep the read as written. The reads
// are marked here, before JSX is lowered, and rewritten once it is
// (readPropFields), so the reactivity analysis sees the member reads they are.

/** Mark the member reads of props that readPropFields rewrites, in the component `fnPath`. */
function markPropFieldReads(fnPath, state) {
  const name = fnPath.node._whatPropsParam;
  if (state.ssr || name === undefined) return;
  const binding = fnPath.scope.getBinding(name);
  if (!binding || binding.kind !== 'param' || binding.constantViolations.length > 0) return;
  for (const ref of binding.referencePaths) {
    const inner = ref.parentPath;
    if (!inner.isMemberExpression() || ref.key !== 'object') continue;
    const outer = inner.parentPath;
    if (!outer.isMemberExpression() || inner.key !== 'object') continue;
    const prop = propertyName(inner.node.property, inner.node.computed);
    if (prop === null || prop === 'children' || propertyName(outer.node.property, outer.node.computed) === null) continue;
    if (!isReadOnly(outer) || !inComponentRun(outer, fnPath)) continue;
    outer.node._whatPropField = true;
    state.marksPropFields = true;
  }
}

// Whether the member expression `path` is only read: not called as a method,
// a tag, written, deleted or a pattern's target.
function isReadOnly(path) {
  const parent = path.parent;
  const key = path.key;
  if ((t.isCallExpression(parent) || t.isOptionalCallExpression(parent) || t.isNewExpression(parent)) && key === 'callee') return false;
  if (t.isTaggedTemplateExpression(parent) && key === 'tag') return false;
  if ((t.isAssignmentExpression(parent) || t.isForInStatement(parent) || t.isForOfStatement(parent)) && key === 'left') return false;
  if (t.isUpdateExpression(parent) || t.isUnaryExpression(parent, { operator: 'delete' })) return false;
  return !(t.isArrayPattern(parent) || t.isRestElement(parent) || (t.isAssignmentPattern(parent) && key === 'left') || (t.isObjectProperty(parent) && t.isObjectPattern(path.parentPath.parent)));
}

// Whether `path`, in the component `fnPath`, is read by the component's run
// rather than by a binding of its JSX: outside JSX, or in the value of a prop
// handed to a component, outside any function there.
function inComponentRun(path, fnPath) {
  let inFunction = false;
  for (let p = path.parentPath; p !== null && p !== fnPath; p = p.parentPath) {
    if (p.isFunction()) inFunction = true;
    else if (p.isJSXExpressionContainer()) {
      const attr = p.parentPath;
      if (inFunction || !attr.isJSXAttribute() || !t.isJSXIdentifier(attr.node.name) || attr.node.name.name === 'key' || attr.node.name.name === 'ref') return false;
      return isComponentElement(attr.parentPath.parent);
    } else if (p.isJSXElement() || p.isJSXFragment() || p.isJSXSpreadAttribute() || p.isJSXSpreadChild()) return false;
  }
  return true;
}

/**
 * Rewrite each marked member read of props (markPropFieldReads) as
 * `_$propField(props, "name", "key")`, with the ERR_PROP_READ_ONCE record of
 * a value derived from it that the page checks (warnDerivedPropOnce) as a
 * fourth argument. A value whose reads are not all rewritten is reported
 * now, at build time.
 */
function readPropFields(path, state) {
  for (const check of state._readOnceChecks ?? []) {
    if (check.nodes.every((node) => node._whatPropField === true)) continue;
    for (const node of check.nodes) node._whatReadOnce = undefined;
    check.warn();
  }
  if (!state.marksPropFields) return;
  /** @type {any[]} */
  const records = [];
  path.traverse({
    MemberExpression(member) {
      const node = member.node;
      if (node._whatPropField !== true) return;
      const inner = /** @type {any} */ (node.object);
      const args = [
        t.identifier(inner.object.name),
        t.stringLiteral(/** @type {string} */ (propertyName(inner.property, inner.computed))),
        t.stringLiteral(/** @type {string} */ (propertyName(node.property, node.computed))),
      ];
      const check = node._whatReadOnce;
      if (check) {
        if (check.id === null) {
          check.id = path.scope.generateUidIdentifier('readOnce');
          records.push(t.variableDeclarator(check.id, diagnosticRecord(check.record)));
        }
        args.push(t.identifier(check.id.name));
      }
      member.replaceWith(t.callExpression(helper(state, '_$propField'), args));
    },
  });
  if (records.length > 0) path.unshiftContainer('body', t.variableDeclaration('const', records));
}

// A component that decides what it returns from a prop (`return on ? <a /> :
// <b />`, `if (!open) return null;`, `value ? h('i') : null`) decides once,
// when it runs: the parent's later state does not change which branch it
// shows, where React renders the other one.
function warnBranchedReturn(fnPath, state) {
  if (process.env.NODE_ENV === 'production' || state.ssr || !isComponentFunction(fnPath)) return;
  const read = propReader(fnPath);
  if (read === null) return;
  for (const test of returnTests(fnPath.node.body)) {
    const name = propReadIn(test, read);
    if (name === null) continue;
    warnReadOnce(fnPath, state, test, name, 'it decides what the component returns, and the component runs once',
      'branch where it renders, `<>{() => (cond ? <A /> : <B />)}</>` or `<Show when={…}>`, with h() `() => (cond ? h(…) : null)`');
    return;
  }
}

function warnDerivedPropOnce(fnPath, state) {
  if (process.env.NODE_ENV === 'production' || state.ssr || state.frameworkFile || !isComponentFunction(fnPath) || isRowFunction(fnPath, state)) return;
  const params = fnPath.node.params;
  if (params.length === 0 || params.length > 2) return;
  const body = fnPath.node.body;
  if (!t.isBlockStatement(body) || !(containsJsxInBody(fnPath.node, t.VISITOR_KEYS) || componentWithoutJsx(fnPath, state) !== null)) return;
  const props = derivedPropReader(fnPath);
  if (props === null) return;
  const code = state.file?.code;
  for (const stmt of fnPath.get('body.body')) {
    if (!stmt.isVariableDeclaration()) continue;
    for (const decl of stmt.get('declarations')) {
      const { id, init } = decl.node;
      if (!init || seedsOnce(fnPath, init) || props.live(decl) || props.callsProp(decl.get('init'))) continue;
      const read = firstPropRead(decl.get('init'), props.read);
      if (read === null) continue;
      const shown = [...collectNames(id)].find((name) => {
        const binding = decl.scope.getBinding(name);
        return binding !== undefined && !binding.referencePaths.some((ref) => ref.isJSXIdentifier() || isCalled(ref))
          && binding.referencePaths.some((ref) => shownValue(ref, fnPath));
      });
      if (shown === undefined) continue;
      const source = typeof code === 'string' && init.start != null && init.end - init.start <= 60 ? code.slice(init.start, init.end) : null;
      const text = source !== null && !/[`\n]/.test(source) ? source : null;
      const fix = t.isIdentifier(id)
        ? `write the expression in the JSX where it is shown${text === null ? '' : ` (\`{${text}}\`)`}, or make \`${shown}\` a function (\`const ${shown} = () => ${text ?? '…'}\`) and call it there (\`{${shown}()}\`); \`untrack(() => ${read})\` keeps the first value on purpose`
        : `read it where it is shown${text === null ? '' : ` (\`{${text}.${shown}}\`)`} instead of destructuring it in the body, or make it a function (\`const ${shown} = () => …\`) and call it there (\`{${shown}()}\`)`;
      const why = `\`${shown}\` is computed from it in the component body and shown in JSX`;
      const warn = () => warnReadOnce(fnPath, state, decl.node, read, why, fix);
      const fields = fieldReads(decl.get('init'), props.read);
      const record = fields === null ? null : diagnosticOf(state, 'ERR_PROP_READ_ONCE', { name: read, component: componentName(fnPath), reason: why }, decl.node);
      if (fields === null || record === null) {
        warn();
        continue;
      }
      const check = { warn, record, nodes: fields, id: null };
      for (const node of fields) node._whatReadOnce = check;
      (state._readOnceChecks ??= []).push(check);
    }
  }
}

// The member reads of props in `path` (outside functions and JSX written in
// it) when every prop it reads is read for one field (`item.title`,
// `props.item.title`), which readPropFields rewrites as `_$propField` reads,
// else null. A keyed row component handed its item records such a field,
// and its row is built again when the field changes: whether the component
// is a row is known only where it renders, so the page decides.
function fieldReads(path, read) {
  /** @type {any[]} */
  const fields = [];
  let other = false;
  const visit = (inner) => {
    if (read(inner) === null) return false;
    const parent = inner.parentPath;
    if ((parent.isMemberExpression() && inner.key === 'object' && propertyName(parent.node.property, parent.node.computed) !== null && isReadOnly(parent))) fields.push(parent.node);
    else other = true;
    return true;
  };
  if (!visit(path)) {
    path.traverse({
      enter(inner) {
        if (inner.isFunction() || inner.isJSXElement() || inner.isJSXFragment() || visit(inner)) inner.skip();
        if (other) inner.stop();
      },
    });
  }
  return other || fields.length === 0 ? null : fields;
}

// The props of the component `fnPath`, for derived values: `read` names the
// prop a path reads (a destructured name, or `props.<key>` of a props
// parameter), else null; `live` tells a declarator the compiler reads where
// it is used. Null when the component has no props to read.
function derivedPropReader(fnPath) {
  const param = fnPath.node.params[0];
  const bindings = new Set();
  const rests = new Set();
  const add = (pattern) => {
    for (const p of pattern.properties) {
      const key = t.isRestElement(p) ? null : propertyName(p.key, p.computed);
      if (key !== null && UNREPORTED_PROPS.has(key)) continue;
      for (const name of collectNames(t.isRestElement(p) ? p : p.value)) {
        const binding = fnPath.scope.getBinding(name);
        if (!binding) continue;
        bindings.add(binding);
        if (t.isRestElement(p)) rests.add(binding);
      }
    }
  };
  const propsBinding = t.isIdentifier(param) ? fnPath.scope.getBinding(param.name) ?? null : null;
  if (t.isObjectPattern(param)) add(param);
  else if (propsBinding === null || propsBinding.kind !== 'param') return null;
  else {
    const name = propsBinding.identifier.name;
    for (const stmt of fnPath.node.body.body) {
      if (!t.isVariableDeclaration(stmt)) continue;
      for (const decl of stmt.declarations) if (t.isObjectPattern(decl.id) && t.isIdentifier(decl.init, { name })) add(decl.id);
    }
  }
  const isProps = (node, scope) => propsBinding !== null && t.isIdentifier(node) && scope.getBinding(node.name) === propsBinding;
  return {
    read(path) {
      if (path.isIdentifier() && path.isReferencedIdentifier()) {
        const binding = path.scope.getBinding(path.node.name);
        return binding && bindings.has(binding) ? path.node.name : null;
      }
      if ((path.isMemberExpression() || path.isOptionalMemberExpression()) && isProps(path.node.object, path.scope)) {
        const key = propertyName(path.node.property, path.node.computed);
        return key !== null && !UNREPORTED_PROPS.has(key) ? `props.${key}` : null;
      }
      return null;
    },
    callsProp(path) {
      while (path.isTSAsExpression() || path.isTSSatisfiesExpression() || path.isTSNonNullExpression() || path.isParenthesizedExpression()) path = path.get('expression');
      return (path.isCallExpression() || path.isOptionalCallExpression()) && this.read(path.get('callee')) !== null;
    },
    live(decl) {
      const { id, init } = decl.node;
      if (!t.isIdentifier(id)) {
        if (isProps(init, decl.scope)) return true;
        const binding = t.isIdentifier(init) ? decl.scope.getBinding(init.name) : null;
        return binding != null && rests.has(binding);
      }
      if (decl.parent.kind !== 'const') return false;
      let node = init;
      while (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
        if (propertyName(node.property, node.computed) === null) return false;
        node = node.object;
      }
      return node !== init && isProps(node, decl.scope);
    },
  };
}

// A name called anywhere in the component (`draft()`, `register(name)`) holds
// a function or an accessor the body fetched once, whose value follows by
// itself: it is not a value read once.
function isCalled(ref) {
  const parent = ref.parentPath;
  return (parent.isCallExpression() || parent.isOptionalCallExpression() || parent.isTaggedTemplateExpression()) && (ref.key === 'callee' || ref.key === 'tag');
}

// The first prop `read` names in the expression at `path`, outside the
// functions and the JSX written in it.
function firstPropRead(path, read) {
  if (path.isFunction() || path.isJSXElement() || path.isJSXFragment()) return null;
  let found = read(path);
  if (found !== null) return found;
  path.traverse({
    enter(inner) {
      if (inner.isFunction() || inner.isJSXElement() || inner.isJSXFragment()) {
        inner.skip();
        return;
      }
      found = read(inner);
      if (found !== null) inner.stop();
    },
  });
  return found;
}

/** Hand the JSX helper the component `fnPath` returns the live props of an object literal as getters (see above). */
function liveHelperArgs(fnPath, state) {
  if (state.ssr || state.frameworkFile || !isComponentFunction(fnPath) || isRowFunction(fnPath, state)) return;
  const live = liveReader(fnPath);
  for (const call of returnedCalls(fnPath)) {
    if (!callsHelper(fnPath, call)) continue;
    call.arguments = call.arguments.map((arg) => {
      if (!t.isObjectExpression(arg)) return arg;
      let getters = false;
      arg.properties = arg.properties.map((p) => {
        // `__proto__: x` sets the prototype; a getter of that name would not.
        const key = t.isObjectProperty(p) ? propertyName(p.key, p.computed) : null;
        if (key === null || (key === '__proto__' && !p.computed) || !readsLiveValue(p.value, live)) return p;
        getters = true;
        return t.objectMethod('get', p.key, [], t.blockStatement([t.returnStatement(p.value)]), p.computed);
      });
      if (!arg.properties.some((p) => t.isSpreadElement(p) && isPropsObject(fnPath, p.argument))) return getters ? t.callExpression(helper(state, '_$marked'), [arg]) : arg;
      // The sources in order: each spread's, and the literal's own properties
      // between them, marked when they hold a getter.
      const parts = [];
      const own = new Set();
      for (const p of arg.properties) {
        const last = parts[parts.length - 1];
        if (t.isSpreadElement(p)) parts.push(p.argument);
        else if (own.has(last)) last.properties.push(p);
        else {
          const literal = t.objectExpression([p]);
          own.add(literal);
          parts.push(literal);
        }
      }
      return t.callExpression(helper(state, '_$merge'), parts.map((part) => (own.has(part) && part.properties.some((p) => t.isObjectMethod(p, { kind: 'get' }))
        ? t.callExpression(helper(state, '_$marked'), [part]) : part)));
    });
  }
}

// A prop a component hands the JSX helper it returns other than as a
// property of an object literal or the props spread into one (`mk(value)`,
// `mk([value])`, `mk({ ...props.style })`) is read once, when the component
// runs, wherever the helper is declared: what the helper made of it stays.
function warnDelegatedRender(fnPath, state) {
  if (process.env.NODE_ENV === 'production' || state.ssr || state.frameworkFile || !namedAsComponent(fnPath) || !isComponentFunction(fnPath) || isRowFunction(fnPath, state)) return;
  const read = propReader(fnPath);
  if (read === null) return;
  for (const call of returnedCalls(fnPath)) {
    if (!callsHelper(fnPath, call)) continue;
    /** @type {string | null} */
    let name = null;
    for (const arg of call.arguments) {
      if (name !== null) break;
      if (!t.isObjectExpression(arg)) { name = propReadIn(arg, read); continue; }
      for (const p of arg.properties) {
        if (name !== null) break;
        if (t.isSpreadElement(p)) name = isPropsObject(fnPath, p.argument) ? null : propReadIn(p.argument, read);
        else if (t.isObjectProperty(p) && propertyName(p.key, p.computed) === null) name = propReadIn(p, read);
      }
    }
    if (name === null) continue;
    const callee = t.isIdentifier(call.callee) ? call.callee.name : `${call.callee.object.name}.${call.callee.property.name}`;
    const key = name.replace(/^props\./, '');
    warnReadOnce(fnPath, state, call, name, `it is handed to \`${callee}()\` as a value, so what \`${callee}()\` makes of it is made from the value it had when the component ran`,
      `hand it in an object literal (\`${callee}({ ${key === name ? key : `${key}: ${name}`} })\`), whose props the compiler keeps live, or hand the props on (\`${callee}(props)\`)`);
    return;
  }
}

// Moving a parameter pattern into the body changes what its defaults and
// computed keys see: a name the body declares, which they could not see
// before.
function movesIntoBody(fnPath, others) {
  let safe = true;
  for (const prop of fnPath.get('params.0.properties')) {
    if (!others.includes(prop.node)) continue;
    prop.traverse({
      ReferencedIdentifier(ref) {
        const binding = fnPath.scope.getOwnBinding(ref.node.name);
        if (binding && binding.kind !== 'param') safe = false;
      },
    });
  }
  return safe;
}

// Each read of a placed binding becomes a placing read of `props.<key>`
// where it stands, and each read of a live one the read `props.<key>`. With
// a default, one read into a temporary: a read once the component has
// returned builds the value again.
function readAtUse(fnPath, found, propsId, state) {
  const entries = [
    ...found.placed.map((entry) => [entry, () => placingRead(propsId, entry.key, state)]),
    ...found.live.map((entry) => [entry, () => pathRead(propRead(propsId, entry.key), entry.path)]),
  ];
  for (const [entry, read] of entries) {
    const { key, binding } = entry;
    let fallback = entry.fallback;
    if (entry.hoist) {
      // The default, made once when the component runs.
      const made = fnPath.scope.generateUidIdentifier(`${key}Default`);
      fnPath.scope.push({ id: made, init: fallback, kind: 'const' });
      fallback = made;
    }
    for (const ref of binding.referencePaths) {
      // `{ id }` in an object literal names the prop's value.
      if (ref.parentPath.isObjectProperty({ shorthand: true }) && ref.key === 'value') ref.parent.shorthand = false;
    }
    if (fallback === null) {
      for (const ref of binding.referencePaths) ref.replaceWith(read());
      continue;
    }
    if (!state.ssr && found.placed.some((entry) => entry.binding === binding)) {
      // The DOM back end's placing read takes the default (dom.js _place),
      // which a live prop applies at each read.
      for (const ref of binding.referencePaths) ref.replaceWith(placingRead(propsId, key, state, fallback));
      continue;
    }
    const temp = fnPath.scope.generateUidIdentifier(key);
    for (const ref of binding.referencePaths) {
      ref.replaceWith(t.conditionalExpression(
        t.binaryExpression('===', t.assignmentExpression('=', t.cloneNode(temp), read()), t.unaryExpression('void', t.numericLiteral(0))),
        t.cloneNode(fallback),
        t.cloneNode(temp),
      ));
    }
    fnPath.scope.push({ id: temp });
  }
}

// `read.a.b` for a nested pattern's path, `read?.a` where the pattern
// defaults to `{}`.
function pathRead(read, path) {
  if (path === undefined) return read;
  for (const { name, optional } of path) {
    const k = propKey(name);
    read = optional ? t.optionalMemberExpression(read, k, !t.isIdentifier(k), true) : t.memberExpression(read, k, !t.isIdentifier(k));
  }
  return read;
}

// `props.<key>`, a live read (not a placing one).
function propRead(propsId, key) {
  const k = propKey(key);
  return t.memberExpression(t.cloneNode(propsId), k, !t.isIdentifier(k));
}

// Declarators for the pattern's other properties, read from `source`. The
// rest object names the keys it leaves out instead: destructuring a placed
// prop into nothing would read it.
function otherProps(fnPath, found, source, state) {
  const named = found.rest === null ? found.others : found.others.slice(0, -1);
  const declarators = [];
  if (named.length > 0) declarators.push(t.variableDeclarator(t.objectPattern(named), t.cloneNode(source)));
  if (found.rest !== null) {
    const excluded = [...new Set([...found.placed.map((p) => p.key), ...found.live.map((p) => p.key), ...named.map((p) => propertyName(p.key, p.computed))])].map((name) => t.stringLiteral(name));
    // The DOM back end's rest keeps live props live (render.js _$omit); the
    // server renders once and reads them.
    const omit = state.ssr ? fnPath.hub.addHelper('objectWithoutProperties') : helper(state, '_$omit');
    const without = t.callExpression(omit, [t.cloneNode(source), t.arrayExpression(excluded)]);
    const rest = t.variableDeclarator(found.rest.argument, without);
    // It holds the props' getters: its reads are props reads (readRestsWhereUsed).
    rest._whatPropsRest = true;
    state.propsRestMarks = (state.propsRestMarks ?? 0) + 1;
    (fnPath.node._whatPropsRests ||= []).push(found.rest.argument.name);
    declarators.push(rest);
  }
  return declarators;
}

export { deferPlacedProps, markPropFieldReads, readPropFields, warnDerivedPropOnce, liveHelperArgs };
