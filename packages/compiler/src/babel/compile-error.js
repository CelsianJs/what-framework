// JSX lowerings receive either Babel's NodePath or a synthetic { node }.
// Use the latter's source node to keep a code frame for nested JSX.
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
