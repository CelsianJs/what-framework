import { attrOf, styleText } from './markup.js';

export const VOID = new Set('area base br col embed hr img input keygen link meta param source track wbr'.split(' '));
export const RAW = new Set(['script', 'style']);
const EXCLUDED = new Set(['key', 'ref', 'children', 'suppressHydrationWarning', 'suppressContentEditableWarning', 'dangerouslySetInnerHTML', 'defaultChecked', 'defaultValue']);
const ESCAPED = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;' };
const SPECIAL = /[&<>"']/;
const escapeCharacter = (char) => ESCAPED[char];
export const escape = (value) => {
  const text = String(value);
  return SPECIAL.test(text) ? text.replace(/[&<>"']/g, escapeCharacter) : text;
};
const URL_ATTRIBUTES = new Set(['src', 'href', 'action', 'formAction', 'xlink:href']);
// Whether a prop's name writes no attribute (a handler, a prop React keeps
// for itself, a name that is not an attribute's), by name, as React caches
// the names it has checked; bounded, as a page's props can be anything.
const skipped = new Map();
function skips(name) {
  let skip = skipped.get(name);
  if (skip === undefined) {
    skip = EXCLUDED.has(name) || /^on/i.test(name) || !/^[a-zA-Z_:][a-zA-Z0-9_.:-]*$/.test(name);
    if (skipped.size < 1024) skipped.set(name, skip);
  }
  return skip;
}

export function attributes(tag, props, svg) {
  let html = '';
  for (const name in props) {
    const value = props[name];
    if (typeof value === 'string' && (name === 'className' || name === 'id' || name === 'aria-hidden')) {
      html += (name === 'className' ? ' class="' : name === 'id' ? ' id="' : ' aria-hidden="') + escape(value) + '"';
      continue;
    }
    if (name === 'style') {
      if (value != null && typeof value !== 'object') throw new Error('The style prop expects an object.');
      const css = value == null ? '' : styleText(value);
      if (css) html += ' style="' + escape(css) + '"';
      continue;
    }
    if (name === 'children' || value == null || typeof value === 'function' || skips(name)) continue;
    const attr = attrOf(name, value, tag, svg);
    if (attr === null) continue;
    const [key, text] = attr;
    const safe = URL_ATTRIBUTES.has(key)
      // eslint-disable-next-line no-control-regex -- blocks leading control chars in javascript: URLs
      && /^[\u0000-\u0020]*j[\r\n\t]*a[\r\n\t]*v[\r\n\t]*a[\r\n\t]*s[\r\n\t]*c[\r\n\t]*r[\r\n\t]*i[\r\n\t]*p[\r\n\t]*t[\r\n\t]*:/i.test(String(text))
      ? "javascript:throw new Error('React has blocked a javascript: URL as a security precaution.')" : text;
    html += ' ' + key + '="' + (safe === true ? '' : escape(safe)) + '"';
  }
  return html;
}

export function safeRaw(tag, text) {
  return tag === 'style'
    ? text.replace(/<\/?style/gi, (match) => match.replace(/s/i, (letter) => letter === 'S' ? '\\53 ' : '\\73 '))
    : text.replace(/<\/?script/gi, (match) => match.replace(/s/i, (letter) => letter === 'S' ? '\\u0053' : '\\u0073'));
}

/** @param {any} [children] */
export function resourceMarkup(tag, props, children) {
  const text = String(children ?? props.children ?? '');
  return '<' + tag + attributes(tag, props, false)
    + (VOID.has(tag) ? '/>' : '>' + (RAW.has(tag) ? safeRaw(tag, text) : escape(text)) + '</' + tag + '>');
}
