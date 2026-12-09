// Cloudflare Workers KV cache store: one cache every isolate of a Worker
// reads, where the memory store lives in a single isolate. Takes the KV
// namespace binding (get/put/delete/list), or a function that returns it, so
// this package keeps zero deps and an entry module can read the binding from
// `env` lazily:
//
//   import { env } from 'cloudflare:workers';
//   createKvStore({ namespace: () => env.WHAT_ISR_KV });
//
// Entries are scoped to the deployment (deployment.js): Vura's
// VURA_DEPLOYMENT_ID, else the build id buildVuraOutput bakes in. A new
// deploy starts with an empty cache, and a promoted or rolled-back deployment
// reads its own entries, never another build's HTML. Every entry expires
// after at most `maxTtl` seconds from when its render started, so an old
// deployment's entries leave the namespace on their own.
//
// A purge writes one key: when the tag, path or whole cache was purged. A read
// drops an entry whose render started at or before that time. Purge marks are
// shared by every deployment, so a rolled-back deployment never serves a page
// a newer one purged. KV has no sets, and listing keys is slow and eventually
// consistent, so a purge never lists. KV itself is eventually consistent:
// another location can serve a purged page for up to about a minute.
//
// KV failing never fails a request. A read that fails is a miss, a write that
// fails is logged, and with no binding the store logs once and caches nothing.

import { redactVary } from '../key.js';
import { reviveEntry } from './store-interface.js';
import { DEFAULT_MAX_TTL_SECONDS, currentDeployment, deploymentOf, durableGuard, hiddenBy, remainingTtl, unservable } from './deployment.js';

/** KV refuses an expirationTtl under 60 seconds. */
const MIN_TTL_SECONDS = 60;
/** KV refuses a key name over 512 bytes. */
const MAX_KEY_BYTES = 512;
/** KV refuses a value over 25 MiB. */
const MAX_VALUE_BYTES = 25 * 1024 * 1024;
/**
 * A purge mark outlives maxTtl by this much: an entry whose render started
 * before the purge expires within maxTtl of that start, or 60 seconds after
 * it is written (KV's shortest expiry), whichever is later.
 */
const MARK_MARGIN_SECONDS = 60 * 60;
/** The most names the store logs as too long, once each. */
const MAX_LOGGED_NAMES = 100;
const encoder = new TextEncoder();

// KV allows one write a second to a key, and answers a second one with 429.
function isTooManyWrites(error) {
  if (!error) return false;
  if (error.status === 429) return true;
  return /\b429\b|too many requests/i.test(String(error.message ?? error));
}

/**
 * @param {object} options
 * @param {any} options.namespace KV namespace binding, or a function returning it
 * @param {string} [options.prefix] start of every key name
 * @param {string | (() => string)} [options.deployment] scopes the entries; default VURA_DEPLOYMENT_ID, else the build id
 * @param {number} [options.maxTtl] the longest an entry lives, in seconds (default a week)
 * @param {number} [options.retryDelayMs] how long a purge waits to write its mark again after KV answers 429 (default 1000)
 * @param {{ warn?: Function, error?: Function }} [options.logger]
 */
