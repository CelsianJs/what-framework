/**
 * The Fast Refresh rewrite of a React file the dev server serves (refresh.js
 * is its runtime). Added at the end of the module:
 *
 * - `sign(fn, key, reset, hooks)` for each top-level function that calls
 *   hooks: `key` lists the calls in order, each with what it is assigned to
 *   and, for useState and useReducer, the initial state
 *   (`useState{[n, setN](0)}`); `hooks` returns the custom hooks it calls,
 *   whose keys count as part of its key. `reset` is `// @refresh reset`.
 * - `register(component, id)` for each component the file declares: a
 *   function or a class with a capitalized name, a function handed to
 *   memo(), forwardRef() or another wrapper, and a wrapper's result the file
 *   uses as a tag.
 * - The module accepting its own update, when every export may be a
 *   component (refresh.js checks the values it exports).
 *
 * The rules are React's babel plugin's (react-refresh/babel, not a
 * dependency here), with classes registered too, so that an edited class
 * mounts again with its new code.
 */

/** The module refresh.js is imported as; what-react's Vite plugin resolves it. */
export const REFRESH_RUNTIME = 'virtual:what-react-refresh';

const MIXED_MODULE = 'what-react/mixed';
const HOOK_RE = /^use[A-Z]/;
const BUILTIN_HOOKS = new Set([
  'useState', 'useReducer', 'useEffect', 'useLayoutEffect', 'useInsertionEffect', 'useMemo', 'useCallback',
  'useRef', 'useContext', 'useImperativeHandle', 'useDebugValue', 'useId', 'useDeferredValue', 'useTransition',
  'useSyncExternalStore', 'useFormStatus', 'useFormState', 'useActionState', 'useOptimistic', 'useEffectEvent',
]);
const ELEMENT_CALLS = new Set(['createElement', 'jsx', 'jsxs', 'jsxDEV']);

const isComponentName = (name) => /^[A-Z]/.test(name);

/**
 * Add Fast Refresh to the parsed module `ast` (of `code`), whose id is
 * `moduleId` (its path from the root). Returns false, changing nothing, when
 * the module declares no component.
 * @param {any} babel
 * @param {any} ast
 * @param {{ code: string, moduleId: string }} options
 */
