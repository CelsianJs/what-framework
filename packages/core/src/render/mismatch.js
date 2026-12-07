// Hydration mismatches: describing what the walk expected and found, and
// reporting it. Part of the renderer (../render.js).

import { _currentComponent, __ownerPath, getOwner, __DEV__ } from '../reactive.js';
import { report } from '../diagnostics.js';
import { cur, session, next, splitHere } from './hydrate.js';

// --- Mismatches ---

export function describe(node) {
  if (node == null) return 'nothing';
  if (node.nodeType === 3) return JSON.stringify(short(node.data));
  if (node.nodeType === 8) return `<!--${short(node.data)}-->`;
  if (node.nodeType !== 1) return node.nodeName;
  let open = '<' + node.localName;
  const id = node.getAttribute('id');
  const cls = node.getAttribute('class');
  if (id) open += ` id="${short(id)}"`;
  if (cls) open += ` class="${short(cls)}"`;
  return open + '>';
}

export function short(text) {
  return text.length > 40 ? text.slice(0, 37) + '...' : text;
}

// The node's place under the hydrate() container: `main>ul>li[1]` (an index
// counts the earlier siblings with the same tag).
export function domPath(node) {
  const parts = [];
  for (let n = node; n != null && n !== session.root && n.nodeType !== 9; n = n.parentNode) {
    if (n.nodeType !== 1) {
      parts.push(n.nodeType === 3 ? '#text' : '#comment');
      continue;
    }
    let index = 0;
    for (let s = n.previousElementSibling; s !== null; s = s.previousElementSibling) {
      if (s.localName === n.localName) index++;
    }
    parts.push(index ? `${n.localName}[${index}]` : n.localName);
  }
  return parts.reverse().join('>');
}

export function regionOf(c) {
  return c.e !== null ? c.e : c.p;
}

// Whether a component under a <Suspense> being adopted has suspended: that
// boundary's walk will be dropped and walked again once what it waits for
// lands (hydrateSuspense), so from here on the walk changes nothing of the
// server's DOM, and reports nothing.
export function frozen() {
  return session.dropping.some((b) => b.thenables > 0);
}

// One report per region (a marked region, by its closing marker; else the
// element the walk is in): what follows a mismatch in the same region is the
// recovery's own doing. Any but a text mismatch means the two sides' trees
// differ in structure, so components are no longer numbered in order.
export function mismatch(kind, expected, found, at, recovery = 'client-render') {
  const s = session;
  const region = regionOf(cur);
  if (frozen()) return;
  // A prebuilt node took the server's place in the same structure.
  if (kind !== 'text' && kind !== 'prebuilt') s.ordered = false;
  if (s.reported.has(region)) return;
  s.reported.add(region);
  if (!__DEV__ && s.onError === null) return;
  const owner = _currentComponent();
  const info = {
    kind,
    component: owner ? owner.Component.displayName || owner.Component.name || 'Anonymous' : 'root',
    ownerPath: owner && owner._ownerPath !== undefined ? owner._ownerPath : null,
    path: domPath(at),
    expected,
    found,
    recovery,
  };
  if (__DEV__) {
    const where = __ownerPath(owner || getOwner());
    report('ERR_HYDRATION_MISMATCH', {
      data: info, owner: where, loc: where.loc,
      subject: { kind: 'hydration', id: `${info.ownerPath ?? 'root'}|${info.path}|${kind}`, name: info.component },
    });
  }
  if (s.onError !== null) s.onError(info);
}

// The client's node in place of the one the cursor stands on (or before the
// end), after reporting what the server had there.
export function recover(c, node, expected, kind) {
  splitHere(c);
  const found = next(c);
  if (frozen()) return node;
  mismatch(kind || (found === null ? 'missing' : found.nodeType === 8 ? 'marker' : found.nodeType === 3 ? 'text'
    : /** @type {Element} */ (found).shadowRoot != null ? 'shadow-root' : 'tag'), expected, describe(found), found || c.p);
  if (found !== null && (found.nodeType === 1 || found.nodeType === 3)) {
    c.p.replaceChild(node, found);
    c.n = node.nextSibling;
  } else {
    c.p.insertBefore(node, c.n);
  }
  return node;
}
