// Shared JSX classification, control flow and compiler entry points.

import { t } from './types.js';
import { helper } from './generated-names.js';
import { compileError, codedCompileError } from './compile-error.js';
import {
  normalizeJsxText, isComponent, jsxTagName, getAttributeValue, getAttrName,
  isVoidHtmlElement,
} from './markup.js';
import { propertyName, placingRead } from './live-props.js';

export { initFileState, recordName, uniqueName, helper, helperLocals, addImports } from './generated-names.js';
export { compileError, codedCompileError } from './compile-error.js';
export {
  EVENT_OPTION_MODIFIERS, hasEventModifiers, parseEventModifiers, captureEventName, eventType,
  isBindingAttribute, getBindingProperty, isEventAttrName, createEventHandler,
} from './event-attributes.js';
export {
  isComponentElement, normalizeJsxText, unsafeMarkup, checkElementName, checkStaticAttribute,
  checkStaticRawText, isVoidHtmlElement, getAttributeValue, isShadowedAttr, getAttrName,
  propKey, isFieldProp, isStaticChild, isDynamicAttr, annotateNamespaces,
} from './markup.js';
export {
  deferPlacedProps, markPropFieldReads, readPropFields, warnDerivedPropOnce, liveHelperArgs,
  diagnosticRecord, isSlotAttribute,
} from './live-props.js';
export { lowerLiveReturns, memoBranchValues, markHookResults } from './live-returns.js';
export { memoLiveLets, warnStateReadOnce } from './live-state.js';
export { keepCleanupValues, warnLiveCleanup } from './live-cleanups.js';

// A bare specifier that resolves to this framework, entry point included:
// 'what-framework', 'what-framework/render', 'what-core', 'what-core/render'.
// The compiler checks that a binding is ours before changing its call.
export function isWhatModuleSource(source) {
  return source === 'what-framework'
    || source.startsWith('what-framework/')
    || source === 'what-core'
    || source.startsWith('what-core/');
}

// --- Islands and control flow, both back ends ---

// JSX inside an island prop, outside any function in it. Island props are
// serialized to JSON for the browser, and markup is not data.
function jsxInValue(node) {
  if (!node || typeof node !== 'object') return null;
  if (t.isJSXElement(node) || t.isJSXFragment(node)) return node;
  if (t.isFunction(node)) return null;
  for (const key of t.VISITOR_KEYS[node.type] || []) {
    const value = node[key];
    const found = Array.isArray(value) ? value.map(jsxInValue).find(Boolean) : jsxInValue(value);
    if (found) return found;
  }
  return null;
}

export function checkIslandProp(name, value, node, state) {
  const jsx = jsxInValue(value);
  if (!jsx) return;
  throw codedCompileError(jsx, state, { code: 'ERR_JSX_ISLAND_PROP' },
    `JSX is not an island prop: "${name}" of <${jsxTagName(node.openingElement.name)}> is serialized to JSON for the browser, and markup is not data. ` +
    'Pass it as a child of the island, or pass the data and build the markup inside the island.');
}

// `client:media="(min-width: 40em)"` or `client:media={query}`.
export function directiveValue(attr) {
  if (!attr.value) return null;
  if (t.isStringLiteral(attr.value)) return attr.value;
  if (t.isJSXExpressionContainer(attr.value) && !t.isJSXEmptyExpression(attr.value.expression)) return attr.value.expression;
  return null;
}

// The render function a <Show> or <For> child is: the only child that is not
// whitespace, written as a function. Null when the children are content.
export function renderFunctionChild(children) {
  const meaningful = children.filter(c => !(t.isJSXText(c) && !normalizeJsxText(c.value))
    && !(t.isJSXExpressionContainer(c) && t.isJSXEmptyExpression(c.expression)));
  if (meaningful.length !== 1) return null;
  const only = meaningful[0];
  return t.isJSXExpressionContainer(only) && t.isFunction(only.expression) ? only.expression : null;
}

