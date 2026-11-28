/**
 * Hot replacement in the dev server: the calls each browser module makes to
 * what-core's hot runtime (what-core src/hot.js, which says what they do),
 * written from the module's own source by a Babel pass that runs before the
 * JSX transform, in development only.
 *
 * What a module does when it changes (its mode):
 * - 'accept': it declares a component, runs nothing but declarations at its
 *   top level, and exports only what can be compared (its components, its
 *   functions and classes, its module-scope values). It replaces itself: its
 *   changed components are built again in place.
 * - 'propagate': it declares no component, or re-exports another module's
 *   names, or exports what cannot be compared (a `let` it assigns again, an
 *   `export default` expression). Its module-scope values are kept, and the
 *   update goes on to the modules that import it.
 * - 'reload': it runs statements at its top level (a mount(), an effect(), a
 *   listener). Running it again would run them twice, so the plugin reloads
 *   the page instead, and the module gets no hot code.
 *
 * Each top-level binding is compared between versions by a signature: its
 * source, with the source of the module's functions and classes it reaches
 * (they are made again by every version, so their text is what can change),
 * and the values it reads at run time: its imports and the module-scope
 * values it reaches, compared by identity (a component by its record). A
 * component is never part of another's signature: it renders through its
 * record. A binding that reads a `let` the module assigns again has no
 * signature (null): it always counts as changed.
 */

const RUNTIME = '_$hot';

// FNV-1a, 32 bits: a version's signature, short enough to write into the module.
function hash(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36) + text.length.toString(36);
}

const COMPONENT_NAME = /^[A-Z]/;

function isFunctionNode(t, node) {
  return t.isFunctionExpression(node) || t.isArrowFunctionExpression(node);
}

// An `await` in a module-scope initializer (top-level await), which cannot
// move into the function a kept value's initializer becomes.
function awaits(t, node) {
  if (node == null || typeof node.type !== 'string') return false;
  if (node.type === 'AwaitExpression' || (node.type === 'ForOfStatement' && node.await)) return true;
  if (t.isFunction(node)) return false;
  for (const key of t.VISITOR_KEYS[node.type] || []) {
    const child = node[key];
    if (Array.isArray(child) ? child.some((c) => awaits(t, c)) : awaits(t, child)) return true;
  }
  return false;
}

function containsJsx(t, node) {
  let found = false;
  t.traverseFast(node, (n) => {
    if (n.type === 'JSXElement' || n.type === 'JSXFragment') found = true;
  });
  return found;
}

const TYPE_ONLY = new Set(['TSTypeAliasDeclaration', 'TSInterfaceDeclaration', 'TSDeclareFunction', 'EmptyStatement']);

// Whether a top-level statement only declares (no code of its own runs).
function declares(t, node) {
  if (TYPE_ONLY.has(node.type)) return true;
  if (t.isImportDeclaration(node) || t.isFunctionDeclaration(node) || t.isClassDeclaration(node) || t.isVariableDeclaration(node)) return true;
  if (t.isTSEnumDeclaration(node) || t.isTSModuleDeclaration(node)) return true;
  if (t.isExportAllDeclaration(node) || t.isExportNamedDeclaration(node)) return node.declaration == null || declares(t, node.declaration);
  if (t.isExportDefaultDeclaration(node)) return true;
  return false;
}

/**
 * The mode of a module's source: 'reload' when it runs statements at its top
 * level, else what the full pass decides. For handleHotUpdate, which sees the
 * new source before Vite transforms it.
 * @param {any} babel @babel/core
 * @param {string} code
 * @param {string} filename
 */
export function runsStatements(babel, code, filename) {
  let ast;
  try {
    ast = babel.parseSync(code, { filename, configFile: false, babelrc: false, parserOpts: { plugins: ['jsx', 'typescript'] } });
  } catch {
    // Vite's transform reports it, in its overlay.
    return false;
  }
  return ast.program.body.some((node) => !declares(babel.types, node));
}

/**
 * The Babel plugin. Options: `file`, the module's path from the project
 * root (for reports); `onMode(mode)`, which hears the module's mode.
 * @param {any} babel
 */
