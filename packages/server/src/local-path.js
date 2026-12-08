// Resolve a safe local redirect target for server-issued Location headers.
// `_redirect` must be a same-origin local path ("/x"); protocol-relative
// ("//evil"), backslash-smuggled ("/\evil", "/\\evil") and absolute
// ("https://evil") targets are rejected.
//
// Backslashes matter: browsers and `new URL()` treat "\" like "/", so
// "/\evil.com" canonicalizes to http://evil.com (an open redirect). We reject
// anything starting with two slash-or-backslash chars or containing a
// backslash, then canonicalize via URL and require the localhost origin. The
// canonical path is checked again: removing dot segments and tabs makes
// "/.//evil", "/x/..//evil" and "/%2e//evil" into "//evil", a protocol-relative
// target once it is a Location header.
//
// Sibling predicate: isSafeUrl in packages/router/src/index.js. That one gates
// a client navigation target and legitimately allows absolute http(s), mailto:
// and tel:. This one gates a server-issued `Location:` header, an
// attacker-controllable open-redirect primitive, so it must stay strictly
// narrower: same-origin local paths only. Harden one, re-read the other; do not
// unify them. packages/server/test/redirect-predicate-parity.test.js gates the
// ordering.
//
// what-isr carries this function character for character
// (packages/cache/src/local-path.js gates a CDN purge path), because the
// engine never imports what-server; the parity test fails when they differ.

export function safeLocalPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/')) return null;
  // Reject protocol-relative / backslash-smuggled targets up front.
  if (/^[/\\]{2}/.test(value) || value.includes('\\')) return null;
  try {
    const u = new URL(value, 'http://localhost');
    if (u.origin !== 'http://localhost' || u.pathname.startsWith('//')) return null;
    return u.pathname + u.search;
  } catch {
    return null;
  }
}