export function createKvStore({
  namespace,
  prefix = 'what',
  deployment = currentDeployment,
  maxTtl = DEFAULT_MAX_TTL_SECONDS,
  retryDelayMs = 1000,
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

  const deploymentId = deploymentOf(deployment);
  const mayKeep = durableGuard('createKvStore', deploymentId, logger);
  const scope = () => (deploymentId() ? `${prefix}:${encodeURIComponent(deploymentId())}` : prefix);

  // Every part of a KV name is URI-encoded: a cache key holds a NUL separator,
  // and a `:` in a tag or path must not run into the key after it.
  const enc = encodeURIComponent;
  const entryName = (rk) => `${scope()}:cache:${enc(rk)}`;
  // Marks are not scoped to the deployment: a mark is a time, and hides the
  // older entries of every deployment.
  const purgedTag = (tag) => `${prefix}:purged:tag:${enc(tag)}`;
  const purgedPath = (path) => `${prefix}:purged:path:${enc(path)}`;
  const purgedAll = () => `${prefix}:purged:all`;
  const fits = (name) => encoder.encode(name).byteLength <= MAX_KEY_BYTES;

  const logged = new Set();
  function skipTooLong(entry, name) {
    if (logged.has(name) || logged.size >= MAX_LOGGED_NAMES) return;
    logged.add(name);
    logger.warn?.(`[what-isr] not caching ${entry.path || 'a page'}: a KV key it needs, starting ${JSON.stringify(name.slice(0, 60))}, is over KV's ${MAX_KEY_BYTES}-byte key limit.`);
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // A purge's mark is the purge's time. When KV refuses it with 429 (another
  // write to the same mark within the second), it is written once more a
  // second later, as the later time: a later mark is always safe, and an
  // earlier one could undo the purge that wrote in between.
  async function purge(name, at) {
    const ns = kv();
    // No entry names a mark too long for KV: set() caches none.
    if (!ns || !fits(name)) return;
    const time = Number.isFinite(at) ? Number(at) : Date.now();
    const options = { expirationTtl: maxTtl + MARK_MARGIN_SECONDS };
    const started = Date.now();
    try {
      await ns.put(name, String(time), options);
    } catch (e) {
      if (!isTooManyWrites(e)) throw e;
      await sleep(retryDelayMs);
      await ns.put(name, String(time + Math.max(0, Date.now() - started)), options);
    }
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
    // A purge returns no keys: KV keeps no index of them (deleteByTag).
    returnsPurgedKeys: false,
    async get(key) {
      const ns = kv();
      const name = entryName(redactVary(key));
      if (!ns || !fits(name)) return null;
      const value = await ns.get(name);
      if (!value) return null;
      const entry = reviveEntry(JSON.parse(value));
      if (unservable(entry, deploymentId)) return null;
      // An entry whose render started at or before its last purge is gone.
      if (hiddenBy(entry, await purgedAt(ns, entry))) return null;
      return entry;
    },
    async set(key, entry, at = Date.now()) {
      const ns = kv();
      if (!ns || !mayKeep(entry)) return;
      const name = entryName(redactVary(key));
      // A key KV cannot name, or a tag or path no purge could reach, is not
      // cached: the page still renders, uncached.
      const tooLong = [name, ...(entry.tags || []).map(purgedTag), ...(entry.path ? [purgedPath(entry.path)] : [])].find((n) => !fits(n));
      if (tooLong !== undefined) {
        skipTooLong(entry, tooLong);
        return;
      }
      const value = JSON.stringify(entry);
      const bytes = encoder.encode(value).byteLength;
      if (bytes > MAX_VALUE_BYTES) {
        logger.warn?.(`[what-isr] not caching ${entry.path || 'a page'}: its entry is ${(bytes / 1024 / 1024).toFixed(1)} MiB, over KV's 25 MiB value limit.`);
        return;
      }
      await ns.put(name, value, { expirationTtl: remainingTtl(entry, at, maxTtl, MIN_TTL_SECONDS) });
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
    // returns none: the next request for each page renders it. `at` is the
    // purge's time on the engine's clock.
    async deleteByTag(tag, at) {
      await purge(purgedTag(tag), at);
      return [];
    },
    async deleteByPath(path, at) {
      await purge(purgedPath(path), at);
      return [];
    },
    async clear(at) {
      await purge(purgedAll(), at);
    },
    // This deployment's keys.
    async keys() {
      const ns = kv();
      if (!ns) return [];
      const cachePrefix = `${scope()}:cache:`;
      return (await listKeys(ns, cachePrefix)).map((name) => decodeURIComponent(name.slice(cachePrefix.length)));
    },
  };
}