export default function whatHotPlugin(babel) {
  const t = babel.types;

  return {
    name: 'what-hot',
    visitor: {
      Program: {
        enter(path, state) {
          state.hot = analyze(t, path, state.file.code);
          state.opts.onMode?.(state.hot.mode);
        },
        exit(path, state) {
          const hot = state.hot;
          if (hot.mode !== 'reload') emit(t, path, hot, state.opts.file ?? '');
        },
      },
    },
  };
}

function analyze(t, path, code) {
  /** @type {Map<string, any>} */
  const bindings = new Map();
  /** @type {Array<{ exported: string, local: string }>} */
  const exports = [];
  let statements = false;
  let opaque = false;
  let order = 0;

  const add = (name, kind, node, statement, extra) => {
    bindings.set(name, { name, kind, node, statement, order: order++, text: code.slice(node.start, node.end), uses: new Map(), ...extra });
  };

  const declare = (decl, statement) => {
    if (t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl)) {
      if (decl.id == null) return;
      const name = decl.id.name;
      const component = t.isFunctionDeclaration(decl) && COMPONENT_NAME.test(name);
      add(name, component ? 'component' : 'function', decl, statement, { hoisted: true });
      return;
    }
    if (t.isTSEnumDeclaration(decl) || t.isTSModuleDeclaration(decl)) {
      if (t.isIdentifier(decl.id)) add(decl.id.name, 'function', decl, statement, { hoisted: false });
      return;
    }
    if (!t.isVariableDeclaration(decl)) return;
    for (const declarator of decl.declarations) {
      const names = Object.keys(t.getBindingIdentifiers(declarator.id));
      const reassigned = names.some((n) => {
        const binding = path.scope.getBinding(n);
        return binding !== undefined && !binding.constant;
      });
      const init = declarator.init;
      if (t.isIdentifier(declarator.id) && init != null && isFunctionNode(t, init)) {
        const name = declarator.id.name;
        if (reassigned) add(name, 'volatile', declarator, statement);
        else add(name, COMPONENT_NAME.test(name) ? 'component' : 'function', declarator, statement, { hoisted: false });
        continue;
      }
      // A value read with `await` at the top level is made again by every version.
      const waits = init != null && awaits(t, init);
      const kind = reassigned || waits ? 'volatile' : 'keep';
      // A destructured value is kept whole: its names read it again.
      const key = names.join(',');
      for (const n of names) add(n, kind, declarator, statement, { key, declarator, awaits: waits });
    }
  };

  for (const statementPath of path.get('body')) {
    const node = statementPath.node;
    if (!declares(t, node)) {
      statements = true;
      continue;
    }
    if (t.isImportDeclaration(node) || TYPE_ONLY.has(node.type)) continue;
    if (t.isExportAllDeclaration(node)) {
      if (node.exportKind !== 'type') opaque = true;
      continue;
    }
    if (t.isExportNamedDeclaration(node)) {
      if (node.exportKind === 'type') continue;
      if (node.source != null) {
        opaque = true;
        continue;
      }
      if (node.declaration != null) {
        declare(node.declaration, statementPath);
        for (const name of Object.keys(t.getOuterBindingIdentifiers(node.declaration))) exports.push({ exported: name, local: name });
      }
      for (const spec of node.specifiers) {
        if (spec.exportKind === 'type') continue;
        const exported = t.isIdentifier(spec.exported) ? spec.exported.name : spec.exported.value;
        if (t.isExportSpecifier(spec)) exports.push({ exported, local: spec.local.name });
        else opaque = true;
      }
      continue;
    }
    if (t.isExportDefaultDeclaration(node)) {
      const decl = node.declaration;
      if ((t.isFunctionDeclaration(decl) || t.isClassDeclaration(decl)) && decl.id != null) {
        declare(decl, statementPath);
        exports.push({ exported: 'default', local: decl.id.name });
      } else if ((t.isFunctionDeclaration(decl) || isFunctionNode(t, decl)) && containsJsx(t, decl)) {
        add('default', 'component', decl, statementPath, { anonymous: true });
      } else if (t.isIdentifier(decl)) {
        exports.push({ exported: 'default', local: decl.name });
      } else {
        opaque = true;
      }
      continue;
    }
    declare(node, statementPath);
  }

  // Each binding's references to the module's other bindings.
  const byStatement = new Map();
  for (const b of bindings.values()) {
    if (!byStatement.has(b.statement.node)) byStatement.set(b.statement.node, []);
    byStatement.get(b.statement.node).push(b);
  }
  for (const [name, binding] of Object.entries(path.scope.bindings)) {
    const target = bindings.get(name);
    const imported = binding.kind === 'module';
    if (target === undefined && !imported) continue;
    for (const ref of binding.referencePaths) {
      const user = userOf(t, ref, byStatement);
      if (user === null || user.name === name) continue;
      // A component a tag or a value names renders through its record; one
      // called as a function runs as the module wrote it.
      const called = ref.parentPath.isCallExpression({ callee: ref.node });
      const kind = imported ? 'import' : target.kind;
      if (kind === 'component' && !called) continue;
      user.uses.set(name, kind === 'component' ? 'function' : kind);
    }
  }

  const components = [...bindings.values()].filter((b) => b.kind === 'component');
  // An exported component's versions are found by the name it is exported
  // under, so renaming the function keeps its instances.
  for (const { exported, local } of exports) {
    const b = bindings.get(local);
    if (b !== undefined && b.kind === 'component' && b.recordKey === undefined) b.recordKey = exported;
  }
  const exportsComparable = exports.every(({ local }) => {
    const b = bindings.get(local);
    return b !== undefined && b.kind !== 'volatile';
  });
  const mode = statements ? 'reload' : components.length > 0 && !opaque && exportsComparable ? 'accept' : 'propagate';

  for (const b of bindings.values()) {
    if (b.kind === 'volatile') {
      b.sig = null;
      b.deps = [];
      continue;
    }
    const sign = signature(b, bindings);
    b.sig = sign.volatile ? null : hash(sign.text);
    b.deps = sign.deps;
  }
  return { mode, bindings, exports };
}

