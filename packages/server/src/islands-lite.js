// What Framework - Lightweight client-only island loader (islands-lite)
// Self-contained runtime with zero dependency on what-core, hydrate(),
// or hydration-data. Designed for static/islands sites that only need
// lightweight DOM/canvas setup and lifecycle cleanup in < 2 KB gzipped.

/**
 * @typedef {'load' | 'idle' | 'visible' | 'action' | 'media' | 'static'} LightIslandMode
 * @typedef {(el: HTMLElement, props: Record<string, any>) => void | (() => void) | { mount?: (el: HTMLElement, props: Record<string, any>) => void | (() => void) }} LightIslandSetup
 * @typedef {{ mount?: (el: HTMLElement, props: Record<string, any>) => void | (() => void), setup?: (el: HTMLElement, props: Record<string, any>) => void | (() => void) }} LightIslandObject
 * @typedef {LightIslandSetup | LightIslandObject} LightIslandExport
 * @typedef {() => Promise<LightIslandExport | { default?: LightIslandExport }> | LightIslandExport | { default?: LightIslandExport }} LightIslandLoader
 * @typedef {{ mode?: LightIslandMode, media?: string, priority?: number }} LightIslandOptions
 * @typedef {{ root?: ParentNode, selector?: string, onlyLite?: boolean, islands?: Record<string, LightIslandLoader | ({ loader: LightIslandLoader } & LightIslandOptions)>, onError?: (error: unknown, info: { name: string, el: HTMLElement }) => void }} MountLightIslandsOptions
 */

/** @type {Map<string, { loader: LightIslandLoader, mode: LightIslandMode, media: string | null, priority: number }>} */
const registry = new Map();
/** @type {WeakSet<Element>} */
const mounted = new WeakSet();
/** @type {WeakSet<Element>} */
const scheduled = new WeakSet();
/** @type {Array<{ priority: number, cancelled: boolean, run: () => Promise<void> }>} */
const queue = [];
let processing = false;
let drainScheduled = false;

/** @type {Array<(el: HTMLElement, props: Record<string, any>) => void | (() => void)> | null} */
let activeMounts = null;

const ACTION_EVENTS = ['click', 'focus', 'mouseover', 'touchstart'];
const TRANSIENT_ATTRS = [
  'data-island-mode',
  'data-island-props',
  'data-island-vnodes',
  'data-island-priority',
  'data-island-stores',
  'data-island-lite',
  'data-what-owner',
  'data-what-row',
];

/**
 * Register a lightweight mount callback inside a light island setup function.
 * Any function returned from `fn` runs when `dispose()` is called.
 *
 * @param {(el: HTMLElement, props: Record<string, any>) => void | (() => void)} fn
 */
export function onMount(fn) {
  if (typeof fn !== 'function') return;
  if (activeMounts !== null) {
    activeMounts.push(fn);
  }
}

/** Alias for `onMount`, exported under a distinct name so `what-framework/islands-lite` never shadows `what-framework`'s core `onMount`. */
export const onLightMount = onMount;

/**
 * Register a client-only light island loader.
 *
 * @param {string} name
 * @param {LightIslandLoader} loader
 * @param {LightIslandOptions} [options]
 */
export function registerLightIsland(name, loader, options = {}) {
  registry.set(name, {
    loader,
    mode: options.mode || 'idle',
    media: options.media || null,
    priority: options.priority || 0,
  });
}

function scheduleDrain() {
  if (processing || drainScheduled || queue.length === 0) return;
  drainScheduled = true;
  queueMicrotask(drainQueue);
}

function enqueue(task) {
  let i = 0;
  while (i < queue.length && queue[i].priority >= task.priority) i++;
  queue.splice(i, 0, task);
  scheduleDrain();
}

function drainQueue() {
  drainScheduled = false;
  if (processing || queue.length === 0) return;
  processing = true;
  const task = queue.shift();
  if (!task || task.cancelled) {
    processing = false;
    scheduleDrain();
    return;
  }
  Promise.resolve(task.run()).finally(() => {
    processing = false;
    scheduleDrain();
  });
}

