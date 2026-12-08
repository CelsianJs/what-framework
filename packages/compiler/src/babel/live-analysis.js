// Shared live-value, state-source, hook, return-branch, and diagnostic helpers.

import { containsJsxInBody } from '../tables/syntax.js';
import { t } from './types.js';
import { getAttrName } from './markup.js';
import { propertyName, collectNames, importedWhatName, unwrapExpr, isWhatModuleSource, importedObject, notWritten, isComponentFunction, componentName, importedFrom, firstKey, declaredFunction } from './what-imports.js';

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
function diagnosticRecord({ code, data, loc }) {
  return t.objectExpression([
    t.objectProperty(t.identifier('code'), t.stringLiteral(code)),
    t.objectProperty(t.identifier('data'), t.objectExpression(Object.entries(data).map(([k, v]) => t.objectProperty(t.identifier(k), t.stringLiteral(String(v)))))),
    t.objectProperty(t.identifier('loc'), t.stringLiteral(loc)),
  ]);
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

export { diagnosticRecord, readOnce, warnReadOnce, propReader, stateAccessors, returnedCalls, callsHelper, readsLiveValue, isPropsObject, returnTests, propReadIn, seedsOnce, shownValue, diagnosticOf, UNREPORTED_PROPS, liveReader, holdsReturn, warnStateOnce, returnReader, isStateSource, hookNames, STATE_SOURCES, recordBuildDiagnostic, warnedReadOnce, readsLive, branchTests, movable, callsHookOrWhat, returnedValues };
