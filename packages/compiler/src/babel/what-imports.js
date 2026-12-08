// Shared AST predicates, What import checks, and control-flow tag helpers.

import { t } from './types.js';
import { helper } from './generated-names.js';
import { isEventAttrName } from './event-attributes.js';
import { getAttrName, isComponentElement, propKey } from './markup.js';

// A bare specifier that resolves to this framework, entry point included:
// 'what-framework', 'what-framework/render', 'what-core', 'what-core/render'.
// The compiler checks that a binding is ours before changing its call.
function isWhatModuleSource(source) {
  return source === 'what-framework'
    || source.startsWith('what-framework/')
    || source === 'what-core'
    || source.startsWith('what-core/');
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
function controlFlowTag(el, state) {
  const name = el && el.openingElement ? el.openingElement.name : null;
  if (!t.isJSXIdentifier(name)) return null;
  const local = name.name;
  const imported = whatControlFlow(state).get(local);
  if (imported !== undefined) return imported;
  if (!CONTROL_FLOW.has(local)) return null;
  if (!isForeignTag(local, state)) return local;
  return local === 'Switch' && hasLiteralMatchArms(el, state) ? 'Switch' : null;
}

// A binding is ours when it came from an import declaration of a What module
// through the expected specifier kind, optionally carrying a required imported
// name (`hydrate` for a named import, none for a namespace).
function importedFrom(binding, isSpecifier, importedName) {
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

// A member read that is not written through: not an assignment's target, an
// update, a delete.
function notWritten(path) {
  const parent = path.parentPath;
  if ((parent.isAssignmentExpression() && path.key === 'left') || parent.isUpdateExpression() || parent.isUnaryExpression({ operator: 'delete' })) return false;
  return !((parent.isForInStatement() || parent.isForOfStatement()) && path.key === 'left');
}

// A useEffect cleanup the component made once, outside the effect, and the
// effect returns (`const stop = () => leave(roomId); useEffect(() => {
// join(roomId); return stop; })`), still reads the values of when it runs.
// Reported at build time in development (ERR_CLEANUP_READS_LIVE) when it
// reads a prop or calls a state accessor that the run reads too, and the
// effect can run again (no `[]` dependency array). Reads inside functions
// written in either are not counted.

function importedWhatName(fnPath, callee) {
  if (!t.isIdentifier(callee)) return null;
  const binding = fnPath.scope.getBinding(callee.name);
  if (!binding || binding.kind !== 'module' || !t.isImportSpecifier(binding.path.node)) return null;
  const imported = binding.path.node.imported;
  const name = t.isIdentifier(imported) ? imported.name : imported.value;
  return importedFrom(binding, t.isImportSpecifier, name) ? name : null;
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

function unwrapExpr(expr) {
  while (t.isParenthesizedExpression(expr) || t.isTSAsExpression(expr) || t.isTSSatisfiesExpression(expr) || t.isTSNonNullExpression(expr)) expr = expr.expression;
  return expr;
}

// The first key read off the root of the member chain `node` (`props.a.b` → 'a').
function firstKey(node) {
  while (t.isMemberExpression(node.object) || t.isOptionalMemberExpression(node.object)) node = node.object;
  return propertyName(node.property, node.computed);
}

function collectNames(pattern, out = new Set()) {
  if (t.isIdentifier(pattern)) out.add(pattern.name);
  else if (t.isAssignmentPattern(pattern)) collectNames(pattern.left, out);
  else if (t.isRestElement(pattern)) collectNames(pattern.argument, out);
  else if (t.isObjectPattern(pattern)) for (const p of pattern.properties) collectNames(t.isRestElement(p) ? p : p.value, out);
  else if (t.isArrayPattern(pattern)) for (const e of pattern.elements) if (e) collectNames(e, out);
  return out;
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
function isSlotAttribute(el, attr, state) {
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

export { isWhatModuleSource, controlFlowTag, importedFrom, isSlotAttribute, propertyName, collectNames, importedWhatName, unwrapExpr, importedObject, notWritten, isComponentFunction, componentName, firstKey, declaredFunction, isLoweredTag, readProp, nestedProps, placesValue, placingRead, isForeignTag, isWhatTag };
