// Redis/KV cache store — the multi-instance story (N app servers share one
// cache). Takes an INJECTED client (ioredis / node-redis shaped:
// get/set/del/sadd/srem/smembers, optional expire/scan/keys) so this package
// keeps zero deps.
//
// Entries are scoped to the deployment (deployment.js): VURA_DEPLOYMENT_ID,
// else WHAT_BUILD_ID, else the `deployment` option. A new deploy starts with
// an empty cache. Every entry expires after at most `maxTtl` seconds, counted
// from when its render started, so an old deployment's entries leave Redis on
// their own.
//
// The tag and path indexes are shared by every deployment, and a member names
// its entry's deployment: a purge deletes the entries of every deployment, so
// a rolled-back deployment never serves a page a newer one purged. It returns
// the keys it deleted in this deployment.

import { redactVary } from '../key.js';
import { reviveEntry } from './store-interface.js';
import { DEFAULT_MAX_TTL_SECONDS, currentDeployment, deploymentOf, durableGuard, remainingTtl } from './deployment.js';

/**
 * @param {object} [options]
 * @param {any} [options.client] ioredis / node-redis shaped client
 * @param {string} [options.namespace] start of every key name (default 'what')
 * @param {string | (() => string)} [options.deployment] scopes the entries; default VURA_DEPLOYMENT_ID, else WHAT_BUILD_ID
 * @param {number} [options.maxTtl] the longest an entry lives, in seconds (default a week)
 * @param {{ warn?: Function }} [options.logger]
 */
export function createRedisStore({
  client,
  namespace = 'what',
  deployment = currentDeployment,
  maxTtl = DEFAULT_MAX_TTL_SECONDS,
  logger = console,
} = /** @type {any} */ ({})) {
  // ERROR_CODES.ISR_MISSING_CLIENT
  if (!client) {
    throw Object.assign(new Error('[what-isr] createRedisStore requires { client }'), {
      code: 'ERR_ISR_MISSING_CLIENT',
    });
  }
  if (!Number.isFinite(maxTtl) || maxTtl < 1) {
    throw new TypeError('[what-isr] createRedisStore: maxTtl must be at least 1 second');
  }

  const deploymentId = deploymentOf(deployment);
  const mayKeep = durableGuard('createRedisStore', deploymentId, logger);
  // `*` is the one character encodeURIComponent keeps that SCAN reads as a
  // pattern.
  const scopeOf = (id) => (id ? `${namespace}:${encodeURIComponent(id).replace(/\*/g, '%2A')}` : namespace);
  const ck = (rk, id = deploymentId()) => `${scopeOf(id)}:cache:${rk}`;
  const tk = (tag) => `${namespace}:tag:${tag}`;
  const pk = (path) => `${namespace}:path:${path}`;

  // An index member is [deployment, key] as JSON. v0.16 and earlier stored
  // the bare key, unscoped; a key starts with '/' or an origin, never '['.
  const member = (rk) => JSON.stringify([deploymentId(), rk]);
  function memberOf(m) {
    const s = String(m);
    if (s.startsWith('[')) {
      try {
        const [id, rk] = JSON.parse(s);
        if (typeof id === 'string' && typeof rk === 'string') return { id, rk };
      } catch { /* not a member this store wrote */ }
    }
    return { id: '', rk: s };
  }

  // SCAN, never KEYS: KEYS is O(N) and blocks single-threaded Redis for the
  // whole keyspace scan.
  async function scanKeys(pattern) {
    if (typeof client.scan === 'function') {
      const found = new Set();
      let cursor = '0';
      do {
        const res = await client.scan(cursor, 'MATCH', pattern, 'COUNT', 500);
        const [next, batch] = Array.isArray(res) ? res : [res.cursor, res.keys];
        cursor = String(next);
        for (const k of batch || []) found.add(k);
      } while (cursor !== '0');
      return [...found];
    }
    if (typeof client.keys === 'function') return (await client.keys(pattern)) || [];
    return [];
  }

  // Every key crossing into Redis is redacted first: Redis stores key names and
  // set members verbatim, so a raw vary segment would expose session cookies to
  // SCAN, MONITOR and any RDB/AOF backup. Redaction is stable, so the path and
  // tag reverse indexes (whose members name redacted keys) still resolve.
  async function readEntry(rk) {
    const v = await client.get(ck(rk));
    return v ? reviveEntry(JSON.parse(v)) : null;
  }

  async function unindex(setKey, rk) {
    await client.srem(setKey, member(rk));
    // The bare key an unscoped v0.16 entry was indexed under.
    if (!deploymentId()) await client.srem(setKey, rk);
  }

  async function deindex(rk, entry) {
    if (!entry) return;
    for (const t of entry.tags || []) await unindex(tk(t), rk);
    if (entry.path) await unindex(pk(entry.path), rk);
  }

  // An index outlives every entry it names: each lives at most maxTtl, and
  // the index's own expiry restarts at maxTtl with each one added.
  async function index(setKey, rk) {
    await client.sadd(setKey, member(rk));
    if (typeof client.expire === 'function') await client.expire(setKey, maxTtl);
  }

  async function deleteBySet(setKey) {
    const members = (await client.smembers(setKey)) || [];
    const own = [];
    for (const m of members) {
      const { id, rk } = memberOf(m);
      await client.del(ck(rk, id));
      if (id === deploymentId()) own.push(rk);
    }
    await client.del(setKey);
    return own;
  }

  return {
    async get(key) {
      return readEntry(redactVary(key));
    },
    async set(key, entry, at = Date.now()) {
      if (!mayKeep(entry)) return;
      const rk = redactVary(key);
      const prev = await readEntry(rk);
      if (prev) await deindex(rk, prev);
      await client.set(ck(rk), JSON.stringify(entry));
      if (typeof client.expire === 'function') await client.expire(ck(rk), remainingTtl(entry, at, maxTtl, 1));
      for (const t of entry.tags || []) await index(tk(t), rk);
      if (entry.path) await index(pk(entry.path), rk);
    },
    async delete(key) {
      const rk = redactVary(key);
      const entry = await readEntry(rk);
      await client.del(ck(rk));
      await deindex(rk, entry);
      return !!entry;
    },
    async deleteByTag(tag) {
      return deleteBySet(tk(tag));
    },
    async deleteByPath(path) {
      return deleteBySet(pk(path));
    },
    // Every deployment's entries, and the indexes.
    async clear() {
      for (const k of await scanKeys(`${namespace}:*`)) await client.del(k);
    },
    // This deployment's keys.
    async keys() {
      const prefix = `${scopeOf(deploymentId())}:cache:`;
      const all = await scanKeys(`${prefix}*`);
      return all.map((k) => k.slice(prefix.length));
    },
  };
}
