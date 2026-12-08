// Component shape and placement analysis shared by the live-* passes.

import { containsJsxInBody } from '../tables/syntax.js';
import { t } from './types.js';
import { componentName, importedFrom, isLoweredTag, propertyName, readProp, nestedProps, placesValue } from './what-imports.js';
import { readOnce, warnReadOnce, propReader, stateAccessors, returnedCalls, callsHelper, readsLiveValue, isPropsObject } from './live-analysis.js';

// --- Which functions are components ---
// Reading props where they are used changes what a function's parameter
// reads (`_$place`, `_$omit`, `props.<key>` for a destructured name), so it
// applies to a component only:
// - a function that renders JSX (JSX anywhere in its body, nested callbacks
//   included), whatever its name: a component, a memo() or forwardRef()
//   render function, a render helper;
// - a function with no JSX that is named as a component (`function Card`,
//   `const Card = …`, `memo(…)` or `forwardRef(…)` assigned to `Card`,
//   `Tabs.Panel = …`, a default export) and renders as one: it calls What's
//   h() (imported from what-framework or what-core), so
//   `function Box({ as, ...rest }) { return h(as, rest) }` keeps `rest` live,
//   or it returns a prop as it is (`return props.children`,
//   `({ children }) => children`), which is placed where it renders.
// Nothing else is: a helper that destructures its argument, capitalised or
// not (`function Point({ x, y, ...rest })` returning an object), a
// forwardRef() implementation that calls the render function it was given
// (what-react's `ForwardRefComponent`), a higher-order component that calls
// the component it wraps, a reducer, a class's method. In What's own packages
// (framework-files.js) only a function that renders JSX is.
//
// Two more call What's h() and so render as one with no name of a component:
// a function a factory returns (`const Make = () => ({ value }) => h(…)`)
// and a hook handed props (`function useLook({ value }) { return h(…); }`).
const JSX = 1, H = 2, PROP = 3, CALL = 4;

/** How a function with no JSX renders as a component (H, PROP), else null. */
function componentWithoutJsx(fnPath, state) {
  if (state.frameworkFile) return null;
  if (callsWhatH(fnPath)) return namedAsComponent(fnPath) || returnedByFunction(fnPath) || /^use[A-Z]/.test(componentName(fnPath)) ? H : null;
  if (handsHelperProps(fnPath, state)) return CALL;
  return namedAsComponent(fnPath) && returnsProp(fnPath) ? PROP : null;
}

// `() => (props) => …`, `function make() { return function (props) { … }; }`.
function returnedByFunction(fnPath) {
  const parent = fnPath.parentPath;
  if (parent.isArrowFunctionExpression() && fnPath.key === 'body') return true;
  return parent.isReturnStatement() && parent.getFunctionParent() !== null;
}

function namedAsComponent(fnPath) {
  if (/^[A-Z]/.test(componentName(fnPath))) return true;
  let at = fnPath.parentPath;
  while (at && at.isCallExpression()) at = at.parentPath;
  if (!at) return false;
  if (at.isExportDefaultDeclaration()) return true;
  // `Tabs.Panel = (props) => …`, `{ Panel: (props) => … }`.
  if (at.isAssignmentExpression() && t.isMemberExpression(at.node.left) && !at.node.left.computed) return /^[A-Z]/.test(at.node.left.property.name || '');
  return at.isObjectProperty() && !at.node.computed && t.isIdentifier(at.node.key) && /^[A-Z]/.test(at.node.key.name);
}

// A call of What's h(): `h(…)` imported from a What module, or `ns.h(…)` of
// a namespace import of one.
function callsWhatH(fnPath) {
  let found = false;
  fnPath.traverse({
    CallExpression(call) {
      if (found) return call.stop();
      const callee = call.node.callee;
      if (t.isIdentifier(callee)) found = importedFrom(call.scope.getBinding(callee.name), t.isImportSpecifier, 'h');
      else if (t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property, { name: 'h' }) && t.isIdentifier(callee.object)) {
        found = importedFrom(call.scope.getBinding(callee.object.name), t.isImportNamespaceSpecifier, null);
      }
      if (found) call.stop();
    },
  });
  return found;
}

