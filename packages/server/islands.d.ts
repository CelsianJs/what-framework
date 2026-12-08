// What Framework Server Islands - TypeScript Definitions

import { VNode, VNodeChild, Signal, Component, ServerContext } from 'what-core';

// --- Islands ---

export type IslandModuleLoader = () => Promise<{ default?: Component<any> } | Component<any>>;

export interface IslandOptions {
  /** Hydration mode */
  mode?: 'static' | 'idle' | 'visible' | 'load' | 'media' | 'action' | 'light';
  /** Media query for 'media' mode */
  media?: string;
  /** Priority (higher = hydrate first) */
  priority?: number;
  /** Shared stores this island uses */
  stores?: string[];
}

/** Register an island component */
export function island(
  name: string,
  loader: IslandModuleLoader,
  options?: IslandOptions
): void;

export interface IslandProps {
  name: string;
  props?: Record<string, unknown>;
  mode?: IslandOptions['mode'];
  priority?: number;
  stores?: string[];
  /** Host element tag name (safe lowercase HTML container tag, default `'div'`). */
  as?: string;
  /** CSS class applied to the island host element. */
  class?: string;
  /** Alias for `class` applied to the island host element. */
  className?: string;
  /** Inline CSS string or style object applied to the island host element. */
  style?: string | Record<string, string | number | undefined>;
  /** Mark this island as client-only for `what-server/islands-lite` (skipped by `hydrateIslands()`). */
  clientOnly?: boolean;
  /** Alias for `clientOnly` (marks host with `data-island-lite="true"`). */
  lite?: boolean;
  children?: VNodeChild;
}

/** Island component wrapper for SSR */
export function Island(props: IslandProps): VNode;

/** Options of the island runtime's hydration. */
export interface HydrateIslandsOptions {
  /** Receives each mismatch of every island it hydrates, whenever that island hydrates, as hydrate()'s option does. */
  onHydrationError?: (mismatch: { kind: string; component: string; ownerPath: string | null; path: string; expected: string; found: string; recovery: string }) => void;
}

/**
 * Hydrate all islands on the page. An island that is hydrated, waiting or
 * loading is skipped. One whose loader failed is tried again by the next call.
 */
export function hydrateIslands(options?: HydrateIslandsOptions): void;

/** Auto-discover and register islands */
export function autoIslands(registry: Record<string, {
  loader: IslandModuleLoader;
  mode?: IslandOptions['mode'];
  media?: string;
  priority?: number;
  stores?: string[];
} | IslandModuleLoader>, options?: HydrateIslandsOptions): void;

/** Raise every waiting instance of an island to `newPriority` (default 100); a higher priority it has already is kept. */
export function boostIslandPriority(name: string, newPriority?: number): void;

// --- Shared Island State ---

export interface IslandStore<T extends Record<string, unknown>> {
  _signals: { [K in keyof T]: Signal<T[K]> };
  _subscribe: <K extends keyof T>(key: K, fn: (value: T[K]) => void) => () => void;
  _batch: (fn: () => void) => void;
  _getSnapshot: () => T;
  _hydrate: (data: Partial<T>) => void;
}

/** Create a shared store for islands */
export function createIslandStore<T extends Record<string, unknown>>(
  name: string,
  initialState: T
): T & IslandStore<T>;

/** Get or create a shared store */
export function useIslandStore<T extends Record<string, unknown>>(
  name: string,
  fallbackInitial?: T
): T & IslandStore<T>;

/** Serialize all shared stores for SSR */
export function serializeIslandStores(): string;

/** Snapshot every shared store for the current render context */
export function getIslandStoresSnapshot(context?: ServerContext | null): Record<string, Record<string, unknown>>;

/** Hydrate shared stores from SSR data */
export function hydrateIslandStores(serialized: string | Record<string, Record<string, unknown>>): void;

// --- Progressive Enhancement ---

/** Enhance elements matching selector */
export function enhance(selector: string, handler: (el: Element) => void): void;

/** Enhance forms for AJAX submission */
export function enhanceForms(selector?: string): void;

// --- Debugging ---

export interface IslandStatus {
  registered: string[];
  hydrated: number;
  pending: number;
  queue: { name: string; priority: number }[];
  stores: string[];
}

export function getIslandStatus(): IslandStatus;
