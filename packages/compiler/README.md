# what-compiler

JSX compiler for [What Framework](https://whatfw.com). Transforms JSX into optimized DOM operations for the browser, and into string templates for the server, via an optional native Rust/OXC backend with transparent Babel fallback and a Vite plugin for seamless integration. Also provides file-based routing via `virtual:what-routes`.

## Install

```bash
npm install what-compiler --save-dev
```

Install it at the release of what-framework and what-core: its output runs
only on the runtime of its own release. The packages declare each other as
peers, so npm refuses an install that mixes releases. Where the install allows
one (pnpm, Yarn, Bun, `--legacy-peer-deps`), the Vite plugin, and the Babel
plugin on Node 20.16+ and 22.3+, stop before compiling with
`ERR_COMPILER_RUNTIME_MISMATCH`, naming both versions.

## Vite Plugin

The recommended way to use the compiler. Add it to your Vite config:

```js
// vite.config.js
import { defineConfig } from 'vite';
import what from 'what-compiler/vite';

export default defineConfig({
  plugins: [what()],
});
```

### Options

```js
what({
  include: /\.[jt]sx$/,       // File extensions to process (default: .jsx/.tsx)
  exclude: /\/node_modules\//, // Files to exclude (default: a node_modules directory)
  compileDependencies: null,  // Additional dependency paths to compile as app source
  sourceMaps: true,           // Enable source maps (default: true)
  production: false,          // Enable production optimizations (default: auto)
  pages: 'src/pages',         // Pages directory for file-based routing
  autoSelector: true,         // Rewrite selected() === row.id in keyed rows to a selector (default: true)
  ssr: true,                  // Compile server transforms with the server target (default: true)
  ssrGuard: true,             // false: compile every server transform for the DOM, whatever ssr says (default: true)
  hydratable: 'auto',         // Client output that hydrate() adopts server markup with (default: 'auto')
  hot: true,                  // Hot replacement in the dev server (default: on in development)
  verbose: false,             // Also print notes on correct code: auto-selector rewrites, <For> (default: false)
  workers: false,             // vite build: true or a number compiles in worker threads (see "Compile workers")
  native: true,               // Use the native Rust/OXC backend when available, falling back to Babel (default: true)
})
```

### Native Rust/OXC Backend

The repository includes an optional native Rust/OXC compiler backend (`packages/compiler-native`, built with OXC + NAPI-RS + Rayon) that compiles DOM, hydratable DOM, and compiled SSR JSX/TSX with V3 source maps, loading `@babel/core` lazily only when a module needs fallback.

- **Availability**: prebuilt per-platform binaries are not yet shipped inside the npm tarball, so npm installs use the Babel backend automatically. In a source checkout, run `npm run build:native` (requires a Rust toolchain) to build the native addon for your platform; `what-compiler/vite` and the worker compile pool then pick it up automatically.
- **Transparent fallback**: unsupported constructs, runtime errors, or missing platform binaries fall back automatically to the Babel backend with zero-byte-diff production bundle parity.
- **Opt-out**: set `WHAT_COMPILER_JS=1` in the environment or pass `what({ native: false })` in `vite.config.js` to force the Babel backend.
- **Measured workspace impact**: 100% native hit rate on the 1,121-file mixed corpus (zero `@babel/core` load), ~71x single-thread compile throughput (44.3 ms cold / 39.1 ms warm) and ~186x batch throughput (16.7 ms cold / 14.9 ms warm, ~75k files/s), with ~75-79% lower RSS (64.6 MiB single-thread, 75.2 MiB batch).

### Module preload polyfill

The plugin turns off Vite's modulepreload polyfill (`build.modulePreload.polyfill`), about 710 bytes in every entry chunk. It only helps browsers without native `modulepreload` (Safari before 17, Firefox before 115), and those still load every chunk without it, only later. An app that sets `build.modulePreload` or its `polyfill` key keeps its own value. To turn the polyfill back on:

```js
export default defineConfig({
  plugins: [what()],
  build: { modulePreload: { polyfill: true } },
});
```

### Compile workers

`vite build` compiles on the main thread unless you ask for workers. With
`workers` on, it hands the compile to `node:worker_threads` workers once a
build has compiled 512 modules on the main thread, and keeps compiling there
until a worker has loaded the compiler, so no module waits for one to start.
The output is byte-identical to a main-thread build, and errors, warnings and
duplicate server action IDs report as they do there. The dev server always
compiles on the main thread.

- `what({ workers: true })` starts `os.availableParallelism() - 1` workers, at
  most 4, and none with fewer than 4 available cores.
- `what({ workers: 6 })` sets the pool size.
- `what({ workers: false })`, the default, compiles on the main thread.
- `WHAT_COMPILER_WORKERS` overrides the option: `0` compiles on the main
  thread, any other whole number sets the pool size.

The pool is off by default because it spends more CPU than it saves in wall
time on every app measured. On generated apps with 8 available cores, about
1,100 modules built 10% faster for 39% more CPU time, and about 330 modules
tied for 35% more. A 1,063-module app tied on wall time for 23% more CPU. Turn
it on where wall time matters more than CPU, such as a large app on an idle
build machine with spare cores, and measure: past 4 workers the bundler, which
stays on the main thread, is the limit, and each worker holds its own Babel
(about 90 MB at the peak of a 1,063-module build).

The workers end with the build, so `vite build` exits as it did before. A
worker that stops fails the build with an error naming the module it was
compiling.

### Hot replacement

In the dev server a saved edit is applied in place, without a reload. Each
mounted instance of a component whose code changed is built again where it
stands, under the same parent, context and error boundaries; its parent, its
siblings and every node outside it keep their state, and the focus and typed
text stay. The edited component keeps its own state while its state calls are
unchanged, as React's Fast Refresh does: each `signal()`, `useState()`,
`useSignal()` and `useReducer()` call in its body, and in the custom hooks of
its file it calls, takes back its value; a changed one (its initial value,
what it is assigned to, one added or removed) starts them all again, and
`// @refresh reset` in the file starts them again on every edit. A
module-scope value that is not a function (`export const count = signal(0)`,
a store, a `new Map()`) keeps its value while its own line is unchanged, so
editing a store's action keeps the state it acts on, and the components that
import the action are built again with the new one. A file router page edit
replaces the page and keeps its layouts; a layout edit replaces the layout
and keeps the page and the layouts inside it, with the focus and the
selection of a field there, unless a context the page can read has another
value in the new layout. With the server rendering in
development, the next request renders the new code. An instance whose output
is one element is that element, as in production (`<Comp />` is the element,
with no markers); one that renders more, or that a region, a list row or a
component's output of several nodes holds, has `<!--hot-->` markers.

The page reloads only where running the new code in place cannot be correct:
a module that runs statements at its top level (the entry that calls
`mount()`, a module that starts an `effect()` when it loads), an update that
would run one again on its way up, a page's `loader` or route exports, and an
update no module above it takes (Vite's rule). An edit that fails to compile,
or whose new code throws while it runs or renders, shows in Vite's overlay and
as `ERR_HOT_UPDATE_FAILED`; the page keeps the code it had, and the next save
that works applies. A component's instances take an edit together: new code
that throws for one of them is applied to none, nor to one mounted after. Each update is an `hmr:update` event in the devtools and
in `what_events` (`types: ["hmr"]`). Nothing of it reaches a server module or
a production build. `hot: false` turns it off: every edit then goes to Vite,
which reloads the page.

### Dependencies

Published files of What itself keep the framework transform rules. `what-devtools/panel` ships precompiled `dist/DevPanel.js` and `dist/DevPanel.min.js` tiers (so consumers do not need a JSX compiler configured for `node_modules`), while workspace source JSX files continue to compile when linked from source. Vite also compiles third-party dependency
files containing JSX when the package declares `what-framework` or
`what-core` in `dependencies` or `peerDependencies`. This includes linked
packages resolved under `node_modules` with `resolve.preserveSymlinks`.
Other dependency files containing JSX get `ERR_DEPENDENCY_JSX`. If their JSX
is written for What, opt them in with a path matcher:

```js
what({ compileDependencies: [/node_modules\/my-ui-kit\//] })
```

For server builds, put source packages in Vite's `ssr.noExternal` so Vite
passes their files through the compiler before Node loads them.

### Hydration

`hydrate()` adopts server-rendered markup when the client is compiled with the
`hydratable` option: templates claim the server's nodes in document order
instead of cloning new ones, components keep the server's owner paths, and
keyed lists adopt their rows. The same output still mounts with `mount()`. The
Vite plugin's `'auto'` turns it on when the config says the app renders on the
server (`appType: 'custom'`, `build.ssr` or `build.ssrManifest`) and leaves a
client-only project on plain output; pass `true` or `false` to decide. With the
Babel plugin, pass `hydratable: true` (off by default). Client output built
without it renders the page again under `hydrate()` and reports one
`ERR_HYDRATION_MISMATCH` of kind `not-hydratable`.

### Keyed lists

`items().map((item) => <li key={item.id}>…</li>)` is lowered to keyed rows. A
row keeps its DOM and state for as long as its key is in the list, and a row
that reads its item for more than its key reads it through the row's item cell,
so a new object under the same key (an immutable update, a refetch) shows in
place; a row that hands the item to a component, which takes its props once,
is built again from the new item.

### Moved imports

Every script module the plugin transforms (`.js`, `.mjs`, `.cjs`, `.jsx`, `.ts`,
`.tsx`, ... outside `exclude`) is checked for names the root entry
(`what-framework`, `what-core`) no longer exports, in imports and re-exports
alike. One fails the build, and the dev server's transform, with
`ERR_MOVED_IMPORT` at the first such name's `path:line:column`, listing each
name with where it went or what replaces it: the answer
[UPGRADING.md](../what/UPGRADING.md) and eslint-plugin-what's
`no-moved-imports` rule give, which `eslint --fix` applies. Type-only imports,
subpath imports and import statements quoted in a string are left alone. It
has no option: the bundler would fail on the same import, with only "is not
exported".

### Server builds

Modules Vite transforms for the server (`vite build --ssr`, SSR in the dev
server, the `ssr` environment) are compiled with the server target: string
templates that every what-server renderer accepts (`renderToString`,
`renderToHydratableString`, `renderToStream`, `renderDocument`, ...), so the
same components render on both sides. `ssr: false` compiles server transforms
as client output and refuses one that would build DOM with
`ERR_COMPILED_JSX_IN_SSR`; `ssrGuard: false` compiles every server transform
for the DOM, with or without `ssr: false`, for a test runner that applies SSR
transforms in a process with a DOM.

Compiled server JSX means what the same JSX means as `h()` calls: a plain hole
(`{label}`, `id={props.id}`) is read when the JSX expression runs, a reactive one
(`{count()}`, `title={t()}`) is rendered where the markup is placed, and a hole
that throws or suspends is handled as `h()` handles it, in every renderer. A
string is always escaped, including one a `.map()` or `<For>` row returns; only
compiled markup is written as HTML. The text of `<script>` and `<style>` is
written as it is, with the sequences that could end the element encoded.

The dev server's output carries component, signal and binding names with their source
locations (`"Row@src/App.jsx:12:5"`) for devtools; production builds do not.

## Babel Plugin

Use the Babel plugin directly for custom build setups:

```js
// babel.config.js
export default {
  parserOpts: { plugins: ['jsx'] },
  plugins: [
    ['what-compiler/babel', { production: false }],
  ],
};
```

| Option | Default | |
|---|---|---|
| `generate` | `'dom'` | `'dom'`: cloned templates and fine-grained bindings. `'ssr'`: server string templates, imported from `what-framework/ssr-runtime`. |
| `production` | `false` | No development warnings or metadata. |
| `devMetadata` | `false` | Development only: names and `path:line:column` locations for components, What's `signal`/`effect`, and bindings. Format in `babel.d.ts`. |
| `projectRoot` | Babel's cwd | Root that locations and server action ids are relative to. |
| `autoSelector` | `true` | DOM target: `selected() === row.id` in keyed rows becomes a `createSelector` lookup. |
| `verbose` | `false` | Development: print notes on correct code (each auto-selector rewrite, that `<For>` and a keyed `.map()` compile alike) once per file. Warnings print either way. |
| `onActionId` | none | Called with every server action id. |

Both targets reject markup the HTML parser would restructure (a `<div>` in a
`<p>`, a row directly in a `<table>`, ...) with `ERR_INVALID_HTML_NESTING` at
`path:line:column`; the server target also checks the JSX it writes into its
parent's markup (`<p>{ok && <div/>}</p>`, the rows of
`<table>{rows.map(r => <tr/>)}</table>`). Both targets reject static values the
runtime refuses on every path (a `javascript:`, `vbscript:` or `data:` URL,
`srcdoc`, `outerHTML`, a string `innerHTML`, `<script>`/`<style>` text that could
end the element, a namespaced tag such as `<svg:rect>`) with
`ERR_UNSAFE_STATIC_MARKUP`, and JSX as an island prop with
`ERR_JSX_ISLAND_PROP`, since island props are serialized to JSON.

## File-Based Routing

The compiler scans a pages directory and generates a virtual routes module.

```
src/pages/
  _layout.jsx      -> the layout around every page
  index.jsx        -> /
  about.jsx        -> /about
  blog/
    _layout.jsx    -> the layout around every page under /blog, inside the root's
    index.jsx      -> /blog
    [slug].jsx     -> /blog/:slug
  (auth)/
    _layout.jsx    -> the layout around the group's pages only, inside the root's
    login.jsx      -> /login
  [...all].jsx     -> /*
```

A `_layout` goes around the pages of its directory and the directories below
it, nested in the layouts of the directories above, as Next.js's nested
layouts do: `/blog/:slug` renders inside the root layout, then the blog
layout. Moving between two pages keeps the layouts they share (`/blog` to
`/blog/hello` keeps both; `/about` to `/blog` keeps the root's) with their state.

Import the generated routes in your app:

```jsx
import { routes } from 'virtual:what-routes';
import { FileRouter } from 'what-router';
import { mount } from 'what-framework';

mount(<FileRouter routes={routes} />, '#app');
```

A page may export `preload` and `middleware`, which are its route's as on a
route object (what-router): the navigation waits for what `preload` returns,
and `middleware` decides whether the page shows. Both are in the browser's
module; a `loader` never is.

A server entry imports `virtual:what-routes/server`: the same routes, each with
its page's `loader`, `getStaticPaths` and `page` config as live bindings, which
the browser's module leaves out so no loader reaches the client bundle.

```jsx
// src/entry-server.jsx (vite build --ssr src/entry-server.jsx)
import { routes as pages } from 'virtual:what-routes/server';
import App from './App.jsx'; // renders <FileRouter routes={routes} />

export const routes = pages.map((r) => ({ path: r.path, component: App, loader: r.loader, page: r.page, mode: r.mode }));
```

## Sub-path Exports

| Path | Contents |
|---|---|
| `what-compiler` | All exports |
| `what-compiler/vite` | Vite plugin |
| `what-compiler/babel` | Babel plugin |
| `what-compiler/runtime` | Compiler runtime helpers |
| `what-compiler/file-router` | `scanPages`, `extractPageConfig`, `generateRoutesModule` |

## API

| Export | Description |
|---|---|
| `vitePlugin(options?)` | Vite plugin for JSX transform and file routing |
| `what(options?)` | Named alias for the Vite plugin |
| `babelPlugin` | Babel plugin for JSX transformation |
| `scanPages(dir)` | Scan a directory for page files |
| `extractPageConfig(file)` | Extract page configuration from a file |
| `generateRoutesModule(pagesDir, rootDir)` | Generate a routes module string |

## Links

- [Documentation](https://whatfw.com)
- [GitHub](https://github.com/CelsianJs/what-framework)

## License

MIT
