// Redis/KV cache store — the multi-instance story (N app servers share one
// cache). Takes an INJECTED client (ioredis / node-redis shaped:
// get/set/del/sadd/srem/smembers, optional expire/scan/keys) so this package
// keeps zero deps.
//
// Entries are scoped to the deployment (deployment.js): the `deployment`
// option, else VURA_DEPLOYMENT_ID, else WHAT_BUILD_ID. A new deploy starts
// with an empty cache. Every entry expires after at most `maxTtl` seconds,
// counted from when its render started, so an old deployment's entries leave
// Redis on their own.
//
// A purge marks the tag, path or whole cache with its time, as the KV store
// does. A read drops an entry whose render started at or before the newest
// mark. Marks are shared by every deployment and every server, so a rollback
// does not serve a page a newer deployment purged, and a render another
// server started before a purge is not served after it. A mark is a set of
// purge times, so two purges at once never move it back, and it lives a week
// and an hour whatever the store's `maxTtl`: longer than any entry it hides.
// Run Redis with `noeviction`: under any other policy Redis can evict a mark
// before the entries it hides. `volatile-ttl` only tends to evict the
// entries first, since it samples keys rather than ordering them all.
//
// The tag and path indexes are per deployment, and expire with its entries:
// a purge deletes this deployment's entries and returns their keys. Another
// deployment's entries it hides stay until they expire.

import { redactVary } from '../key.js';
import { reviveEntry } from './store-interface.js';
import { DEFAULT_MAX_TTL_SECONDS, MARK_TTL_SECONDS, checkMaxTtl, currentDeployment, deploymentOf, durableGuard, hiddenBy, newestTime, remainingTtl, unservable } from './deployment.js';

// A purge deletes its entries this many at a time, sent together.
const DELETE_BATCH = 200;

/**
 * @param {object} [options]
 * @param {any} [options.client] ioredis / node-redis shaped client
 * @param {string} [options.namespace] start of every key name (default 'what')
 * @param {string | (() => string)} [options.deployment] scopes the entries; default VURA_DEPLOYMENT_ID, else WHAT_BUILD_ID
 * @param {number} [options.maxTtl] the longest an entry lives, in seconds (default and at most a week)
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
  checkMaxTtl('createRedisStore', maxTtl, 1);

  const deploymentId = deploymentOf(deployment);
  const mayKeep = durableGuard('createRedisStore', deploymentId, logger);
  // `*` is the one character encodeURIComponent keeps that SCAN reads as a
  // pattern.
  const scopeOf = (id) => (id ? `${namespace}:${encodeURIComponent(id).replace(/\*/g, '%2A')}` : namespace);
  const ck = (rk) => `${scopeOf(deploymentId())}:cache:${rk}`;
  // With no deployment, v0.16's index names, whose members are bare keys too.
  const tk = (tag) => `${scopeOf(deploymentId())}:tag:${tag}`;
  const pk = (path) => `${scopeOf(deploymentId())}:path:${path}`;
  // Purge marks are not scoped to the deployment: a mark is a time, and hides
  // the older entries of every deployment. A deployment's scope is
  // URI-encoded, so it never starts with `@`: no deployment's key is named
  // like a mark, even one named `purged`.
  const marks = `${namespace}:@purged:`;
  const purgedTag = (tag) => `${marks}tag:${tag}`;
  const purgedPath = (path) => `${marks}path:${path}`;
  const purgedAll = () => `${marks}all`;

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

  async function deindex(rk, entry) {
    if (!entry) return;
    for (const t of entry.tags || []) await client.srem(tk(t), rk);
    if (entry.path) await client.srem(pk(entry.path), rk);
  }

  // An index outlives every entry it names: each lives at most maxTtl, and
  // the index's own expiry restarts at maxTtl with each one added. A
  // deployment's index holds at most one member per page it cached.
  async function index(setKey, rk) {
    await client.sadd(setKey, rk);
    if (typeof client.expire === 'function') await client.expire(setKey, maxTtl);
  }

  // The time the entry's tags, path or the whole cache were last purged.
  async function purgedAt(entry) {
    const names = [purgedAll(), ...(entry.path ? [purgedPath(entry.path)] : []), ...(entry.tags || []).map(purgedTag)];
    const sets = await Promise.all(names.map((name) => client.smembers(name)));
    return newestTime(sets.map((times) => newestTime(times || [])));
  }

  // A purge adds its time, on the engine's clock, to the mark's set, then
  // drops the times below the newest it reads. Nothing drops the newest time
  // in the set, so a mark never moves back, even when two servers purge at
  // once and the earlier time reaches Redis last.
  async function mark(name, at) {
    const time = Number.isFinite(at) ? Number(at) : Date.now();
    await client.sadd(name, String(time));
    if (typeof client.expire === 'function') await client.expire(name, MARK_TTL_SECONDS);
    const times = ((await client.smembers(name)) || []).map(String);
    const newest = newestTime(times);
    const older = times.filter((t) => Number(t) < newest);
    await Promise.all(older.map((t) => client.srem(name, t)));
  }

  // Deletes this deployment's entries the index names, a batch at a time,
  // each batch's commands sent together: a large index takes a round trip
  // per batch, not per entry. It removes only the members it read, before
  // their entries: a server that stores one again meanwhile either keeps it
  // indexed or has it deleted.
  async function deleteBySet(setKey) {
    const members = ((await client.smembers(setKey)) || []).map(String);
    for (let i = 0; i < members.length; i += DELETE_BATCH) {
      const batch = members.slice(i, i + DELETE_BATCH);
      await Promise.all(batch.map((rk) => client.srem(setKey, rk)));
      await Promise.all(batch.map((rk) => client.del(ck(rk))));
    }
    return members;
  }

  return {
    async get(key) {
      const entry = await readEntry(redactVary(key));
      if (!entry || unservable(entry, deploymentId)) return null;
      // An entry whose render started at or before its last purge is gone.
      if (hiddenBy(entry, await purgedAt(entry))) return null;
      return entry;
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
    // The mark first: once it is written, no server serves what the purge
    // hides. `at` is the purge's time on the engine's clock.
    async deleteByTag(tag, at) {
      await mark(purgedTag(tag), at);
      return deleteBySet(tk(tag));
    },
    async deleteByPath(path, at) {
      await mark(purgedPath(path), at);
      return deleteBySet(pk(path));
    },
    // Every deployment's entries and indexes; then a mark that hides what a
    // render under way stores after it. Marks stay until they expire: one
    // another server writes meanwhile is not lost.
    async clear(at) {
      for (const k of await scanKeys(`${namespace}:*`)) {
        if (!String(k).startsWith(marks)) await client.del(k);
      }
      await mark(purgedAll(), at);
    },
    // This deployment's keys.
    async keys() {
      const prefix = `${scopeOf(deploymentId())}:cache:`;
      const all = await scanKeys(`${prefix}*`);
      return all.map((k) => k.slice(prefix.length));
    },
  };
}