// Dotted tags (<Ctx.Provider>, <Foo.Bar.Baz>) are always components.
// A tag whose binding came from a package other than What. isWhatTag is the
// stronger claim: the binding came from What, so the tag is provably ours.
function isForeignTag(name, state) {
  return !!(state.foreignImports && state.foreignImports.has(name));
}

function isWhatTag(name, state) {
  return !!(state.whatImports && state.whatImports.has(name));
}

// Literal <Match> arms are proof enough that a <Switch> is What's, whoever it
// was imported from: a bare specifier can be a re-export of What's control
// flow just as a relative one can, and nobody writes <Match> arms against a
// third-party <Switch>. Unlike <Show> and <For>, <Switch> has no working
// runtime path, so guessing wrong here renders the fallback forever. An arm
// written under the name What's Match was imported as counts too.
function hasLiteralMatchArms(node, state) {
  return node.children.some((child) => t.isJSXElement(child) && t.isJSXIdentifier(child.openingElement.name)
    && (child.openingElement.name.name === 'Match' || (state != null && whatControlFlow(state).get(child.openingElement.name.name) === 'Match')));
}

// --- What's control flow, by where it was imported from ---
//
// <For>, <Show>, <Switch> and <Match> lower to inserters and conditionals
// (dom.js transformElementFineGrained, ssr.js jsxValue). The tag is what the
// file imported from What, under whatever name: `import { Switch as Branch }`
// lowers `<Branch>` as a <Switch>, so a file can keep the name `Switch` for a
// UI toggle of its own. A tag that was not imported from What keeps the old
// rule: lowered by its name unless a package other than What exports it.

const CONTROL_FLOW = new Set(['For', 'Show', 'Switch', 'Match']);

/** The local names this file imports What's control flow under, to the name What exports. */
function whatControlFlow(state) {
  if (state._whatControlFlow) return state._whatControlFlow;
  /** @type {Map<string, string>} */
  const names = new Map();
  for (const node of state.file?.ast?.program?.body ?? []) {
    if (!t.isImportDeclaration(node) || node.importKind === 'type' || !isWhatModuleSource(node.source.value)) continue;
    for (const spec of node.specifiers) {
      if (!t.isImportSpecifier(spec) || spec.importKind === 'type') continue;
      const imported = spec.imported.name ?? spec.imported.value;
      if (CONTROL_FLOW.has(imported)) names.set(spec.local.name, imported);
    }
  }
  state._whatControlFlow = names;
  return names;
}

/**
 * The control flow built-in the JSX element `el` is, as What exports it
 * ('For', 'Show', 'Switch' or 'Match'), or null for any other element. A
 * third party's <Switch> is What's only when its literal <Match> arms say so.
 */
export function controlFlowTag(el, state) {
  const name = el && el.openingElement ? el.openingElement.name : null;
  if (!t.isJSXIdentifier(name)) return null;
  const local = name.name;
  const imported = whatControlFlow(state).get(local);
  if (imported !== undefined) return imported;
  if (!CONTROL_FLOW.has(local)) return null;
  if (!isForeignTag(local, state)) return local;
  return local === 'Switch' && hasLiteralMatchArms(el, state) ? 'Switch' : null;
}

// --- The JSX handed straight to hydrate() ---
//
// hydrate() can only adopt the server's markup from an UNBUILT tree: a node
// that has already been built has its bindings wired to itself, so hydrateNode
// inserts it and lets the trim delete everything the server sent. The
// documented client entry, `hydrate(<App />, el)`, lowered to
// `_$createComponent(App, ...)`, which runs App and builds its DOM before
// hydrate() is even called — so every compiled app that hydrated threw its
// server render away and re-rendered from scratch, silently in production
// where the warning is stripped.
//
// Only the first argument is the tree; the second is the container. And only a
// binding that provably resolves to OUR hydrate qualifies, because rewriting a
// call to somebody else's `hydrate` would change what their code means.
export function isHydrateRootArgument(path) {
  // transformElementFineGrained is also called with a bare `{ node }` stand-in
  // when it recurses into children, and a child is never the hydrate root.
  const parent = path.parentPath;
  if (!parent || typeof parent.isCallExpression !== 'function' || !parent.isCallExpression()) {
    return false;
  }
  if (parent.node.arguments[0] !== path.node) return false;
  return isWhatHydrateCallee(parent.node.callee, parent.scope);
}

