// JSX text, attribute names, static markup checks and namespaces.

import {
  HTML_ENCODINGS,
  INNER_HTML_PROPS,
  MATHML_IN_TEXT_POINTS,
  MATHML_TEXT_INTEGRATION_POINTS,
  SVG_HTML_INTEGRATION_POINTS,
  VOID_ELEMENTS,
  isRefusedAttr,
  isUnsafeUrl,
  isUrlAttr,
  attributeName,
  rawTextHazard,
  FIELD_PROPS,
  FIELD_TAGS,
  ATTRIBUTE_VALUE_TYPES,
} from '../tables/markup-rules.js';
import { t } from './types.js';
import { codedCompileError } from './compile-error.js';
import { isEventAttrName } from './event-attributes.js';

// Normalize JSX text per React/Babel rules:
//  - Split on newlines, treat tabs as spaces.
//  - For interior lines: trim leading and trailing horizontal whitespace.
//  - For the first line: only trim trailing whitespace.
//  - For the last line: only trim leading whitespace.
//  - Skip lines that are entirely whitespace (don't add a separator space).
//  - Join the remaining non-empty lines with single spaces.
//
// This preserves leading/trailing single-line whitespace that sits next to
// an expression like `{count} items` — without this, the space is eaten and
// the rendered output reads `5items`.
export function normalizeJsxText(value) {
  // Single-line text (no newlines): preserve the original (just tabs->spaces).
  // This keeps the space in cases like `{a} {b}` where the JSXText is " ".
  if (!/[\r\n]/.test(value)) {
    return value.replace(/\t/g, ' ');
  }
  const lines = value.split(/\r\n|\n|\r/);
  let lastNonEmpty = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/[^ \t]/.test(lines[i])) lastNonEmpty = i;
  }
  if (lastNonEmpty === -1) return '';
  let out = '';
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/\t/g, ' ');
    const isFirst = i === 0;
    const isLast = i === lines.length - 1;
    if (!isFirst) line = line.replace(/^ +/, '');
    if (!isLast) line = line.replace(/ +$/, '');
    if (!line) continue;
    if (i !== lastNonEmpty) line += ' ';
    out += line;
  }
  return out;
}

// --- Static markup ---
//
// A tag, attribute or text the source fixes is written into markup as it is:
// the DOM back end's template string, which the browser parses, and the server
// back end's string templates. So the markup rules the runtime applies to a
// value on every path (what-core's markup-rules.js) are applied to a static
// one here, as a compile error where it is written.

export function unsafeMarkup(node, state, message) {
  return codedCompileError(node, state, { code: 'ERR_UNSAFE_STATIC_MARKUP' }, message);
}

/** The JSX name of a tag as written: `div`, `Foo.Bar`, `svg:rect`. */
export function jsxTagName(name) {
  if (t.isJSXMemberExpression(name)) return `${jsxTagName(name.object)}.${name.property.name}`;
  if (t.isJSXNamespacedName(name)) return `${name.namespace.name}:${name.name.name}`;
  return name.name;
}

// `<svg:rect>` is a JSX namespaced name, not an SVG element: markup has no
// namespace prefixes, and an element's namespace comes from where it stands.
export function checkElementName(node, state) {
  const name = node.openingElement.name;
  if (t.isJSXNamespacedName(name)) {
    throw unsafeMarkup(node, state,
      `<${jsxTagName(name)}> is a namespaced tag name, which markup does not have. Write <${name.name.name}> inside <${name.namespace.name}>.`);
  }
}

// A static attribute value: `value` is true for a valueless attribute, else the
// literal, or null/false when it writes nothing.
export function checkStaticAttribute(attr, key, name, value, state) {
  const present = value !== undefined && value !== null && value !== false;
  if (present && isRefusedAttr(key)) {
    throw unsafeMarkup(attr, state, key.toLowerCase() === 'srcdoc'
      ? 'srcdoc is parsed by the browser as a whole document, so escaping cannot make it safe; it is never written.'
      : `${key} replaces the element with its value parsed as markup, so escaping cannot make it safe; it is never written.`);
  }
  if (typeof value === 'string' && isUrlAttr(key) && isUnsafeUrl(value)) {
    throw unsafeMarkup(attr, state,
      `${key}=${JSON.stringify(value)} uses a javascript:, vbscript: or data: URL, which is never written.`);
  }
  if (present && INNER_HTML_PROPS.has(name)) {
    throw unsafeMarkup(attr, state,
      `${name} takes { __html: trustedString }, never a string, so markup cannot reach the page by accident.`);
  }
}

// Static text inside a <script> or <style>, which is written as it is: it must
// not hold a sequence that ends the element (what-core's rawTextHazard).
export function checkStaticRawText(node, tag, text, state) {
  if (rawTextHazard(tag, text)) {
    throw unsafeMarkup(node, state, tag === 'script'
      ? `the text of a <script> is written as it is, so it cannot contain "</" or "<!--", which can end the element. Write "<\\/" and "\\x3C!--" in a string, or pass the code as dangerouslySetInnerHTML={{ __html }}.`
      : `the text of a <style> is written as it is, so it cannot contain "</", which can end the element. Write "<\\/" in a string instead.`);
  }
}

