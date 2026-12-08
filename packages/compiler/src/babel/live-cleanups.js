// Live values captured in effect cleanups and cleanup diagnostics.

import { t } from './types.js';
import { helper } from './generated-names.js';
import { isComponentFunction, notWritten, propertyName, importedWhatName, componentName } from './what-imports.js';
import { stateAccessors, propReader, recordBuildDiagnostic, warnedReadOnce } from './live-analysis.js';
import { isRowFunction } from './component-analysis.js';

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
function keepCleanupValues(fnPath, state) {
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

function warnLiveCleanup(fnPath, state) {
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

export { keepCleanupValues, warnLiveCleanup };
