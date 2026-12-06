export function resourceKey(tag, p) {
  switch (tag) {
    case 'title':
      return p.itemProp == null && (typeof p.children === 'string' || typeof p.children === 'number') ? JSON.stringify([tag, p.children]) : null;
    case 'meta':
      return p.itemProp == null ? JSON.stringify([tag, p.charSet, p.name, p.httpEquiv, p.property, p.content, p.media]) : null;
    case 'link':
      if (p.rel === 'stylesheet' && typeof p.href === 'string' && typeof p.precedence === 'string' && p.onLoad == null && p.onError == null && p.disabled == null) return 'style:' + p.href;
      return null;
    case 'style':
      return typeof p.precedence === 'string' && typeof p.href === 'string' ? 'inline-style:' + p.href : null;
    case 'script':
      return p.async && typeof p.src === 'string' && p.onLoad == null && p.onError == null ? 'script:' + p.src : null;
    default:
      return null;
  }
}

export function resourceProps(tag, p) {
  if (tag === 'style') {
    const { precedence, href, ...props } = p;
    return { ...props, 'data-precedence': precedence, 'data-href': href };
  }
  if (tag === 'link' && p.rel === 'stylesheet') {
    const { precedence, ...props } = p;
    return { ...props, 'data-precedence': precedence };
  }
  return p;
}

const documents = new WeakMap();

function headEntries(doc) {
  let entries = documents.get(doc);
  if (entries === undefined) {
    entries = new Map();
    documents.set(doc, entries);
  }
  return entries;
}

export function matchesResource(el, tag, props) {
  if (el.localName !== tag) return false;
  for (const name in props) {
    if (name === 'children') {
      if (el.textContent !== String(props.children ?? '')) return false;
    } else {
      if (name === 'ref' || name === 'key' || name === 'nonce') continue;
      const value = props[name];
      if (value == null || typeof value === 'function' || value === false) continue;
      const attr = name === 'httpEquiv' ? 'http-equiv' : name;
      if (el.getAttribute(attr) !== (value === true ? '' : String(value))) return false;
    }
  }
  return true;
}

function putInHead(head, node, props) {
  const precedence = props['data-precedence'];
  if (precedence != null) {
    const peers = [...head.querySelectorAll('[data-precedence]')];
    const last = peers.reverse().find((peer) => peer.getAttribute('data-precedence') === precedence);
    if (last) {
      last.after(node);
      return;
    }
  }
  head.appendChild(node);
}

/** @param {any} doc @param {string} key @param {string} tag @param {any} props @param {() => Element} create @param {Element | null} inline */
export function acquireResource(doc, key, tag, props, create, inline = null) {
  const entries = headEntries(doc);
  let entry = entries.get(key);
  if (entry === undefined || !entry.node.isConnected) {
    const node = [...doc.head.children].find((el) => matchesResource(el, tag, props)) ?? inline ?? create();
    if (node.parentNode !== doc.head) putInHead(doc.head, node, props);
    entry = { node, count: 0 };
    entries.set(key, entry);
  }
  if (inline !== null && inline !== entry.node) inline.remove();
  entry.count++;
  return {
    node: entry.node,
    release() {
      if (--entry.count === 0 && (tag === 'title' || tag === 'meta')) {
        entry.node.remove();
        if (entries.get(key) === entry) entries.delete(key);
      }
    },
  };
}