// The top-level binding whose declaration holds `ref`, or null.
function userOf(t, ref, byStatement) {
  const statement = ref.find((p) => p.parentPath !== null && p.parentPath.isProgram());
  const declared = statement == null ? undefined : byStatement.get(statement.node);
  if (declared === undefined) return null;
  for (const b of declared) {
    if (b.declarator === undefined && b.node.type !== 'VariableDeclarator') return b;
    if (b.node === ref.node || ref.findParent((p) => p.node === b.node) != null) return b;
  }
  return null;
}

// The source a binding's versions are compared by, the run-time values they
// read, and whether one of them is a `let` assigned again.
function signature(b, bindings) {
  const seen = new Set([b.name]);
  const queue = [b];
  const texts = [b.text];
  const deps = new Set();
  let volatile = false;
  while (queue.length > 0) {
    const at = queue.shift();
    for (const [name, kind] of at.uses) {
      if (kind === 'import') {
        deps.add(name);
        continue;
      }
      const used = bindings.get(name);
      if (used === undefined) continue;
      if (kind === 'volatile') {
        volatile = true;
        continue;
      }
      if (kind === 'keep') {
        // A value declared after a kept one is not there yet when it is
        // read: compared as changed.
        if (b.kind === 'keep' && used.order > b.order) volatile = true;
        else deps.add(name);
        continue;
      }
      if (seen.has(name)) continue;
      seen.add(name);
      if (b.kind === 'keep' && !used.hoisted && used.order > b.order) volatile = true;
      texts.push(`${name}=${used.text}`);
      queue.push(used);
    }
  }
  texts.sort();
  return { text: texts.join('\n'), deps: [...deps].sort(), volatile };
}

function uniqueName(path, base) {
  let name = base;
  for (let i = 2; path.scope.hasBinding(name) || path.scope.hasGlobal(name); i++) name = `${base}${i}`;
  return name;
}

