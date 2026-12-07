// Templates of compiled JSX: parsed once, cloned for every instance. Part of
// the renderer (../render.js).

import { __DEV__ } from '../reactive.js';
import { _thrownMessage } from '../diagnostics.js';
import { SVG_TAG } from '../vnode-renderer.js';
import { NAMESPACES, MATH_TAG } from './namespace.js';

// --- Templates ---
// A template is parsed once into a <template> element; every instance is a
// cloneNode(true) of it.
//
// _$template is the compiler's form. It parses on first use, so markup for a
// component that never renders is never parsed and importing a compiled module
// touches no DOM. With `flag` 2 the compiler has wrapped the markup in an <svg>
// or <math> element so that its root parses in that namespace, and the
// template is the wrapper's only child. Table parts (<tr>, <td>, ...) need no
// wrapper: a <template> element parses them where they stand.
//
// The runtime does not detect namespaces itself; the flag is the compiler's
// promise, and a compiler and runtime of the same minor version keep it. Output
// from an older compiler, which relied on detection, has no flag on an SVG or
// MathML root, and in development that throws ERR_TEMPLATE_NAMESPACE rather
// than rendering the root as an unknown HTML element.

function invalidNesting(root) {
  const nodes = [...root.childNodes];
  const name = (node) => (node ? node.nodeName.toLowerCase() : 'that element');
  const inner = nodes.find((node, i) => i > 0 && node.nodeType === 1);
  return Object.assign(
    new Error(_thrownMessage('ERR_INVALID_HTML_NESTING',
      `<${name(nodes[0])}> cannot contain <${name(inner)}>: ` +
      'the HTML parser closed the outer tag early, so the rendered tree does not match your JSX.')),
    { code: 'ERR_INVALID_HTML_NESTING' },
  );
}

export function parseTemplate(html, unwrap) {
  const t = document.createElement('template');
  t.innerHTML = html;
  const root = unwrap ? /** @type {Node} */ (t.content.firstChild) : t.content;
  // The compiler emits exactly one root per template. More than one top-level
  // node means the parser restructured invalid nesting (`<p>a<div>b</div></p>`
  // becomes four nodes), and the compiled node walk would die on a null
  // firstChild inside generated code. Dev-only: production markup is known-good
  // and this is on the first-render path. So is an HTML-parsed root that names
  // an SVG or MathML element (see _$template).
  if (__DEV__) {
    if (root.childNodes.length !== 1) throw invalidNesting(root);
    if (!unwrap) checkTemplateRoot(/** @type {Node} */ (root.firstChild));
  }
  return /** @type {Node} */ (root.firstChild);
}

export function _$template(html, flag) {
  /** @type {Node | null} */
  let node = null;
  return () => (node === null ? (node = parseTemplate(html, flag === 2)) : node).cloneNode(true);
}

function checkTemplateRoot(node) {
  // An SVG or MathML name the HTML parser took as an unknown HTML element.
  if (node.nodeType !== 1 || node.namespaceURI !== NAMESPACES[0] || !(SVG_TAG.test(node.localName) || MATH_TAG.test(node.localName))) return;
  throw Object.assign(new Error(_thrownMessage('ERR_TEMPLATE_NAMESPACE',
    `The template for <${node.localName}> has no namespace flag, so its root would render ` +
    'as an unknown HTML element instead of SVG or MathML. Compiled output like this comes from a ' +
    'what-compiler older than this runtime: compiler and runtime versions move together, so ' +
    'recompile it with the what-compiler release that matches what-framework.',
  )), { code: 'ERR_TEMPLATE_NAMESPACE' });
}

// template() and svgTemplate() are the hand-written forms. They parse
// immediately and take the markup as given: template() parses HTML (table
// parts included), svgTemplate() parses SVG.
let _templateWarned = false;
export function template(html) {
  if (__DEV__ && !_templateWarned) {
    _templateWarned = true;
    console.warn(
      '[what] template() is a compiler internal. Use JSX instead. ' +
      'Direct calls with user input can lead to XSS vulnerabilities.'
    );
  }
  const node = parseTemplate(html.trim(), false);
  return () => node.cloneNode(true);
}

// A complete <svg> element parses in the SVG namespace by itself; an inner SVG
// element (path, circle, g, ...) is parsed inside an <svg> wrapper and extracted.
export function svgTemplate(html) {
  const trimmed = html.trim();
  const node = /^<svg[\s/>]/i.test(trimmed)
    ? parseTemplate(trimmed, false)
    : parseTemplate(`<svg>${trimmed}</svg>`, true);
  return () => node.cloneNode(true);
}
