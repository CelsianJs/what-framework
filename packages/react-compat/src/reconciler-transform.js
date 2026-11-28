/**
 * what-react/reconciler-transform — a package that bundles its own copy of
 * React's reconciler (react-three-fiber 9 inlines react-reconciler in its
 * build, @react-pdf/reconciler ships one per React version) never imports
 * `react-reconciler`, so the alias cannot reach it: that copy would render
 * what-react's components with React's hooks dispatcher, and every hook
 * would fail. This rewrites such a module so the copy hands its host config
 * to what-react's reconciler instead. Used by the Vite plugin
 * (vite-plugin.js) and by Node's module hooks in the tests.
 *
 * React builds the reconciler as one factory, `module.exports = function
 * ($$$config) { ... }`, which a bundler keeps as `X.exports = function (c) {`
 * (production, development, and React 18's named `function n(c)`). The
 * first statement of each such factory whose body has the reconciler's API
 * in it becomes `return <what-react's reconciler>(c);`, and the module
 * imports `react-reconciler` (aliased to what-react's). The rest of the copy
 * is left in place, unreachable.
 */

const FACTORY = /\.exports\s*=\s*function\s*[\w$]*\s*\(\s*([\w$]+)\s*\)\s*\{/g;
// Names only React's reconciler factory returns, all of them.
const API = ['createContainer', 'updateContainer', 'injectIntoDevTools', 'getPublicRootInstance'];
const NAME = '__whatReactReconciler';

/**
 * `code` with each bundled reconciler factory replaced, or null when it has
 * none. `esm`: the module is an ES module (it imports what-react's
 * reconciler), else CommonJS (it requires it).
 * @param {string} code
 * @param {boolean} esm
 * @returns {string | null}
 */
export function replaceBundledReconciler(code, esm) {
  if (!code.includes('react-reconciler') || !code.includes('injectIntoDevTools')) return null;
  const starts = [];
  for (const match of code.matchAll(FACTORY)) starts.push({ at: /** @type {number} */ (match.index) + match[0].length, param: match[1] });
  if (starts.length === 0) return null;
  let out = '';
  let from = 0;
  let replaced = 0;
  for (let i = 0; i < starts.length; i++) {
    const { at, param } = starts[i];
    const end = i + 1 < starts.length ? starts[i + 1].at : code.length;
    const body = code.slice(at, end);
    if (!API.every((name) => body.includes(name))) continue;
    out += code.slice(from, at) + `return ${NAME}(${param});`;
    from = at;
    replaced++;
  }
  if (replaced === 0) return null;
  out += code.slice(from);
  // An import is hoisted from the end; a require goes first, on the first
  // line: the module's lines stay where its source map has them.
  return esm
    ? `${out}\nimport ${NAME} from 'react-reconciler';\n`
    : `var ${NAME} = require('react-reconciler'); ${NAME} = ${NAME}.default || ${NAME}; ${out}`;
}