// Resolve the callee through Babel's scope rather than by name, so a local
// `function hydrate()` or `const hydrate = ...` that shadows the import is left
// alone. getBinding returns the NEAREST binding, which is exactly the shadowing
// rule the language itself applies. An unresolved (global) `hydrate` is not
// ours either, so it stays untouched too.
function isWhatHydrateCallee(callee, scope) {
  // `ns.hydrate(...)` after `import * as ns from 'what-framework'`.
  if (t.isMemberExpression(callee) && !callee.computed
      && t.isIdentifier(callee.property, { name: 'hydrate' })
      && t.isIdentifier(callee.object)) {
    return importedFrom(scope.getBinding(callee.object.name), t.isImportNamespaceSpecifier, null);
  }
  if (!t.isIdentifier(callee)) return false;
  // `import { hydrate }` and `import { hydrate as boot }` alike: the binding
  // remembers the name that was IMPORTED, which is the one that matters.
  return importedFrom(scope.getBinding(callee.name), t.isImportSpecifier, 'hydrate');
}

// A binding is ours when it came from an import declaration of a What module
// through the expected specifier kind, optionally carrying a required imported
// name (`hydrate` for a named import, none for a namespace).
export function importedFrom(binding, isSpecifier, importedName) {
  if (!binding || binding.kind !== 'module' || !binding.path) return false;
  const spec = binding.path.node;
  if (!isSpecifier(spec)) return false;
  if (importedName !== null) {
    const imported = spec.imported;
    const name = t.isIdentifier(imported) ? imported.name
      : t.isStringLiteral(imported) ? imported.value
      : null;
    if (name !== importedName) return false;
  }
  const decl = binding.path.parent;
  return t.isImportDeclaration(decl) && isWhatModuleSource(decl.source.value);
}

// JSXMemberExpression -> MemberExpression callee for _$createComponent.
export function componentCallee(name) {
  if (t.isJSXMemberExpression(name)) {
    return t.memberExpression(componentCallee(name.object), t.identifier(name.property.name));
  }
  return t.identifier(name.name);
}

// What a `client:*` island hands _$Island (what-core components.js), on both
// targets: the component, the island's name, the trigger and its media query,
// and the component's props as an object of their own (`props`, left out when
// there are none), so a prop may have any name, `name` and `mode` included.
// The name is the tag as written, which a minifier leaves alone, so the
// server and the browser write the same data-island.
export function islandOptions(tag, mode, mediaQuery, props) {
  const options = [
    t.objectProperty(t.identifier('component'), componentCallee(tag)),
    t.objectProperty(t.identifier('name'), t.stringLiteral(jsxTagName(tag))),
    t.objectProperty(t.identifier('mode'), t.stringLiteral(mode)),
  ];
  if (mediaQuery) options.push(t.objectProperty(t.identifier('mediaQuery'), mediaQuery));
  if (props) options.push(t.objectProperty(t.identifier('props'), props));
  return t.objectExpression(options);
}

// --- A spread through React's host rules ---
// what-react's translate mode writes a spread on a host element of a React
// component it made native as `{..._$hostProps(rest)}` (react-compat
// translated.js): the element is handed the props by React's rules for a
// host element (style numbers in pixels, onFocus that bubbles, SVG names).
// Everything the compiler decides from a spread's object is the argument's:
// whether it is read again, the children it holds, the reads it keeps live.
// So the spread is compiled as `{...rest}`, and the element is handed the
// call (hostSpreadArgument).

/** Each such spread of the program as the spread of its argument, its call kept on the attribute. `names`: the local names of what-react/translated's `_$hostProps`. */
export function unwrapHostSpreads(programPath, names) {
  if (names.size === 0) return;
  let unwrapped = false;
  t.traverseFast(programPath.node, (node) => {
    if (node.type !== 'JSXSpreadAttribute') return;
    const call = node.argument;
    if (!t.isCallExpression(call) || !t.isIdentifier(call.callee) || !names.has(call.callee.name) || call.arguments.length === 0) return;
    node._whatHostProps = call;
    node.argument = call.arguments[0];
    unwrapped = true;
  });
  // The references in the arguments now stand in the spreads: a rewrite of
  // one (a destructured prop read as `props.<key>`) is made there.
  if (unwrapped) programPath.scope.crawl();
}

