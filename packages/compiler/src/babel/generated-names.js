// Hygienic names and imports introduced by code generation.

import { t } from './types.js';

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
