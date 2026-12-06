// The front end both back ends share: how JSX is classified (element,
// component, control flow), how attribute names are normalized, the namespace
// every element is in, the child slots an element's children flatten to, and
// the hygienic names the generated code introduces.

import {
  HTML_ENCODINGS,
  INNER_HTML_PROPS,
  MATHML_IN_TEXT_POINTS,
  MATHML_TEXT_INTEGRATION_POINTS,
  SVG_HTML_INTEGRATION_POINTS,
  VOID_ELEMENTS,
  isRefusedAttr,
  isUnsafeUrl,
  isUrlAttr,
  attributeName,
  rawTextHazard,
  FIELD_PROPS,
  FIELD_TAGS,
  ATTRIBUTE_VALUE_TYPES,
} from '../tables/markup-rules.js';
import { t } from './types.js';

const EVENT_MODIFIERS = new Set(['preventDefault', 'stopPropagation', 'once', 'capture', 'passive', 'self']);
export const EVENT_OPTION_MODIFIERS = new Set(['once', 'capture', 'passive']);

// A bare specifier that resolves to this framework, entry point included:
// 'what-framework', 'what-framework/render', 'what-core', 'what-core/render'.
// Used to decide whether an imported binding is provably ours before the plugin
// changes how a call to it is compiled.
export function isWhatModuleSource(source) {
  return source === 'what-framework'
    || source.startsWith('what-framework/')
    || source === 'what-core'
    || source.startsWith('what-core/');
}

// Normalize JSX text per React/Babel rules:
//  - Split on newlines, treat tabs as spaces.
//  - For interior lines: trim leading and trailing horizontal whitespace.
//  - For the first line: only trim trailing whitespace.
//  - For the last line: only trim leading whitespace.
//  - Skip lines that are entirely whitespace (don't add a separator space).
//  - Join the remaining non-empty lines with single spaces.
//
// This preserves leading/trailing single-line whitespace that sits next to
// an expression like `{count} items` — without this, the space is eaten and
// the rendered output reads `5items`.
export function normalizeJsxText(value) {
  // Single-line text (no newlines): preserve the original (just tabs->spaces).
  // This keeps the space in cases like `{a} {b}` where the JSXText is " ".
  if (!/[\r\n]/.test(value)) {
    return value.replace(/\t/g, ' ');
  }
  const lines = value.split(/\r\n|\n|\r/);
  let lastNonEmpty = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/[^ \t]/.test(lines[i])) lastNonEmpty = i;
  }
  if (lastNonEmpty === -1) return '';
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/\t/g, ' ');
    const isFirst = i === 0;
    const isLast = i === lines.length - 1;
    if (!isFirst) line = line.replace(/^ +/, '');
    if (!isLast) line = line.replace(/ +$/, '');
    if (!line) continue;
    if (i !== lastNonEmpty) line += ' ';
    out += line;
  }
  return out;
}

// --- Generated names ---
//
// Every binding the compiler introduces (`_el$0`, `_tmpl$0`, `_c$0`, `_sel$0`,
// the `_$insert` style helper imports, ...) is unique in its file. The names
// the file already spells anywhere (bindings, references, globals, JSX tags)
// are collected in the one pass Program.enter makes before any JSX is lowered;
// a generated name skips every one of them. Counters are per prefix, so a file
// with no collision gets exactly the names it always did.

export function initFileState(state) {
  state._usedNames = new Set();
  state._nameCounters = new Map();
  state._helperNames = new Map();
}

export function recordName(state, name) {
  state._usedNames.add(name);
}

/** `_el$0`, `_el$1`, ... skipping any name the file already uses. */
export function uniqueName(state, prefix) {
  let n = state._nameCounters.get(prefix) || 0;
  let name = `${prefix}${n++}`;
  while (state._usedNames.has(name)) name = `${prefix}${n++}`;
  state._nameCounters.set(prefix, n);
  state._usedNames.add(name);
  return name;
}

/**
 * The local name of a runtime helper the generated code calls, as an
 * identifier: `name` itself unless the file already uses it, then `name2`,
 * `name3`, ... The back end emits one import specifier per helper it handed
 * out (see helperLocals).
 */
export function helper(state, name) {
  let local = state._helperNames.get(name);
  if (local === undefined) {
    local = name;
    for (let n = 2; state._usedNames.has(local); n++) local = `${name}${n}`;
    state._usedNames.add(local);
    state._helperNames.set(name, local);
  }
  return t.identifier(local);
}

/** The helpers `helper()` handed out, as [name, local] pairs in first-use order. */
export function helperLocals(state) {
  return state._helperNames;
}

// Warn-once tracking for unknown event modifier segments. Keyed by
// `${filename}::${segment}` so each typo is reported at most once per file
// per compile process. Without the filename in the key, the same typo in
// two different files would silently warn for the first file only —
// problematic in long-running Vite dev servers.
const _unknownModifierWarned = new Set();