function parseProps(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function runCleanups(list) {
  for (let i = list.length - 1; i >= 0; i--) {
    try {
      list[i]();
    } catch {
      // Isolate cleanup errors so remaining islands still dispose cleanly.
    }
  }
}

/**
 * Scan for `[data-island]` hosts and mount registered light islands according
 * to their trigger mode and priority. Returns a `dispose()` cleanup function.
 *
 * @param {MountLightIslandsOptions} [options]
 * @returns {() => void}
 */
export function mountLightIslands(options = {}) {
  if (options.islands) {
    for (const [name, config] of Object.entries(options.islands)) {
      if (typeof config === 'function') {
        registerLightIsland(name, config);
      } else if (config && typeof config.loader === 'function') {
        registerLightIsland(name, config.loader, config);
      }
    }
  }

  const root = options.root || (typeof document !== 'undefined' ? document : null);
  if (!root) return () => {};

  const selector = options.selector || (options.onlyLite ? '[data-island][data-island-lite]' : '[data-island]');
  const onError = options.onError || ((error, info) => {
    console.error('[what] Light island mount failed:', info.name, error);
  });

  let disposed = false;
  /** @type {Array<() => void>} */
  const cancelTriggers = [];
  /** @type {Array<() => void>} */
  const cleanups = [];
  /** @type {HTMLElement[]} */
  const tracked = [];

  const elements = root.querySelectorAll(selector);
  for (const node of elements) {
    const el = /** @type {HTMLElement} */ (node);
    if (el.hasAttribute('data-island-self')) continue;
    if (mounted.has(el) || scheduled.has(el) || el.hasAttribute('data-island-hydrated')) continue;

    const name = el.getAttribute('data-island');
    if (!name) continue;
    const entry = registry.get(name);
    if (!entry) {
      if (el.hasAttribute('data-island-lite')) {
        console.warn(`[what] Light island "${name}" not registered`);
      }
      continue;
    }

    const attrMode = el.getAttribute('data-island-mode');
    const mode = !attrMode || attrMode === 'light' ? (entry.mode || 'load') : attrMode;
    if (mode === 'static') continue;

    const rawPriority = el.getAttribute('data-island-priority');
    const parsedPriority = rawPriority != null ? parseInt(rawPriority, 10) : NaN;
    const priority = Number.isNaN(parsedPriority) ? entry.priority : parsedPriority;
    const props = parseProps(el.getAttribute('data-island-props'));

    scheduled.add(el);
    tracked.push(el);

    const mountOne = async () => {
      if (disposed || mounted.has(el) || el.hasAttribute('data-island-hydrated')) return;
      mounted.add(el);

      /** @type {Array<() => void>} */
      const localCleanups = [];
      try {
        const mod = await entry.loader();
        if (disposed) {
          mounted.delete(el);
          scheduled.delete(el);
          return;
        }
        const target = /** @type {LightIslandExport | undefined} */ (
          mod && typeof mod === 'object' && 'default' in mod ? mod.default : mod
        );
        /** @type {Array<(el: HTMLElement, props: Record<string, any>) => void | (() => void)>} */
        const queuedMounts = [];
        const prevMounts = activeMounts;
        activeMounts = queuedMounts;
        let result;
        try {
          if (typeof target === 'function') {
            result = target(el, props);
          } else if (target && typeof target === 'object') {
            const fn = typeof target.mount === 'function'
              ? target.mount
              : (typeof target.setup === 'function' ? target.setup : null);
            if (fn) result = fn.call(target, el, props);
          }
        } finally {
          activeMounts = prevMounts;
        }

        if (typeof result === 'function') {
          localCleanups.push(result);
        } else if (result && typeof result === 'object' && typeof result.mount === 'function') {
          const cleanup = result.mount(el, props);
          if (typeof cleanup === 'function') localCleanups.push(cleanup);
        }

        for (const fn of queuedMounts) {
          const cleanup = fn(el, props);
          if (typeof cleanup === 'function') localCleanups.push(cleanup);
        }

        if (disposed) {
          runCleanups(localCleanups);
          mounted.delete(el);
          scheduled.delete(el);
          return;
        }

        for (const cleanup of localCleanups) cleanups.push(cleanup);

        // Keep data-island intact so [data-island] CSS does not reflow.
        el.setAttribute('data-island-hydrated', 'true');
        for (const attr of TRANSIENT_ATTRS) el.removeAttribute(attr);

        const view = el.ownerDocument?.defaultView ?? globalThis;
        if (typeof view.CustomEvent === 'function') {
          el.dispatchEvent(new view.CustomEvent('island:hydrated', {
            bubbles: true,
            detail: { name, mode, lite: true },
          }));
        }
      } catch (error) {
        runCleanups(localCleanups);
        mounted.delete(el);
        scheduled.delete(el);
        onError(error, { name, el });
      }
    };

    const scheduleTask = (taskPriority) => {
      if (disposed) return;
      const task = { priority: taskPriority, cancelled: false, run: mountOne };
      cancelTriggers.push(() => { task.cancelled = true; });
      enqueue(task);
    };

    const win = el.ownerDocument?.defaultView ?? (typeof window !== 'undefined' ? window : null);

    switch (mode) {
      case 'load':
        scheduleTask(priority + 1000);
        break;

      case 'idle':
        if (win && typeof win.requestIdleCallback === 'function') {
          const id = win.requestIdleCallback(() => scheduleTask(priority));
          cancelTriggers.push(() => {
            if (typeof win.cancelIdleCallback === 'function') win.cancelIdleCallback(id);
          });
        } else {
          const id = setTimeout(() => scheduleTask(priority), 200);
          cancelTriggers.push(() => clearTimeout(id));
        }
        break;

      case 'visible': {
        const IO = (win && win.IntersectionObserver) || (typeof IntersectionObserver !== 'undefined' ? IntersectionObserver : null);
        if (!IO) {
          scheduleTask(priority);
        } else {
          const observer = new IO((entries, obs) => {
            for (const item of entries) {
              if (item.isIntersecting) {
                obs.disconnect();
                scheduleTask(priority);
                break;
              }
            }
          }, { rootMargin: '200px' });
          observer.observe(el);
          cancelTriggers.push(() => observer.disconnect());
        }
        break;
      }

      case 'media': {
        const matchMedia = win && typeof win.matchMedia === 'function' ? win.matchMedia.bind(win) : null;
        if (!matchMedia) {
          scheduleTask(priority);
        } else {
          const mq = matchMedia(entry.media || '(max-width: 768px)');
          if (mq.matches) {
            scheduleTask(priority);
          } else {
            const onChange = (e) => {
              if (e.matches) {
                mq.removeEventListener('change', onChange);
                scheduleTask(priority);
              }
            };
            mq.addEventListener('change', onChange);
            cancelTriggers.push(() => mq.removeEventListener('change', onChange));
          }
        }
        break;
      }

      case 'action': {
        const onAction = () => {
          for (const evt of ACTION_EVENTS) el.removeEventListener(evt, onAction);
          scheduleTask(priority + 500);
        };
        for (const evt of ACTION_EVENTS) el.addEventListener(evt, onAction, { once: true, passive: true });
        cancelTriggers.push(() => {
          for (const evt of ACTION_EVENTS) el.removeEventListener(evt, onAction);
        });
        break;
      }

      default:
        scheduleTask(priority);
    }
  }

  return function dispose() {
    if (disposed) return;
    disposed = true;
    runCleanups(cancelTriggers);
    runCleanups(cleanups);
    cancelTriggers.length = 0;
    cleanups.length = 0;
    for (const el of tracked) {
      scheduled.delete(el);
      mounted.delete(el);
    }
    tracked.length = 0;
  };
}
