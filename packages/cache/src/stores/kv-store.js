// Cloudflare Workers KV cache store: one cache every isolate of a Worker
// reads, where the memory store lives in a single isolate. Takes the KV
// namespace binding (get/put/delete/list), or a function that returns it, so
// this package keeps zero deps and an entry module can read the binding from
// `env` lazily:
//
//   import { env } from 'cloudflare:workers';
//   createKvStore({ namespace: () => env.WHAT_ISR_KV });
//
// KV has no sets, so the tag and path indexes are marker keys under a prefix
// (`<prefix>:tag:<tag>:<key>`), found with list(). Nothing is read, changed and
// written back, so two isolates writing at once cannot drop each other's index
// entries. KV is eventually consistent: another location can serve a page for
// up to about a minute after it was revalidated.

import { redactVary } from '../key.js';

/** KV refuses an expirationTtl under 60 seconds. */
const MIN_TTL_SECONDS = 60;
/** KV refuses a key name over 512 bytes. */
const MAX_KEY_BYTES = 512;
const encoder = new TextEncoder();

/**
 * @param {object} options
 * @param {any} options.namespace KV namespace binding, or a function returning it
 * @param {string} [options.prefix]
 */
export function createKvStore({ namespace, prefix = 'what' } = /** @type {any} */ ({})) {
  if (!namespace) {
    throw new TypeError('[what-isr] createKvStore requires { namespace }: the KV binding, or a function that returns it');
  }

  function kv() {
    const ns = typeof namespace === 'function' ? namespace() : namespace;
    if (!ns || typeof ns.get !== 'function' || typeof ns.put !== 'function') {
      throw new TypeError('[what-isr] createKvStore: the KV namespace binding is missing. Bind one to the Worker.');
    }
    return ns;
  }

  // Every part of a KV name is URI-encoded: a cache key holds a NUL separator,
  // and a `:` in a tag or path must not run into the key after it.
  const enc = encodeURIComponent;
  const ck = (rk) => `${prefix}:cache:${enc(rk)}`;
  const tagPrefix = (tag) => `${prefix}:tag:${enc(tag)}:`;
  const pathPrefix = (path) => `${prefix}:path:${enc(path)}:`;
  const fits = (name) => encoder.encode(name).byteLength <= MAX_KEY_BYTES;

  // KV reclaims an entry once it is past its swr window. An entry with no
  // expiry (a durable static page) is dropped by an explicit purge only.
  function putOptions(entry, now = Date.now()) {
    const expiresAt = entry && entry.expiresAt;
    if (expiresAt == null || expiresAt === Infinity || !Number.isFinite(expiresAt)) return undefined;
    const swr = Number(entry.swrWindow) || 0;
    return { expirationTtl: Math.max(MIN_TTL_SECONDS, Math.ceil((expiresAt - now) / 1000) + swr) };
  }

  async function listKeys(listPrefix) {
    const names = [];
    let cursor;
    do {
      const page = await kv().list({ prefix: listPrefix, ...(cursor ? { cursor } : {}) });
      for (const item of page.keys || []) names.push(item.name);
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return names;
  }

  async function readEntry(rk) {
    if (!fits(ck(rk))) return null;
    const value = await kv().get(ck(rk));
    return value ? JSON.parse(value) : null;
  }

  async function deindex(rk, entry) {
    if (!entry) return;
    for (const tag of entry.tags || []) await kv().delete(tagPrefix(tag) + enc(rk));
    if (entry.path) await kv().delete(pathPrefix(entry.path) + enc(rk));
  }

  async function deleteByPrefix(markerPrefix) {
    const markers = await listKeys(markerPrefix);
    const deleted = [];
    for (const marker of markers) {
      const rk = decodeURIComponent(marker.slice(markerPrefix.length));
      const entry = await readEntry(rk);
      await kv().delete(ck(rk));
      await deindex(rk, entry);
      await kv().delete(marker);
      deleted.push(rk);
    }
    return deleted;
  }

  // Keys are redacted before they reach KV, which stores key names verbatim:
  // a raw vary segment would expose session cookies to anyone who lists the
  // namespace. Redaction is stable, so the indexes still resolve.
  return {
    async get(key) {
      return readEntry(redactVary(key));
    },
    async set(key, entry) {
      const rk = redactVary(key);
      const markers = [
        ...(entry.tags || []).map((tag) => tagPrefix(tag) + enc(rk)),
        ...(entry.path ? [pathPrefix(entry.path) + enc(rk)] : []),
      ];
      // A key KV cannot name is not cached: the page still renders, uncached.
      if (!fits(ck(rk)) || !markers.every(fits)) return;
      const prev = await readEntry(rk);
      if (prev) await deindex(rk, prev);
      const options = putOptions(entry);
      await kv().put(ck(rk), JSON.stringify(entry), options);
      for (const marker of markers) await kv().put(marker, '', options);
    },
    async delete(key) {
      const rk = redactVary(key);
      const entry = await readEntry(rk);
      await kv().delete(ck(rk));
      await deindex(rk, entry);
      return !!entry;
    },
    async deleteByTag(tag) {
      return deleteByPrefix(tagPrefix(tag));
    },
    async deleteByPath(path) {
      return deleteByPrefix(pathPrefix(path));
    },
    async clear() {
      for (const name of await listKeys(`${prefix}:`)) await kv().delete(name);
    },
    async keys() {
      const cachePrefix = `${prefix}:cache:`;
      return (await listKeys(cachePrefix)).map((name) => decodeURIComponent(name.slice(cachePrefix.length)));
    },
  };
}