export function addRefresh(babel, ast, { code, moduleId }) {
  const t = babel.types;
  const program = ast.program;
  /** @type {any} */
  let programPath = null;
  babel.traverse(ast, { Program(p) { programPath = p; p.stop(); } });
  const text = (node) => (node != null && typeof node.start === 'number' && typeof node.end === 'number' ? code.slice(node.start, node.end) : '');
  const reset = (ast.comments || []).some((c) => /@refresh reset\b/.test(c.value));

  // What a mixed React file's lowered JSX calls (lowerJsx): its element
  // function, and the wrapper of each native component it renders.
  const elementCallees = new Set(ELEMENT_CALLS);
  let nativeCallee = null;
  for (const node of program.body) {
    if (!t.isImportDeclaration(node) || node.source.value !== MIXED_MODULE) continue;
    for (const s of node.specifiers) {
      if (!t.isImportSpecifier(s)) continue;
      const imported = s.imported.name ?? s.imported.value;
      if (imported === 'createElement') elementCallees.add(s.local.name);
      else if (imported === 'nativeRef') nativeCallee = s.local.name;
    }
  }

  // The hooks each function calls, and the names the file uses as tags.
  /** @type {Map<any, Array<{ name: string, key: string, callee: any, outer: boolean }>>} */
  const hookCalls = new Map();
  const tags = new Set();
  babel.traverse(ast, {
    JSXOpeningElement(p) {
      let n = p.node.name;
      while (t.isJSXMemberExpression(n)) n = n.object;
      if (t.isJSXIdentifier(n)) tags.add(n.name);
    },
    CallExpression(p) {
      const callee = p.node.callee;
      const name = t.isIdentifier(callee) ? callee.name : t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property) ? callee.property.name : null;
      if (name === null) return;
      if (ELEMENT_CALLS.has(name) || (t.isIdentifier(callee) && elementCallees.has(name))) {
        const first = p.node.arguments[0];
        if (t.isIdentifier(first)) tags.add(first.name);
        return;
      }
      if (!HOOK_RE.test(name)) return;
      const fn = p.getFunctionParent();
      if (fn === null) return;
      let key = t.isVariableDeclarator(p.parent) && p.parent.init === p.node ? text(p.parent.id) : '';
      const args = p.node.arguments;
      if (name === 'useState' && args.length > 0) key += '(' + text(args[0]) + ')';
      else if (name === 'useReducer' && args.length > 1) key += '(' + text(args[1]) + ')';
      // A custom hook the module's code reaches by name (an import, a
      // top-level function): its own signature joins this one's.
      let root = callee;
      while (t.isMemberExpression(root)) root = root.object;
      const binding = t.isIdentifier(root) ? p.scope.getBinding(root.name) : undefined;
      const outer = binding === undefined || binding.scope.path.isProgram();
      const calls = hookCalls.get(fn.node) || [];
      calls.push({ name, key, callee, outer });
      hookCalls.set(fn.node, calls);
    },
  });

  // Whether the function `fn` makes elements: JSX, or the call the JSX of a
  // mixed React file was lowered to.
  const rendersElements = (fn) => {
    let found = false;
    t.traverseFast(fn.body, (n) => {
      if (found) return;
      if (n.type === 'JSXElement' || n.type === 'JSXFragment') found = true;
      else if (t.isCallExpression(n)) {
        const callee = n.callee;
        const name = t.isIdentifier(callee) ? callee.name : t.isMemberExpression(callee) && !callee.computed && t.isIdentifier(callee.property) ? callee.property.name : null;
        if (name !== null && (ELEMENT_CALLS.has(name) || (t.isIdentifier(callee) && elementCallees.has(name)))) found = true;
      }
    });
    return found;
  };

  // Each registration: what to register (an expression), under which name.
  // `fresh`: a component with no name, which mounts fresh on every edit.
  /** @type {Array<{ value: any, name: string, fn: any, fresh?: boolean }>} */
  const registered = [];
  /** @type {any[]} */
  const handles = [];
  const handle = () => {
    const id = programPath.scope.generateUidIdentifier('c');
    handles.push(id);
    return id;
  };

  // React's findInnerComponents: the components inside a top-level
  // initializer `path` that `name` is declared with.
  const findInner = (name, path) => {
    const node = path.node;
    if (t.isIdentifier(node)) return isComponentName(node.name); // registered where it is declared
    if (t.isArrowFunctionExpression(node) || t.isFunctionExpression(node)) {
      if (t.isArrowFunctionExpression(node.body)) return false;
      const id = handle();
      // `(0, fn)`: an anonymous function keeps no name of the handle's
      // (forwardRef names a component after the function it is given).
      path.replaceWith(t.assignmentExpression('=', id, node.id == null ? t.sequenceExpression([t.numericLiteral(0), node]) : node));
      registered.push({ value: t.cloneNode(id), name, fn: node });
      return true;
    }
    if (t.isCallExpression(node)) {
      const args = path.get('arguments');
      const callee = node.callee;
      if (args.length === 0 || !(t.isIdentifier(callee) || t.isMemberExpression(callee))) return false;
      return findInner(name + '$' + text(callee), args[0]);
    }
    return false;
  };

  const declare = (id, fn) => {
    if (id != null && isComponentName(id.name)) registered.push({ value: t.identifier(id.name), name: id.name, fn });
  };

  for (const statementPath of programPath.get('body')) {
    const statement = statementPath.node;
    let declPath = statementPath;
    if (t.isExportNamedDeclaration(statement) || t.isExportDefaultDeclaration(statement)) {
      if (statement.declaration == null) continue;
      declPath = statementPath.get('declaration');
    }
    const decl = declPath.node;
    if (t.isExportDefaultDeclaration(statement) && (t.isArrowFunctionExpression(decl) || t.isFunctionExpression(decl) || (t.isFunctionDeclaration(decl) && decl.id == null))) {
      if (hookCalls.has(decl) || rendersElements(decl)) {
        // `export default () => …`, `export default function () {}`: a
        // component with no name, which React keeps no state for (it mounts
        // fresh on every edit). Registered all the same, so that what renders
        // it (a native file's island, refresh.js _hotIdentity) knows its new
        // version as it: only it mounts again. A declaration is named, which
        // keeps it hoisted.
        if (t.isFunctionDeclaration(decl)) {
          decl.id = programPath.scope.generateUidIdentifier('default');
          registered.push({ value: t.identifier(decl.id.name), name: '%default', fn: decl, fresh: true });
        } else {
          const id = handle();
          declPath.replaceWith(t.assignmentExpression('=', id, t.sequenceExpression([t.numericLiteral(0), decl])));
          registered.push({ value: t.cloneNode(id), name: '%default', fn: decl, fresh: true });
        }
      }
    } else if (t.isFunctionDeclaration(decl)) declare(decl.id, decl);
    else if (t.isClassDeclaration(decl)) declare(decl.id, null);
    else if (t.isVariableDeclaration(decl)) {
      for (const d of declPath.get('declarations')) {
        const id = d.node.id;
        const init = d.get('init');
        if (!t.isIdentifier(id) || init.node == null) continue;
        const value = init.node;
        if (nativeCallee !== null && t.isCallExpression(value) && t.isIdentifier(value.callee, { name: nativeCallee }) && t.isStringLiteral(value.arguments[1])) {
          // The wrapper of a native component a React tag renders (lowerJsx):
          // one instance across edits, so the native component keeps its state.
          registered.push({ value: t.identifier(id.name), name: '%native ' + value.arguments[1].value, fn: null });
          continue;
        }
        if (!isComponentName(id.name)) continue;
        if (t.isArrowFunctionExpression(value) || t.isFunctionExpression(value) || t.isClassExpression(value)) {
          declare(id, t.isClassExpression(value) ? null : value);
        } else if (t.isCallExpression(value)) {
          const callee = value.callee;
          // An import: `const X = require(...)`, `import(...)`.
          if (t.isImport(callee) || (t.isIdentifier(callee) && /^(?:require|import)/.test(callee.name))) continue;
          if (findInner(id.name, init) || tags.has(id.name)) declare(id, null);
        } else if (t.isTaggedTemplateExpression(value) && tags.has(id.name)) {
          declare(id, null);
        }
      }
    } else if (t.isExportDefaultDeclaration(statement) && t.isCallExpression(decl)) {
      // export default memo(...), export default connect(...)(Foo)
      if (findInner('%default', declPath)) {
        const id = handle();
        declPath.replaceWith(t.assignmentExpression('=', id, declPath.node));
        registered.push({ value: t.cloneNode(id), name: '%default', fn: null });
      }
    }
  }
  if (registered.length === 0) return false;

  // The signatures: of each registered function, of each top-level function
  // (a custom hook) that calls hooks, and, in a file marked
  // `// @refresh reset`, of every component.
  /** @type {Map<string, { value: any, fn: any, fresh?: boolean }>} */
  const signed = new Map();
  for (const r of registered) {
    const source = r.value.name;
    if ((r.fn !== null && hookCalls.has(r.fn)) || ((reset || r.fresh === true) && !signed.has(source))) signed.set(source, { value: r.value, fn: r.fn, fresh: r.fresh === true });
  }
  for (const statement of program.body) {
    const decl = t.isExportNamedDeclaration(statement) || t.isExportDefaultDeclaration(statement) ? statement.declaration : statement;
    if (t.isFunctionDeclaration(decl) && decl.id && hookCalls.has(decl) && !signed.has(decl.id.name)) {
      signed.set(decl.id.name, { value: t.identifier(decl.id.name), fn: decl });
    } else if (t.isVariableDeclaration(decl)) {
      for (const d of decl.declarations) {
        if (t.isIdentifier(d.id) && hookCalls.has(d.init) && !signed.has(d.id.name)) signed.set(d.id.name, { value: t.identifier(d.id.name), fn: d.init });
      }
    }
  }

  const ns = programPath.scope.generateUidIdentifier('refresh');
  const call = (method, args) => t.expressionStatement(t.callExpression(t.memberExpression(t.cloneNode(ns), t.identifier(method)), args));
  const footer = [];
  if (handles.length > 0) footer.push(t.variableDeclaration('var', handles.map((id) => t.variableDeclarator(t.cloneNode(id)))));
  for (const { value, fn, fresh } of signed.values()) {
    const calls = fn !== null ? hookCalls.get(fn) || [] : [];
    const custom = calls.filter((c) => !BUILTIN_HOOKS.has(c.name));
    const args = [t.cloneNode(value), t.stringLiteral(calls.map((c) => `${c.name}{${c.key}}`).join('\n'))];
    // A hook the module cannot name (a parameter, a local): mounted again on every edit.
    const resets = reset || fresh === true || custom.some((c) => !c.outer);
    const named = custom.filter((c) => c.outer);
    if (resets || named.length > 0) args.push(t.booleanLiteral(resets));
    if (named.length > 0) args.push(t.arrowFunctionExpression([], t.arrayExpression(named.map((c) => t.cloneNode(c.callee, true)))));
    footer.push(call('sign', args));
  }
  for (const r of registered) footer.push(call('register', [t.cloneNode(r.value), t.stringLiteral(`${moduleId} ${r.name}`)]));

  // A refresh boundary: every export may be a component. A module that
  // exports anything else hands the update to the modules that import it.
  if (exportsOnlyComponents(t, program)) {
    const hot = () => t.memberExpression(t.metaProperty(t.identifier('import'), t.identifier('meta')), t.identifier('hot'));
    const url = t.memberExpression(t.metaProperty(t.identifier('import'), t.identifier('meta')), t.identifier('url'));
    const accepted = t.callExpression(t.memberExpression(t.cloneNode(ns), t.identifier('accept')), [hot(), t.stringLiteral(moduleId), url]);
    footer.push(t.ifStatement(hot(), t.expressionStatement(t.callExpression(t.memberExpression(hot(), t.identifier('accept')), [accepted]))));
  }

  program.body.push(...footer);
  program.body.unshift(t.importDeclaration([t.importNamespaceSpecifier(ns)], t.stringLiteral(REFRESH_RUNTIME)));
  return true;
}

