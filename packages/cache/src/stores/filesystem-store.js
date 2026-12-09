// Filesystem cache store — survives restarts and is shareable by multiple
// worker processes on one box. Entries are sharded JSON files; writes are atomic
// (write to .tmp then rename). Tag/path reverse indexes are sidecar JSON lists.
//
// Entries are scoped to the deployment (deployment.js): the `deployment`
// option, else VURA_DEPLOYMENT_ID, else WHAT_BUILD_ID. Each deployment has
// its own directory under `deployments/`, so a new deploy starts with an
// empty cache. A store with no deployment keeps its entries in `dir` itself,
// as v0.16 and earlier did.
//
// An entry older than `maxTtl` seconds (counted from when its render started)
// is a miss, and a deployment directory nothing has written to for a little
// over `maxTtl` is removed (sweep), so an old deployment's entries leave the
// disk on their own.
//
// A purge marks the tag, path or whole cache with its time, as the KV store
// does: one empty file under `purged/`, named by the time. A read drops an
// entry whose render started at or before the newest. Marks are shared by
// every deployment and every process, so a rollback does not serve a page a
// newer deployment purged, and a render another process started before a
// purge is not served after it. Each purge writes its own file, then
// removes the older times it lists, so two purges at once never move a mark
// back, and a mark holds one time once they end. A mark lives a week and an
// hour whatever the store's `maxTtl`: longer than any entry it hides. A purge
// also deletes the entries of every deployment, and returns the keys it
// deleted in this deployment.

import { mkdir, writeFile, readFile, rename, rm, rmdir, readdir, stat } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { hashKey, redactVary } from '../key.js';
import { reviveEntry } from './store-interface.js';
import { DEFAULT_MAX_TTL_SECONDS, MARK_TTL_SECONDS, checkMaxTtl, currentDeployment, deploymentOf, durableGuard, hiddenBy, newestTime, unservable } from './deployment.js';

function safeName(s) {
  return createHash('sha256').update(String(s)).digest('hex');
}

// How often, at most, a store marks its deployment directory as in use and
// removes what has expired: hourly, or four times per maxTtl when that is
// shorter.
const SWEEP_EVERY_MS = 60 * 60 * 1000;

/**
 * @param {object} options
 * @param {string} options.dir
 * @param {string | (() => string)} [options.deployment] scopes the entries; default VURA_DEPLOYMENT_ID, else WHAT_BUILD_ID
 * @param {number} [options.maxTtl] the longest an entry lives, in seconds (default a week)
 * @param {{ warn?: Function }} [options.logger]
 */