// Whether the function returns one of its props as it is: `props.<key>`, a
// name destructured from its props (in the parameter list or from the props
// in its body), in a branch of a conditional, a logical expression or an
// array.
function returnsProp(fnPath) {
  const param = fnPath.node.params[0];
  const isProp = (node) => {
    while (t.isTSAsExpression(node) || t.isTSSatisfiesExpression(node) || t.isTSNonNullExpression(node) || t.isParenthesizedExpression(node)) node = node.expression;
    if (t.isConditionalExpression(node)) return isProp(node.consequent) || isProp(node.alternate);
    if (t.isLogicalExpression(node)) return isProp(node.left) || isProp(node.right);
    if (t.isArrayExpression(node)) return node.elements.some((e) => e !== null && isProp(e));
    if (t.isMemberExpression(node) || t.isOptionalMemberExpression(node)) {
      let root = node;
      while (t.isMemberExpression(root) || t.isOptionalMemberExpression(root)) root = root.object;
      return t.isIdentifier(param) && t.isIdentifier(root, { name: param.name }) && fnPath.scope.getBinding(param.name)?.kind === 'param';
    }
    if (!t.isIdentifier(node)) return false;
    const binding = fnPath.scope.getBinding(node.name);
    if (!binding || binding.scope !== fnPath.scope) return false;
    if (binding.kind === 'param') return t.isObjectPattern(param) && binding.path.parentPath?.node === fnPath.node;
    const decl = binding.path;
    return decl.isVariableDeclarator() && t.isObjectPattern(decl.node.id) && t.isIdentifier(param)
      && t.isIdentifier(decl.node.init, { name: param.name });
  };
  const body = fnPath.node.body;
  if (!t.isBlockStatement(body)) return isProp(body);
  let found = false;
  fnPath.traverse({
    Function(inner) { inner.skip(); },
    ReturnStatement(ret) {
      if (!found && ret.node.argument && isProp(ret.node.argument)) found = true;
    },
  });
  return found;
}

// A callback a method calls (`.map(row => …)`, `.then(…)`), the row
// function of a <For>, or a function an attribute passes (a <For>'s `key`,
// an event handler, a render prop): its parameter is an item or an event,
// not props, and the list lowerings read a row's fields themselves
// (lists.js).
function isRowFunction(fnPath, state) {
  const parent = fnPath.parentPath;
  if (parent.isCallExpression() && fnPath.listKey === 'arguments') return t.isMemberExpression(parent.node.callee) || t.isOptionalMemberExpression(parent.node.callee);
  if (!parent.isJSXExpressionContainer()) return false;
  return parent.parentPath.isJSXAttribute() || (parent.parentPath.isJSXElement() && isLoweredTag(parent.parentPath.node, 'For', state));
}

// The properties of `pattern` read where they are used (`placed`: each read
// places the value; `live`: in a function that renders JSX, read as
// `props.<key>`; each with its key, binding and literal default), else null
// when there are none. `others` are the pattern's other properties, and
// `rest` its rest element.
function placedProps(fnPath, pattern, scope, state, rendersJsx) {
  const counts = new Map();
  for (const prop of pattern.properties) {
    const name = t.isObjectProperty(prop) ? propertyName(prop.key, prop.computed) : null;
    if (name !== null) counts.set(name, (counts.get(name) || 0) + 1);
  }
  const placed = [];
  const live = [];
  const others = [];
  for (const prop of pattern.properties) {
    const entry = t.isObjectProperty(prop) ? readProp(fnPath, prop, scope) : null;
    // `{ style: { color } }`: each name is read as `props.style.color` where
    // it is used, as a live prop is, in a function that renders JSX.
    const nested = entry === null && rendersJsx && t.isObjectProperty(prop) ? nestedProps(fnPath, prop, scope) : null;
    if (nested !== null && counts.get(nested[0].key) === 1
        && nested.every((leaf) => leaf.binding.referencePaths.every((ref) => !ref.isJSXIdentifier()))) {
      live.push(...nested);
      continue;
    }
    // A second key would still read the getter where it is destructured.
    if (entry === null || counts.get(entry.key) !== 1) {
      others.push(prop);
      if (rendersJsx && t.isObjectProperty(prop)) readOnce(fnPath, state, prop, counts);
    } else if (entry.binding.referencePaths.every((ref) => placesValue(ref, fnPath, state))) placed.push(entry);
    else if (rendersJsx && entry.binding.referencePaths.every((ref) => !ref.isJSXIdentifier())) live.push(entry);
    else others.push(prop);
  }
  const last = others[others.length - 1];
  const rest = t.isRestElement(last) ? last : null;
  // A rest element is always built here, even with no prop read where it is
  // used: destructured natively it would read every getter once
  // (`({ as: Tag, ...rest }) => <Tag {...rest} />` showed the first `href`
  // forever), where _$omit keeps them.
  if (placed.length === 0 && live.length === 0 && rest === null) return null;
  // The rest object is built by naming the keys it leaves out.
  if (rest !== null && (!t.isIdentifier(rest.argument)
      || others.some((p) => t.isObjectProperty(p) && propertyName(p.key, p.computed) === null))) {
    if (rendersJsx && t.isIdentifier(rest.argument)) warnReadOnce(fnPath, state, rest, `...${rest.argument.name}`, 'the pattern has a computed key, so the keys the rest element leaves out are not known', `name the keys (\`const { [key]: v } = props\` apart from \`const { a, ...${rest.argument.name} } = props\`)`);
    return null;
  }
  return { placed, live, others, rest };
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

export { isRowFunction, JSX, componentWithoutJsx, H, PROP, placedProps, namedAsComponent, componentOutput, TEXT };
