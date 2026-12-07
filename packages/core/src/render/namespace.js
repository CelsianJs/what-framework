// Namespace context for dynamic tags and compiled component calls.

import { createRoot, _provide, _contextOf } from '../reactive.js';
import { SVG_TAG } from '../vnode-renderer.js';

// The element a tag held in a binding names, in the namespace of where it is
// built. A name only SVG has (`circle`, `clipPath`) is SVG and one only MathML
// has (`mi`) is MathML, wherever it stands, as the compiler places a template
// root by its tag; a name SVG shares with HTML (`a`, `title`, `script`,
// `style`) is in the namespace of its place: compiled JSX gives a component it
// calls in <svg> or <math>, or in HTML inside one, its place's namespace
// (_$inNs), which what the component builds inherits through its owners.
// Anything else is HTML.
export const NAMESPACES = ['http://www.w3.org/1999/xhtml', 'http://www.w3.org/2000/svg', 'http://www.w3.org/1998/Math/MathML'];
export const MATH_TAG = /^(?:math|m(?:action|enclose|error|fenced|frac|i|multiscripts|n|o|over|padded|phantom|prescripts|root|row|s|space|sqrt|style|sub|subsup|sup|table|td|text|tr|under|underover)|annotation(?:-xml)?|semantics)$/i;
// The context key _$inNs provides the namespace under, and whether it ever did.
const PLACED_NS = {};
let placedNs = false;

export function tagElement(tag) {
  const placed = placedNs && /^(?:a|script|style|title)$/i.test(tag) ? _contextOf(PLACED_NS) : null;
  const ns = placed !== null ? placed.get(PLACED_NS) : SVG_TAG.test(tag) ? NAMESPACES[1] : MATH_TAG.test(tag) ? NAMESPACES[2] : null;
  return ns == null ? document.createElement(tag) : document.createElementNS(ns, tag);
}

/**
 * @internal Compiled JSX: `build()`, a component call placed in SVG (`ns` 1),
 * MathML (2), or HTML inside one of them (0), in a scope that tells the tags
 * held in bindings below it which namespace they stand in (tagElement).
 */
export function _$inNs(ns, build) {
  placedNs = true;
  return createRoot(() => {
    _provide(PLACED_NS, NAMESPACES[ns]);
    return build();
  });
}

/**
 * @internal what-react: the namespace compiled JSX placed the code running now
 * in (_$inNs: a component called in <svg> or <math>, or in HTML inside one,
 * and what it builds), or null where it said none.
 */
export function _placedNamespace() {
  const placed = placedNs ? _contextOf(PLACED_NS) : null;
  return placed !== null ? placed.get(PLACED_NS) ?? null : null;
}
