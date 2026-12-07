// Generated from packages/core/src/syntax.js by scripts/generate-import-changes.mjs: edit that file, then run `npm run docs:imports`.
// JSX detection shared by the Babel transforms and the ESTree lint rules.

const metadata = new Set(['parent', 'loc', 'range', 'start', 'end', 'leadingComments', 'trailingComments', 'comments', 'tokens']);

export function hasNode(node, match, visitorKeys) {
  if (node == null || typeof node.type !== 'string') return false;
  if (match(node)) return true;
  const keys = visitorKeys ? visitorKeys[node.type] || [] : Object.keys(node);
  for (const key of keys) {
    if (!visitorKeys && metadata.has(key)) continue;
    const child = node[key];
    if (Array.isArray(child)) {
      for (const item of child) if (hasNode(item, match, visitorKeys)) return true;
    } else if (hasNode(child, match, visitorKeys)) return true;
  }
  return false;
}

const isJsx = (node) => node.type === 'JSXElement' || node.type === 'JSXFragment';

export function containsJsx(node, visitorKeys) {
  return hasNode(node, isJsx, visitorKeys);
}

// The compiler analyzes what the function renders. Translate mode also
// probes expressions that need not be functions.
export function containsJsxInBody(node, visitorKeys, includeExpression = false) {
  return containsJsx(node?.body ?? (includeExpression ? node : null), visitorKeys);
}

// Index of the line ending, or just past the block comment. -1 when a block
// never closes and 0 when no comment starts at the supplied index.
export function commentEnd(source, start) {
  if (source[start] !== '/') return 0;
  if (source[start + 1] === '/') {
    const end = source.indexOf('\n', start);
    return end < 0 ? source.length : end;
  }
  if (source[start + 1] === '*') {
    const end = source.indexOf('*/', start + 2);
    return end < 0 ? -1 : end + 2;
  }
  return 0;
}
