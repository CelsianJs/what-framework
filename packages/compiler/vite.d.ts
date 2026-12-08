// what-compiler/vite — Vite plugin that compiles What JSX and wires the
// file-router and hot replacement (src/vite-plugin.js).

export interface WhatVitePluginOptions {
  /** Files to process. Defaults to /\.[jt]sx$/. */
  include?: RegExp | RegExp[];
  /** Additional files to skip unless compileDependencies matches them. */
  exclude?: RegExp | RegExp[];
  /**
   * Additional dependency paths to compile as app source. Dependency JSX
   * already qualifies when the package declares what-framework or what-core
   * in dependencies or peerDependencies.
   */
  compileDependencies?: RegExp | ((id: string) => boolean) | Array<RegExp | ((id: string) => boolean)>;
  /** Emit source maps. Defaults to true. */
  sourceMaps?: boolean;
  /** Apply production optimizations. Defaults to NODE_ENV === 'production'. */
  production?: boolean;
  /** Pages directory, relative to project root. Defaults to 'src/pages'. */
  pages?: string;
  /**
   * Hot replacement in the dev server: a saved edit rebuilds the changed
   * components in place and keeps module-scope signals and stores (README,
   * "Hot replacement"). Defaults to enabled in dev, disabled in production.
   */
  hot?: boolean;
  /** Resolve the `production` exports condition during build. Defaults to true. */
  prodBundles?: boolean;
  /**
   * Compile modules Vite transforms for the server (SSR, or the 'ssr'
   * environment) with what-compiler's server target, which what-server renders.
   * Defaults to true. With false, a server transform whose output would build
   * DOM is refused with ERR_COMPILED_JSX_IN_SSR.
   */
  ssr?: boolean;
  /**
   * False compiles every server transform for the DOM, whatever `ssr` says,
   * for a process that installs a DOM on purpose, such as a test runner
   * applying SSR transforms. Defaults to true: server transforms use the
   * server target, or with `ssr: false` one that would build DOM is refused.
   */
  ssrGuard?: boolean;
  /**
   * Rewrite `selected() === row.id` inside keyed `.map()` rows to a
   * `createSelector` lookup, so a selection change re-runs two rows instead of
   * every row. Defaults to true; false keeps every comparison as written.
   */
  autoSelector?: boolean;
  /**
   * Print the compiler's notes on correct code in development (what the
   * auto-selector rewrote, that `<For>` and a keyed `.map()` compile alike).
   * Warnings about code that misbehaves print either way. Defaults to false.
   */
  verbose?: boolean;
  /**
   * Compile in worker threads during `vite build`, once a build has compiled
   * 512 modules and a worker is ready. true starts
   * `os.availableParallelism() - 1` workers, at most 4, and none with fewer
   * than 4 available cores; a number sets the pool size. Defaults to false
   * (the main thread), because the pool costs more CPU than it saves in wall
   * time on the apps measured. The environment variable
   * `WHAT_COMPILER_WORKERS` overrides it (`0` is off).
   */
  workers?: boolean | number;
  /**
   * Compile client JSX so that `hydrate()` adopts server-rendered markup
   * (what-compiler's `hydratable` option). `'auto'`, the default, does when
   * the config says the project renders on the server: `appType: 'custom'`,
   * an SSR build, or a client build with `build.ssrManifest`. Set `true` when
   * the client build has none of these.
   */
  hydratable?: boolean | 'auto';
  /**
   * Use the native Rust/OXC compiler backend when available, falling back
   * automatically to Babel for unsupported constructs or missing binaries.
   * Defaults to true. Set to false (or `WHAT_COMPILER_JS=1`) to force Babel.
   */
  native?: boolean;
}

// Structural Vite plugin shape — assignable to Vite's `PluginOption` without a
// hard type dependency on `vite`.
export interface WhatVitePlugin {
  name: string;
  enforce?: 'pre' | 'post';
  [hook: string]: unknown;
}

export interface JsxPreserveConfigInput {
  rolldownVersion?: string;
  viteVersion?: string;
}

/** esbuild/JSX config so Vite preserves What JSX for the plugin to compile. */
export function jsxPreserveConfig(
  input?: JsxPreserveConfigInput,
): Record<string, unknown>;

declare function whatVitePlugin(options?: WhatVitePluginOptions): WhatVitePlugin;

export { whatVitePlugin as what };
export default whatVitePlugin;
