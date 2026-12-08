// What Framework Server Light Islands - TypeScript Definitions
// Lightweight client-only island loader with zero dependency on what-core or hydrate().

export type LightIslandMode = 'load' | 'idle' | 'visible' | 'action' | 'media' | 'static';

export type LightIslandCleanup = () => void;

export type LightIslandSetup<P extends Record<string, unknown> = Record<string, unknown>> = (
  el: HTMLElement,
  props: P,
) => void | LightIslandCleanup | { mount?: (el: HTMLElement, props: P) => void | LightIslandCleanup };

export interface LightIslandObject<P extends Record<string, unknown> = Record<string, unknown>> {
  mount?: (el: HTMLElement, props: P) => void | LightIslandCleanup;
  setup?: (el: HTMLElement, props: P) => void | LightIslandCleanup;
}

export type LightIslandExport<P extends Record<string, unknown> = Record<string, unknown>> =
  | LightIslandSetup<P>
  | LightIslandObject<P>;

export type LightIslandLoader<P extends Record<string, unknown> = Record<string, unknown>> = () =>
  | Promise<LightIslandExport<P> | { default?: LightIslandExport<P> }>
  | LightIslandExport<P>
  | { default?: LightIslandExport<P> };

export interface LightIslandOptions {
  /** Trigger mode for mounting this light island (default `'idle'`). */
  mode?: LightIslandMode;
  /** Media query used when `mode` is `'media'`. */
  media?: string;
  /** Queue priority (higher mounts first, default `0`). */
  priority?: number;
}

export interface MountLightIslandsOptions {
  /** Root node to scan for `[data-island]` elements (default `document`). */
  root?: ParentNode;
  /** Custom CSS selector (default `'[data-island]'`, or `'[data-island][data-island-lite]'` when `onlyLite` is true). */
  selector?: string;
  /** When true, only scan elements marked with `data-island-lite`. */
  onlyLite?: boolean;
  /** Optional inline registry to register before scanning. */
  islands?: Record<string, LightIslandLoader<any> | ({ loader: LightIslandLoader<any> } & LightIslandOptions)>;
  /** Error handler called when an island loader or setup function throws. */
  onError?: (error: unknown, info: { name: string; el: HTMLElement }) => void;
}

/** Register a lightweight client-only island loader. */
export function registerLightIsland<P extends Record<string, unknown> = Record<string, unknown>>(
  name: string,
  loader: LightIslandLoader<P>,
  options?: LightIslandOptions,
): void;

/**
 * Scan and mount registered light islands without importing the hydration runtime.
 * Returns a `dispose()` function that cancels pending triggers and runs island cleanups.
 */
export function mountLightIslands(options?: MountLightIslandsOptions): () => void;

/**
 * Register a mount callback inside a light island setup function.
 * Any cleanup function returned from `fn` runs when `dispose()` is called.
 */
export function onMount<P extends Record<string, unknown> = Record<string, unknown>>(
  fn: (el: HTMLElement, props: P) => void | LightIslandCleanup,
): void;

/** Alias for `onMount`, avoiding name collision with `what-framework`'s core `onMount`. */
export function onLightMount<P extends Record<string, unknown> = Record<string, unknown>>(
  fn: (el: HTMLElement, props: P) => void | LightIslandCleanup,
): void;
