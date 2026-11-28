// what-core/hot: the hot replacement runtime what-compiler's Vite plugin
// calls from each module of the app in the dev server (src/hot.js). Not for
// applications: the plugin writes every call.

/** @internal A module's hot context. */
export interface HotModule {
  /** The callback of `import.meta.hot.accept()`. */
  accept(module: unknown): void;
  /** Register a component the module declares; returns `fn`. */
  component<F extends Function>(name: string, fn: F, signature: string | null, deps: () => unknown[]): F;
  /** Register an exported function, compared with its next version. */
  fn(name: string, signature: string | null, deps: () => unknown[]): void;
  /** A module-scope value: the previous version's while its source and what it reads are unchanged. */
  keep<T>(name: string, signature: string | null, deps: () => unknown[], init: () => T): T;
  /** The module ran to its end; `exported` names its exports other than components. */
  done(exported: string[]): void;
}

/** @internal The hot context of the module whose `import.meta.hot` is `hot`. */
export function _$hot(hot: unknown, accepts: 0 | 1, file: string): HotModule;