export function hasEventModifiers(name, state) {
  // Any `__` in an `on*` attribute is intended as modifier syntax — even
  // if every segment is unknown. Returning false there would emit the
  // attribute as a plain delegated-event property (e.g.
  // `el.$$onclick__totalyWrong = handler`), which never fires. Instead,
  // always route through the modifier-handling branch so the parser can
  // warn about the typo and drop the unknown segments.
  if (!name.includes('__')) return false;
  if (!name.startsWith('on')) return false;
  const parts = name.split('__');
  const tail = parts.slice(1).filter(s => s !== '');
  if (tail.length === 0) return false;
  if (process.env.NODE_ENV !== 'production') {
    const unknown = tail.filter(m => !EVENT_MODIFIERS.has(m));
    const filename = (state && (state.filename || (state.file && state.file.opts && state.file.opts.filename))) || '<unknown>';
    for (const m of unknown) {
      const key = `${filename}::${m}`;
      if (!_unknownModifierWarned.has(key)) {
        _unknownModifierWarned.add(key);
        console.warn(
          `[what-compiler] Unknown event modifier "__${m}" in attribute "${name}" (${filename}). ` +
          `Known modifiers: ${[...EVENT_MODIFIERS].join(', ')}. ` +
          `Unknown segments are ignored.`
        );
      }
    }
  }
  return true;
}

export function parseEventModifiers(name) {
  // Support both '|' (template strings) and '__' (JSX-safe) as modifier delimiters
  const delimiter = name.includes('|') ? '|' : '__';
  const parts = name.split(delimiter);
  const eventName = parts[0];
  const modifiers = parts.slice(1).filter(m => EVENT_MODIFIERS.has(m));
  return { eventName, modifiers };
}

// React's capture-phase names: `onClickCapture` listens for `click` in the
// capture phase (what-core dom.js does the same for h() and spreads), so the
// name without `Capture` is returned. `onGotPointerCapture` and
// `onLostPointerCapture` are events of their own, and return null.
export function captureEventName(name) {
  return name.endsWith('Capture') && !name.endsWith('PointerCapture') ? name.slice(0, -7) : null;
}

// The DOM event an event prop listens for: its name in lower case, and
// `dblclick` for React's `onDoubleClick` (what-core dom.js and render.js do
// the same for h() and spreads).
export function eventType(name) {
  const type = name.slice(2).toLowerCase();
  return type === 'doubleclick' ? 'dblclick' : type;
}

export function isBindingAttribute(name) {
  return name.startsWith('bind:');
}

export function getBindingProperty(name) {
  return name.slice(5);
}

function isComponent(name) {
  return /^[A-Z]/.test(name);
}

// Build the Error for a JSX shape the compiler refuses to lower.
//
// Every fine-grained transform is reachable two ways: from the JSXElement
// visitor, where `path` is a real NodePath, and recursively from a parent
// transform, which passes a SYNTHETIC `{ node: child }` (see the
// transformElementFineGrained / transformFragmentFineGrained calls further
// down). Only the visitor's path carries buildCodeFrameError, so calling it
// unguarded threw "path.buildCodeFrameError is not a function" — an internal
// crash in place of the diagnostic the author was meant to act on. That hit
// the ordinary shapes, not the exotic ones: `<div><Show>…</Show></div>` is
// already synthetic, so only a control-flow tag that was the ENTIRE return
// value ever reported properly.
//
// Guarding the call is not enough either. `throw new Error(message)` reaches
// the developer, but with no file and no line, which for a build error in a
// 300-file app is barely better than the crash. state.file is Babel's File
// for the module being compiled and its buildCodeFrameError(node, msg) pins
// the frame from the node's own loc, so a synthetic path still gets the same
// pointed-at source the visitor path does.
export function compileError(path, state, message) {
  if (typeof path?.buildCodeFrameError === 'function') {
    return path.buildCodeFrameError(message);
  }
  const node = path?.node;
  if (node && typeof state?.file?.buildCodeFrameError === 'function') {
    return state.file.buildCodeFrameError(node, message);
  }
  // No NodePath and no File (a direct unit-test call, or a node the parser
  // never produced). Name the file and line by hand so the message still
  // says where to look.
  const loc = node?.loc?.start;
  const filename = state?.filename || state?.file?.opts?.filename || '<unknown>';
  return new Error(
    `[what-compiler] ${message} (${loc ? `${filename}:${loc.line}:${loc.column + 1}` : filename})`
  );
}

