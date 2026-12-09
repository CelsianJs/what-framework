// Cloudflare Workers KV cache store: one cache every isolate of a Worker
// reads, where the memory store lives in a single isolate. Takes the KV
// namespace binding (get/put/delete/list), or a function that returns it, so
// this package keeps zero deps and an entry module can read the binding from
// `env` lazily:
//
//   import { env } from 'cloudflare:workers';
//   createKvStore({ namespace: () => env.WHAT_ISR_KV });
//
// Keys are scoped to the deployment: Vura's VURA_DEPLOYMENT_ID, else the build
// id buildVuraOutput bakes in. A new deploy starts with an empty cache, and a
// promoted or rolled-back deployment reads its own entries, never another
// build's HTML. Every entry expires after at most `maxTtl` seconds, so an old
// deployment's entries leave the namespace on their own.
//
// A purge writes one key: when the tag, path or whole cache was purged. A read
// drops an entry rendered at or before that time. KV has no sets, and listing
// keys is slow and eventually consistent, so a purge never lists. KV itself is
// eventually consistent: another location can serve a purged page for up to
// about a minute.
//
// KV failing never fails a request. A read that fails is a miss, a write that
// fails is logged, and with no binding the store logs once and caches nothing.

import { redactVary } from '../key.js';
import { reviveEntry } from './store-interface.js';

/** KV refuses an expirationTtl under 60 seconds. */
const MIN_TTL_SECONDS = 60;
/** KV refuses a key name over 512 bytes. */
const MAX_KEY_BYTES = 512;
/** KV refuses a value over 25 MiB. */
const MAX_VALUE_BYTES = 25 * 1024 * 1024;
/** The longest an entry lives: a week, then the next request renders it again. */
const DEFAULT_MAX_TTL_SECONDS = 7 * 24 * 60 * 60;
const encoder = new TextEncoder();

/**
 * The deployment the cache belongs to: Vura's VURA_DEPLOYMENT_ID, else the
 * WHAT_BUILD_ID buildVuraOutput defines in the bundle, else none.
 */
function currentDeployment() {
  const env = typeof process !== 'undefined' && process.env ? process.env : {};
  return env.VURA_DEPLOYMENT_ID || builtId();
}

// buildVuraOutput defines `process.env.WHAT_BUILD_ID` as a string in the
// bundle, so this reads no `process` at run time there.
function builtId() {
  try {
    return process.env.WHAT_BUILD_ID || '';
  } catch {
    return '';
  }
}

/**
 * @param {object} options
 * @param {any} options.namespace KV namespace binding, or a function returning it
 * @param {string} [options.prefix] start of every key name
 * @param {string | (() => string)} [options.deployment] scopes the keys; default VURA_DEPLOYMENT_ID, else the build id
 * @param {number} [options.maxTtl] the longest an entry lives, in seconds (default a week)
 * @param {{ warn?: Function, error?: Function }} [options.logger]
 */