/** What the spread attribute `attr` hands its element: its argument, through translate mode's call where it was written in one. */
export function hostSpreadArgument(attr) {
  const call = attr._whatHostProps;
  return call === undefined ? attr.argument : t.callExpression(t.cloneNode(call.callee), [attr.argument, ...call.arguments.slice(1)]);
}

// --- A spread's children ---
// `<a {...props} />` with `props.children` renders the children in React:
// the element's props are the spread, children included. An element with no
// children of its own is given the spread's as its content, read where they
// are placed (`{_$place(props, "children")}` for the DOM back end, the read
// `props.children` for the server's), so lazy children are built in the
// element and live ones stay live; the setters never write `children` as an
// attribute (render.js spread). Several spreads: the last that holds children,
// as their merge would. Only a spread of a name or a member chain is read
// again; any other argument is evaluated once by the spread (its children,
// if any, are not rendered). Not for a void element, a <textarea> (its
// children are its default, React's warning) or an element that names
// `children` itself.
const NO_SPREAD_CHILDREN = new Set(['textarea', 'noscript', 'template']);

export function spreadChildren(elPath, state) {
  const node = elPath.node;
  const name = node.openingElement.name;
  if (!t.isJSXIdentifier(name)) return;
  // A tag held in a binding may name an element (`<Tag {...rest} />`), which
  // what-core renders with the props' children (render.js tagComponent). The
  // server renders it as the vnode `h(Tag, props, ...children)`, so it is
  // handed them as its children too; a component given them that way gets
  // the same `props.children`.
  if (isComponent(name.name) ? !state.ssr || !mayHoldTag(elPath.scope.getBinding(name.name))
    : isVoidHtmlElement(name.name) || NO_SPREAD_CHILDREN.has(name.name)) return;
  const attrs = node.openingElement.attributes;
  // An object literal with no spread and no `children` in it holds no
  // children (`{...{ title: 'last' }}`): the other spreads' are placed. One
  // that names them (`{...{ children: 'last' }}`) is read again for them,
  // in its place among the spreads, so the last that holds children wins.
  const plain = (arg) => t.isObjectExpression(arg) && arg.properties.every((p) => t.isObjectProperty(p) && !p.computed);
  const names = (arg) => arg.properties.some((p) => propertyName(p.key, false) === 'children');
  const spreads = attrs.filter((a) => t.isJSXSpreadAttribute(a) && !(plain(a.argument) && !names(a.argument)));
  if (spreads.length === 0 || attrs.some((a) => t.isJSXAttribute(a) && getAttrName(a) === 'children')) return;
  if (node.children.some((c) => !t.isJSXText(c) || /[^ \t\r\n]/.test(c.value))) return;
  if (!spreads.every((s) => isNameChain(s.argument) || plain(s.argument))) return;
  const source = spreads.length === 1 ? spreads[0].argument
    : state.ssr ? t.objectExpression(spreads.map((s) => t.spreadElement(t.cloneNode(s.argument))))
      : t.callExpression(helper(state, '_$merge'), spreads.map((s) => t.cloneNode(s.argument)));
  node.children = [t.jsxExpressionContainer(placingRead(source, 'children', state))];
  if (node.openingElement.selfClosing) {
    node.openingElement.selfClosing = false;
    node.closingElement = t.jsxClosingElement(t.jsxIdentifier(name.name));
  }
}

// A binding that may hold an element's name: not a function, a class or an
// import, which name components.
function mayHoldTag(binding) {
  if (!binding || binding.kind === 'module' || binding.kind === 'hoisted') return false;
  const node = binding.path.node;
  if (t.isClassDeclaration(node) || t.isFunction(node)) return false;
  const init = t.isVariableDeclarator(node) ? node.init : null;
  return !(t.isFunction(init) || t.isClassExpression(init));
}