function runtimeSource(path) {
  const sources = path.node.body.filter((n) => n.type === 'ImportDeclaration').map((n) => n.source.value);
  const core = sources.some((s) => s === 'what-core' || s.startsWith('what-core/'));
  const framework = sources.some((s) => s === 'what-framework' || s.startsWith('what-framework/'));
  return core && !framework ? 'what-core/hot' : 'what-framework/hot';
}

function emit(t, path, hot, file) {
  const ctx = t.identifier(uniqueName(path, '_$h'));
  const runtime = t.identifier(uniqueName(path, RUNTIME));
  const hotMeta = () => t.memberExpression(t.metaProperty(t.identifier('import'), t.identifier('meta')), t.identifier('hot'));
  const call = (method, args) => t.callExpression(t.memberExpression(ctx, t.identifier(method)), args);
  const depsOf = (b) => t.arrowFunctionExpression([], t.arrayExpression(b.deps.map((d) => t.identifier(d))));
  const sigOf = (b) => (b.sig === null ? t.nullLiteral() : t.stringLiteral(b.sig));
  const accepts = hot.mode === 'accept';

  const head = [
    t.importDeclaration([t.importSpecifier(runtime, t.identifier(RUNTIME))], t.stringLiteral(runtimeSource(path))),
    t.variableDeclaration('const', [t.variableDeclarator(ctx, t.callExpression(runtime, [hotMeta(), t.numericLiteral(accepts ? 1 : 0), t.stringLiteral(file)]))]),
  ];
  // Accepted first, so a version that throws while it runs still hands the
  // next one its update.
  if (accepts) {
    head.push(t.ifStatement(hotMeta(), t.expressionStatement(t.callExpression(t.memberExpression(hotMeta(), t.identifier('accept')), [t.memberExpression(ctx, t.identifier('accept'))]))));
  }
  const after = new Map();
  const later = (statement, node) => {
    if (!after.has(statement)) after.set(statement, []);
    after.get(statement).push(node);
  };
  for (const b of hot.bindings.values()) {
    if (b.kind === 'component') {
      if (b.anonymous) {
        const decl = b.node;
        const fn = t.isFunctionDeclaration(decl) ? t.functionExpression(null, decl.params, decl.body, decl.generator, decl.async) : decl;
        b.statement.node.declaration = call('component', [t.stringLiteral('default'), fn, sigOf(b), depsOf(b)]);
        continue;
      }
      const register = t.expressionStatement(call('component', [t.stringLiteral(b.recordKey ?? b.name), t.identifier(b.name), sigOf(b), depsOf(b)]));
      if (b.hoisted) head.push(register);
      else later(b.statement.node, register);
    }
  }
  const kept = new Set();
  for (const b of hot.bindings.values()) {
    if ((b.kind !== 'keep' && b.kind !== 'volatile') || b.declarator.init == null || kept.has(b.declarator)) continue;
    kept.add(b.declarator);
    if (b.awaits) continue;
    const sig = hot.bindings.get(b.key.split(',')[0]);
    b.declarator.init = call('keep', [t.stringLiteral(b.key), sigOf(sig), sig.kind === 'volatile' ? t.arrowFunctionExpression([], t.arrayExpression([])) : depsOf(sig), t.arrowFunctionExpression([], b.declarator.init)]);
  }
  const tail = [];
  const exported = [];
  for (const { local } of hot.exports) {
    const b = hot.bindings.get(local);
    if (b === undefined || b.kind === 'component') continue;
    if (b.kind === 'function') tail.push(t.expressionStatement(call('fn', [t.stringLiteral(local), sigOf(b), depsOf(b)])));
    exported.push(t.stringLiteral(local));
  }
  tail.push(t.expressionStatement(call('done', [t.arrayExpression(exported)])));

  const body = path.node.body;
  for (const [statement, nodes] of after) body.splice(body.indexOf(statement) + 1, 0, ...nodes);
  let at = 0;
  while (at < body.length && body[at].type === 'ImportDeclaration') at++;
  body.splice(at, 0, ...head);
  body.push(...tail);
}