// Whether every name `program` exports may be a component: capitalized, or
// the default export. `export *` is left to refresh.js, which reads the values.
function exportsOnlyComponents(t, program) {
  let exported = false;
  const ok = (name) => name === 'default' || isComponentName(name);
  for (const node of program.body) {
    if (t.isExportDefaultDeclaration(node)) {
      exported = true;
    } else if (t.isExportAllDeclaration(node)) {
      if (node.exportKind === 'type') continue;
      if (node.exported) return false;
      exported = true;
    } else if (t.isExportNamedDeclaration(node)) {
      if (node.exportKind === 'type') continue;
      const decl = node.declaration;
      if (decl) {
        if (t.isTSTypeAliasDeclaration(decl) || t.isTSInterfaceDeclaration(decl) || (decl.declare === true)) continue;
        const names = t.isVariableDeclaration(decl)
          ? decl.declarations.flatMap((d) => Object.keys(t.getBindingIdentifiers(d.id)))
          : decl.id ? [decl.id.name] : [];
        if (!names.every(ok)) return false;
        exported = exported || names.length > 0;
      }
      for (const s of node.specifiers) {
        if (s.exportKind === 'type') continue;
        if (!ok(s.exported.name ?? s.exported.value)) return false;
        exported = true;
      }
    }
  }
  return exported;
}