// `a`, `this`, `a.b.c`, `a['b']`: read again with no side effect.
function isNameChain(node) {
  while (t.isMemberExpression(node) && (!node.computed || t.isStringLiteral(node.property))) node = node.object;
  return t.isIdentifier(node) || t.isThisExpression(node);
}

// Does `path` sit in a slot its parent only evaluates SOMETIMES?
//
// Used to decide whether a JSX root's setup statements may be hoisted out to
// the enclosing statement. Anything in one of these slots must not be: the
// source deliberately said "only build this when the guard opens", and the
// hoist turns that into "always build this".
//
// Only the slots that are genuinely skipped count. A logical expression's
// LEFT operand and a ternary's TEST always run, so JSX there is not guarded
// and keeps the cheaper hoist.
export function isConditionallyEvaluated(path) {
  const parent = path.parent;
  if (!parent) return false;
  if (t.isLogicalExpression(parent)) return path.key === 'right';
  if (t.isConditionalExpression(parent)) {
    return path.key === 'consequent' || path.key === 'alternate';
  }
  // `maybe?.render(<jsx/>)` skips its whole argument list when the chain
  // short-circuits, so an argument is guarded; the callee/object is not.
  if (t.isOptionalCallExpression(parent) || t.isOptionalMemberExpression(parent)) {
    return path.key !== 'callee' && path.key !== 'object';
  }
  return false;
}


// --- <Switch> arms ---
//
// <Switch fallback={alt}><Match when={a}>A</Match><Match when={b}>B</Match></Switch>
// is read statically by both back ends. A <Switch> is provably What's when
// either its binding was imported from What or it has literal <Match> arms;
// anything else with the same tag name is somebody else's component, and this
// returns null so it goes to the component path untouched. Once it is provably
// ours, a shape whose arms cannot be read statically has nowhere to go, since
// the runtime component would render its fallback and nothing else forever:
// that is a compile error rather than a silent blank.
export function readSwitch(path, state) {
  const { node } = path;
  // A <Switch> that got here on its arms alone came from the same foreign
  // specifier its arms did, so its <Match> is ours by the same reasoning.
  const armsProveIt = isForeignTag(node.openingElement.name.name, state);
  const isMatch = (child) => t.isJSXElement(child) && (controlFlowTag(child, state) === 'Match'
    || (armsProveIt && t.isJSXIdentifier(child.openingElement.name, { name: 'Match' })));
  if (!node.children.some(isMatch) && !isWhatTag(node.openingElement.name.name, state)) return null;

  const unsupported = (why) => {
    throw compileError(
      path,
      state,
      `<Switch> ${why}. The compiler needs to read its arms statically. ` +
      'Write them out: <Switch fallback={...}><Match when={a}>…</Match><Match when={b}>…</Match></Switch>'
    );
  };

  let fallback = null;
  for (const attr of node.openingElement.attributes) {
    if (t.isJSXSpreadAttribute(attr)) unsupported('cannot take a spread attribute');
    if (getAttrName(attr) === 'fallback') fallback = getAttributeValue(attr.value);
  }

  const arms = [];
  for (const child of node.children) {
    if (t.isJSXText(child)) {
      if (normalizeJsxText(child.value)) unsupported('cannot mix text with its <Match> arms');
      continue;
    }
    if (t.isJSXExpressionContainer(child)) {
      if (t.isJSXEmptyExpression(child.expression)) continue;
      unsupported('cannot read its arms from an expression child');
    }
    if (!isMatch(child)) unsupported('cannot mix other elements with its <Match> arms');
    let when = null;
    for (const attr of child.openingElement.attributes) {
      if (t.isJSXAttribute(attr) && getAttrName(attr) === 'when') when = getAttributeValue(attr.value);
    }
    if (!when) unsupported('has a <Match> with no "when" prop');
    arms.push({ when, children: child.children });
  }
  if (arms.length === 0) unsupported('has no <Match> arms');
  return { fallback, arms };
}
