// Generated from scripts/shared/comment-end.js by scripts/generate-import-changes.mjs: edit that file, then run `npm run docs:imports`.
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
