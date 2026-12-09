// CacheStore contract (JSDoc only — JS source, .d.ts ships types) + helpers.
//
// A store maps a cache key -> Entry. All methods are async so memory, filesystem
// and Redis adapters share one interface (memory just resolves synchronously).
//
// @typedef {Object} Entry
// @property {string} html        Rendered body HTML.
// @property {string} [head]      Collected <head> HTML.
// @property {*} [state]          Serialized hydration state (loaderData/resources).
// @property {string[]} [tags]    Tags for group invalidation (revalidateTag).
// @property {string} [path]      Normalized path (for revalidatePath).
// @property {number} renderedAt  ms epoch when rendered.
// @property {number} maxAge      Revalidate seconds (0 = never time-stale).
// @property {number} expiresAt   renderedAt + maxAge*1000 (precomputed).
// @property {number} swrWindow   Grace seconds an expired entry is still served.
// @property {number} [status]    HTTP status (for 404 stubs / fallback skeletons).
// @property {boolean} [partial]  True for fallback skeletons (never durable).
// @property {boolean} [private]  True for per-user renders (never stored/shared).
// @property {Record<string,string>} [headers] The page's own response headers,
//                                 replayed with the entry (headers.js).
//
// @typedef {Object} CacheStore
// @property {(key:string)=>Promise<Entry|null>} get
// @property {(key:string, entry:Entry)=>Promise<void>} set
// @property {(key:string)=>Promise<boolean>} delete
// @property {(tag:string)=>Promise<string[]>} deleteByTag   returns deleted keys
// @property {(path:string)=>Promise<string[]>} deleteByPath returns deleted keys
// @property {()=>Promise<void>} clear
// @property {()=>Promise<string[]>} keys

import { responseHeaderList, isPrivateResponse, storableHeaders } from '../headers.js';

// A hybrid route renders per-request data, so an entry without an explicit
// `revalidate` must NOT be fresh forever. Static routes are content-addressed by
// their build and stay durable until an explicit purge.
const HYBRID_MAX_AGE = 60;

/**
 * Fill an Entry's time fields from `now` + a route config. Used by the ISR
 * engine so every store receives consistent expiry metadata. `out.headers`
 * (the render's response headers) decides whether the render is private and
 * which of them the entry keeps (headers.js).
 */
export function makeEntry(out, config = {}, now = Date.now()) {
  const headerList = responseHeaderList(out.headers);
  // `??`, not `||`: an explicit `revalidate: 0` is a real value and must not be
  // replaced by the hybrid default.
  const fallbackMaxAge = config.mode === 'hybrid' ? HYBRID_MAX_AGE : 0;
  const hasExplicitRevalidate = config.revalidate != null;
  const declaredMaxAge = Number(config.revalidate ?? fallbackMaxAge);
  const maxAge = Number.isFinite(declaredMaxAge) ? declaredMaxAge : fallbackMaxAge;
  const swrWindow = config.swr != null ? Number(config.swr) : maxAge;

  // maxAge 0 has two completely opposite meanings and they must not collapse:
  //   - NOT declared, static route: the page is content-addressed by its build
  //     and stays durable until an explicit purge. expiresAt = Infinity.
  //   - declared `revalidate: 0`: "always revalidate", the same meaning it has
  //     in Next. expiresAt = now, so isFresh() is false from the first read and
  //     every request regenerates.
  // Reading it as Infinity in the second case turned the one setting a developer
  // reaches for to DISABLE caching into cache-forever, which is the worst
  // possible direction for the bug to point.
  const expiresAt = maxAge > 0
    ? now + maxAge * 1000
    : (hasExplicitRevalidate ? now : Infinity);
  return {
    html: out.html || '',
    head: out.head || '',
    state: out.state ?? null,
    tags: out.tags || config.tags || [],
    path: out.path || config.path,
    status: out.status || 200,
    partial: !!out.partial,
    private: !!(out.private || out.usedRequestHeaders || isPrivateResponse(headerList)),
    headers: storableHeaders(headerList),
    renderedAt: now,
    maxAge,
    swrWindow,
    expiresAt,
  };
}

/**
 * An entry read back from JSON. JSON has no Infinity, so a durable entry's
 * `expiresAt` comes back as null: read that as Infinity again, or a page with
 * no `revalidate` would never be fresh and every request would re-render it.
 */
export function reviveEntry(entry) {
  if (entry && typeof entry === 'object' && entry.expiresAt == null) return { ...entry, expiresAt: Infinity };
  return entry;
}

/** Freshness check against a clock. */
export function isFresh(entry, now = Date.now()) {
  return entry.expiresAt === Infinity || now < entry.expiresAt;
}

/** Within the stale-while-revalidate grace window (servable while regenerating). */
export function isServableStale(entry, now = Date.now()) {
  if (isFresh(entry, now)) return true;
  if (entry.swrWindow == null) return false;
  return now < entry.expiresAt + entry.swrWindow * 1000;
}