// A compile error that carries an ERR_* code and names its position as
// path:line:column (1-based column, path relative to projectRoot) in the
// message, with `loc` in the { file, line, column } form Vite's error overlay
// reads (0-based column, as Babel reports it).
export function codedCompileError(node, state, { code }, message) {
  const start = node.loc && node.loc.start;
  const file = String(state?.file?.opts?.filename || '<unknown>').replace(/\\/g, '/');
  const root = String(state?.opts?.projectRoot || state?.file?.opts?.cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const shown = root && file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
  const where = start ? ` at ${shown}:${start.line}:${start.column + 1}` : '';
  const error = compileError({ node }, state, `${code}${where}: ${message}`);
  if (start) error.loc = { file, line: start.line, column: start.column };
  error.code = code;
  return error;
}

// --- Static markup ---
//
// A tag, attribute or text the source fixes is written into markup as it is:
// the DOM back end's template string, which the browser parses, and the server
// back end's string templates. So the markup rules the runtime applies to a
// value on every path (what-core's markup-rules.js) are applied to a static
// one here, as a compile error where it is written.

export function unsafeMarkup(node, state, message) {
  return codedCompileError(node, state, { code: 'ERR_UNSAFE_STATIC_MARKUP' }, message);
}

/** The JSX name of a tag as written: `div`, `Foo.Bar`, `svg:rect`. */
function jsxTagName(name) {
  if (t.isJSXMemberExpression(name)) return `${jsxTagName(name.object)}.${name.property.name}`;
  if (t.isJSXNamespacedName(name)) return `${name.namespace.name}:${name.name.name}`;
  return name.name;
}

// `<svg:rect>` is a JSX namespaced name, not an SVG element: markup has no
// namespace prefixes, and an element's namespace comes from where it stands.
export function checkElementName(node, state) {
  const name = node.openingElement.name;
  if (t.isJSXNamespacedName(name)) {
    throw unsafeMarkup(node, state,
      `<${jsxTagName(name)}> is a namespaced tag name, which markup does not have. Write <${name.name.name}> inside <${name.namespace.name}>.`);
  }
}

// A static attribute value: `value` is true for a valueless attribute, else the
// literal, or null/false when it writes nothing.
export function checkStaticAttribute(attr, key, name, value, state) {
  const present = value !== undefined && value !== null && value !== false;
  if (present && isRefusedAttr(key)) {
    throw unsafeMarkup(attr, state, key.toLowerCase() === 'srcdoc'
      ? 'srcdoc is parsed by the browser as a whole document, so escaping cannot make it safe; it is never written.'
      : `${key} replaces the element with its value parsed as markup, so escaping cannot make it safe; it is never written.`);
  }
  if (typeof value === 'string' && isUrlAttr(key) && isUnsafeUrl(value)) {
    throw unsafeMarkup(attr, state,
      `${key}=${JSON.stringify(value)} uses a javascript:, vbscript: or data: URL, which is never written.`);
  }
  if (present && INNER_HTML_PROPS.has(name)) {
    throw unsafeMarkup(attr, state,
      `${name} takes { __html: trustedString }, never a string, so markup cannot reach the page by accident.`);
  }
}

// Static text inside a <script> or <style>, which is written as it is: it must
// not hold a sequence that ends the element (what-core's rawTextHazard).
export function checkStaticRawText(node, tag, text, state) {
  if (rawTextHazard(tag, text)) {
    throw unsafeMarkup(node, state, tag === 'script'
      ? `the text of a <script> is written as it is, so it cannot contain "</" or "<!--", which can end the element. Write "<\\/" and "\\x3C!--" in a string, or pass the code as dangerouslySetInnerHTML={{ __html }}.`
      : `the text of a <style> is written as it is, so it cannot contain "</", which can end the element. Write "<\\/" in a string instead.`);
  }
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
export function isComponentElement(el) {
  const name = el.openingElement ? el.openingElement.name : el.name;
  if (t.isJSXMemberExpression(name)) return true;
  return t.isJSXIdentifier(name) && isComponent(name.name);
}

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
  const rendersJsx = containsJsx(fnPath.node);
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
      if (inner !== fnPath && !containsJsx(inner.node)) continue;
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
  if (state.frameworkFile || !containsJsx(fnPath.node)) return;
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

// Whether a function renders JSX: JSX anywhere in its body, nested callbacks
// included (`items.map((i) => <li />)`).
function containsJsx(fn) {
  let found = false;
  t.traverseFast(fn.body, (node) => {
    if (node.type === 'JSXElement' || node.type === 'JSXFragment') {
      found = true;
      return t.traverseFast.stop;
    }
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
  if (node._whatOutput === undefined) node._whatOutput = containsJsx(node) ? JSX : rendersText(fnPath, state) ? TEXT : null;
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
// that its return is decided on (`const empty = items.length === 0; if
// (empty) return <Empty />`) was read once, so the branch it chose stayed.
// It is a lazy memo read where it is used instead, `const empty =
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

// --- What a hook returns, read in JSX ---
// `const todos = useTodos()`, then `{todos.remaining}` or `class={todos.filter
// === 'all' ? 'on' : ''}`: a store's fields are getters, and a field or a
// method of any hook's object (the app's or a package's) may read state. The
// JSX compiler reads a property of an imported function's result once
// (reactivity.js), so the text kept its first value, unless the store was
// made in the same module, where the walk sees the getters. The declarator of
// each name holding what a hook returned (hookNames: What's state hooks, its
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
  if (!t.isBlockStatement(body) || !(containsJsx(fnPath.node) || componentWithoutJsx(fnPath, state) !== null)) return;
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
  if (!t.isBlockStatement(body) || !(containsJsx(fnPath.node) || componentWithoutJsx(fnPath, state) !== null)) return;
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

// --- What a useEffect cleanup reads ---
// `useEffect(() => { join(roomId); return () => leave(roomId); })`: React's
// cleanup closes over the render that made it, so when `roomId` changes it
// leaves the old room. A component runs once, so `roomId` read in the
// cleanup would be read when the cleanup runs, after the change, and leave
// the new room. So each prop (`props.<key>`, a destructured prop) and each
// call of one of the component's state accessors that a cleanup reads is
// read when the run that returns the cleanup starts, into a local the
// cleanup reads instead: the cleanup sees the values of the run that made
// it, with a dependency array or without. A value only the cleanup reads is
// read untracked there, so the effect does not come to depend on it. A
// cleanup is a function the callback returns (a function the component
// declares and hands to useEffect counts as its callback); reads in the
// functions written inside it are kept the same way. What's own effect() is
// not changed: it is not React's API, and its cleanup reads what it reads
// when it runs (docs/GOTCHAS.md, section 27).

/** Keep the props and the state a useEffect cleanup of the component `fnPath` reads, as its run saw them. */
export function keepCleanupValues(fnPath, state) {
  if (state.ssr || state.frameworkFile || !isComponentFunction(fnPath) || isRowFunction(fnPath, state) || !t.isBlockStatement(fnPath.node.body)) return;
  const param = fnPath.node.params[0];
  const props = t.isIdentifier(param) ? fnPath.scope.getBinding(param.name) ?? null : null;
  const accessors = stateAccessors(fnPath);
  // A value of the body made a memo (memoLiveLets, memoBranchValues) is read as state is.
  for (const name of fnPath.node._whatLiveMemos?.names ?? []) accessors.add(name);
  if ((props === null || props.kind !== 'param') && accessors.size === 0) return;
  const reads = (path) => {
    if ((path.isMemberExpression() || path.isOptionalMemberExpression()) && props !== null && props.kind === 'param'
        && t.isIdentifier(path.node.object) && path.scope.getBinding(path.node.object.name) === props && notWritten(path)) {
      const key = propertyName(path.node.property, path.node.computed);
      return key === null ? null : { key: `props.${key}`, name: key };
    }
    if (path.isCallExpression() && path.node.arguments.length === 0 && t.isIdentifier(path.node.callee) && accessors.has(path.node.callee.name)
        && path.scope.getBinding(path.node.callee.name) === fnPath.scope.getBinding(path.node.callee.name)) {
      return { key: `${path.node.callee.name}()`, name: path.node.callee.name };
    }
    return null;
  };
  for (const stmt of fnPath.get('body.body')) {
    const call = stmt.isExpressionStatement() ? stmt.get('expression') : null;
    if (call === null || !call.isCallExpression() || importedWhatName(fnPath, call.node.callee) !== 'useEffect') continue;
    const callback = effectCallback(fnPath, call.get('arguments.0'));
    if (callback !== null) keepRunValues(callback, state, call.node.arguments.length < 2, reads);
  }
}

// The function a useEffect call is handed: written there, or declared in the
// component (`function subscribe() { … }`, `const subscribe = () => …`).
function effectCallback(fnPath, arg) {
  if (!arg.node || arg.node.async) return null;
  if (arg.isFunction()) return arg;
  if (!arg.isIdentifier()) return null;
  const binding = fnPath.scope.getBinding(arg.node.name);
  if (!binding || binding.scope !== fnPath.scope || binding.constantViolations.length > 0) return null;
  if (binding.path.isFunctionDeclaration()) return binding.path.node.async ? null : binding.path;
  const init = binding.path.isVariableDeclarator() ? binding.path.get('init') : null;
  return init !== null && init.isFunction() && !init.node.async ? init : null;
}

// A member read that is not written through: not an assignment's target, an
// update, a delete.
function notWritten(path) {
  const parent = path.parentPath;
  if ((parent.isAssignmentExpression() && path.key === 'left') || parent.isUpdateExpression() || parent.isUnaryExpression({ operator: 'delete' })) return false;
  return !((parent.isForInStatement() || parent.isForOfStatement()) && path.key === 'left');
}

function keepRunValues(callback, state, tracked, reads) {
  const body = callback.get('body');
  const cleanups = [];
  if (body.isFunction()) cleanups.push(body);
  else if (body.isBlockStatement()) {
    body.traverse({
      Function(inner) { inner.skip(); },
      ReturnStatement(ret) {
        const arg = ret.get('argument');
        if (arg.node && arg.isFunction()) cleanups.push(arg);
      },
    });
  }
  if (cleanups.length === 0) return;
  const kept = new Map();
  for (const cleanup of cleanups) {
    cleanup.traverse({
      'MemberExpression|OptionalMemberExpression|CallExpression'(path) {
        const read = reads(path);
        if (read === null) return;
        let entry = kept.get(read.key);
        if (entry === undefined) {
          entry = { id: callback.scope.generateUidIdentifier(read.name), value: t.cloneNode(path.node, true) };
          kept.set(read.key, entry);
        }
        path.replaceWith(t.identifier(entry.id.name));
      },
    });
  }
  if (kept.size === 0) return;
  // The reads the run makes itself, which it follows already.
  const inRun = new Set();
  if (tracked && body.isBlockStatement()) {
    body.traverse({
      Function(inner) { inner.skip(); },
      'MemberExpression|OptionalMemberExpression|CallExpression'(path) {
        const read = reads(path);
        if (read !== null) inRun.add(read.key);
      },
    });
  }
  const declarators = [...kept].map(([key, { id, value }]) => t.variableDeclarator(id, tracked && !inRun.has(key)
    ? t.callExpression(helper(state, '_$untrack'), [t.arrowFunctionExpression([], value)])
    : value));
  const declaration = t.variableDeclaration('const', declarators);
  if (body.isBlockStatement()) body.unshiftContainer('body', declaration);
  else body.replaceWith(t.blockStatement([declaration, t.returnStatement(body.node)]));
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

// Every name `read` gives for a node of `node`, outside a function written in it.
function readsIn(node, read) {
  const found = new Set();
  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) { n.forEach(visit); return; }
    if (typeof n.type !== 'string' || t.isFunction(n)) return;
    const name = read(n);
    if (name !== null) found.add(name);
    for (const key of t.VISITOR_KEYS[n.type] || []) visit(n[key]);
  };
  visit(node);
  return found;
}

export function warnLiveCleanup(fnPath, state) {
  if (process.env.NODE_ENV === 'production' || state.ssr || state.frameworkFile || !isComponentFunction(fnPath) || isRowFunction(fnPath, state)) return;
  if (!t.isBlockStatement(fnPath.node.body)) return;
  const props = propReader(fnPath);
  const names = stateAccessors(fnPath);
  if (props === null && names.size === 0) return;
  const read = (n) => (props !== null ? props(n) : null)
    ?? (names.size !== 0 && t.isCallExpression(n) && n.arguments.length === 0 && t.isIdentifier(n.callee) && names.has(n.callee.name) ? `${n.callee.name}()` : null);
  for (const stmt of fnPath.node.body.body) {
    const call = t.isExpressionStatement(stmt) ? stmt.expression : null;
    if (!t.isCallExpression(call) || importedWhatName(fnPath, call.callee) !== 'useEffect') continue;
    const [callback, deps] = call.arguments;
    if (!t.isFunction(callback) || (t.isArrayExpression(deps) && deps.elements.length === 0)) continue;
    const returned = t.isBlockStatement(callback.body)
      ? callback.body.body.filter((s) => t.isReturnStatement(s) && t.isIdentifier(s.argument)).map((s) => s.argument)
      : t.isIdentifier(callback.body) ? [callback.body] : [];
    const inRun = readsIn(callback.body, read);
    for (const ref of returned) {
      const cleanup = componentFunction(fnPath, ref.name);
      const name = cleanup === null ? undefined : [...readsIn(cleanup.body, read)].find((n) => inRun.has(n));
      if (name === undefined) continue;
      const hook = 'useEffect';
      recordBuildDiagnostic(state, 'ERR_CLEANUP_READS_LIVE', { name, component: componentName(fnPath), hook }, ref);
      const fileName = state.filename || state.file?.opts?.filename || '<unknown>';
      const at = `${fileName}${ref.loc ? `:${ref.loc.start.line}:${ref.loc.start.column + 1}` : ''}`;
      if (warnedReadOnce.has(`${at}::cleanup`)) break;
      warnedReadOnce.add(`${at}::cleanup`);
      console.warn(
        `[what-compiler] ERR_CLEANUP_READS_LIVE: the ${hook} cleanup in <${componentName(fnPath)}> at ${at}, \`${ref.name}\`, reads \`${name}\`, which its run reads too. ` +
        `\`${ref.name}\` is made once, when the component runs, so when \`${name}\` changes and the effect runs again, it reads the new value, where React's cleanup sees the value of the render that made it. ` +
        `Fix: write the cleanup in the effect and return it there (\`return () => …\`): the compiler keeps the values a cleanup written there reads as its run saw them. Run what_fix({ error: 'ERR_CLEANUP_READS_LIVE' }) for the worked example.`
      );
      break;
    }
  }
}

// The function the component's body declares under `name`
// (`function stop() { … }`, `const stop = () => …`), else null.
function componentFunction(fnPath, name) {
  const binding = fnPath.scope.getBinding(name);
  if (!binding || binding.scope !== fnPath.scope || binding.constantViolations.length > 0) return null;
  if (t.isFunctionDeclaration(binding.path.node)) return binding.path.node;
  const init = t.isVariableDeclarator(binding.path.node) ? binding.path.node.init : null;
  return t.isFunction(init) ? init : null;
}

function warnStateOnce(fnPath, state, node, read, why, fix) {
  const fileName = state.filename || state.file?.opts?.filename || '<unknown>';
  const at = `${fileName}${node.loc ? `:${node.loc.start.line}:${node.loc.start.column + 1}` : ''}`;
  recordBuildDiagnostic(state, 'ERR_STATE_READ_ONCE', { name: read, component: componentName(fnPath), reason: why }, node);
  if (warnedReadOnce.has(`${at}::${read}`)) return;
  warnedReadOnce.add(`${at}::${read}`);
  console.warn(
    `[what-compiler] ERR_STATE_READ_ONCE: \`${read}\`, state of <${componentName(fnPath)}> at ${at}, is read once, when the component runs, ` +
    `because ${why}; the component runs once, so it does not follow the state as a React render would. ` +
    `Fix: ${fix}. Run what_fix({ error: 'ERR_STATE_READ_ONCE' }) for the worked example.`
  );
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
  return t.isFunction(fn) && binding.constantViolations.length === 0 && containsJsx(fn);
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
  return fn !== null && containsJsx(fn);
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

export function isVoidHtmlElement(name) {
  return VOID_ELEMENTS.has(String(name).toLowerCase());
}

export function getAttributeValue(value) {
  if (!value) return t.booleanLiteral(true);
  if (t.isJSXExpressionContainer(value)) return value.expression;
  if (t.isStringLiteral(value)) return value;
  return t.stringLiteral(value.value || '');
}

// Is this attribute overwritten by a later one naming the same DOM property?
//
// `<div id={a} id="b"/>` is legal JSX and means id="b": the last writer of a
// name wins, exactly as it does in the object literal the h() spelling
// builds. The template could not express that, because a repeated attribute
// in an HTML string keeps the FIRST value and a dynamic attribute is applied
// after the template regardless of where it was written. Dropping the
// shadowed one leaves a single writer per name, so written order decides.
//
// A later SPREAD never shadows: it overrides only the names it actually
// carries, which is not knowable here and is handled by ordering instead.
export function isShadowedAttr(attributes, index) {
  const name = writerName(getAttrName(attributes[index]));
  for (let i = index + 1; i < attributes.length; i += 1) {
    const later = attributes[i];
    if (t.isJSXSpreadAttribute(later)) continue;
    if (writerName(getAttrName(later)) === name) return true;
  }
  return false;
}

// The DOM property an attribute writes: its alias's (`className` is
// `class`), an event's in lower case (`onClick` and `onclick` are one
// listener, as the runtime binds them).
function writerName(name) {
  return isEventAttrName(name) && !name.includes('|') ? name.toLowerCase() : attributeName(name);
}

// Safely extract attribute name, handling JSXNamespacedName (e.g., client:idle, bind:value)
export function getAttrName(attr) {
  if (t.isJSXNamespacedName(attr.name)) {
    return `${attr.name.namespace.name}:${attr.name.name.name}`;
  }
  return typeof attr.name.name === 'string' ? attr.name.name : String(attr.name.name);
}

// The key half of a prop in an emitted object literal. A JSX attribute name is
// frequently NOT a valid JavaScript identifier — `data-x`, `aria-label` and
// every namespaced name contain characters an identifier cannot — so anything
// that does not match has to be quoted.
//
// Shared rather than inlined because babel's builders do not validate: handing
// t.identifier() a name with a dash produces `{data-x: "1"}` in the output and
// no error anywhere, so the mistake surfaces as a parse failure in generated
// code. Two call sites had their own copy of this test and one of them was
// missing it entirely.
export function propKey(name) {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) ? t.identifier(name) : t.stringLiteral(name);
}

// Handler-shaped attribute name, case-insensitive. Mirrors _isEventProp in
// what-core's dom.js.
export function isEventAttrName(name) {
  return !!name && name.length > 2 && /^on/i.test(name);
}

export function createEventHandler(handler, modifiers) {
  if (modifiers.length === 0) return handler;

  let wrappedHandler = handler;

  for (const mod of modifiers) {
    switch (mod) {
      case 'preventDefault':
        wrappedHandler = t.arrowFunctionExpression(
          [t.identifier('e')],
          t.blockStatement([
            t.expressionStatement(
              t.callExpression(
                t.memberExpression(t.identifier('e'), t.identifier('preventDefault')),
                []
              )
            ),
            t.expressionStatement(
              t.callExpression(wrappedHandler, [t.identifier('e')])
            )
          ])
        );
        break;

      case 'stopPropagation':
        wrappedHandler = t.arrowFunctionExpression(
          [t.identifier('e')],
          t.blockStatement([
            t.expressionStatement(
              t.callExpression(
                t.memberExpression(t.identifier('e'), t.identifier('stopPropagation')),
                []
              )
            ),
            t.expressionStatement(
              t.callExpression(wrappedHandler, [t.identifier('e')])
            )
          ])
        );
        break;

      case 'self':
        wrappedHandler = t.arrowFunctionExpression(
          [t.identifier('e')],
          t.blockStatement([
            t.ifStatement(
              t.binaryExpression(
                '===',
                t.memberExpression(t.identifier('e'), t.identifier('target')),
                t.memberExpression(t.identifier('e'), t.identifier('currentTarget'))
              ),
              t.expressionStatement(
                t.callExpression(wrappedHandler, [t.identifier('e')])
              )
            )
          ])
        );
        break;

      case 'once':
      case 'capture':
      case 'passive':
        break;
    }
  }

  return wrappedHandler;
}

// =====================================================
// Fine-Grained Mode (template + insert + effect)
// =====================================================

// Whether the attribute at `index` is a form field's value, checked or
// default (an input's, a textarea's or a select's). The template's attribute
// is the field's default, which no value is written to, and a textarea's or a
// select's default is no attribute at all, so these are set by the runtime's
// field setters (render.js setValue, setChecked, setProp). An input whose
// static type makes its value an attribute (a checkbox, a button) keeps it.
export function isFieldProp(tagName, attributes, index) {
  if (!FIELD_TAGS.has(tagName)) return false;
  const name = getAttrName(attributes[index]);
  if (!FIELD_PROPS.has(name)) return false;
  if (tagName !== 'input' || (name !== 'value' && name !== 'defaultValue')) return true;
  const type = attributes.find((a) => !t.isJSXSpreadAttribute(a) && getAttrName(a) === 'type');
  return !(type && t.isStringLiteral(type.value) && ATTRIBUTE_VALUE_TYPES.has(type.value.value.toLowerCase()));
}

// Check if a JSX child is static (no expressions, nothing a runtime setter writes)
export function isStaticChild(child) {
  if (t.isJSXText(child)) return true;
  if (t.isJSXExpressionContainer(child)) return false;
  if (t.isJSXElement(child)) {
    const el = child.openingElement;
    if (isComponentElement(child)) return false;
    for (const [i, attr] of el.attributes.entries()) {
      if (t.isJSXSpreadAttribute(attr)) return false;
      const value = attr.value;
      if (t.isJSXExpressionContainer(value)) return false;
      if (isFieldProp(el.name.name, el.attributes, i)) return false;
    }
    return child.children.every(isStaticChild);
  }
  return false;
}

// Check if an attribute value is dynamic
export function isDynamicAttr(attr) {
  if (t.isJSXSpreadAttribute(attr)) return true;
  if (!attr.value) return false;
  return t.isJSXExpressionContainer(attr.value);
}

// --- Element namespaces ---
//
// What a template parses as depends on where its root sits: under <svg> an
// element is SVG and under <math> it is MathML, except where the HTML parser
// switches back to HTML (its integration points):
//   - the children of SVG <foreignObject>, <desc> and <title>;
//   - the children of MathML <annotation-xml> whose encoding is text/html or
//     application/xhtml+xml;
//   - the children of the MathML token elements <mi>, <mo>, <mn>, <ms> and
//     <mtext>, apart from <mglyph> and <malignmark>, which stay MathML.
// A JSX tree is split into several templates (each dynamic child's JSX becomes
// a root of its own), and by the time a nested root is lowered its enclosing
// JSX is gone, so every element of a tree is annotated with its namespace
// (`_whatNs`) before the tree is lowered.
//
// A root with no JSX around it is placed by its tag: an element that exists
// only in SVG or only in MathML is in that namespace; anything else,
// including the names both share with HTML (a, title, script, style), is HTML.
const SVG_ONLY_TAGS = new Set([
  'animate', 'animateMotion', 'animateTransform', 'circle', 'clipPath', 'defs', 'desc',
  'ellipse', 'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite',
  'feConvolveMatrix', 'feDiffuseLighting', 'feDisplacementMap', 'feDistantLight',
  'feDropShadow', 'feFlood', 'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR', 'feGaussianBlur',
  'feImage', 'feMerge', 'feMergeNode', 'feMorphology', 'feOffset', 'fePointLight',
  'feSpecularLighting', 'feSpotLight', 'feTile', 'feTurbulence', 'filter', 'foreignObject',
  'g', 'image', 'line', 'linearGradient', 'marker', 'mask', 'metadata', 'mpath', 'path',
  'pattern', 'polygon', 'polyline', 'radialGradient', 'rect', 'set', 'stop', 'switch',
  'symbol', 'text', 'textPath', 'tspan', 'use', 'view',
]);
const MATHML_ONLY_TAGS = new Set([
  'annotation', 'annotation-xml', 'maction', 'menclose', 'merror', 'mfenced', 'mfrac', 'mi',
  'mmultiscripts', 'mn', 'mo', 'mover', 'mpadded', 'mphantom', 'mprescripts', 'mroot', 'mrow',
  'ms', 'mspace', 'msqrt', 'mstyle', 'msub', 'msubsup', 'msup', 'mtable', 'mtd', 'mtext', 'mtr',
  'munder', 'munderover', 'semantics',
]);


// The context an element's children are parsed in. 'mathtext' is the inside of
// a MathML token element: HTML, except for the two MathML-only names above.
function childContext(own, tag, attributes) {
  if (own === 'svg') return SVG_HTML_INTEGRATION_POINTS.has(tag) ? 'html' : 'svg';
  if (own !== 'math') return own;
  if (MATHML_TEXT_INTEGRATION_POINTS.has(tag)) return 'mathtext';
  if (tag === 'annotation-xml') {
    const encoding = attributes.find(a => t.isJSXAttribute(a) && getAttrName(a) === 'encoding');
    if (encoding && t.isStringLiteral(encoding.value) && HTML_ENCODINGS.has(encoding.value.value.toLowerCase())) {
      return 'html';
    }
  }
  return 'math';
}

// A component placed in SVG or MathML, or in HTML inside one of them (an
// integration point), also gets `_whatPlacedNs` (1 SVG, 2 MathML, 0 HTML):
// what-core creates a tag held in a binding below it that SVG and HTML both
// name in that namespace (render.js _$inNs).
export function annotateNamespaces(root) {
  const visit = (node, ns, foreign = false) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, ns, foreign);
      return;
    }
    if (node.type === 'JSXElement') {
      const name = node.openingElement.name;
      if (t.isJSXIdentifier(name) && !isComponent(name.name)) {
        const tag = name.name;
        const own = tag === 'svg' ? 'svg'
          : tag === 'math' ? 'math'
            : ns === 'mathtext' ? (MATHML_IN_TEXT_POINTS.has(tag) ? 'math' : 'html')
              : ns !== null ? ns
                : SVG_ONLY_TAGS.has(tag) ? 'svg'
                  : MATHML_ONLY_TAGS.has(tag) ? 'math'
                    : 'html';
        node._whatNs = own;
        const inner = childContext(own, tag, node.openingElement.attributes);
        const within = foreign || own === 'svg' || own === 'math';
        visit(node.openingElement.attributes, inner, within);
        visit(node.children, inner, within);
      } else {
        // A component renders its children where it stands.
        node._whatNs = ns;
        if (ns === 'svg' || ns === 'math') node._whatPlacedNs = ns === 'svg' ? 1 : 2;
        else if (foreign) node._whatPlacedNs = 0;
        visit(node.openingElement.attributes, ns, foreign);
        visit(node.children, ns, foreign);
      }
      return;
    }
    if (node.type === 'JSXFragment') {
      node._whatNs = ns;
      visit(node.children, ns, foreign);
      return;
    }
    for (const key of t.VISITOR_KEYS[node.type] || []) visit(node[key], ns, foreign);
  };
  visit(root, null);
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

// Add specifiers to the file's first import from one of `sources`, or to a new
// import of `fallback`. A specifier whose local name is already imported there
// is the same binding and is not repeated.
export function addImports(path, specifiers, sources, fallback) {
  if (specifiers.length === 0) return;
  /** @type {any} */
  let existing = null;
  for (const node of path.node.body) {
    if (t.isImportDeclaration(node) && sources.includes(node.source.value)) {
      existing = node;
      break;
    }
  }
  if (!existing) {
    path.unshiftContainer('body', t.importDeclaration(specifiers, t.stringLiteral(fallback)));
    return;
  }
  const locals = new Set(existing.specifiers.map(s => s.local.name));
  for (const spec of specifiers) {
    if (!locals.has(spec.local.name)) existing.specifiers.push(spec);
  }
}