export function isVoidHtmlElement(name) {
  return VOID_ELEMENTS.has(String(name).toLowerCase());
}

export function getAttributeValue(value) {
  if (!value) return t.booleanLiteral(true);
  if (t.isJSXExpressionContainer(value)) return value.expression;
  if (t.isStringLiteral(value)) return value;
  return t.stringLiteral(value.value || '');
}

// Is this attribute overwritten by a later one naming the same DOM property?
//
// `<div id={a} id="b"/>` is legal JSX and means id="b": the last writer of a
// name wins, exactly as it does in the object literal the h() spelling
// builds. The template could not express that, because a repeated attribute
// in an HTML string keeps the FIRST value and a dynamic attribute is applied
// after the template regardless of where it was written. Dropping the
// shadowed one leaves a single writer per name, so written order decides.
//
// A later SPREAD never shadows: it overrides only the names it actually
// carries, which is not knowable here and is handled by ordering instead.
export function isShadowedAttr(attributes, index) {
  const name = writerName(getAttrName(attributes[index]));
  for (let i = index + 1; i < attributes.length; i += 1) {
    const later = attributes[i];
    if (t.isJSXSpreadAttribute(later)) continue;
    if (writerName(getAttrName(later)) === name) return true;
  }
  return false;
}

// The DOM property an attribute writes: its alias's (`className` is
// `class`), an event's in lower case (`onClick` and `onclick` are one
// listener, as the runtime binds them).
function writerName(name) {
  return isEventAttrName(name) && !name.includes('|') ? name.toLowerCase() : attributeName(name);
}

// Safely extract attribute name, handling JSXNamespacedName (e.g., client:idle, bind:value)
export function getAttrName(attr) {
  if (t.isJSXNamespacedName(attr.name)) {
    return `${attr.name.namespace.name}:${attr.name.name.name}`;
  }
  return typeof attr.name.name === 'string' ? attr.name.name : String(attr.name.name);
}

// The key half of a prop in an emitted object literal. A JSX attribute name is
// frequently NOT a valid JavaScript identifier — `data-x`, `aria-label` and
// every namespaced name contain characters an identifier cannot — so anything
// that does not match has to be quoted.
//
// Babel's builders do not validate identifier names. A dash produces invalid
// generated code unless the key is emitted as a string literal.
export function propKey(name) {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) ? t.identifier(name) : t.stringLiteral(name);
}

// Whether the attribute at `index` is a form field's value, checked or
// default (an input's, a textarea's or a select's). The template's attribute
// is the field's default, which no value is written to, and a textarea's or a
// select's default is no attribute at all, so these are set by the runtime's
// field setters (render.js setValue, setChecked, setProp). An input whose
// static type makes its value an attribute (a checkbox, a button) keeps it.
export function isFieldProp(tagName, attributes, index) {
  if (!FIELD_TAGS.has(tagName)) return false;
  const name = getAttrName(attributes[index]);
  if (!FIELD_PROPS.has(name)) return false;
  if (tagName !== 'input' || (name !== 'value' && name !== 'defaultValue')) return true;
  const type = attributes.find((a) => !t.isJSXSpreadAttribute(a) && getAttrName(a) === 'type');
  return !(type && t.isStringLiteral(type.value) && ATTRIBUTE_VALUE_TYPES.has(type.value.value.toLowerCase()));
}

// Check if a JSX child is static (no expressions, nothing a runtime setter writes)
export function isStaticChild(child) {
  if (t.isJSXText(child)) return true;
  if (t.isJSXExpressionContainer(child)) return false;
  if (t.isJSXElement(child)) {
    const el = child.openingElement;
    if (isComponentElement(child)) return false;
    for (const [i, attr] of el.attributes.entries()) {
      if (t.isJSXSpreadAttribute(attr)) return false;
      const value = attr.value;
      if (t.isJSXExpressionContainer(value)) return false;
      if (isFieldProp(el.name.name, el.attributes, i)) return false;
    }
    return child.children.every(isStaticChild);
  }
  return false;
}

// Check if an attribute value is dynamic
export function isDynamicAttr(attr) {
  if (t.isJSXSpreadAttribute(attr)) return true;
  if (!attr.value) return false;
  return t.isJSXExpressionContainer(attr.value);
}