export function createKvStore({
  namespace,
  prefix = 'what',
  deployment = currentDeployment,
  maxTtl = DEFAULT_MAX_TTL_SECONDS,
  logger = console,
} = /** @type {any} */ ({})) {
  if (!namespace) {
    throw new TypeError('[what-isr] createKvStore requires { namespace }: the KV binding, or a function that returns it');
  }
  if (!Number.isFinite(maxTtl) || maxTtl < MIN_TTL_SECONDS) {
    throw new TypeError(`[what-isr] createKvStore: maxTtl must be at least ${MIN_TTL_SECONDS} seconds`);
  }

  let warnedMissing = false;
  /** The binding, or null after logging once that there is none. */
  function kv() {
    const ns = typeof namespace === 'function' ? namespace() : namespace;
    if (ns && typeof ns.get === 'function' && typeof ns.put === 'function') return ns;
    if (!warnedMissing) {
      warnedMissing = true;
      logger.warn?.('[what-isr] createKvStore: the KV namespace binding is missing, so pages are served uncached. Bind one to the Worker (on Vura, buildVuraOutput({ isrStore: "kv" })).');
    }
    return null;
  }

  /** @type {string | null} */
  let scope = null;
  function base() {
    if (scope === null) {
      const id = typeof deployment === 'function' ? deployment() : deployment;
      scope = id ? `${prefix}:${encodeURIComponent(String(id))}` : prefix;
    }
    return scope;
  }

  // Every part of a KV name is URI-encoded: a cache key holds a NUL separator,
  // and a `:` in a tag or path must not run into the key after it.
  const enc = encodeURIComponent;
  const entryName = (rk) => `${base()}:cache:${enc(rk)}`;
  const purgedTag = (tag) => `${base()}:purged:tag:${enc(tag)}`;
  const purgedPath = (path) => `${base()}:purged:path:${enc(path)}`;
  const purgedAll = () => `${base()}:purged:all`;
  const fits = (name) => encoder.encode(name).byteLength <= MAX_KEY_BYTES;

  // KV reclaims an entry once it is past its swr window, and any entry after
  // maxTtl. A purge mark lives maxTtl too, so it outlasts every entry it hides.
  function entryTtl(entry, now) {
    const expiresAt = entry.expiresAt;
    if (!Number.isFinite(expiresAt)) return maxTtl;
    const swr = Number(entry.swrWindow) || 0;
    return Math.min(maxTtl, Math.max(MIN_TTL_SECONDS, Math.ceil((expiresAt - now) / 1000) + swr));
  }

  async function purge(name) {
    const ns = kv();
    if (!ns || !fits(name)) return;
    await ns.put(name, String(Date.now()), { expirationTtl: maxTtl });
  }

  // The time the entry's tags, path or the whole cache were last purged.
  async function purgedAt(ns, entry) {
    const names = [
      purgedAll(),
      ...(entry.path ? [purgedPath(entry.path)] : []),
      ...(entry.tags || []).map(purgedTag),
    ].filter(fits);
    const marks = await Promise.all(names.map((name) => ns.get(name)));
    return Math.max(0, ...marks.map((mark) => Number(mark) || 0));
  }

  async function listKeys(ns, listPrefix) {
    const names = [];
    let cursor;
    do {
      const page = await ns.list({ prefix: listPrefix, ...(cursor ? { cursor } : {}) });
      for (const item of page.keys || []) names.push(item.name);
      cursor = page.list_complete ? undefined : page.cursor;
    } while (cursor);
    return names;
  }

  // Keys are redacted before they reach KV, which stores key names verbatim:
  // a raw vary segment would expose session cookies to anyone who lists the
  // namespace.
  return {
    async get(key) {
      const ns = kv();
      const name = entryName(redactVary(key));
      if (!ns || !fits(name)) return null;
      const value = await ns.get(name);
      if (!value) return null;
      const entry = reviveEntry(JSON.parse(value));
      // An entry rendered at or before its last purge is gone.
      if (Number(entry.renderedAt) <= await purgedAt(ns, entry)) return null;
      return entry;
    },
    async set(key, entry) {
      const ns = kv();
      const name = entryName(redactVary(key));
      if (!ns) return;
      // A key KV cannot name, or a tag or path no purge could reach, is not
      // cached: the page still renders, uncached.
      const marks = [...(entry.tags || []).map(purgedTag), ...(entry.path ? [purgedPath(entry.path)] : [])];
      if (!fits(name) || !marks.every(fits)) return;
      const value = JSON.stringify(entry);
      const bytes = encoder.encode(value).byteLength;
      if (bytes > MAX_VALUE_BYTES) {
        logger.warn?.(`[what-isr] not caching ${entry.path || 'a page'}: its entry is ${(bytes / 1024 / 1024).toFixed(1)} MiB, over KV's 25 MiB value limit.`);
        return;
      }
      await ns.put(name, value, { expirationTtl: entryTtl(entry, Date.now()) });
    },
    async delete(key) {
      const ns = kv();
      const name = entryName(redactVary(key));
      if (!ns || !fits(name)) return false;
      const existed = (await ns.get(name)) !== null;
      await ns.delete(name);
      return existed;
    },
    // A purge cannot know which keys it hid without listing them, so it
    // returns none: the next request for each page renders it.
    async deleteByTag(tag) {
      await purge(purgedTag(tag));
      return [];
    },
    async deleteByPath(path) {
      await purge(purgedPath(path));
      return [];
    },
    async clear() {
      await purge(purgedAll());
    },
    async keys() {
      const ns = kv();
      if (!ns) return [];
      const cachePrefix = `${base()}:cache:`;
      return (await listKeys(ns, cachePrefix)).map((name) => decodeURIComponent(name.slice(cachePrefix.length)));
    },
  };
}
