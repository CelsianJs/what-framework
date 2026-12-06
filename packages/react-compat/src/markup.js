/**
 * What an island's server render and its hydration share (server.js,
 * hydrate.js): React's rules for the attributes a
 * host element's props write. A client build carries this file only when it
 * hydrates; server.js, which renders the island's HTML, only on the server
 * (vite-plugin.js stubs it out of a client build).
 */

import { SVG_ATTR_MAP } from './svg-attrs.js';

// --- Attributes ---

const RENAMED = { acceptCharset: 'accept-charset', httpEquiv: 'http-equiv', tabIndex: 'tabindex', crossOrigin: 'crossorigin', xmlnsXlink: 'xmlns:xlink' };

// react-dom 19.3.0's server renderer, measured (test/island-server.test.js):
// the attributes it writes as a boolean (bare, which the browser reads as
// ''), the ones whose true and false are the text "true" and "false", and the
// numbers it leaves out when they are not one.
const BOOLEAN = new Set(('allowFullScreen async autoFocus autoPlay controls default defer disabled disablePictureInPicture disableRemotePlayback '
  + 'formNoValidate hidden inert loop noModule noValidate open playsInline readOnly required reversed scoped seamless itemScope checked multiple muted selected').split(' '));
const BOOLEANISH = new Set(['contentEditable', 'draggable', 'spellCheck', 'value', 'autoReverse', 'externalResourcesRequired', 'focusable', 'preserveAlpha']);
const POSITIVE = new Set(['cols', 'rows', 'size', 'span']);

/** The attribute a prop writes (also what hydration compares, hydrate.js). */
export function attrName(key, svg) {
  if (key === 'className') return 'class';
  if (key === 'htmlFor') return 'for';
  const renamed = RENAMED[key];
  if (renamed !== undefined) return renamed;
  // xlinkHref, xmlLang: the namespaced attribute (xlink:href, xml:lang).
  if (key.length > 4 && key.startsWith('xlink') && key[5] >= 'A' && key[5] <= 'Z') return 'xlink:' + key.slice(5).toLowerCase();
  if (key.length > 3 && key.startsWith('xml') && key[3] >= 'A' && key[3] <= 'Z') return 'xml:' + key.slice(3).toLowerCase();
  return svg ? SVG_ATTR_MAP[key] || key : key;
}

/**
 * What the host prop `key` of a `tag` writes, by React's rules: [attribute,
 * text] (text true: written bare), or null for none. Not `style`, the field
 * state (`value`, `checked` and their defaults) or raw HTML, which have rules
 * of their own. what-server then refuses what it refuses (an event handler's
 * name, an unsafe URL or name).
 */
export function attrOf(key, value, tag, svg) {
  if (value == null || typeof value === 'function' || typeof value === 'symbol') return null;
  const name = attrName(key, svg);
  if (!svg && tag.includes('-')) {
    // A custom element: an object or false is no attribute (React sets an
    // object as a property in the browser), true is ''.
    if (value === false || typeof value === 'object') return null;
    return [name, value === true ? true : String(value)];
  }
  // <option selected> is its select's choice; elsewhere React writes no selected.
  if (key === 'selected' && tag !== 'option') return null;
  if (typeof value === 'boolean') {
    if (BOOLEANISH.has(key) || key.startsWith('data-') || key.startsWith('aria-')) return [name, String(value)];
    // On any other attribute but a boolean one (and download, capture) a boolean writes nothing.
    return value && (BOOLEAN.has(key) || key === 'download' || key === 'capture') ? [name, true] : null;
  }
  if (BOOLEAN.has(key)) {
    return value === '' || value === 0 ? null : key === 'hidden' && value === 'until-found' ? [name, value] : [name, true];
  }
  if (POSITIVE.has(key) ? !(Number(value) >= 1) : (key === 'rowSpan' || key === 'start') && Number.isNaN(Number(value))) return null;
  return [name, String(value)];
}

// React's unitless CSS properties (react-dom 19.3.0 isUnitlessNumber): a
// number is written as it is; any other number gets px.
const UNITLESS = new Set(('animationIterationCount aspectRatio borderImageOutset borderImageSlice borderImageWidth boxFlex boxFlexGroup boxOrdinalGroup '
  + 'columnCount columns flex flexGrow flexPositive flexShrink flexNegative flexOrder gridArea gridRow gridRowEnd gridRowSpan gridRowStart gridColumn '
  + 'gridColumnEnd gridColumnSpan gridColumnStart fontWeight lineClamp lineHeight opacity order orphans scale tabSize widows zIndex zoom fillOpacity '
  + 'floodOpacity stopOpacity strokeDasharray strokeDashoffset strokeMiterlimit strokeOpacity strokeWidth').split(' '));

export function unitless(key) {
  if (UNITLESS.has(key)) return true;
  // Vendor-prefixed: WebkitLineClamp, msFlex, MozBoxFlex.
  const m = /^(?:Webkit|Moz|ms|O)([A-Z].*)$/.exec(key);
  return m !== null && UNITLESS.has(m[1][0].toLowerCase() + m[1].slice(1));
}

/** A style object as the text of a `style` attribute: what the server writes and hydration compares. */
export function styleText(style) {
  let css = '';
  for (const key in style) {
    const value = style[key];
    if (value == null || value === '' || typeof value === 'boolean') continue;
    const name = key[0] === '-' ? key : key.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase()).replace(/^ms-/, '-ms-');
    // React trims every value, a custom property's included.
    const text = typeof value === 'number' && value !== 0 && key[0] !== '-' && !unitless(key) ? value + 'px' : String(value).trim();
    css += (css ? ';' : '') + name + ':' + text;
  }
  return css;
}