// --- Element namespaces ---
//
// What a template parses as depends on where its root sits: under <svg> an
// element is SVG and under <math> it is MathML, except where the HTML parser
// switches back to HTML (its integration points):
//   - the children of SVG <foreignObject>, <desc> and <title>;
//   - the children of MathML <annotation-xml> whose encoding is text/html or
//     application/xhtml+xml;
//   - the children of the MathML token elements <mi>, <mo>, <mn>, <ms> and
//     <mtext>, apart from <mglyph> and <malignmark>, which stay MathML.
// A JSX tree is split into several templates (each dynamic child's JSX becomes
// a root of its own), and by the time a nested root is lowered its enclosing
// JSX is gone, so every element of a tree is annotated with its namespace
// (`_whatNs`) before the tree is lowered.
//
// A root with no JSX around it is placed by its tag: an element that exists
// only in SVG or only in MathML is in that namespace; anything else,
// including the names both share with HTML (a, title, script, style), is HTML.
const SVG_ONLY_TAGS = new Set([
  'animate', 'animateMotion', 'animateTransform', 'circle', 'clipPath', 'defs', 'desc',
  'ellipse', 'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite',
  'feConvolveMatrix', 'feDiffuseLighting', 'feDisplacementMap', 'feDistantLight',
  'feDropShadow', 'feFlood', 'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR', 'feGaussianBlur',
  'feImage', 'feMerge', 'feMergeNode', 'feMorphology', 'feOffset', 'fePointLight',
  'feSpecularLighting', 'feSpotLight', 'feTile', 'feTurbulence', 'filter', 'foreignObject',
  'g', 'image', 'line', 'linearGradient', 'marker', 'mask', 'metadata', 'mpath', 'path',
  'pattern', 'polygon', 'polyline', 'radialGradient', 'rect', 'set', 'stop', 'switch',
  'symbol', 'text', 'textPath', 'tspan', 'use', 'view',
]);
const MATHML_ONLY_TAGS = new Set([
  'annotation', 'annotation-xml', 'maction', 'menclose', 'merror', 'mfenced', 'mfrac', 'mi',
  'mmultiscripts', 'mn', 'mo', 'mover', 'mpadded', 'mphantom', 'mprescripts', 'mroot', 'mrow',
  'ms', 'mspace', 'msqrt', 'mstyle', 'msub', 'msubsup', 'msup', 'mtable', 'mtd', 'mtext', 'mtr',
  'munder', 'munderover', 'semantics',
]);


// The context an element's children are parsed in. 'mathtext' is the inside of
// a MathML token element: HTML, except for the two MathML-only names above.
function childContext(own, tag, attributes) {
  if (own === 'svg') return SVG_HTML_INTEGRATION_POINTS.has(tag) ? 'html' : 'svg';
  if (own !== 'math') return own;
  if (MATHML_TEXT_INTEGRATION_POINTS.has(tag)) return 'mathtext';
  if (tag === 'annotation-xml') {
    const encoding = attributes.find(a => t.isJSXAttribute(a) && getAttrName(a) === 'encoding');
    if (encoding && t.isStringLiteral(encoding.value) && HTML_ENCODINGS.has(encoding.value.value.toLowerCase())) {
      return 'html';
    }
  }
  return 'math';
}

// A component placed in SVG or MathML, or in HTML inside one of them (an
// integration point), also gets `_whatPlacedNs` (1 SVG, 2 MathML, 0 HTML):
// what-core creates a tag held in a binding below it that SVG and HTML both
// name in that namespace (render.js _$inNs).
export function annotateNamespaces(root) {
  const visit = (node, ns, foreign = false) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, ns, foreign);
      return;
    }
    if (node.type === 'JSXElement') {
      const name = node.openingElement.name;
      if (t.isJSXIdentifier(name) && !isComponent(name.name)) {
        const tag = name.name;
        const own = tag === 'svg' ? 'svg'
          : tag === 'math' ? 'math'
            : ns === 'mathtext' ? (MATHML_IN_TEXT_POINTS.has(tag) ? 'math' : 'html')
              : ns !== null ? ns
                : SVG_ONLY_TAGS.has(tag) ? 'svg'
                  : MATHML_ONLY_TAGS.has(tag) ? 'math'
                    : 'html';
        node._whatNs = own;
        const inner = childContext(own, tag, node.openingElement.attributes);
        const within = foreign || own === 'svg' || own === 'math';
        visit(node.openingElement.attributes, inner, within);
        visit(node.children, inner, within);
      } else {
        // A component renders its children where it stands.
        node._whatNs = ns;
        if (ns === 'svg' || ns === 'math') node._whatPlacedNs = ns === 'svg' ? 1 : 2;
        else if (foreign) node._whatPlacedNs = 0;
        visit(node.openingElement.attributes, ns, foreign);
        visit(node.children, ns, foreign);
      }
      return;
    }
    if (node.type === 'JSXFragment') {
      node._whatNs = ns;
      visit(node.children, ns, foreign);
      return;
    }
    for (const key of t.VISITOR_KEYS[node.type] || []) visit(node[key], ns, foreign);
  };
  visit(root, null);
}

export function isComponent(name) {
  return /^[A-Z]/.test(name);
}

export function isComponentElement(el) {
  const name = el.openingElement ? el.openingElement.name : el.name;
  if (t.isJSXMemberExpression(name)) return true;
  return t.isJSXIdentifier(name) && isComponent(name.name);
}
