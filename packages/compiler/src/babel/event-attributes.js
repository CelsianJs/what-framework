// Event and binding syntax shared by JSX lowering passes.

import { t } from './types.js';

const EVENT_MODIFIERS = new Set(['preventDefault', 'stopPropagation', 'once', 'capture', 'passive', 'self']);
export const EVENT_OPTION_MODIFIERS = new Set(['once', 'capture', 'passive']);

// Warn-once tracking for unknown event modifier segments. Keyed by
// `${filename}::${segment}` so each typo is reported at most once per file
// per compile process. Without the filename in the key, the same typo in
// two different files would silently warn for the first file only —
// problematic in long-running Vite dev servers.
const _unknownModifierWarned = new Set();

export function hasEventModifiers(name, state) {
  // Any `__` in an `on*` attribute is intended as modifier syntax — even
  // if every segment is unknown. Returning false there would emit the
  // attribute as a plain delegated-event property (e.g.
  // `el.$$onclick__totalyWrong = handler`), which never fires. Instead,
  // always route through the modifier-handling branch so the parser can
  // warn about the typo and drop the unknown segments.
  if (!name.includes('__')) return false;
  if (!name.startsWith('on')) return false;
  const parts = name.split('__');
  const tail = parts.slice(1).filter(s => s !== '');
  if (tail.length === 0) return false;
  if (process.env.NODE_ENV !== 'production') {
    const unknown = tail.filter(m => !EVENT_MODIFIERS.has(m));
    const filename = (state && (state.filename || (state.file && state.file.opts && state.file.opts.filename))) || '<unknown>';
    for (const m of unknown) {
      const key = `${filename}::${m}`;
      if (!_unknownModifierWarned.has(key)) {
        _unknownModifierWarned.add(key);
        console.warn(
          `[what-compiler] Unknown event modifier "__${m}" in attribute "${name}" (${filename}). ` +
          `Known modifiers: ${[...EVENT_MODIFIERS].join(', ')}. ` +
          `Unknown segments are ignored.`
        );
      }
    }
  }
  return true;
}

export function parseEventModifiers(name) {
  // Support both '|' (template strings) and '__' (JSX-safe) as modifier delimiters
  const delimiter = name.includes('|') ? '|' : '__';
  const parts = name.split(delimiter);
  const eventName = parts[0];
  const modifiers = parts.slice(1).filter(m => EVENT_MODIFIERS.has(m));
  return { eventName, modifiers };
}

// React's capture-phase names: `onClickCapture` listens for `click` in the
// capture phase (what-core dom.js does the same for h() and spreads), so the
// name without `Capture` is returned. `onGotPointerCapture` and
// `onLostPointerCapture` are events of their own, and return null.
export function captureEventName(name) {
  return name.endsWith('Capture') && !name.endsWith('PointerCapture') ? name.slice(0, -7) : null;
}

// The DOM event an event prop listens for: its name in lower case, and
// `dblclick` for React's `onDoubleClick` (what-core dom.js and render.js do
// the same for h() and spreads).
export function eventType(name) {
  const type = name.slice(2).toLowerCase();
  return type === 'doubleclick' ? 'dblclick' : type;
}

export function isBindingAttribute(name) {
  return name.startsWith('bind:');
}

export function getBindingProperty(name) {
  return name.slice(5);
}

// Handler-shaped attribute name, case-insensitive. Mirrors _isEventProp in
// what-core's dom.js.
export function isEventAttrName(name) {
  return !!name && name.length > 2 && /^on/i.test(name);
}

export function createEventHandler(handler, modifiers) {
  if (modifiers.length === 0) return handler;

  let wrappedHandler = handler;

  for (const mod of modifiers) {
    switch (mod) {
      case 'preventDefault':
        wrappedHandler = t.arrowFunctionExpression(
          [t.identifier('e')],
          t.blockStatement([
            t.expressionStatement(
              t.callExpression(
                t.memberExpression(t.identifier('e'), t.identifier('preventDefault')),
                []
              )
            ),
            t.expressionStatement(
              t.callExpression(wrappedHandler, [t.identifier('e')])
            )
          ])
        );
        break;

      case 'stopPropagation':
        wrappedHandler = t.arrowFunctionExpression(
          [t.identifier('e')],
          t.blockStatement([
            t.expressionStatement(
              t.callExpression(
                t.memberExpression(t.identifier('e'), t.identifier('stopPropagation')),
                []
              )
            ),
            t.expressionStatement(
              t.callExpression(wrappedHandler, [t.identifier('e')])
            )
          ])
        );
        break;

      case 'self':
        wrappedHandler = t.arrowFunctionExpression(
          [t.identifier('e')],
          t.blockStatement([
            t.ifStatement(
              t.binaryExpression(
                '===',
                t.memberExpression(t.identifier('e'), t.identifier('target')),
                t.memberExpression(t.identifier('e'), t.identifier('currentTarget'))
              ),
              t.expressionStatement(
                t.callExpression(wrappedHandler, [t.identifier('e')])
              )
            )
          ])
        );
        break;

      case 'once':
      case 'capture':
      case 'passive':
        break;
    }
  }

  return wrappedHandler;
}