export function createFilesystemStore({
  dir,
  deployment = currentDeployment,
  maxTtl = DEFAULT_MAX_TTL_SECONDS,
  logger = console,
} = /** @type {any} */ ({})) {
  checkMaxTtl('createFilesystemStore', maxTtl, 1);
  const deploymentId = deploymentOf(deployment);
  const mayKeep = durableGuard('createFilesystemStore', deploymentId, logger);
  const sweepEvery = Math.min(SWEEP_EVERY_MS, (maxTtl * 1000) / 4);
  const deploymentsDir = join(dir, 'deployments');
  // Purge marks: not scoped to the deployment (a mark is a time, and hides
  // the older entries of every deployment).
  // Each mark is a directory of empty files named by purge times.
  const marksDir = join(dir, 'purged');
  const markDir = (kind, name) => join(marksDir, kind, safeName(name));
  const allMarkDir = () => join(marksDir, 'all');
  // The directory a deployment's entries and indexes live in.
  const rootOf = (id) => (id ? join(deploymentsDir, safeName(id)) : dir);
  const own = () => rootOf(deploymentId());

  const entryFile = (root, key) => join(root, 'entries', hashKey(key) + '.json');
  const indexDir = (root, kind, name) => join(root, kind, safeName(name));
  const indexFile = (root, kind, name, key) => join(indexDir(root, kind, name), safeName(key) + '.json');
  // v0.11.7 and earlier wrote one JSON array per tag/path instead of a
  // directory. Left unread, an in-place upgrade would silently orphan every
  // pre-upgrade entry: revalidatePath would return [] while the webhook still
  // reported success, and the entries would keep being served from disk.
  const legacyIndexFile = (root, kind, name) => join(root, kind, safeName(name) + '.json');

  async function atomicWrite(file, contents) {
    await mkdir(dirname(file), { recursive: true });
    // The temp name must be unique per write: two workers (or two concurrent
    // writes in one process) targeting the same file would otherwise clobber
    // each other's partial temp file before the rename.
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tmp, contents);
    await rename(tmp, file);
  }

  async function readJson(file) {
    try {
      return JSON.parse(await readFile(file, 'utf8'));
    } catch {
      return null;
    }
  }

  // Reverse indexes are append-only directories with one file per key, not a
  // shared JSON list: a read-modify-write of one list loses entries whenever two
  // workers index different variants of the same path concurrently, orphaning an
  // entry that revalidatePath would then never find.
  async function addToIndex(root, kind, name, key) {
    await atomicWrite(indexFile(root, kind, name, key), JSON.stringify(key));
  }

  async function removeFromIndex(root, kind, name, key) {
    await rm(indexFile(root, kind, name, key), { force: true });
    const legacy = await readLegacyIndex(root, kind, name);
    if (!legacy) return;
    const next = legacy.filter((k) => k !== key);
    if (next.length === legacy.length) return;
    if (next.length) await atomicWrite(legacyIndexFile(root, kind, name), JSON.stringify(next));
    else await rm(legacyIndexFile(root, kind, name), { force: true });
  }

  async function readLegacyIndex(root, kind, name) {
    const list = await readJson(legacyIndexFile(root, kind, name));
    return Array.isArray(list) ? list.filter((k) => typeof k === 'string') : null;
  }

  async function readIndex(root, kind, name) {
    const keys = new Set(await readLegacyIndex(root, kind, name) || []);
    const dirPath = indexDir(root, kind, name);
    let files;
    try { files = await readdir(dirPath); } catch { return [...keys]; }
    for (const f of files) {
      if (!f.endsWith('.json')) continue;
      const k = await readJson(join(dirPath, f));
      if (typeof k === 'string') keys.add(k);
    }
    return [...keys];
  }

  async function deleteByIndex(root, kind, name) {
    const keys = await readIndex(root, kind, name);
    for (const k of keys) await removeKey(root, k);
    await rm(indexDir(root, kind, name), { recursive: true, force: true });
    await rm(legacyIndexFile(root, kind, name), { force: true });
    return keys;
  }

  // Every deployment's directory: `dir` (no deployment, and v0.16's
  // entries), then each one under deployments/.
  async function roots() {
    let names = [];
    try { names = await readdir(deploymentsDir); } catch { /* none yet */ }
    return [dir, ...names.map((name) => join(deploymentsDir, name))];
  }

  // The time the entry's tags, path or the whole cache were last purged.
  async function purgedAt(entry) {
    const dirs = [allMarkDir(), ...(entry.path ? [markDir('path', entry.path)] : []), ...(entry.tags || []).map((t) => markDir('tag', t))];
    const marks = await Promise.all(dirs.map(async (d) => newestTime(await markTimes(d))));
    return newestTime(marks);
  }

  // The purge times a mark holds, as file names.
  async function markTimes(markPath) {
    try {
      return (await readdir(markPath)).filter((f) => /^\d+$/.test(f));
    } catch {
      return [];
    }
  }

  // Removes the times in a mark below the newest this listing saw, and
  // returns the newest (undefined: none). A time another process adds
  // meanwhile is never removed, so nothing removes a mark's newest time.
  async function dropOlderTimes(markPath) {
    const times = await markTimes(markPath);
    let newest;
    for (const t of times) if (newest === undefined || Number(t) > Number(newest)) newest = t;
    for (const t of times) if (t !== newest) await rm(join(markPath, t), { force: true });
    return newest;
  }

  // A purge's time, on the engine's clock, as a new file, rounded up so the
  // mark is never before the purge. Then the older times go, as in the
  // Redis store: a mark holds one time once the purges writing it end. The
  // sweep removes the newest after MARK_TTL_SECONDS.
  async function writeMark(markPath, at) {
    const time = Number.isFinite(at) ? Number(at) : Date.now();
    const file = join(markPath, String(Math.max(0, Math.ceil(time))));
    for (let attempt = 0; ; attempt++) {
      await mkdir(markPath, { recursive: true });
      try {
        await writeFile(file, '');
        break;
      } catch (e) {
        // The sweep removed the empty directory between the two calls.
        if (attempt > 0 || /** @type {any} */ (e).code !== 'ENOENT') throw e;
      }
    }
    await dropOlderTimes(markPath);
  }

  // The mark first: once it is written, no process serves what the purge
  // hides.
  async function purge(kind, name, at) {
    await writeMark(markDir(kind === 'tags' ? 'tag' : 'path', name), at);
    await sweep();
    const mine = own();
    let deleted = [];
    for (const root of await roots()) {
      const keys = await deleteByIndex(root, kind, name);
      if (root === mine) deleted = keys;
    }
    return deleted;
  }

  async function removeKey(root, key) {
    const record = await readJson(entryFile(root, key));
    if (!record) return false;
    await rm(entryFile(root, key), { force: true });
    const entry = record.entry || {};
    for (const t of entry.tags || []) await removeFromIndex(root, 'tags', t, key);
    if (entry.path) await removeFromIndex(root, 'paths', entry.path, key);
    return true;
  }

  // Marks this deployment's directory as in use, and removes what has
  // expired: every other deployment's directory nothing has marked (or
  // written to) for maxTtl plus sweepEvery, and every purge time a newer one
  // replaces or that is older than MARK_TTL_SECONDS. A store marks its
  // directory at most every sweepEvery while it writes, and each entry lives
  // at most maxTtl (a week at most) from its render, so nothing live is in a
  // directory that old, and no live entry is old enough for such a mark to
  // hide.
  let sweptAt = -Infinity;
  async function sweep() {
    const at = Date.now();
    if (at - sweptAt < sweepEvery) return;
    sweptAt = at;
    await removeOldMarks(at);
    if (!deploymentId()) return;
    const mine = own();
    await atomicWrite(join(mine, 'in-use'), String(at));
    let names;
    try { names = await readdir(deploymentsDir); } catch { return; }
    for (const name of names) {
      const root = join(deploymentsDir, name);
      if (root === mine) continue;
      let lastUsed;
      try { lastUsed = (await stat(join(root, 'in-use'))).mtimeMs; } catch {
        // Not marked yet: a store that just made it is about to.
        try { lastUsed = (await stat(root)).mtimeMs; } catch { continue; }
      }
      if (at - lastUsed > maxTtl * 1000 + sweepEvery) await rm(root, { recursive: true, force: true });
    }
  }

  async function removeOldMarks(at) {
    const dirs = [allMarkDir()];
    for (const kind of ['tag', 'path']) {
      try {
        for (const d of await readdir(join(marksDir, kind))) dirs.push(join(marksDir, kind, d));
      } catch { /* none yet */ }
    }
    for (const markPath of dirs) {
      const newest = await dropOlderTimes(markPath);
      if (newest === undefined) continue;
      let written;
      try { written = (await stat(join(markPath, newest))).mtimeMs; } catch { continue; }
      if (at - written > MARK_TTL_SECONDS * 1000) {
        await rm(join(markPath, newest), { force: true });
        await rmdir(markPath).catch(() => {});
      }
    }
  }

  async function walkKeys(root) {
    const out = [];
    const entriesDir = join(root, 'entries');
    let shards;
    try { shards = await readdir(entriesDir); } catch { return out; }
    for (const a of shards) {
      const aDir = join(entriesDir, a);
      let st; try { st = await stat(aDir); } catch { continue; }
      if (!st.isDirectory()) continue;
      for (const b of await readdir(aDir)) {
        const bDir = join(aDir, b);
        try { if (!(await stat(bDir)).isDirectory()) continue; } catch { continue; }
        for (const f of await readdir(bDir)) {
          if (!f.endsWith('.json')) continue;
          const rec = await readJson(join(bDir, f));
          if (rec && rec.key != null) out.push(rec.key);
        }
      }
    }
    return out;
  }

  // Every key crossing into this store is redacted first, exactly as the Redis
  // store does. The entry FILENAME was always safe (hashKey hashes the whole
  // key), but the key is also written into the file BODY and into every reverse
  // index file, and the vary segment carries raw header/cookie VALUES. A route
  // declaring `vary: ['cookie:session']` was therefore writing each visitor's
  // session token to disk in cleartext, three copies per entry, with no TTL on
  // the index files: readable from a container image, a volume snapshot, a
  // backup, or any log shipper tailing the cache dir. Redaction is idempotent,
  // so the internal helpers (which read keys back out of index files) can pass
  // them around without tracking whether they have been redacted already.
  return {
    async get(key, at = Date.now()) {
      const rec = await readJson(entryFile(own(), redactVary(key)));
      if (!rec || !rec.entry) return null;
      const entry = reviveEntry(rec.entry);
      if (unservable(entry, deploymentId)) return null;
      // Past maxTtl, counted from when its render started.
      const renderedAt = Number(entry.renderedAt);
      if (Number.isFinite(renderedAt) && at - renderedAt > maxTtl * 1000) return null;
      // An entry whose render started at or before its last purge is gone.
      if (hiddenBy(entry, await purgedAt(entry))) return null;
      return entry;
    },
    async set(key, entry) {
      if (!mayKeep(entry)) return;
      await sweep();
      const root = own();
      const rk = redactVary(key);
      // de-index any previous version's tags/path first
      const prev = await readJson(entryFile(root, rk));
      if (prev && prev.entry) {
        for (const t of prev.entry.tags || []) await removeFromIndex(root, 'tags', t, rk);
        if (prev.entry.path) await removeFromIndex(root, 'paths', prev.entry.path, rk);
      }
      await atomicWrite(entryFile(root, rk), JSON.stringify({ key: rk, entry }));
      for (const t of entry.tags || []) await addToIndex(root, 'tags', t, rk);
      if (entry.path) await addToIndex(root, 'paths', entry.path, rk);
    },
    async delete(key) {
      return removeKey(own(), redactVary(key));
    },
    // `at` is the purge's time on the engine's clock.
    async deleteByTag(tag, at) {
      return purge('tags', tag, at);
    },
    async deleteByPath(path, at) {
      return purge('paths', path, at);
    },
    // Every deployment's entries; then a mark that hides what a render under
    // way stores after it. Marks stay until they expire: one another process
    // writes meanwhile is not lost.
    async clear(at) {
      let names = [];
      try { names = await readdir(dir); } catch { /* nothing yet */ }
      for (const name of names) {
        if (name !== 'purged') await rm(join(dir, name), { recursive: true, force: true });
      }
      sweptAt = -Infinity;
      await writeMark(allMarkDir(), at);
    },
    // This deployment's keys.
    async keys() {
      return walkKeys(own());
    },
  };
}
