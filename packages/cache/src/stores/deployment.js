// The deployment a persistent store's entries belong to (KV, Redis,
// filesystem). Each scopes its entries to it, so a new deploy starts with an
// empty cache and never serves HTML that points at the last build's hashed
// assets.
//
// A page with no `revalidate` is durable: nothing but a purge or the store's
// `maxTtl` ends it. A store that knows no deployment cannot tell this
// deploy's durable pages from the last one's, so it neither keeps nor serves
// them (it logs once). v0.16 and earlier wrote every static page that way,
// with no expiry. Timed pages are still cached: one the last deploy rendered
// is served until its `revalidate` (and `swr`) runs out.

/** The longest a persistent store keeps an entry: a week. */
export const DEFAULT_MAX_TTL_SECONDS = 7 * 24 * 60 * 60;

/** A purge mark outlives `maxTtl` by this much, for clocks that differ. */
export const MARK_MARGIN_SECONDS = 60 * 60;

/**
 * The deployment the cache belongs to, when a store's `deployment` option
 * names none: Vura's VURA_DEPLOYMENT_ID, else the WHAT_BUILD_ID
 * buildVuraOutput defines in the bundle (or the environment sets: on Node,
 * the git commit, say), else none.
 */
export function currentDeployment() {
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
 * The deployment id a store's `deployment` option names (a string, or a
 * function that returns one), read on first use: '' for none.
 * @param {string | (() => string) | undefined} option
 * @returns {() => string}
 */
export function deploymentOf(option) {
  /** @type {string | null} */
  let id = null;
  return () => {
    if (id === null) {
      const value = typeof option === 'function' ? option() : option;
      id = value ? String(value) : '';
    }
    return id;
  };
}

/** An entry with no `revalidate`: it never goes stale on its own. */
export function isDurable(entry) {
  return entry.expiresAt == null || !Number.isFinite(Number(entry.expiresAt));
}

/**
 * True when a store must read `entry` as a miss: a durable entry, in a store
 * that knows no deployment. v0.16 wrote one for every static page, under the
 * same key, with no expiry.
 * @param {any} entry
 * @param {() => string} deployment
 */
export function unservable(entry, deployment) {
  return !deployment() && isDurable(entry);
}

/**
 * True when a purge mark at `mark` hides `entry`: its render started at or
 * before the purge.
 * @param {any} entry
 * @param {number} mark
 */
export function hiddenBy(entry, mark) {
  return Number(entry.renderedAt) <= mark;
}

/**
 * A store's check that it may keep `entry`: false, logged once per store,
 * for a durable entry when the store knows no deployment.
 * @param {string} store the store's factory, for the message
 * @param {() => string} deployment
 * @param {{ warn?: Function }} logger
 */
export function durableGuard(store, deployment, logger) {
  let warned = false;
  return (entry) => {
    if (deployment() || !isDurable(entry)) return true;
    if (!warned) {
      warned = true;
      logger.warn?.(`[what-isr] ${store}: a page with no \`revalidate\` is not cached, because no deployment id tells this deploy's pages from the last one's. Set WHAT_BUILD_ID to a value that changes every deploy (the git commit), or pass { deployment }.`);
    }
    return false;
  };
}

/** Seconds `entry` may still live: at most `maxTtl` from when its render started. */
export function remainingTtl(entry, at, maxTtl, minTtl) {
  const renderedAt = Number(entry.renderedAt);
  const age = Number.isFinite(renderedAt) ? Math.max(0, (at - renderedAt) / 1000) : 0;
  const left = Math.floor(maxTtl - age);
  const expiresAt = Number(entry.expiresAt);
  // A timed entry is reclaimed once past its swr window.
  const wanted = entry.expiresAt != null && Number.isFinite(expiresAt)
    ? Math.ceil((expiresAt - at) / 1000) + (Number(entry.swrWindow) || 0)
    : left;
  return Math.max(minTtl, Math.min(left, wanted));
}
