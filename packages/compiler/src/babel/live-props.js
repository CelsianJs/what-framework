// Props read at their use sites, including destructuring, field reads and helper calls.

import { containsJsxInBody } from '../tables/syntax.js';
import { t } from './types.js';
import { helper } from './generated-names.js';
import { isEventAttrName } from './event-attributes.js';
import { isComponentElement, getAttrName, propKey } from './markup.js';
import { isWhatModuleSource, controlFlowTag } from './common.js';
import {
  JSX, H, PROP, componentWithoutJsx, namedAsComponent,
  isRowFunction, placedProps,
} from './component-analysis.js';
import { returnedValues, stateAccessors } from './live-state.js';
import { importedObject, liveReader, unwrapExpr, returnTests } from './live-returns.js';
import { notWritten, importedWhatName } from './live-cleanups.js';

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
export function deferPlacedProps(fnPath, state) {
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

// The first key read off the root of the member chain `node` (`props.a.b` → 'a').
function firstKey(node) {
  while (t.isMemberExpression(node.object) || t.isOptionalMemberExpression(node.object)) node = node.object;
  return propertyName(node.property, node.computed);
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
export function markPropFieldReads(fnPath, state) {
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
export function readPropFields(path, state) {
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

// --- ERR_PROP_READ_ONCE ---
// A destructured prop the compiler cannot read where it is used is read once,
// when the component runs, and keeps that value when the parent's state
// changes, where React would render the new one. That is never silent: a
// development build says so at compile time, with the fix.

/** Report why the destructured prop `prop` is read once, if it is used. */
function readOnce(fnPath, state, prop, counts) {
  const key = propertyName(prop.key, prop.computed);
  const value = t.isAssignmentPattern(prop.value) ? prop.value.left : prop.value;
  const name = t.isIdentifier(value) ? value.name : key ?? '(pattern)';
  if (t.isIdentifier(value)) {
    const binding = fnPath.scope.getBinding(value.name);
    if (!binding || binding.referencePaths.length === 0) return;
    // A component held in a prop and used as a tag (`as: Tag`) is read where
    // the component runs by design: see docs/GOTCHAS.md.
    if (binding.referencePaths.some((ref) => ref.isJSXIdentifier())) return;
    if (binding.constantViolations.length > 0) {
      return warnReadOnce(fnPath, state, prop, name, 'it is assigned again in the component', `leave the prop as it is and write a new name (\`const shown = () => props.${key ?? name} ?? fallback\`)`);
    }
  }
  if (key === null) return warnReadOnce(fnPath, state, prop, name, 'its key is computed', 'read `props[key]` where it is used');
  if (counts.get(key) !== 1) return warnReadOnce(fnPath, state, prop, name, `\`${key}\` is destructured twice`, 'destructure it once');
  if (t.isAssignmentPattern(prop.value)) {
    return warnReadOnce(fnPath, state, prop, name, 'its default reads a name of the component or calls something', `read \`props.${key} ?? <default>\` where it is used, or make the default a constant at module scope`);
  }
  if (t.isObjectPattern(value) || t.isArrayPattern(value)) {
    return warnReadOnce(fnPath, state, prop, name, 'its pattern holds a rest element, an array, a computed key or a default that is not a literal', `read \`props.${key}\` where it is used`);
  }
}

const warnedReadOnce = new Set();

// The names of `fnPath`'s props, for a test that reads one: the names its
// pattern binds, or `props.<key>` of a props parameter. Each as
// [the name to report, a predicate over a node].
function propReader(fnPath) {
  const param = fnPath.node.params[0];
  if (t.isIdentifier(param)) {
    return (node) => (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) && t.isIdentifier(node.object, { name: param.name })
      && !node.computed && t.isIdentifier(node.property) && fnPath.scope.getBinding(param.name)?.kind === 'param' ? `props.${node.property.name}` : null;
  }
  if (!t.isObjectPattern(param)) return null;
  const names = collectNames(param);
  return (node) => t.isIdentifier(node) && names.has(node.name) && fnPath.scope.getBinding(node.name)?.kind === 'param' ? node.name : null;
}

/**
 * The first read `read` names in `node`, outside a function written in it.
 * @template T
 * @param {any} node
 * @param {(n: any) => T | null} read
 * @returns {T | null}
 */
function propReadIn(node, read) {
  /** @type {T | null} */
  let found = null;
  const visit = (n) => {
    if (found !== null || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (typeof n.type !== 'string' || t.isFunction(n)) return;
    found = read(n);
    if (found !== null) return;
    for (const key of t.VISITOR_KEYS[n.type] || []) visit(n[key]);
  };
  visit(node);
  return found;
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

// --- A value derived from a prop in the body ---
// `function Title({ name }) { const label = name.toUpperCase(); return
// <h1>{label}</h1>; }`: the component runs once, so `label` is computed once,
// from the first `name`, and the JSX keeps showing it when the parent's state
// changes, where React computes it again on every render. Reported at build
// time in development as ERR_PROP_READ_ONCE: a name declared in the body
// (`const label = …`, `const { title } = post`) whose initializer reads a
// prop outside a function and outside JSX written in it, and that JSX reads.
// Not reported:
// - an alias the compiler reads where it is used (`const label = props.name`,
//   inlinePropAliases) and a pattern destructured from the props or from
//   their rest element (`const { name } = props`);
// - a value read only outside JSX (an effect, a handler declared in the body);
// - a function (`const label = () => name.toUpperCase()`), a read inside a
//   function (`untrack(() => name)`) and a read inside JSX (`const title =
//   <h1>{name}</h1>`), which are live;
// - what a hook or a What primitive is handed (`useState(initial)`,
//   `signal(props.value)`), which seeds state once, as React's hooks do;
// - what a function prop returns, called in the body (`const header =
//   renderHeader()`): the parent's code built it, usually JSX whose bindings
//   follow its own state;
// - `children`, which is JSX built where it is read, and a route's `params`
//   and `route`: a page is built again for other params, and a layout's read
//   in the body is documented as read once (packages/router/README.md). A
//   route's `query` is reported: a change of query alone keeps the page;
// - a name used as a tag (`const Icon = icons[kind]`, docs/GOTCHAS.md).
// A value derived only from fields of props (`item.title.toUpperCase()`) is
// left to the page in a build with devMetadata (fieldReads): a keyed row
// handed its item builds the row again when such a field changes, so the
// read reports it (what-core _propField) only where the component renders
// outside such a row.
const UNREPORTED_PROPS = new Set(['children', 'params', 'route']);

export function warnDerivedPropOnce(fnPath, state) {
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

// Whether the reference `ref` shows its value in JSX: it stands in JSX (a
// child, an attribute, or a function written there such as a thunk child or
// a render prop) as a value. Not when it is:
// - in an event handler, a ref or a key, which are read once by design (a
//   handler written directly too) or read when they run;
// - spread (`{...field}`): props a helper made once;
// - only read for a field (`card.title`): the field is read where it is shown.
function shownValue(ref, fnPath) {
  const parent = ref.parentPath;
  if (parent.isSpreadElement() || parent.isJSXSpreadAttribute() || parent.isJSXSpreadChild()) return false;
  if ((parent.isMemberExpression() || parent.isOptionalMemberExpression()) && ref.key === 'object' && !parent.node.computed) {
    const use = parent.parentPath;
    if (!((use.isCallExpression() || use.isOptionalCallExpression()) && parent.key === 'callee')) return false;
  }
  for (let p = parent; p !== null && p !== fnPath; p = p.parentPath) {
    if (p.isJSXSpreadAttribute() || p.isJSXSpreadChild()) return true;
    if (!p.isJSXExpressionContainer()) continue;
    const attr = p.parentPath;
    if (!attr.isJSXAttribute()) return true;
    const name = getAttrName(attr.node);
    const element = attr.parentPath.node.name;
    const onDomElement = t.isJSXIdentifier(element) && /^[a-z]/.test(element.name);
    return name !== 'ref' && name !== 'key' && !/^on[A-Z:]/.test(name) && !(onDomElement && /^on[a-z]+$/.test(name));
  }
  return false;
}

// A call that hands its arguments to a hook (`useState(initial)`) or to a
// What primitive (`signal(props.value)`), which reads them once by design.
function seedsOnce(fnPath, init) {
  while (t.isTSAsExpression(init) || t.isTSSatisfiesExpression(init) || t.isTSNonNullExpression(init) || t.isParenthesizedExpression(init)) init = init.expression;
  if (!t.isCallExpression(init)) return false;
  const callee = t.isMemberExpression(init.callee) && !init.callee.computed ? init.callee.property : init.callee;
  if (!t.isIdentifier(callee)) return false;
  return /^use[A-Z0-9]/.test(callee.name) || (callee === init.callee && importedWhatName(fnPath, callee) !== null);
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

// --- A JSX helper handed props ---
// `function Helper({ value }) { return mk({ value }); }`: the component
// renders what `mk` makes of the object it hands it. A component runs once,
// so the object held the values its props had then, and `mk`'s JSX kept the
// first `value`, wherever `mk` is declared. So a property of an object
// literal handed to the call a component returns, whose value reads a prop
// or calls one of the component's state accessors outside a function and
// outside JSX, is a getter, and the object is marked as compiled JSX marks
// props (`_$marked({ get value() { return props.value; } })`): `mk`'s JSX
// reads it where it shows it, as a live prop, and updates there, in place.
// The callee is one that can render JSX: a function the module imports from
// outside What (its own module may render JSX; nothing here can tell), a
// member of an object imported so, a function of the module that renders
// JSX, or a method that renders JSX of an object literal the module or the
// component declares (`const ui = { row({ value }) { return <i>{value}</i>; } }`,
// `ui.row({ value })`). A global (`fetch`, `JSON.stringify`), any other
// method call, What's own API and a function of the module that renders no
// JSX are called as written, and so is every call in the body (`fetch(url, {
// body })` runs once, with the values of then, as the component does). What
// the callee sees differs from a plain literal in one way: writing a property
// that is a getter throws, as writing a prop does.
// The props handed on in such a literal (`mk({ ...props })`, a rest element
// of them, `mk({ ...rest, extra })`) are merged with their getters kept
// (render.js _$merge), as a component's spread props are, where an object
// spread would copy the values of then.
// A prop handed another way (`mk(value)`, `mk([value])`) is read once,
// reported in development as ERR_PROP_READ_ONCE (warnDelegatedRender).

// The calls the component returns (`return mk(…)`, `() => mk(…)`).
function returnedCalls(fnPath) {
  const body = fnPath.node.body;
  return (t.isBlockStatement(body) ? returnedValues(body) : [body]).map(unwrapExpr).filter((expr) => t.isCallExpression(expr));
}

// Whether the call's callee may render JSX: see above.
function callsHelper(fnPath, call) {
  const callee = call.callee;
  const imported = (binding, isSpecifier) => binding?.kind === 'module' && isSpecifier(binding.path.node)
    && t.isImportDeclaration(binding.path.parent) && !isWhatModuleSource(binding.path.parent.source.value);
  if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.object) && t.isIdentifier(callee.property)) {
    const binding = fnPath.scope.getBinding(callee.object.name);
    return importedObject(binding) || rendersMethod(binding, callee.property.name);
  }
  if (!t.isIdentifier(callee)) return false;
  const binding = fnPath.scope.getBinding(callee.name);
  if (!binding) return false;
  if (binding.kind === 'module' && !t.isFunctionDeclaration(binding.path.node) && !t.isVariableDeclarator(binding.path.node)) {
    return imported(binding, (n) => t.isImportSpecifier(n) || t.isImportDefaultSpecifier(n));
  }
  const fn = t.isVariableDeclarator(binding.path.node) ? binding.path.node.init : binding.path.node;
  return t.isFunction(fn) && binding.constantViolations.length === 0 && containsJsxInBody(fn, t.VISITOR_KEYS);
}

// Whether the object literal a `const` holds (`const ui = { row(…) { … } }`),
// written through nowhere (`ui.row = …`), has as its `name` a function that
// renders JSX.
function rendersMethod(binding, name) {
  if (!binding || binding.kind !== 'const' || !binding.path.isVariableDeclarator() || !t.isObjectExpression(binding.path.node.init)) return false;
  if (binding.referencePaths.some((ref) => ref.parentPath.isMemberExpression() && ref.key === 'object' && !notWritten(ref.parentPath))) return false;
  let fn = null;
  for (const p of binding.path.node.init.properties) {
    if (t.isSpreadElement(p)) fn = null;
    else if (propertyName(p.key, p.computed) === name) fn = t.isObjectMethod(p, { kind: 'method' }) ? p : t.isObjectProperty(p) && t.isFunction(p.value) ? p.value : null;
  }
  return fn !== null && containsJsxInBody(fn, t.VISITOR_KEYS);
}

// Whether `node` reads a live value outside the functions and the JSX written
// in it: JSX follows what it reads itself, and a getter would build it again
// at each read.
function readsLiveValue(node, live) {
  let found = false;
  const visit = (n) => {
    if (found || !n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (typeof n.type !== 'string' || t.isFunction(n) || t.isJSXElement(n) || t.isJSXFragment(n)) return;
    if (live(n)) { found = true; return; }
    for (const key of t.VISITOR_KEYS[n.type] || []) visit(n[key]);
  };
  visit(node);
  return found;
}

/** Hand the JSX helper the component `fnPath` returns the live props of an object literal as getters (see above). */
export function liveHelperArgs(fnPath, state) {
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

// Whether `node`, spread into an object, is the component's props: the props
// parameter, or a rest element of them (in the parameter list, or one the
// body destructures from them, before or after deferPlacedProps names it).
function isPropsObject(fnPath, node) {
  if (!t.isIdentifier(node)) return false;
  const binding = fnPath.scope.getBinding(node.name);
  if (!binding || binding.scope !== fnPath.scope || binding.constantViolations.length > 0) return false;
  const param = fnPath.node.params[0];
  const restOf = (pattern) => t.isObjectPattern(pattern) && pattern.properties.some((p) => t.isRestElement(p) && t.isIdentifier(p.argument, { name: node.name }));
  if (binding.kind === 'param') return t.isIdentifier(param, { name: node.name }) || restOf(param);
  if (!binding.path.isVariableDeclarator()) return false;
  if (binding.path.node._whatPropsRest === true) return true;
  const { id, init } = binding.path.node;
  return restOf(id) && t.isIdentifier(init) && isPropsObject(fnPath, init);
}

// Whether the component returns a call of a JSX helper that it hands, in an
// object literal, a prop or its state, or its props: it renders as a
// component does.
function handsHelperProps(fnPath, state) {
  if (state.ssr || !namedAsComponent(fnPath)) return false;
  const read = propReader(fnPath);
  const accessors = stateAccessors(fnPath);
  const live = (n) => (read !== null && read(n) !== null)
    || (t.isCallExpression(n) && n.arguments.length === 0 && t.isIdentifier(n.callee) && accessors.has(n.callee.name));
  return returnedCalls(fnPath).some((call) => callsHelper(fnPath, call) && call.arguments.some((arg) => t.isObjectExpression(arg)
    && arg.properties.some((p) => (t.isObjectProperty(p) && propertyName(p.key, p.computed) !== null && readsLiveValue(p.value, live))
      || (t.isSpreadElement(p) && isPropsObject(fnPath, p.argument)))));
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

function collectNames(pattern, out = new Set()) {
  if (t.isIdentifier(pattern)) out.add(pattern.name);
  else if (t.isAssignmentPattern(pattern)) collectNames(pattern.left, out);
  else if (t.isRestElement(pattern)) collectNames(pattern.argument, out);
  else if (t.isObjectPattern(pattern)) for (const p of pattern.properties) collectNames(t.isRestElement(p) ? p : p.value, out);
  else if (t.isArrayPattern(pattern)) for (const e of pattern.elements) if (e) collectNames(e, out);
  return out;
}

function warnReadOnce(fnPath, state, node, name, why, fix) {
  if (process.env.NODE_ENV === 'production' || state.ssr || !isComponentFunction(fnPath)) return;
  const fileName = state.filename || state.file?.opts?.filename || '<unknown>';
  const loc = node.loc ? `:${node.loc.start.line}:${node.loc.start.column + 1}` : '';
  const at = `${fileName}${loc}`;
  recordBuildDiagnostic(state, 'ERR_PROP_READ_ONCE', { name, component: componentName(fnPath), reason: why }, node);
  if (warnedReadOnce.has(`${at}::${name}`)) return;
  warnedReadOnce.add(`${at}::${name}`);
  console.warn(
    `[what-compiler] ERR_PROP_READ_ONCE: \`${name}\`, ${name.startsWith('props.') ? 'read from' : 'destructured from'} the props of <${componentName(fnPath)}> at ${at}, ` +
    `is read once, when the component runs, because ${why}: it keeps that value when the parent's state changes. ` +
    `Fix: ${fix}. Run what_fix({ error: 'ERR_PROP_READ_ONCE' }) for the worked example.`
  );
}

// A development DOM build also hands what it warns about to the page
// (dom.js finishDomProgram emits `_$buildDiagnostics([...])`), with the
// location in the project's terms ("src/App.jsx:12:5", the source as
// written), on every compile of the module: the console warning above is
// printed once per process.
function recordBuildDiagnostic(state, code, data, node) {
  const record = diagnosticOf(state, code, data, node);
  if (record !== null) (state._buildDiagnostics ??= []).push(record);
}

// What a development DOM build hands the page for `code` at `node`, or null
// when it hands nothing (no devMetadata, a production build, no location).
function diagnosticOf(state, code, data, node) {
  if (state.opts?.devMetadata !== true || state.opts?.production === true || state.ssr || !node.loc) return null;
  const file = String(state.file?.opts?.filename || '').replace(/\\/g, '/').replace(/[?#].*$/, '');
  const root = String(state.opts?.projectRoot || state.file?.opts?.cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const path = root && file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
  const start = node.loc.start;
  const at = typeof state.opts?.sourceLoc === 'function' ? state.opts.sourceLoc(start.line, start.column) ?? start : start;
  return { code, data, loc: `${path}:${at.line}:${at.column + 1}` };
}

/** A diagnostic record (diagnosticOf) as an object literal: `{ code, data, loc }`. */
export function diagnosticRecord({ code, data, loc }) {
  return t.objectExpression([
    t.objectProperty(t.identifier('code'), t.stringLiteral(code)),
    t.objectProperty(t.identifier('data'), t.objectExpression(Object.entries(data).map(([k, v]) => t.objectProperty(t.identifier(k), t.stringLiteral(String(v)))))),
    t.objectProperty(t.identifier('loc'), t.stringLiteral(loc)),
  ]);
}

// A function named as a component is (`function Card`, `const Card = …`).
function isComponentFunction(fnPath) {
  return /^[A-Z]/.test(componentName(fnPath));
}

function componentName(fnPath) {
  if (fnPath.node.id) return fnPath.node.id.name;
  let at = fnPath.parentPath;
  // `const Card = memo((props) => …)`, `forwardRef(...)`.
  while (at && at.isCallExpression()) at = at.parentPath;
  return at && at.isVariableDeclarator() && t.isIdentifier(at.node.id) ? at.node.id.name : 'anonymous';
}

// A destructured prop that can be read where it is used: a static key bound
// to a name that is never reassigned, with no default or a plain literal one.
function readProp(fnPath, prop, scope) {
  const key = propertyName(prop.key, prop.computed);
  if (key === null) return null;
  let local = prop.value;
  let fallback = null;
  let hoist = false;
  if (t.isAssignmentPattern(local)) {
    fallback = local.right;
    local = local.left;
    // Evaluated where each read stands now, so only a value that is the
    // same wherever and however often it is evaluated: a plain literal, or
    // one that reads nothing of the component and calls nothing
    // (`items = []`, `onChange = () => {}`, `size = SIZES.md`), made once
    // when the component runs and kept (readAtUse).
    if (!isPlainLiteral(fallback, fnPath.scope)) {
      if (!isClosedValue(fallback, fnPath)) return null;
      hoist = true;
    }
  }
  if (!t.isIdentifier(local)) return null;
  const binding = scope.getBinding(local.name);
  if (!binding || binding.constantViolations.length > 0) return null;
  return { key, binding, fallback, hoist };
}

// A value that evaluated once when the component starts is the value its
// default would have been: literals, arrays and objects of them, functions
// (evaluated when called), and names and member reads from outside the
// component. No call, no `new`, no `this`.
function isClosedValue(node, fnPath) {
  switch (node.type) {
    case 'StringLiteral': case 'NumericLiteral': case 'BooleanLiteral': case 'NullLiteral': case 'BigIntLiteral':
    case 'ArrowFunctionExpression': case 'FunctionExpression':
      return true;
    case 'TemplateLiteral':
      return node.expressions.every((e) => isClosedValue(e, fnPath));
    case 'ArrayExpression':
      return node.elements.every((e) => e === null || isClosedValue(t.isSpreadElement(e) ? e.argument : e, fnPath));
    case 'ObjectExpression':
      return node.properties.every((p) => (t.isObjectMethod(p) ? !p.computed
        : t.isSpreadElement(p) ? isClosedValue(p.argument, fnPath)
          : (!p.computed || isClosedValue(p.key, fnPath)) && isClosedValue(p.value, fnPath)));
    case 'Identifier': {
      const binding = fnPath.scope.getBinding(node.name);
      return !binding || !(binding.path === fnPath || binding.path.isDescendant(fnPath));
    }
    case 'MemberExpression':
      return isClosedValue(node.object, fnPath) && (!node.computed || isClosedValue(node.property, fnPath));
    case 'UnaryExpression':
      return node.operator !== 'delete' && isClosedValue(node.argument, fnPath);
    case 'BinaryExpression': case 'LogicalExpression':
      return isClosedValue(node.left, fnPath) && isClosedValue(node.right, fnPath);
    case 'ConditionalExpression':
      return isClosedValue(node.test, fnPath) && isClosedValue(node.consequent, fnPath) && isClosedValue(node.alternate, fnPath);
    default:
      return false;
  }
}

// The names of a nested pattern of prop `prop` (`style: { color, size = 1 }`,
// `style: { color } = {}`, nested further), each as a live read of its path
// (`{ key, path, optional, binding, fallback }`), or null when one cannot be:
// a computed key, a rest element, a default that is not a plain literal (an
// empty object for the pattern itself, read as `props.style?.color`), a name
// that is reassigned.
function nestedProps(fnPath, prop, scope) {
  const key = propertyName(prop.key, prop.computed);
  if (key === null) return null;
  const out = [];
  const visit = (value, path, optional) => {
    if (t.isAssignmentPattern(value) && t.isObjectPattern(value.left)) {
      if (!t.isObjectExpression(value.right) || value.right.properties.length > 0) return false;
      return visit(value.left, path, true);
    }
    if (!t.isObjectPattern(value) || value.properties.length === 0) return false;
    for (const inner of value.properties) {
      if (!t.isObjectProperty(inner)) return false;
      const name = propertyName(inner.key, inner.computed);
      if (name === null) return false;
      const at = [...path, { name, optional }];
      if (t.isObjectPattern(inner.value) || (t.isAssignmentPattern(inner.value) && t.isObjectPattern(inner.value.left))) {
        if (!visit(inner.value, at, false)) return false;
        continue;
      }
      const entry = readProp(fnPath, { ...inner, key: t.identifier('x'), computed: false }, scope);
      if (entry === null) return false;
      out.push({ key, path: at, binding: entry.binding, fallback: entry.fallback });
    }
    return true;
  };
  return visit(prop.value, [], false) ? out : null;
}

function propertyName(key, computed) {
  if (t.isIdentifier(key) && !computed) return key.name;
  if (t.isStringLiteral(key)) return key.value;
  return t.isNumericLiteral(key) ? String(key.value) : null;
}

function isPlainLiteral(node, scope) {
  if (t.isNullLiteral(node) || t.isBooleanLiteral(node) || t.isNumericLiteral(node) || t.isStringLiteral(node) || t.isBigIntLiteral(node)) return true;
  if (t.isTemplateLiteral(node)) return node.expressions.length === 0;
  if (t.isIdentifier(node, { name: 'undefined' })) return !scope.hasBinding('undefined');
  return t.isUnaryExpression(node, { operator: 'void' }) && t.isNumericLiteral(node.argument);
}

// Whether the value at `path` is rendered where it stands: a child of an
// element, a fragment or a component, a prop handed on to a component
// (isSlotAttribute), what the component returns, or a branch of a
// conditional, a logical expression or an array that is one of those. A
// function written in such a place is a reactive child, so what it returns
// is placed too. The child of <For> is its row function, not content.
function placesValue(path, fnPath, state, fnValue = false) {
  let child = path;
  let parent = path.parentPath;
  while ((parent.isConditionalExpression() && child.key !== 'test')
      || (parent.isLogicalExpression() && child.key === 'right')
      || parent.isArrayExpression()
      || parent.isTSAsExpression() || parent.isTSSatisfiesExpression() || parent.isTSNonNullExpression()) {
    child = parent;
    parent = parent.parentPath;
  }
  if (parent.isJSXExpressionContainer()) {
    const owner = parent.parentPath;
    // A function handed to a component in a prop is a callback it calls
    // (`read={() => props.project}`), not JSX it places: what the callback
    // returns is the value, read where it is called.
    if (owner.isJSXAttribute()) return !(fnValue && isSlotAttribute(owner.parentPath.parent, owner.node, state)) && placingAttribute(owner.parentPath.parent, owner.node, state);
    if (parent.listKey !== 'children') return false;
    return owner.isJSXFragment() || !isLoweredTag(owner.node, 'For', state);
  }
  /** @type {any} */
  let fn = null;
  if (parent.isReturnStatement()) fn = parent.getFunctionParent();
  else if (parent.isArrowFunctionExpression() && child.key === 'body') fn = parent;
  if (fn === null) return false;
  if (fn === fnPath) return true;
  return (fn.isArrowFunctionExpression() || fn.isFunctionExpression()) && placesValue(fn, fnPath, state, true);
}

// An attribute whose value is rendered where it stands: one a component
// takes as a lazy prop, or the fallback of a <Show> or a <Switch>, which the
// compiler places in the conditional it lowers them to.
function placingAttribute(el, attr, state) {
  if (isLoweredTag(el, 'Show', state) || isLoweredTag(el, 'Switch', state)) return getAttrName(attr) === 'fallback';
  return isSlotAttribute(el, attr, state);
}

// A built-in the DOM back end lowers (dom.js transformElementFineGrained):
// What's own <For>, <Show> or <Switch>, never a third party's of that name.
function isLoweredTag(el, tag, state) {
  return controlFlowTag(el, state) === tag;
}

/**
 * Whether the attribute `attr` of the JSX element `el` hands its value to a
 * component as a lazy prop (dom.js transformComponentFineGrained, _$slots):
 * any attribute of a component after its last spread, but `key`, `ref`,
 * `children`, an event handler, a namespaced name (`bind:`, `client:`) and
 * any attribute of an island or of a built-in the DOM back end lowers.
 */
export function isSlotAttribute(el, attr, state) {
  if (!isComponentElement(el) || controlFlowTag(el, state) !== null) return false;
  const attrs = el.openingElement.attributes;
  const name = getAttrName(attr);
  // A later spread or a later attribute of the same name decides the value.
  for (let i = attrs.indexOf(attr) + 1; i < attrs.length; i++) {
    if (t.isJSXSpreadAttribute(attrs[i]) || getAttrName(attrs[i]) === name) return false;
  }
  if (attrs.some((a) => t.isJSXAttribute(a) && getAttrName(a).startsWith('client:'))) return false;
  return name !== 'key' && name !== 'ref' && name !== 'children' && !name.includes(':') && !isEventAttrName(name);
}

// `props[key]` read where it is placed: `_$place(props, "key")` for the DOM
// back end (the reactivity analysis reads it as `props.key`), `props.key` for
// the server's.
function placingRead(propsId, key, state, fallback = null) {
  if (state.ssr) return t.memberExpression(t.cloneNode(propsId), propKey(key), !t.isIdentifier(propKey(key)));
  const callee = helper(state, '_$place');
  callee._whatPlace = true;
  const args = [t.cloneNode(propsId), t.stringLiteral(key)];
  // `({ label = 'x' })`: the default, applied where the value is undefined.
  if (fallback !== null) args.push(t.unaryExpression('void', t.numericLiteral(0)), t.cloneNode(fallback));
  return t.callExpression(callee, args);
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

export { firstKey, readOnce, warnedReadOnce, propReader, propReadIn, UNREPORTED_PROPS, shownValue, seedsOnce, returnedCalls, callsHelper, handsHelperProps, collectNames, warnReadOnce, recordBuildDiagnostic, isComponentFunction, componentName, readProp, nestedProps, propertyName, placesValue, isLoweredTag, placingRead };
