# Changelog

All notable changes to What Framework will be documented in this file.

## [Unreleased]

## [0.17.0] - 2026-12-09

### Upgrading from 0.16

- The persistent ISR stores (Redis, filesystem and the new KV store) now
  scope their entries to the deployment. Each deploy starts with an empty
  cache, so the first request for each page after a deploy renders it again.
- On Node, set `WHAT_BUILD_ID` to a value that changes every deploy, such as
  the git commit, or pass `deployment` to the store. On Vura,
  `VURA_DEPLOYMENT_ID` is set for you, and `buildVuraOutput` defines
  `WHAT_BUILD_ID` in the bundle. With no deployment id, a store neither caches
  nor serves a page with no `revalidate`, and logs why once.
- Run Redis with the `noeviction` eviction policy. Under any other policy,
  Redis can evict a purge mark before the entries it hides, and a rollback
  could then serve a purged page.
- An entry now expires `maxTtl` seconds after its render started. The
  default, and the most a store takes, is a week. In 0.16, a page with no
  `revalidate` stayed until it was purged.
- After upgrading, run `store.clear()` once on a Redis or filesystem store, or
  delete the filesystem store's `dir/entries`. 0.16's entries have no expiry,
  and a store with a deployment id never reads or removes them.

### Added

- `createKvStore({ namespace, prefix, deployment, maxTtl, retryDelayMs })` in
  what-isr: an ISR store in a Cloudflare Workers KV namespace, so every isolate
  of a Worker shares one cache. Entries are scoped to the deployment (the
  `deployment` option, else `VURA_DEPLOYMENT_ID`, else the build id) and live
  at most `maxTtl` (a week, also the most it takes) from when their render
  started. A purge writes one timestamp key instead of listing the namespace.
  Every deployment reads it, so a rollback still hides what a newer
  deployment purged, and a write KV refuses with 429 is retried once. KV
  failing never fails a request.
- `createRedisStore` and `createFilesystemStore` take `deployment` and
  `maxTtl`. Their entries are scoped to the deployment (the `deployment`
  option, else `VURA_DEPLOYMENT_ID`, else `WHAT_BUILD_ID`, which a Node app
  can set to its git commit), so a new deploy starts with an empty cache. An
  entry lives at most `maxTtl` (a week, also the most it takes). A purge
  writes a mark, as on KV, that every deployment and every server reads. A
  mark lives a week and an hour, longer than any entry it hides, and never
  moves back. Run Redis with `noeviction`: under any other policy, Redis can
  evict a mark before the entries it hides. The Redis indexes are per
  deployment, so they hold one member per page. The filesystem store removes
  a deployment's directory once nothing has used it for `maxTtl` plus its
  sweep interval.
- `buildVuraOutput` options `isrStore: 'kv'`, which asks Vura for a
  per-project, per-environment KV namespace bound as `WHAT_ISR_KV`, and
  `revalidate: [{ name, schedule, paths, tags }]`, which writes manifest
  `jobs` (at most 50) for Vura's scheduler to call `POST /__what_revalidate`
  with the project's secret. Both need a Vura release that supports them. The
  bundle defines `process.env.WHAT_BUILD_ID`, and the result returns it as
  `buildId`.

### Changed

- A persistent store with no deployment id neither caches nor serves a page
  with no `revalidate`, and logs why once: it cannot tell this deploy's pages
  from the last one's. A timed page the last deploy rendered is still served
  until its `revalidate` runs out.

### Fixed

- The Redis and filesystem ISR stores, with a deployment id, read a page with
  no `revalidate` back as durable. JSON stores `expiresAt: Infinity` as
  `null`, so such a page was never fresh: every request rendered it again and
  rewrote the entry.
- An ISR entry is stamped with the time its render started. A render that a
  purge overlapped is no longer served after the purge: the KV, Redis and
  filesystem stores compare that time with their purge marks, and the engine
  does not store a render one of its own purges overlapped. After the engine
  purges a path, a request for it no longer joins a render that started
  before the purge. After a tag purge, a request still joins, and renders
  again once if the render it joined carried the tag. The engine remembers
  its last 1,024 purged tags and paths, and counts a purge it has forgotten
  as one of both.
- With no `origin` set, nothing renders a page for `http://localhost`.
  `revalidatePath(path, { regenerate: true })` purges the path's default entry
  without rendering it, logs why, and on KV regenerates the origins visitors
  were served. A scheduler's `engine.regenerate(route)` skips the default
  entry and logs that once per path. A request never reads a default entry an
  older version rendered there. `revalidateTag` with `regenerate` on KV purges
  only, and logs that.
- `revalidatePath('/about')` now purges a page first rendered from `/about/`.
  The entry's path was stored as the request had it, so neither the store's
  index nor its purge mark matched.
- A page with `revalidate: 0` and no `swr` is no longer written to the store
  on every request: no request could be served it.
- A cache store that fails to read or write no longer fails the request. The
  engine logs it and renders the page uncached.
- The what-isr README and types named `createRedisStore`'s key option
  `prefix`. It is `namespace`.

## [0.16.1] - 2026-12-09

### Fixed

- On Cloudflare Workers (`createCloudflareHandler`) and on Vura
  (`createVuraHandler`), a stale ISR page now regenerates. The engine served
  the stale page and started the refresh in the background, and the Worker
  ended that work when the response was sent ("This promise was created by a
  request that has since ended"), so the page never refreshed and a later
  request for it could answer 500. The core handler now hands the Worker's
  `ctx.waitUntil` to the engine (`routeMatch.waitUntil`, which what-isr calls
  with the background refresh).
- A cached (ISR) page's loader now sees `request.__env` and `request.__ctx`
  on Cloudflare Workers and Vura. The cache engine and the handler rebuilt
  the request without them, so a loader that read its bindings from
  `request.__env` got `undefined` once the page was cached. They are carried
  over and stay out of the cache key.

### Changed

- `buildVuraOutput` bundles the Function as a Cloudflare Worker, which is
  how Vura runs it (Workers for Platforms, `nodejs_compat`). The bundle adds
  the `workerd` and `worker` export conditions to esbuild's defaults and keeps
  esbuild's `module` condition, which custom conditions would otherwise drop.
  esbuild takes the first matching key in a package's own `exports` order, so
  a package that lists `workerd` before `node` gets its Worker build and one
  that lists `node` first keeps its Node build. `cloudflare:*` imports stay
  external, and a CommonJS `require()` of a Node builtin by literal name is
  bundled as a `node:` import. The `createRequire(import.meta.url)` banner
  stays for a computed `require(name)`. A bundle over the 10 MiB gzipped
  Workers for Platforms limit fails the build with the previous `dist/`
  intact. `createVuraHandler` is the Cloudflare adapter's Worker entry with
  the public URL rebuilt first, so it receives `ctx` (`request.__ctx`). A
  request that reached it over https stays https: a client's
  `x-forwarded-proto` is replaced with `https`, so loaders, ISR keys and the
  action origin check all see https.
- The Vura docs say how revalidation is triggered there: a scheduler or cron
  calls `POST /__what_revalidate` with `x-what-revalidate-secret`. Mounted
  only when the secret is set, as the create-what scaffold does, the path
  answers 404 without a secret and 401 without the right header. A webhook
  created with an empty secret answers 401 to every call.

## [0.16.0] - 2026-12-08

### Added

- **Lightweight island loader (`what-server/islands-lite`):** standalone ~1.8 KB gzipped zero-core island loader supporting `client:load`, `client:idle`, `client:visible`, and `client:media`, plus resilient retry/backoff for transient chunk load errors (`ENG-9156`) and strict `<Island as>` element allow-listing.
- **Rust/OXC native JSX compiler (`what-compiler-native`, private/opt-in):** NAPI-RS native compiler using OXC with full differential parity testing against `what-compiler/babel` in CI (`compiler-native` job), transparent JS fallback, and a publish guard against accidentally shipping host-local `.node` binaries.
- **Release-versioned documentation at [whatfw.com](https://whatfw.com):** canonical unprefixed `v0.16` docs, `/v/0.16` canonical alias, frozen `v0.15` and `v0.14` archives with `noindex, follow` and outdated-version banners, per-version search indexes, and versioned `/llms.txt` / `/llms-full.txt` feeds.
- **Gold Standard security, packaging, and test hardening:** `check-cycles`, `check-secrets`, `check-node-floor`, `eslint-plugin-what` dynamic peer range checks, refreshed `benchmarks.whatfw.com` and `whatfw.com` landing metrics (`5.36KB` compiled counter, `8,600+` passing tests, `26` MCP tools).

### Fixed

- `renderToString()` and `renderToHydratableString()` now throw unhandled
  keyed-list render errors. Previously they returned partial HTML with the
  list missing. An `ErrorBoundary` can render its fallback for a row error,
  and a thrown thenable can reach `Suspense`.

- The full-stack scaffold's `server.js` exits after SIGTERM or SIGINT even
  with a request still open: it gives open requests `SHUTDOWN_TIMEOUT_MS`
  (default 5000) to finish, then closes them. Before, one unfinished request
  kept the process running until the runtime killed it. A second signal exits
  at once, and a `scheduler.stop()` that throws is logged instead of ignored.
- The full-stack scaffold's `server.js` listens on `127.0.0.1` in development
  instead of every interface, and prints the address it bound instead of
  `localhost`. Production still listens on every interface. `HOST` picks
  another address. The development server no longer prints the revalidate
  secret it generates.
- `what preview` and `what dev` on `localhost` (the default host) answer on
  both loopback addresses. Node listened on the first address `localhost`
  resolved to, often only `::1`, so a client that dialled `127.0.0.1` was
  refused. A port that another process holds on `::1` now ends the command
  with the "already in use" message.

- `createServer()` takes `shutdownTimeout` (ms). SIGTERM or SIGINT then stops
  taking connections, closes the idle ones, and closes the requests still
  open at the deadline, so the process exits; before, the server handled the
  signals only when a `scheduler` was passed and could wait forever on an
  open request. A second signal ends the process at once, and a
  `scheduler.stop()` that throws is logged instead of ignored. Without the
  option or a scheduler nothing changes.
- `what preview` serves what `what build` and `what generate` wrote. `/about/`
  answered with the home page although `dist/about/index.html` existed, and
  every path answered 200, so a missing script loaded the home page as code.
  Now a directory URL serves its `index.html`, `/about` redirects (302) to
  `/about/`, and a missing file such as `/nope.js` gets 404. A navigation that
  matches no file (no extension in its last segment, or `Accept: text/html`)
  still gets `dist/index.html`.
- `sendFile()` no longer crashes the server or drops the connection on a file
  it cannot read. An unreadable text file of 1 KB or more threw EACCES from
  the request handler and ended the process; a smaller or binary one reset
  the connection with no status and no log. Now any file that cannot be read,
  including one removed between the stat and the read, answers 500 with
  `Cache-Control: no-store`, logs one `[what-server] sendFile error:` line,
  and the next request is served. The first read of a text file is no longer
  synchronous.
- A `vite build` with compile workers no longer hides an unexpected error in
  the pooled path behind an inline recompile. Only a duplicate server action
  id is compiled again on the main thread, as documented; anything else is
  thrown.
- what-compiler works with Babel 7.29.17 and later. That Babel reports every
  import as a binding that can change, and the compiler read the flag to ask
  whether a binding is reassigned. With a fresh install the auto-selector
  stopped rewriting `selected() === row.id` when `selected` was imported, and
  the warning for a stateful snapshot field read from a relative hook was
  lost. Compiled output is byte-identical to the output under Babel 7.29.7.
- `renderToStream` writes an element that compiled JSX decides where it is
  placed (an `<option>` whose text is its value, the elements inside one) in
  a template that also holds `<svg>` or `<math>`. It reported
  `children.parts is not a function` and failed the page, while
  `renderToString` and `renderToHydratableString` wrote it.
- In development, a store action that assigns a key that is not state, such
  as a misspelt key or a derived value, reports `ERR_STORE_WRITE_NOT_STATE`
  (a warning) once per write. The write was dropped with no message.
  Production still drops it without a report.
- The file router throws when it cannot read a page file (EACCES, EISDIR),
  naming the file. Before, the error was swallowed and the route was
  generated without the page's `page` config or the exports it declares,
  such as `loader`. A page deleted between the scan and the read still gets the
  defaults.
- what-devtools logs a subscriber that throws, as
  `[what-devtools] a "<event>" listener threw:`, and still calls the others.
  It warns when it cannot load `what-core/internal`, where before the panel
  showed no signals, effects or components with no message.
- With `configureText({ measure: true })`, what-text warns once when measuring
  text fails, for example when `@chenglou/pretext` is not installed. The
  error and its install hint were dropped. Text still renders, unmeasured.
- A keyed list whose key function reads the index through a rest parameter,
  a default value or `arguments`, such as `(...a) => a[1]` or
  `(item, i = 0) => item.id + i`, rebuilds a row whose key changed. The
  reconciler told index keys apart by `keyFn.length > 1`, which is 0 or 1 for
  those forms, so when the first row was dropped and one added at the end,
  rows kept their DOM nodes under changed keys. Now a key function of fewer
  than two parameters is asked for the first item's key at index 0 and at
  index 1, and counts as reading the index when the two differ. It is asked
  at most once per update. The
  async-app, data-app and mixed-hydrate size ceilings rise by 64 B each
  for it (+32, +11 and +19 B measured).

### Performance

- Server rendering is faster where pages use URL attributes or compiled
  fragments, with byte-identical HTML. The URL rule (`isUnsafeUrl`, used by
  every renderer and the client) allows a string without a colon at once
  instead of normalizing and splitting it, and a component given h()'s
  shared empty props (every compiled `<>...</>`) gets its props without
  V8's slow object copy. Measured on one pinned core, 5 interleaved rounds,
  renders per second with `renderToString` (`renderToHydratableString` in
  brackets): a compiled 60-article blog 1.14 times as many (1.12), a
  compiled 120-deep component tree 1.12 (1.10), a compiled 60-card catalogue
  page 1.09 (1.04), the blog as h() calls 1.25 (1.01). An 800-row table, the
  h() deep tree and streaming are unchanged within the run-to-run spread of
  about 7%.

- `sendFile()` compresses on libuv's thread pool instead of the request
  path. The first br request for a large text file ran `brotliCompressSync`
  in the handler and blocked every other request for about 20 ms per 1.3 MB.
  Requests for a copy not made yet wait for it and share one compression;
  ETags and 304s are unchanged. Server CPU per asset request is about 18 us,
  against 44 to 55 us for a plain `createReadStream` server.

- A buildless page loads what-core as a few files instead of one per source
  module. what-core gains a `buildless` tier, `dist/buildless/`: every
  export re-exports from one shared, minified `core.js`, so the page still
  has one instance of every module. `clientPackages({ production: true })`
  maps what-core to it, and the `create-what --fullstack` Vura build
  publishes it. Bundlers and Node never select the new condition, so the
  `production` and `module` tiers are unchanged. Storefront makes 21 requests
  instead of 46, the full-stack template's home page 18 instead of 42, each
  for fewer bytes.

- Server-rendered buildless apps become interactive sooner and transfer about
  a seventh of the bytes. what-server's Node entry adds `sendFile()` (br or
  gzip for text, compressed once and cached, a strong ETag with 304,
  `Cache-Control: no-cache` in production), `clientPackages()` and
  `importMapFor()` (the import map of the framework's production builds,
  moved from the full-stack template into the package), and
  `modulePreloads()` with `modulePreloadTags()` (modulepreload links for the
  client entry's static imports, after the import map). The
  `create-what --fullstack` template and the storefront, ops-console,
  scrollytelling and newsroom smoke apps use them. Storefront on a throttled
  connection: 1,014,461 bytes transferred before, 136,225 after, and its
  module graph loads in one round of requests instead of five.
- A module the browser loads can import `action`, `revalidatePath` and
  `<Form>` from the new `what-framework/actions`, which loads 4 modules of
  what-server instead of 16 (no renderer, stream or adapter). It re-exports
  `what-server/actions`, which now also exports `revalidatePath` and
  `revalidateTag`, and the new `what-server/form` (`Form`,
  `ACTION_ENDPOINT`). It is the same what-server instance as
  `what-framework/server`, so an action registered through one is found
  through the other. The `create-what --fullstack` template's
  `post-actions.js` and edit page use it: its home page makes 42 requests
  for 129,800 bytes instead of 55 for 171,676.
- The Vite plugin turns off Vite's modulepreload polyfill, which put about
  710 bytes in every app's entry chunk for browsers without native
  `modulepreload` (Safari before 17, Firefox before 115). Those browsers
  still load every chunk, only later. Set
  `build.modulePreload: { polyfill: true }` to keep it.
- `vite build` can compile in worker threads: `what({ workers: true })`
  (available cores minus one, at most 4, and none with fewer than 4 available
  cores), `what({ workers: n })` or `WHAT_COMPILER_WORKERS=n`. The pool starts
  once a build has compiled 512 modules, and the main thread keeps compiling
  until a worker has loaded the compiler. The output is byte-identical. It is
  off by default: on every app measured it spent more CPU than it saved in
  wall time (10% faster for 39% more CPU at about 1,100 modules on 8 cores, a
  tie for 23% more at 1,063). The compiler README says when to turn it on.
- Compile a module with no JSX (one the Vite plugin compiles for its server
  actions or development names) about 20% faster: the compiler no longer runs
  its JSX-only passes and call analysis on it. The output is unchanged.
- The compiler walks each JSX module fewer times before it lowers the JSX:
  one scan instead of two, and passes that only visit JSX skip subtrees
  without it. The Vite plugin also tells Babel a module has no input source
  map when its text never spells `sourceMappingURL`, which saves Babel two
  walks of the file. Together they halve the syntax tree nodes visited per
  compile. Build and hot reload times do not change measurably, because the
  walks removed were the cheap ones. The output is byte-identical; a module
  with an inline source map still has it composed.
- Reconcile a keyed list after a single row moves (a drag-and-drop reorder)
  reading each key in the moved range once instead of three times: the rows
  the move shifts hold the same items, so their keys are not read. A key that
  builds a string (`key={`${a}-${b}`}`) makes such a move about 40% faster.

### CLI and agent tooling

- The devtools bridge listens on 9428 (pairing on 9429) by default instead of
  9229 and 9230. 9229 is the port of `node --inspect`, so a process being
  debugged kept the bridge from starting. `WHAT_MCP_PORT`, the Vite plugin's
  `port` and `connectDevToolsMCP({ port })` still choose the port;
  `WHAT_MCP_PORT=9229` keeps the old one.
- The `what dev` reload client no longer polls `/__what_hmr` every 2 s while
  its socket is down: the dev server never answered that path, so the poll
  failed each time and the error was swallowed.
- `what_docs` and the missing-import check in `what_lint` read
  `what-framework/actions` too, and give it first for the server action APIs
  (`action`, `revalidatePath`, `<Form>`): `revalidatePath` named only
  `what-framework/server`, which a module the browser loads should not
  import.
- GETTING-STARTED.md gave the 26 MCP tools as 21 live plus 4 offline. Five
  answer with no page connected (`what_connection_status`, `what_lint`,
  `what_scaffold`, `what_fix`, `what_docs`) and 21 need one. The docs
  tool-count test now reads that phrasing too.
- `what_fix` names the values a message fills in (`Signal "<signalName>"`)
  instead of showing the catalogue's raw `{{signalName}}` placeholder.
- what-devtools-mcp: add `what_docs` (offline, the 26th tool): the import
  line for any What export, read from the installed packages, and the
  best-matching sections of the what://docs guides, for clients that cannot
  read MCP resources. Every tool now carries MCP annotations (a title,
  `readOnlyHint`, `destructiveHint`, `openWorldHint`), so a client can run
  the read-only ones in parallel without asking.
- what-devtools-mcp: `what_lint` names each What export used without an
  import (`MISSING_IMPORT`, with the import line), and code ESLint cannot
  parse (TypeScript without a project config) is a `NOT_LINTED` error
  instead of an answer with no issues. Without a project config the
  snippet is linted under its `filePath`. `what_scaffold` refuses a
  reserved word as a signal or prop name, and takes a store name with or
  without `use`.
- what-devtools-mcp: a server whose bridge port is taken (two agent
  sessions in one project) stays up with its offline tools and docs, and
  says which PID holds the port; it used to exit, and the client saw only
  "Connection closed". `what_screenshot`'s JPEG is no longer black where
  the component is transparent. `what_navigate` reports `redirected` for a
  guard or middleware redirect, and no longer reports a relative path that
  arrived as `cancelled`.
- create-what: `--css=<none|tailwind|stylex>` picks the SPA styling without
  a prompt, so every prompt now has a flag. An unknown option is an error
  (a typo such as `--templat=islands` scaffolded the default SPA).
- what-framework-cli: `what dev` no longer starts its own what-devtools-mcp.
  That copy held the bridge ports, so the server an agent's MCP client
  started from `.mcp.json` exited with "port in use". `--no-mcp` and
  `--mcp-port` are accepted and ignored.
- what-framework-cli: add `what info` (project kind, the command for each
  step, What package versions, MCP and agent setup) and `what doctor` (setup
  checks with a fix for each, exit 1 on a failure), both with `--json`, and
  `--json` for `what build` and `what generate`.
- what-framework-cli: `what <command> --help` prints the command's options
  and no longer runs it (`what build --help` built, `what dev --help` started
  a server). An unknown option or a bad value (`--port abc`) is an error, and
  `--name=value` works. A busy port, a syntax error in a module and a
  `what.config.js` that does not load end with a message saying what to do
  instead of a stack trace or silently using the defaults.
- what-framework-cli: `what dev`, `what build` and `what preview` refuse a
  Vite or full-stack app (which they served as raw JSX or built into a
  `dist/` with no page) and name its own npm script. `what preview` listens
  on `--host` (default localhost) as its help said; it listened on every
  interface.

### Repository

- Split reactive diagnostics and the compiler into modules organized by
  responsibility. The import paths and generated JSX contract stay the same.
- New tests close gaps a mutation run found: a keyed reorder moves the fewest
  rows (a dropped LIS predecessor moved rows without need and kept the right
  order, so no test saw it); every request-body reader takes exactly
  `bodyLimit` bytes and refuses one more; `shutdownTimeout: 0` is accepted.
  The `createServer({ shutdownTimeout })` tests kill their server processes
  and fail 5 s after a signal that did not stop one, where a server that
  never closed held the test run open until an outside timeout.
- `npm test` builds the packages first (a `pretest` script running
  `scripts/build.js`, about a fifth of a second here). On a fresh clone,
  `npm install && npm test` failed 20 to 28 tests that import `dist/` until
  `npm run build` ran. CONTRIBUTING.md and docs/DEVELOPMENT.md say so.
  Node 24 still prints an EBADENGINE warning for the devDependency
  `@celsian/vura-contract` (0.10.0, the latest release, declares
  `node >=20 <23`); it does not affect the tests. It needs a Vura release,
  `@celsian/vura-contract` 0.10.1 with `"engines": { "node": ">=20" }`, then
  `^0.10.1` here (CONTRIBUTING.md).
- `npm run check:size` fails when README.md quotes other counter sizes than
  it measures, and `npm run check:size -- --write-readme` writes the measured
  ones. The README said 9345 B and 5541 B.

## [0.15.1] - 2026-12-04

- CI installs the packed packages into an empty project by version range,
  with no lockfile and no overrides, on npm 10 (Node 22) and npm 11
  (Node 24): `npm run smoke:fresh-install`. The existing scaffold check
  points dependencies at tarballs through `overrides`, which skips the peer
  resolution a first install does.
- Recompile mixed What and React importers when a component changes runtime,
  including changes reached through JavaScript or TypeScript hooks and barrels.
- Keep the compiler's smaller function helper for known What components
  with current Babel versions.
- Improve the plain and mixed SPA starters' accessibility and form examples.

## [0.15.0] - 2026-11-29

Minor release with breaking changes. All 13 maintained packages move to 0.15.0
together; deprecated `what-mcp` stays frozen at 0.12.4. React's familiar names
and call shapes now run on a new engine: push-pull signals with an owner tree,
async values in the graph, a compiled server target with out-of-order
streaming, hydration that adopts the server's DOM, data and actions built on
transitions, a router whose navigations are transitions, and one coded
diagnostics channel behind 25 MCP tools. The dev server replaces an edited
native component in place with its state and gives React files Fast
Refresh. what-react renders transitions in the background, server-renders
on its own and runs renderers built on `react-reconciler`, and translate
mode compiles an app's own React components into native ones, so an app
whose components all translate ships no what-react runtime.

[docs/UPGRADING.md](docs/UPGRADING.md) is the upgrade guide. It lists every
moved, renamed and removed name, and each behaviour change below with its
migration. `npx eslint --fix .` with eslint-plugin-what 0.15 rewrites the
moved imports. `docs/releases/v0.15.0.md` has the release summary. The
behaviour changes of hot replacement, Fast Refresh, the compiler following
React's early returns, derived values and effect cleanups, the state a
return or JSX can follow (a module's signal, what a hook returns, a store
in another module, a context), and what-react's background transitions,
root events, Suspense throttle and full-compat server rendering are
listed together in UPGRADING.md, "Behaviour changes in 0.15.0", with the
migration notes their entries below carry.

### Breaking: upgrading and imports

- **Upgrade every What package together, then recompile.** what-compiler 0.15
  output runs only on what-core 0.15, and the reverse: a page fails with
  `does not provide an export named '_$mapKeyed'`, and a 0.14-compiled SVG
  template root throws `ERR_TEMPLATE_NAMESPACE`. what-text 0.14 installs
  beside what-core 0.15 and fails at import. The server and the client must
  run the same release, because the hydration protocol changed.
  *Migration:* move every What package to 0.15.0 in one install, and publish
  libraries compiled with what-compiler 0.15.
- **what-compiler is a peer dependency of what-framework**, and what-framework
  an optional peer of what-compiler, so npm refuses to upgrade either alone
  (`ERESOLVE`); before, both installed beside each other and the build failed
  with `"_$own" is not exported`, or built and drew some SVG as HTML.
  what-compiler/vite and the Babel plugin also stop a build whose
  what-framework or what-core is another release
  (`ERR_COMPILER_RUNTIME_MISMATCH`, naming both versions). *Migration:* list
  what-compiler in devDependencies if your build imports it (Yarn does not
  install it for you, and pnpm does not expose it). An app upgraded with a
  package manager other than npm, with only what-framework moved to 0.15, is
  not caught: upgrade every What package together.
- **The root entry has 59 names instead of 177.** The kits moved to
  `what-framework/a11y`, `/ui`, `/motion`, `/dom`, `/form`, `/data` and
  `/render`, each with a `what-core/<kit>` twin, and internals moved to
  `what-core/internal`. No name is kept behind as an alias.
  *Migration:* run `npx eslint --fix .` (`what/no-moved-imports`). A moved
  import that remains fails a `what-compiler/vite` build with
  `ERR_MOVED_IMPORT` and the import to write.
- **Removed names:** `each`, `atom`, `storeComputed`, `onRootCleanup`,
  `signalMemo`, `getLoaderData`, `getResource`, `_template`, `collectError`,
  `getCollectedErrors`, `clearCollectedErrors`, `installAgentContext`, the
  component and signal registry helpers, `getHealth`, `checkComponentName`
  and `installSignalReadGuardrail`. *Migration:* UPGRADING's Removed table
  gives the replacement for each, such as `signal`, `derived`, `onCleanup`,
  `computed`, `useLoaderData`, `createResource(fetcher, { key })`,
  `getDiagnostics()` or what-devtools.
- **`useTransition` and `startTransition` on the root entry are React's
  transition API.** *Migration:* the animation helper is `useTween` and the
  class helper is `transitionClass`, both from `what-framework/motion`.
- **The root `Island` export is removed.** *Migration:* import `Island` from
  `what-framework/server` (`{ name, props, mode }`). `client:*` JSX needs no
  change. Code that called `h(Island, …)` imports `_$Island` from
  `what-framework/render`.
- **`memo` is no longer exported from `what-framework/render`.** That was the
  compiler's eager memo, now `_$memo`. The root `memo` is React's component
  memo, unchanged. *Migration:* use `computed()` or `useMemo`.
- **Buildless pages that load What through a hand-written import map** must
  map what the framework's own modules import: `what-framework/<kit>` imports
  `what-core/<kit>`, `what-framework/render` imports `what-core/render`, and
  `what-server/islands` and `what-router` import `what-core/internal`.
  what-core reads its development flag through its own `#env` import.
  *Migration:* add the entries, and
  `"scopes": { "/node_modules/what-core/": { "#env": "/node_modules/what-core/src/env.js" } }`.
  The create-what full-stack template builds its map from the packages'
  `exports` and `imports`.
- **Packages export three tiers.** Each export of what-core, what-router and
  what-server resolves `production` to `dist/*.min.js` (development code
  removed), `module` to `dist/*.js` (development checks read
  `process.env.NODE_ENV`), and `development`, `node` and the defaults to
  `src/`. A bundle that resolves `module` ignores `globalThis.__WHAT_DEV__`,
  and an unminified esbuild or rolldown build with no `NODE_ENV` of its own is
  a development build. *Migration:* minify, or define `process.env.NODE_ENV`
  as `"production"`. A tool that passes custom conditions adds `production`.
  Custom tooling that externalizes every bare specifier bundles `#` imports
  with their package.

### Breaking: reactivity, effects and hooks

- **Effect order.** Render-phase effects, which include every DOM binding,
  run before user-phase effects (`{ phase: 'user' }`, `useEffect`,
  `onMount`). An effect runs before the effects created during its run, and
  otherwise in the order the write reached them. 0.14 sorted by graph depth.
  *Migration:* an effect that reads DOM a binding writes uses
  `{ phase: 'user' }`. A value another effect computes belongs in a signal or
  a `computed()`.
- **`useEffect` and `onMount` run in React's order.** On mount a
  component's effects run after its children's (0.14 ran the parent's
  first). When state changes, the effects due run every cleanup first, then
  every run, children first (0.14 ran each effect's cleanup right before its
  own run, parent first). On unmount a component's `useEffect` cleanups run
  before its children's, siblings first to last (0.14 ran children first).
  Within a component, effects keep the order they are written in, in every
  phase. `onCleanup` and `effect()` keep the owner's order (children first,
  newest first). A component inside a reactive child
  (`{open() ? <Panel /> : null}`) is built after the components written
  beside it, and its effects follow that build order (GOTCHAS 22). An app
  with no `useEffect` and no `onMount` carries none of the ordering code.
  *Migration:* code that relied on a parent's effect running before its
  children's (to set up something its children's effects read) moves that
  setup into the parent's body, which runs before every child.
- **A field whose `value` or `checked` is bound to state shows the state.**
  After each `input` or `change` event of an `<input>`, `<textarea>` or
  `<select>` whose `value` or `checked` compiled JSX binds to state
  (`value={name()}`, a live prop, a signal given as it is, or one of those
  through a spread in a wrapper), once its handlers and the updates they
  caused are done, the field is put back to the bound value where it shows
  something else: an edit the handler did not write to the state is undone, a
  radio group goes back as a whole, a `<select multiple>` selects what its
  array names, and such a field with no handler cannot be changed, as in
  React. 0.14 left the edit in the field. The field is put back once every
  event of the user's action has been handled: a click or Space on a
  checkbox or radio and a pick in a `<select>` fire `input` and then
  `change`, and the field is checked after the `change`, so
  `onChange={(e) => setOn(e.target.checked)}` reads the new state. A text
  field is put back after each `input` its handlers did not take, `onChange`
  ones included (it fires on each edit, see "`onChange` is React's change
  event"). The handlers counted are the ones
  there now: a listener `on()` added and then removed (by its function or
  with its owner) no longer counts, and an `h()` element's `onChange` or
  `onInput` (either phase) over a compiled field counts as a compiled one
  does. After a form's reset (`form.reset()` or its reset button) such a
  field shows the bound value again, as React's does; WebKit showed the
  field's default. A field that already shows the
  value is not written (the caret stays), nothing is written while an input
  method composes, and a field with `defaultValue` or `defaultChecked` and no
  `value` is left to the user. A value that reads no state is still only
  where the field starts: a constant, what a spread reads once (the forms
  kit's `{...register('title')}`), and any field made with `h()`. Nothing is
  added per field: the window hears the events once a binding controls one,
  and an app with no compiled field binding does not carry the code. A page
  with two copies of what-core (a library bundled with its own) puts back
  the fields of both, a `<select>` of the other copy included, with no
  select code in the copy that listens.
  *Migration:* a field bound to state only to start with something in it
  takes `defaultValue`; a handler writes the state itself, not after an
  `await` or in a timer.
- **A context provider follows its `value`.** `<Theme value={theme()}>` in
  compiled JSX hands the readers each new value (0.14 read it once), and an
  object written there is one object for every reader until what it read
  changes. A value that cannot change costs no effect. *Migration:* none for
  `value={theme}` with readers that call the accessor; an `h()` call still
  evaluates its argument once.
- **`batch()` returns the callback's value.** A batch that ends inside an
  effect's run or a computed's evaluation leaves its effects to the flush
  already running. *Migration:* read the signals you wrote, rather than
  relying on their effects having run.
- **`onCleanup()` follows the owner.** Inside an effect it belongs to that
  run. With no owner it does nothing and reports `ERR_CLEANUP_WITHOUT_OWNER`
  in development. *Migration:* replace `onRootCleanup` with `onCleanup`.
- **An effect owns what its run creates** and disposes it before the next
  run. A component is an owner too: everything it creates, a bare `effect()`
  included, is disposed with it, whether it was built from compiled JSX or
  `h()`. *Migration:* delete hand-written disposal of nested effects. Create
  an effect that must outlive the run outside it.
- **`useEffect` and `onMount` run after their flush's DOM bindings**, in that
  flush, and an error they throw reaches the nearest `<ErrorBoundary>`.
  *Migration:* code that called `flushSync()` after mounting should expect
  them to have run.
- **`<ErrorBoundary>` catches errors thrown after mount**: effect re-runs,
  bindings, list rows, `useEffect` and `onMount`. *Migration:* none, unless an
  error was meant to pass the boundary.
- **`useId()` returns a string**, as do the ids from `useDescribedBy` and
  `useLabelledBy`. *Migration:* write `id` where you wrote `id()`.
- **Async functions are reported in development.** An `async` effect reports
  `ERR_ASYNC_EFFECT`. An `async` component renders its promise as text and
  reports `ERR_ASYNC_COMPONENT`. A `useMemo` that returns a promise reports
  `ERR_ASYNC_MEMO`. *Migration:* fetch with an async `computed()`.
- **Development warnings are coded `[what] ERR_…` lines.** A looping effect
  is stopped after 100 flush rounds (0.14: 25) as `ERR_INFINITE_EFFECT`.
  `useContext()` of a context with no default and no provider reports
  `ERR_CONTEXT_NOT_PROVIDED`. A signal converted to a string or a number
  reports `ERR_MISSING_SIGNAL_READ` and converts as in production, to the
  function's source. *Migration:* assert on the code, not the text, and call
  the signal.

### Breaking: async values

- **A computed whose function returns a promise, a thenable or an async
  iterable is an async value.** Its readers wait for it to land, and under a
  `<Suspense>` the fallback shows. *Migration:* to keep a promise as the
  value, wrap it, `computed(() => ({ promise }))`, or use `useMemo`.
- **A `computed`/`useComputed` function that declares a parameter receives
  `{ signal }`** and starts when it is created. *Migration:* drop the
  parameter, or pass the signal to `fetch`.
- **`createResource`'s `data` is an async value.** It has no `.set`. A read
  before the first value waits or suspends instead of returning `null`.
  `loading` and `error` are accessors, and `refetch` returns a promise that
  never rejects. *Migration:* put a `<Suspense fallback>` around it (or read
  `loading()` and `data.peek()`), and write with `mutate(value)`.
- **`<Suspense>` shows its fallback on first load only.** A later refresh
  keeps the content mounted (read `c.pending()` to show staleness). A later
  suspension brings the fallback back and keeps the children mounted. Effects
  under a boundary that has not revealed its content run at the reveal.
- **what-server's `useOptimistic(initial, reducer)` object is gone.**
  `useOptimistic(state, update)` returns `[optimistic, addOptimistic]`, as in
  React 19, from the root entry (what-server re-exports it). *Migration:*
  `startTransition(async () => { add(x); serverState(await action()); })`. A
  rejection rolls the overlay back.

### Breaking: rendering, lists and hydration

- **`hydrate()` returns the unmount function**, as `mount()` does. It takes a
  selector and `{ onHydrationError }`. Mounting or hydrating into a container
  that holds a root disposes that root first. *Migration:*
  `const unmount = hydrate(<App />, el)`, and query the container for nodes.
- **`hydrate()` adopts the server's DOM** where the markup matches, and
  renders only the differing part on the client. Compiled JSX adopts only
  when compiled with what-compiler's `hydratable` option. `what-compiler/vite`
  turns it on (`'auto'`) for a project that renders on the server.
  *Migration:* for a client build the plugin cannot detect, pass
  `what({ hydratable: true })`. JSX compiled without it renders on the client
  and reports `ERR_HYDRATION_MISMATCH` of kind `not-hydratable`.
- **Vnodes are recognised by a private brand.** An object shaped
  `{ tag, props, children }` (from JSON, a store or a literal) renders as
  text on the client, on the server and in islands. `vnode._vnode` and
  `el._vnode` are gone. An island's vnode prop is revived only where the
  server recorded one. *Migration:* make elements with `h()` or JSX. A
  library checks with `isVNode` from `what-core/internal`.
- **A function `key` on a component is a prop**, not the vnode key, unless it
  is a signal. So `<For key={(item) => item.id}>` works under `h()` and the
  JSX runtime. *Migration:* none for a `key` that is a row's key value.
- **A keyed `.map()` row follows an item replaced under its key.** Compiled
  rows read the new item in place and keep their nodes and focus. A row that
  handed the item to a component is built again from it. *Migration:* none,
  unless code relied on a row ignoring the new item.
- **A reactive text child compares its text with the text it wrote last**,
  not with its node's: text that something outside What wrote into the node
  stays until the value changes, as in Solid. Hydration starts from the text
  it claimed, so a client value that differs from the server's is still
  written. A keyed row's plain field (`{row.label}`, written with no
  effect) does the same when the row is handed a new item: it keeps the text
  it wrote last, and touches its node only when the value differs.
  *Migration:* render text from state rather than writing into a node What
  renders. `packages/core/test/text-last-written.test.js`,
  `packages/compiler/test/row-field-last-text.test.js`.
- **A component that returns one element is that element in the DOM.** No
  `<!--c:start-->` and `<!--c:end-->` comments are put around it, so a list
  row that is a component is one node, as a row written inline is. A
  component that returns anything else (a fragment, text, an array, a
  reactive child, nothing), one built from vnodes (`h()`, the JSX runtime),
  and one that threw or suspended keep the comments. *Migration:* a test or a
  script that looks for the comments around a compiled component, or counts
  the nodes beside it, queries the element instead.
- **`on(el, event, handler)` removes its listener when the current owner is
  disposed.** *Migration:* attach long-lived listeners outside a component.
- **A style object after a style string replaces the string's declarations**
  on compiled and spread paths, as `h()` already did and Solid does. `null`,
  `undefined` and `false` clear the inline style on every path.
- **A compiled component that destructures `children` and only places it runs
  its body before its children are built**, as `props.children` and `h()`
  already did, so its `onMount` runs before its children's and a component
  that never places its children no longer builds them. *Migration:* code that
  needs its children built while its own body runs reads `props.children` at
  that point. A component that inspects its children is unchanged.
- **`ERR_HYDRATION_MISMATCH` carries a record**,
  `{ kind, component, ownerPath, path, expected, found, recovery }`, in
  development and through `onHydrationError` in every build. The "already
  built DOM" warning is kind `not-hydratable`, and `shadow-root` is a new
  kind. *Migration:* read the record, and handle the new kinds where you
  switch over `kind`.
- **Hydration's trust baseline.** After `hydrate()` the page holds what a
  client render of the same tree and data holds. A server attribute survives
  only where a prop renders exactly its value. A refused URL removes the
  attribute. A style object replaces the inline style. An element the client
  leaves empty is emptied, and a declarative shadow root is replaced, each
  with a report. SECURITY.md has a Hydration section. *Migration:* markup a
  server adds outside the rendered tree no longer survives hydration.
- **Hydratable server output changed.** `renderToStream`,
  `renderToStringAsync`, `renderDocument`, `renderDocumentStream` and
  `renderToHydratableString` write one protocol:
  - owner-path `data-hk` keys (`0`, `00`, …), comment markers around reactive
    children and arrays, and `<!--b-->…<!--/b-->` boundaries;
  - a keyed list's `<!--k:SALT:DIGESTS-->` comment, a per-render salt and a
    64-bit digest per key, or `<!--k!-->` when a key cannot be compared, which
    the client rebuilds;
  - `<textarea>` and `<title>` content as text only, and a newline after
    `<pre>`, `<textarea>` and `<listing>`;
  - compiled keyed-row fields with no `<!--$-->` markers.

  *Migration:* tests that match exact HTML strip the protocol, or render with
  `renderToString`. Code that parsed the keyed-list comment should stop.
- **what-react:** `cloneElement(nonElement)` returns its argument, and
  `isValidElement` accepts only real elements. *Migration:* pass a real
  element, or call `createElement(obj.type, obj.props)` on purpose.
- **what-react:** a host element's `props` keep `className` and `htmlFor`
  (they were renamed to `class` and `for`), `Fragment` is React's symbol
  (it was what-core's function), a controlled field whose `value` or
  `checked` becomes `null` or `undefined` keeps what it shows (it was
  emptied), a reducer or updater that throws does so while its component
  renders (it threw from `dispatch`), passive cleanups of a removed
  component run after the commit's layout effects, and unmount cleanups run
  parents first. *Migration:* read `element.props.className`; compare a
  fragment's type with `Fragment` from `react`; clear a controlled field
  with `''`; catch a reducer's error in an error boundary.
- **what-react roots follow React's lifetime rules.** `root.render()` after
  `root.unmount()` throws React's error 409, "Cannot update an unmounted
  root.", also while the unmount waits for a commit to finish; 0.14 mounted
  a new tree into the container. `root.unmount()` called from a callback of
  the root's own commit (a removed row's cleanup, a ref, an effect, the
  first commit's included) waits until that commit is done and its passive
  effects have run, then runs every cleanup of what the root held; before,
  it unmounted in the middle of the commit, the incoming rows were set up
  on nodes out of the page, and their cleanups never ran, so their
  listeners kept firing. `root.render()` on a mounted root, called while a
  render, a commit or its effects run (a layout effect, a removed row's
  cleanup, another root's commit), renders once that commit is done, and
  the renders asked for until then are one, the last element's, as React
  batches them. A root's first `render()` still renders at once. A
  controlled field's `value` is written with the commit's removals, after
  them, as React writes it: a `<select>` whose option for the value came
  back under another key selects the new one, and a class's
  `getSnapshotBeforeUpdate` reads the old value. *Migration:* call
  `createRoot(container)` again to render into a container you unmounted;
  code that read a root's DOM straight after calling its `render()` from an
  effect reads it in a later effect, or after the outer `flushSync()`
  returns.
- **JSX passed in any prop is built where the component places it**, inside
  the component's run, as `children` are: its components run after the
  receiving component's body, are owned by it and see its context, and while
  hydrating it claims the server's nodes there. A destructured prop that is
  only placed compiles to a read where it stands, and a prop handed on reaches
  the next component unbuilt. *Migration:* code that relied on a JSX prop's
  components having run before the receiving component reads the prop where
  the JSX is wanted; pass data, not JSX, to a component that inspects it.
- **The same JSX placed twice in one run is built twice**, as `h()` and the
  server render it; before, one set of nodes moved to the last place.
  *Migration:* a component that relied on one set of nodes places it once.
- **`<ErrorBoundary>` and `<Suspense>` read `fallback` when they show it**, so
  a JSX fallback is built afresh each time it is shown.
- **JSX built before it is placed is reported while hydrating.** JSX in a
  variable, an argument or an object, a prop a component inspects, and a prop
  given to an `h()` component are built before the walk reaches their place.
  Hydration puts them in the server's place, reports `ERR_HYDRATION_MISMATCH`
  of kind `prebuilt` with the owner, and moves what the user typed or chose in
  a form control there to the new control.
- **`hydrate()`, `mount()` and what-react's roots throw
  `ERR_MOUNT_TARGET_MISSING`** for a `null` container or a selector that
  matches nothing, instead of a WeakMap `TypeError`.
- **Action keys and hydration keys are structural.** A component's place
  among keyed rows is its place in its parent's output and its JSX's source
  position, never a count of the components before it, on the server, the
  stream and hydration alike. A form served by the previous version and
  posted to this one finds no state for its key and re-renders as on a first
  visit. `Fragment` takes no step in owner paths. *Migration:* none; it
  happens once per open page across the deploy.
- **A `<Show>` or `<Switch>` arm's reactive expression is a reactive child of
  its own**: `<Show when={x}>{count()}</Show>` updates the text without
  rebuilding the arm. *Migration:* code that relied on the arm rebuilding
  reads the value in a component the arm renders.
- **Server markup:** a fragment among an element's children is written in
  place with no array markers, and a keyed `.map()` is written with its list
  markers and keys wherever it stands. *Migration:* build client and server
  with this compiler and runtime together.
- **After a component's run, a read of a JSX prop that does not place it
  gives a placeable**: an opaque value, the same every time, built where it
  is placed, under that place's owner, context and error boundary. The same
  holds during the run once the prop is placed. A presence test in `onMount`
  or `useEffect` is true without running the prop's components, and a
  handler that shows it in a dialog builds it there. *Migration:* inspect a
  JSX prop during the run, or alias it there (`const panels = props.panels`);
  pass data, not JSX, to a component that inspects it.
- **A JSX prop is built untracked**: a `<Show>` or condition around its place
  no longer depends on the signals its JSX read when built, so it is not
  rebuilt when they change. Its own reactive reads update in place.
- **An array literal of JSX, or a `.map()` returning JSX, passed in a prop is
  lazy** like any JSX prop. *Migration:* none for a component that places it;
  one that inspects it inspects it during its run.
- **what-react renders transitions in the background, as React 18 and 19
  do** (REACT-COMPAT.md, "Transitions").
  - `startTransition`, `useTransition` and `useDeferredValue` updates render
    in a pass of their own, after urgent updates. The pass yields to the
    browser every 5 ms, starts again after an urgent update, and commits once
    it is done. After 5 s pending, a transition renders to its end without
    yielding (React's expiry).
  - Content already on screen that suspends in a transition keeps the old
    screen, with `isPending` true, until it has loaded; then the
    transition's updates commit together. `useDeferredValue` renders the old
    value first and the new one in the background, and a deferred render
    that suspends keeps the old value.
  - State updates carry lanes, so an urgent render shows only urgent state:
    `setText(v); startTransition(() => setQuery(v))` shows the text at once
    and the query when the transition commits.
  - The background renderer (`concurrent.js`, about 2.7 kB gzip) is
    installed by those three APIs and by a class with
    `getSnapshotBeforeUpdate`; an app without them does not carry it.
  - Content a `<Suspense>` hides after it was shown detaches its refs and
    layout effects (a class's `componentWillUnmount` and `componentDidMount`
    included) while hidden, and sets them up again when it shows. A boundary
    that catches an error or a suspension renders its fallback in the same
    commit, so the siblings it replaces set up no ref or effect.
  - `<Activity mode="hidden">` keeps its tree, its state and its DOM, with
    its effects cleaned up until it shows (React 19.2).
  - `StrictMode` checks in development: components render twice;
    initializers, updaters, reducers and `useMemo` run twice; classes are
    constructed and rendered twice; and a mount sets up, cleans up and sets
    up again its effects and refs (React 19). Production builds carry none
    of it. It does not warn about legacy APIs.
  - Where a class with `getSnapshotBeforeUpdate` is mounted, an update
    renders first, takes every snapshot, then commits, so the snapshot sees
    none of the commit's changes. A commit removes what leaves before it puts
    a node into the page, so a custom element's `connectedCallback` never
    sees a row the commit removes.
  - Differences from React: `root.render()` inside `startTransition` is
    urgent; in mixed mode a native component inside a React tree, and the
    React elements it places, render when the transition commits; there is
    one background render for the page, not one per root; a form action's
    updates are a transition's only in an app that also uses one of the
    three transition APIs; a hidden `Activity` tree's updates render at
    normal priority.
  - `packages/react-compat/test/concurrent.test.js`,
    `strict-mode-production.test.js`, and `npm run test:browser:rconc`
    (Chromium, WebKit, Firefox).
  - *Migration* (behaviour, no API change):
    - `isPending` from `useTransition` is true from the call until the
      transition commits, also for a synchronous callback; it was true only
      while an async action ran.
    - `useDeferredValue` lags one render behind on every change.
    - `StrictMode` runs effects twice on mount in development, so an effect
      without a correct cleanup shows it, as on React.
    - `<Activity mode="hidden">` no longer resets its children's state.
    - A class's `setState` callback runs when its update commits, so one
      queued in a transition runs when the transition commits.
- **what-react delegates events from each root and portal container**, as
  React does (REACT-COMPAT.md). Capture and bubble follow React's
  tree, across portals too; `onMouseEnter`/`onMouseLeave` and the pointer
  pair use the nearest common React ancestor; `onWheel` and the touch events
  are passive; a checkbox's or radio's `onChange` runs during the click, a
  text field's during `input`; `onFocus` and `onBlur` bubble; `onScroll`
  calls the target's and the capture handlers. Each handler sees its own
  `currentTarget`, and one that throws is reported through the browser while
  the dispatch goes on. Separate roots keep their own event paths, and
  native What delegation is unchanged. A 1,000-row React list now registers
  two root listeners where it registered 2,006 element listeners.
  `packages/react-compat/test/events.test.js` and
  `npm run test:browser:revents` (MUI Portal and ClickAwayListener, with
  React as the control, in Chromium, WebKit and Firefox).
  *Migration:* drive a checkbox or radio change with `.click()` or a bubbling
  click event. Cancel a wheel or touch default with your own native listener
  added with `passive: false`. A test that asserts the order of native
  listeners meets the root or portal container as the delegation boundary.
- **Full-compat `hydrateRoot` adopts the server's HTML on its first commit,
  and `useId` is numbered by tree position** (what-react). `hydrateRoot`
  returns before its first commit, as React's does. That commit adopts the
  matching nodes, keeps the focus and what was typed into fields, attaches
  refs and handlers, and the returned root owns later updates and the
  unmount. An early render or a recoverable mismatch calls
  `onRecoverableError`, and development's attribute report keeps the
  server's attributes. `useId` gives positional tree ids in full compat and
  in mixed hydration (mixed islands prefix them with their native owner's
  path, and each slot a native component places takes its own prefix), so a
  client-only component with a `useId` and no node no longer shifts the ids
  after it, and `identifierPrefix` also applies to fresh client mounts under
  a hydrated root. `packages/react-compat/test/rserver.test.js`,
  `benchmark/ssr/compat-corpus.mjs` (byte for byte against React 19.3.1 for
  text, fields, completed Suspense markers and ids) and
  `npm run test:browser:rserver`.
  *Migration:* work that needs the first hydration commit goes in a ref or a
  layout effect. Deploy the server and the client together, and pass the
  same `identifierPrefix` to both: server-rendered ids changed.
- **what-react throttles Suspense reveals as React 19 does**
  (REACT-COMPAT.md). Content that resolved behind a fallback shows no sooner
  than 300 ms after a fallback last came or went, so data that arrives just
  after its fallback appeared waits for the rest of those 300 ms. `act()`
  and a custom renderer's legacy root are exempt, and `act()` also reveals
  throttled content that resolved outside it. An urgent update that renders
  the boundary again inside the window keeps the fallback until the window
  ends, where React shows the content then.
  `packages/react-compat/test/concurrent.test.js`.
  *Migration:* a test that resolves data outside `act()` and expects the
  content at once wraps the resolve in `act()` or waits about 300 ms.

### Breaking: server rendering

- **Synchronous render errors from compiled JSX reach the nearest
  `<ErrorBoundary>`.** Both string renderers throw the original error
  when it escapes a boundary. Streaming reports an uncaught error through
  `onError` and leaves the failed region empty. Hydration keeps the server
  fallback when the same child throws in the browser. A fallback that
  throws reaches the next boundary out, in the string renderers and inside
  a streamed segment, and the client agrees when hydrating.
  *Migration:* wrap the child in a boundary with the intended fallback, or
  catch the exception at `renderToString()` or `renderToHydratableString()`.
  Stream consumers can handle uncaught errors in `onError`. A fallback that
  can throw needs an enclosing boundary; before, it left empty content.
- **`renderToStream()` returns a `RenderStream`**,
  `{ shellReady, allReady, response, pipe, readable, abort }`, which is also
  async-iterable. It takes options (`loaderData`, `request`, `response`,
  `signal`, `nonce`, `noScripts`, `onError`, `idPrefix`) instead of a render
  context. *Migration:* `for await` works as before. `.next()` now throws.
  Pass loader data and the request as options.
- **`renderToStringAsync(vnode, init?, options?)` renders on the streaming
  engine.** `init` is `{ loaderData, signal, request, response }`, and any
  other field rejects with a `TypeError`. A resource with no `key` is
  returned in `owned`, not under `resources.__r0`. *Migration:* send `owned`
  along with `resources`, or let `renderDocument()` write the payload.
- **A `mode: 'server'` route streams shell-first.** Status and headers are
  final when the shell is ready. *Migration:* decide them in the loader, or
  set `page: { stream: false }`.
- **what-isr stores only public renders.** A render is private, and never
  stored or shared, when it sets a cookie, sets `Cache-Control` with
  `private`, `no-store` or `no-cache`, sets `Vary`, or reads a request header
  or cookie that the route's `vary` does not name. In a render the cache may
  share, `request` is a real `Request` that carries only the headers and
  cookies the route's `vary` names, so `fetch(request)` and
  `new Request(request)` forward nothing the cache key does not vary on. On
  cacheable routes the loader no longer sees `utm_*` and the other ignored
  parameters.
  *Migration:* name what the page varies on (`page: { vary: ['cookie:session'] }`).
  To forward a visitor's credentials upstream from a cached route, read them
  through `request.headers` (which makes that render private), name them in
  `vary`, or use `mode: 'server'`. Read tracking parameters on the client.
- **Error details stay on the server.** `<!-- SSR Error -->` comments and
  resource error records carry the message only when `NODE_ENV` is exactly
  `development`. *Migration:* read errors from `onError`.
- **The Node adapter answers 400 to a request target that is not a path.**
  `toNodeListener` and `whatMiddleware` refuse `*`, absolute-form and
  authority-form targets, and any target whose URL cannot be built.
  `whatMiddleware` passes a handler's error to `next(err)` instead of
  rejecting. *Migration:* behind a forward proxy that sends absolute-form
  targets, rewrite them to origin-form at the proxy.
- **what-isr keys on the request's origin as well as its path.** On upgrade
  every cached entry misses once, and a deployment that serves one app on
  several hosts keeps one entry per host. *Migration:* to share entries, have
  the proxy send one canonical Host. A custom `cacheKey()` caller can pass
  `origin`. A regeneration with no request (`createScheduler`,
  `revalidatePath`/`revalidateTag` with `regenerate`) refreshes the entry of
  each origin stored for the path, up to 16, or renders a default entry at
  `createCacheEngine({ origin })` (default `http://localhost`), which a
  request whose origin has no entry is served. `engine.regenerate(match)`
  resolves `CacheEntry | null`. `createCacheEngine({ origins })` names the
  public origins to cache: a request for any other host renders uncached, and
  a regeneration renders exactly those. The full-stack starter reads them from
  `PUBLIC_ORIGIN`. Without it, a regeneration prefers the origins visitors
  read most recently. `createCacheEngine` throws on an origin without a scheme
  and on an empty `origins`, naming the value, and the starter stops on a
  `PUBLIC_ORIGIN` that names no origin. *Migration:* write full origins
  (`'https://shop.example'`), or leave `origins` out.
- **A Host header that is not a host gets 400** from `toNodeListener`,
  `whatMiddleware`, `nodeActionMiddleware` and the Vura handler. *Migration:*
  fix a proxy that forwards a malformed Host.
- **A second copy of what-core bundled into a library throws
  `ERR_FOREIGN_ENGINE_IN_SSR`** when it makes an async value during a server
  render, instead of fetching twice. *Migration:* mark what-framework as a
  peer dependency of the library.
- **Full-stack apps scaffolded from an earlier create-what** render routes
  with their own function, which ignores redirects and headers. *Migration:*
  in `server.js`, use
  `const renderPage = createRouteRenderer(documentOptions)` from
  `what-framework/server`.
- **A request target whose path has a dot segment (`.`, `..`, `%2e`) or a
  backslash gets 400** from `toNodeListener`, `whatMiddleware`,
  `nodeActionMiddleware` and `what dev`/`what preview`, so a path guard in
  front (an Express `app.use('/admin', …)`) routes the same path What renders.
  Browsers never send one. *Migration:* none for browser traffic. A client
  that sends such paths must resolve them first.
- **`exportStatic()` resolves `{ pages, redirects, skipped }`.** A page that
  redirects is written as a redirect stub, and a page with another status is
  skipped with a warning.
- **SSR style objects follow a conservative value grammar.** A value with a
  CSS comment, an escape outside a string, or an unquoted `url(` that is not a
  valid url token is dropped. *Migration:* write the value without it.

### Breaking: data, actions, forms and routing

- **`useAction`, `useFormAction`, `useMutation` and `formAction` (what-server)
  are removed.** *Migration:*
  `const [result, run, isPending] = useActionState((prev, args) => save(args), null)`,
  the action inside `startTransition`, or `<Form action={save}>`.
  `ERR_FORM_ACTION_NOT_REGISTERED` is gone: a plain function is a valid
  `action`.
- **The query hooks read one cache of async values.** `useQuery`, `useSWR`,
  `useInfiniteQuery` and `useFetch` keep their shapes. *Migration:*
  - `invalidateQueries` returns a promise of the refetches; code that ignored
    it is unchanged.
  - Callbacks fire once per landing, for the reader that started the fetch.
    To react in every component, read `data()` in an effect.
  - Unmounting a key's last reader cancels its fetch in flight, and a remount
    refetches. `setQueryData` drops a fetch in flight for its key; call
    `invalidateQueries` afterwards for a fresh copy.
  - `prefetchQuery`'s fetcher gets the key as written plus `{ signal }`, not
    the normalized string. Read the array, or `String(key)`.
  - `setQueryData`'s updater gets `undefined` for a key with nothing cached.
    Write `(prev = []) => …`.
  - A key may be a function of signals (`queryKey: () => ['search', term()]`).
    Move a signal read inside `queryFn` into the key.
  - The hooks render their first state on the server and while hydrating:
    loading, or their own `initialData`/`fallbackData`. To server-render data,
    read it with `query()`.
- **`onRevalidate` and `invalidatePath` come from `what-framework/data`**;
  what-server re-exports them. `invalidatePath` also refetches the queries
  read on the path.
- **The action endpoint refuses cross-site posts** (`Sec-Fetch-Site:
  cross-site` or `same-site`, or a foreign or `null` `Origin`) with 403, even
  with a valid token, and accepts same-origin posts without one. The
  server's own origin takes its scheme from the connection (a TLS socket, or
  the platform's URL), or from `X-Forwarded-Proto` when the request carries
  it. *Migration:* name another origin of the app with
  `createRequestHandler({ csrf: { trustedOrigins: ['https://…'] } })`. Behind
  a TLS proxy that sends no `X-Forwarded-Proto`, make it send one, or list the
  app's https origin in `trustedOrigins`.
- **`<Form>`** omits the empty token field and no longer warns about a missing
  token. It resets at its submission's commit, only after the action
  succeeds: uncontrolled fields clear, and a controlled field keeps what its
  prop holds, as in React 19. `useFormStatus().action` is the action function
  or `null`. *Migration:* reset by hand in the action's success path if you
  relied on an immediate reset, and compare `action` against your function,
  not its id.
- **`_state` and `_actionKey` are reserved `<Form>` field names**, with
  `_action`, `_redirect` and the CSRF field. *Migration:* rename a field with
  one of these names. A server action's own `<Form>` posts back to the page it
  is on without relying on the Referer, and `redirect` applies to that form
  only.
- **A form's reset after an action runs after the commit**, so a
  `defaultValue` read from `useActionState`'s new state applies. A `<Form>`
  with no `csrfToken` prop no longer adds the page's token while hydrating,
  which the server never wrote. The enhanced submit still sends it in
  `X-CSRF-Token`.
- **`<Form>`'s JavaScript submit follows the form's `enctype`.** A file field
  in a form without `multipart/form-data` sends the file's name, as the
  browser's native submit does. A `File` in what an action returns is `null`
  in its state, with and without JavaScript. *Migration:* add
  `enctype="multipart/form-data"` to forms with file inputs, and return what
  you show about a file (its name, its size), not the file.
- **`enhanceForms()` submits a same-origin form without a token**, as the
  native submit would, and leaves the decision to the endpoint.
  `data-no-csrf` is gone. *Migration:* remove `data-no-csrf`, and check the
  response where you relied on the client-side "Missing CSRF token" refusal.
- **Navigations are transitions.** `navigate()` and `<Link>` load a lazy
  route's chunk and run its `preload` while the old page stays. A lazy
  route's fallback no longer flashes on navigation; it still shows on first
  load. A newer navigation supersedes one still preparing. `navigate()`
  resolves, and `route.isNavigating` turns false, once the new page's first
  data has landed. *Migration:* return what the page needs at once from
  `preload`. Use `navigate(to, { flushSync: true })` for an immediate commit.
- **Route middleware runs once per navigation**, before the route's `preload`,
  and again only when a signal it read changes. A declined route is never
  prepared. A middleware that navigates supersedes its own navigation.
  *Migration:* keep middleware free of side effects that expected a second
  call at render.
- **The router commits the URL the address bar commits**, with dot segments
  resolved, and splits it as `URL` does (`?q=a?b` is `{ q: 'a?b' }`). A
  path that starts `//` is that path, not another host. A nested `<Router>`
  has route state of its own.
- **`isSafeUrl` refuses an absolute URL the URL parser rejects**, so
  `<Link href="http://[">` renders `href="about:blank"`.
- **A navigation that changes only the hash keeps the page.**
  `navigate('#teams')`, `navigate('/settings#teams')` on `/settings`, a
  `<Link>` to either, and the browser moving the hash (back/forward,
  `location.hash`) are fragment navigations, as in the browser: the page
  stays mounted with its state, the URL and `route.hash` move, and the
  element with that id scrolls into view. No guard, middleware, `preload` or
  View Transition runs, and `beforeNavigate` and `afterNavigate` are not
  called. A `'#hash'` target replaces the history entry; a path with a hash
  adds one unless `replace: true`. Before, a path with a hash rebuilt the
  page, losing its local state (found dogfooding Vura: `ERR_REBUILT_COMPONENT`
  fired for its Settings and Deployment Detail pages).
  *Migration:* code that ran in `afterNavigate` or a middleware for a hash
  change reads `route.hash` in an effect instead.
- **Parsed queries are typed `RouteQuery`**
  (`Record<string, string | string[]>`, exported by what-router and
  `what-framework/router`): `route.query`, `useSearch()`, `useRoute().query`,
  `parseQuery()`, and the `query` a route component, a layout, `preload` and
  middleware receive, what-server's `RouteMatchContext` and what-isr's
  `cacheKey()` and `RouteMatch`. A key the URL repeats was already an array at
  runtime (`?tag=a&tag=b` is `{ tag: ['a', 'b'] }`). Middleware is typed
  `(context: RouteMiddlewareContext)`, `{ path, url, params, query, route }`.
  *Migration:* code that typed a query as `Record<string, string>` may now
  see `string | string[]`: narrow the value (`Array.isArray(v) ? v[0] : v`),
  or name the shape you expect (`useSearch<{ page?: string }>()`).
- **A server never navigates.** During a server render, route state is the
  request's own, and a `<Router url>` keeps route state of its own, which
  readers outside it do not see. `navigate()`, a middleware redirect,
  `<Redirect>`, a `guard()` path fallback and a `redirect()` thrown from a
  component body under a `<Router>` redirect the response (a same-origin
  path). A
  `beforeNavigate` or `afterNavigate` subscribed during a server render is not
  kept. *Migration:* read the redirect from the response you passed in
  (`createResponse()`); the deploy adapters answer with the 3xx. Read the URL
  a `<Router url>` was given inside that Router.
- **A refused action call rejects with a coded error and `status`:**
  `ERR_PAYLOAD_TOO_LARGE` with `limit` for a 413, `ERR_ACTION_FAILED`
  otherwise. The 413 JSON body is `{ message, code, limit }`. *Migration:*
  branch on `error.code`, and wrap the component that calls `useActionState`
  in an `<ErrorBoundary>` to show it. The upload recipe checks the file's size
  in the browser first, and names the limit in its boundary.
- **An action body that does not parse is answered 400 and runs no action**,
  on every entry point: JSON for an action call, HTML for a form post. Before,
  a malformed multipart call ran the action with no fields.
- **Every form POST to a page is read under `bodyLimit`** on every platform,
  including a page whose loader reads its own upload: over the limit it gets
  the 413 page.
- **A request body whose stream fails while it is read is a 400** on every
  entry point and runs no action, including a no-JS post that names its
  action in the query on the Node adapter (it ran the action with `{}`).

### Breaking: compiler

- **Rest props stay live everywhere, and a spread's children render.** Every
  rest element of destructured props is the props without the names it
  leaves out, getters kept (`_$omit`): before, the compiler rewrote one only
  when the pattern also had a prop read where it was used, so
  `({ as: Tag, ...rest }) => <Tag {...rest} />` showed the first `href` and
  `className` forever. A rest element destructured again, read by key, used
  in a nested function or a `.map()` row, declared in the body or beside a ref
  parameter (`({ ...rest }, ref)`), a nested pattern (`{ style: { color } }`)
  and a default that reads nothing of the component (`items = []`, made once
  per component) are live too, and a spread binds a prop handed on to it
  (`<Tag href={rest.href} />`) as it binds a live one. An element with a
  spread and no JSX children renders the spread's `children` on both targets,
  as React does: the client wrote them as a `children` attribute and the
  server dropped them. A destructured `.map()` row (`({ id, label }) => …`)
  reads its item where it is used, so it shows an item replaced under its
  key. Compared shape by shape with React 19.3.0 in a browser
  (packages/compiler/test/rest-props-react-parity.test.js).
  *Migration:* none for code written as React writes it; tests that match
  compiled output of rest elements, spreads or destructured defaults change.

- **The Vite plugin compiles the app's files, and a dependency's only when
  the dependency is built for What.** No script file of one of What's own
  packages is compiled, wherever it sits, and nothing under `node_modules`
  is, whatever `include` and `exclude` say, except the JSX of a package that
  declares `what-framework` or `what-core` in its `dependencies` or
  `peerDependencies`, or that `compileDependencies` names (Added, "JSX a
  dependency publishes").
  A workspace link (npm, pnpm or Yarn workspaces, `file:`, `npm link`)
  resolves outside `node_modules`, so the dev server compiled what-react's,
  what-router's and what-core's source there as the app's: what-react's
  `forwardRef()` handed Headless UI's `<Dialog>` a rest object it could not
  call `hasOwnProperty` on, in a mixed app, in development only. A package is
  What's when the nearest `package.json` with a name says so and the file is
  one it publishes (`packages/compiler/src/framework-files.js`); a JSX file
  What publishes (`what-devtools/panel`) is still compiled for its JSX. The
  Babel plugin applies the same rule: in What's own files it adds no
  development names or server action ids. A test compiles all of
  `packages/*/src` in every mode the plugin uses and finds it unchanged
  (packages/compiler/test/framework-source-untouched.test.js).
  *Migration:* name a dependency that publishes What JSX as source in the new
  `compileDependencies` option; a custom `exclude` no longer lets
  `node_modules` in.

- **Only components have their props read where they are used.** A function
  is a component when it renders JSX, or, with no JSX, when it is named as
  one and calls What's `h()` or returns a prop as it is
  (`(props) => props.children`): `function Box({ as, ...rest }) { return h(as,
  rest) }` keeps `rest` live. A helper that destructures its argument
  (`function Point({ x, y, ...rest })`), a reducer, a class's method, a
  higher-order component that calls what it wraps and a hand-written
  `forwardRef()` come out as written; the rest rewrite had reached every
  function with one parameter, `_$place` every one that returned a field of
  its parameter. Tested both ways in .jsx, .js and .ts files
  (packages/compiler/test/component-rule.test.js).
  *Migration:* none; tests that match compiled output of plain functions
  change.

- **Component props are live.** A prop whose value reads a signal is passed
  as a getter over the expression: `<Badge on={count() > 0} />` updates the
  child's `{props.on}`, and a destructured `({ on })`, where it renders, and
  the child still runs once and keeps its state. Before, the value was read
  once and the prop froze with no warning. The compiler reads a destructured
  prop as `props.<key>` where it is used (unless it is reassigned, has a
  computed key, or has a default that reads the component or calls something,
  each reported as `ERR_PROP_READ_ONCE`), a read of props in JSX is a
  binding, and `{...props}` spreads and rest elements keep the getters
  (what-core `_$merge`, `_$omit`). Props objects What builds with a getter
  are marked as What's (next bullet); `_$createComponent` takes one as the component's
  own, and h() keeps the getters of one. Code that relied on a prop staying at its first
  value reads it once in the body instead (`const first = props.value`).
- **Props objects are plain objects.** A component's props, a rest element
  of them (`_$omit`) and a spread's merge (`_$merge`) have Object.prototype
  as their prototype, as React's props do: `props.hasOwnProperty(k)`,
  `String(props)`, `props.valueOf()`, classnames and lodash's
  `isPlainObject` work, where they threw or answered false on 0.14's objects
  with no prototype. What tells a props object that holds a getter (a live
  prop, or the lazy getter of children or of JSX passed in a prop) apart,
  and keeps its getters live through every copy and merge, by a
  `Symbol.for('what-core.props.v1')` property, which another copy of
  what-core on the page reads too. It is not enumerable, so `Object.keys`, a
  spread, `Object.assign`, `structuredClone` and JSON leave it out;
  `Reflect.ownKeys` and `Object.getOwnPropertySymbols` list it. A props
  object with no getter carries no mark: a copy of it is the same either
  way. Compiled JSX marks a props object with a live prop as it builds it
  (`_$marked({ get on() { … } })`) where it wrote one with no prototype, and
  the component gets the object as it is: setting
  a prototype in place would give each object a hidden class of its own in
  V8, and make prop reads about 13 times slower. What's copies and spreads
  take own keys only (a key written onto Object.prototype is never a prop or
  an attribute), a key named `__proto__` is defined as a property and never
  sets a prototype, and no element is written a `__proto__`.
  *Migration:* code that tests `Object.getPrototypeOf(props) === null`, or
  relied on `props.constructor` or `props.__proto__` being undefined.
- **Props forwarded the React way stay live.** Each shape has a test
  (packages/core/test/forwarded-props-react-habits.test.js), and five new
  rest-prop shapes are compared with React
  (packages/compiler/test/rest-props-react-parity.test.js).
  - An attribute written after a spread wins over it, as source order says:
    `<a {...rest} href="/override" />` keeps `/override` when `rest.href`
    changes. The compiler passes the names written after each spread
    (`_$spread(el, rest, ["href"])`); `class` and `className` count as one
    name.
  - A handler that comes through a spread follows the parent's current one;
    the old listener is removed. A handler written directly
    (`onClick={props.onClick}`) is still bound once.
  - `children` written as an attribute is live, so children forwarded
    through several rests, and into a React island, update.
  - `const merged = { ...rest, className: 'x' }` spread onto JSX, or only
    read by key, stays live (`_$merge`). Handed elsewhere, written to or
    given a method, it is a plain object as before.
  - A function handed to a component (`read={() => props.project}`) is a
    callback: calling it returns the prop, not an internal forwarding
    function.
  - Components written with `h()` (named, `memo(function …)`, an anonymous
    default export, one a factory returns, a `use*` hook handed props) and a
    class `render()` that destructures `this.props` read props live.

  A render callback in a keyed row (`{renderCell(item)}`) is handed the raw
  item, as in React, so identity, arrays, `Map`, `Date` and private fields
  behave as React code expects; to keep a cell's nodes across a refetch,
  hand it `live(() => item)` or render a component (`<Cell item={item} />`).
  *Migration:* code that relied on a spread overwriting an attribute written
  after it writes the attribute before the spread; tests that match compiled
  output of spreads change.
- **A key that reads the index keys the list, as React keys it.** `key={i}`
  and `` key={`${t.term}-${i}`} `` compile to a keyed list keyed by item and
  position, with no warning; the key function receives the index, on the
  server (`ssrList`) too. A row stays while its key does, so a refetch that
  hands the same places new objects keeps the rows and their state, and a
  list keyed by the index hydrates the server's rows in place. Before, such a
  key fell back to an unkeyed list built again on every update (with a
  warning, except for a bare `key={i}`). A key built from a name the map
  callback declares still falls back, with the warning.
- **`<Row item={item} />` in a keyed `.map()` follows an item replaced under
  its key.** An attribute named like the row's variable was taken as a read
  of it, so the row kept the item it was built with.

- **Server transforms compile for the server.** The Vite plugin's `ssr`
  option, on by default, compiles a module Vite transforms for the server
  with the server target, which every what-server renderer accepts.
  *Migration:* test runners that set `ssrGuard: false` to get DOM output from
  server transforms set `ssr: false, ssrGuard: false`. With the Babel plugin,
  the server target is `generate: 'ssr'`.
- **A call in JSX is static only when the compiler proves it.** A call is
  left unwrapped only when nothing it reaches can read a signal. A call it
  cannot prove (a parameter, a method of a value it did not see made, a
  getter, a class instance, a callback handed on, a generator, an unknown
  global) is a reactive child. *Migration:* none for correctness; snapshot
  tests of compiled output or server markup may show new thunks or markers.
- **`autoSelector`, on by default, rewrites `selected() === row.id`** in a
  keyed `.map()` row into a `createSelector` lookup. *Migration:* opt out
  with `/* @what-no-selector */` or `autoSelector: false`.
- **Markup the HTML parser would move fails the build** with
  `ERR_INVALID_HTML_NESTING`, and the server target refuses unsafe static
  values with `ERR_UNSAFE_STATIC_MARKUP`. *Migration:* write markup the parser
  keeps, such as a `<tbody>` around rows.
- **Development output carries names and locations** (`devMetadata`, on in
  the Vite dev server, never in `vite build`). *Migration:* update snapshots
  of development output.
- **`onChange` is React's change event.** On a text `<input>` or a
  `<textarea>` it fires on each edit: keys, paste, undo, each step of an
  input method's composition, autofill. It does not fire again on blur or
  Enter, and an edit that leaves the value as it was fires nothing. On a
  checkbox, radio, select or file field it fires when the value changes. An
  ancestor's `onChange` (a `<form>`) hears its fields, and `onInput` on the
  same field fires first. This holds in compiled JSX (delegated, through a
  spread, forwarded, with modifiers), in `h()` props and in `register()`.
  0.14 fired it at the DOM's `change`, when the user committed an edit.
  A text field's `register()` puts its handler under `onchange`; `oninput`
  still holds it for 0.14 code (`oninput: register('x').oninput`), but not
  enumerable, so `{...register('x')}` attaches one handler. `on(el, 'change',
  fn)` is still the DOM's change event. A module with no
  `onChange` carries none of this code. Handlers get the native event, so
  `e.type` is `'input'` while the user types.
  *Migration:* work that ran when the user committed an edit (validation,
  saving, formatting) now runs on every key: move it to `onBlur`, or listen
  for the DOM's change event on a field the user owns
  (`<input defaultValue={x} ref={(el) => on(el, 'change', commit)} />`, `on`
  from `what-framework/render`). New code wires `register('x').onchange`.
- **Code written the React way follows the props and state it reads**
  (what-compiler).
  - A component that decides what it returns from a prop or from its own
    state follows it: `if (!value) return null`, `return open() ? <Dialog />
    : null`, a `&&`, `||` or `??`, a chain of guards, if/else, a `switch` of
    returns, and `if (isLoading()) return <Spinner />` on an accessor a hook
    returns (`useQuery`, `useSWR` or the app's own hook; the entry after next
    lists the other sources of state). From that statement on, the
    compiler lowers the body to the branch it means, as
    `<>{value ? … : null}</>`, on the client and the server, and hydration
    adopts it. The code before it runs once; the code of a branch runs each
    time the branch is shown, untracked, with its hooks (GOTCHAS.md,
    sections 12 and 14).
  - A component that returns what a JSX helper makes of its props
    (`return mk({ value })`) follows them, wherever `mk` is declared: the
    object's props are getters, as compiled JSX hands a component its props,
    so `mk`'s own bindings update in place. Calls in the body, globals,
    member calls and What's own API are left as written.
  - A `useEffect` cleanup sees the props and state of the run that made it,
    with or without deps, so `return () => leave(roomId)` leaves the old
    room, as in React. A read the run itself does not make is untracked, so
    the effect gains no dependency. Native `effect()` is unchanged
    (GOTCHAS.md, section 27).
  - A static `xlinkHref` (`<use xlinkHref="#icon" />`), `xlinkTitle`,
    `xmlLang` and `xmlSpace` are written under their qualified names
    (`xlink:href`) in compiled templates and in server markup, compiled JSX
    and `h()` alike, and draw in Chromium, WebKit and Firefox.
  - Shapes the compiler cannot lower are reported in development, now
    including a return in a loop, a `try` or a `switch`, and a prop handed to
    an imported helper as a value (`ERR_PROP_READ_ONCE`,
    `ERR_STATE_READ_ONCE`). `ERR_CLEANUP_READS_LIVE` now covers only a
    cleanup the component made once and the effect returns
    (`const stop = () => leave(roomId); … return stop;`).
  - The output of every other component is byte-identical:
    `packages/compiler/test/unchanged-output.test.js` compares 50 outputs
    (the krausest apps, the size apps, the SSR bench app and a 40-case
    reactivity module, in five modes) with the previous compiler's, and of
    the repo's 306 JSX and TSX files exactly one, a types fixture written in
    the early-return shape, compiles differently.
  - *Migration:*
    - A component that meant to decide its return once reads the test with
      `untrack(() => props.x)`.
    - A cleanup that meant to read the latest prop
      (`return () => props.onClose?.()`) now sees the run's value, as in
      React. Read it through a function declared in the component, outside
      the effect.
    - A helper that writes to a property of the object it is handed
      (`opts.value = …`) now throws for a property that reads a prop. Copy
      it first (`{ ...opts }`).
    - A lowered component's output is a reactive region between
      `<!--c:start-->`/`<!--c:end-->` markers instead of a lone element, so
      code that reads `host.firstChild` may see a comment.
    - The server writes `xlink:href` where it wrote `xlinkHref`.
- **A `const` the body derives from a prop or state, and returns on,
  follows it** (what-compiler). `const empty = items.length === 0; if
  (empty) return <Empty />` was decided once. A top-level `const` whose
  initializer reads a prop or state, directly or through another such
  `const`, and that a return test reads, becomes a memo read where it is
  used, with the consts it reads, and the branch on it is lowered, on the
  client and the server alike, so the page hydrates. An initializer that
  calls a hook or a What primitive, or builds JSX, stays as written. A shape
  the branch lowering does not take (a `try`, a loop) now reports the value
  (`ERR_STATE_READ_ONCE`), where nothing was reported. The repo's 403 JSX
  and TSX files compile byte-identically in DOM, server and hydratable
  modes. `packages/compiler/test/branch-values.test.js`.
  *Migration:* such a value is now read live in JSX and handlers too, as in
  React. A component that meant to decide it once reads its inputs with
  `untrack()`.
- **A return decided by state the component does not own follows it too,
  and so do more React shapes** (what-compiler; GOTCHAS.md, section 12).
  - The state a return can be decided on now includes a module's `signal()`
    or `computed()` (`if (!session()) return <SignIn />`), a binding imported
    from a module other than What's and called with no arguments (`import {
    session } from './auth'`, as compiled JSX already reads such a call),
    what a hook returns (a
    name destructured from it and called, `const { user } = useAuth(); if
    (!user())`; its result called, `const isMobile = useMediaQuery(q); if
    (isMobile())`; a method or a field of it, `query.isLoading()`, `const
    todos = useTodos(); if (todos.remaining === 0)`, with the store in the
    component's module or in another), a function that reads any of these,
    and a context's value (`const theme = useContext(Theme)`, `const isDark
    = useContext(Theme) === 'dark'`, and `useContext(Theme)` called in the
    condition itself). The route hooks (`useParams`, `useSearch`,
    `useRoute`, `useNavigate`) are not counted: a page is built again for
    other params.
  - A `let` the body computes from a prop or state (`let cls = 'btn'; if
    (primary) cls += ' primary'`) becomes a memo of the statements that
    compute it, read where it is used.
  - A component that returns text (`if (!n) return 'none'; return n + '
    items'`) follows its props when its module renders it as a tag.
  - A plain pattern destructured from a live value (`const { length } =
    value`), a JSX helper called as a method (`ui.row({ value })`) and one
    handed the props (`mk({ ...props })`) follow them.
  - Development reports traced reads that cannot follow state
    (`ERR_STATE_READ_ONCE`, `ERR_PROP_READ_ONCE`). A guard that uses a
    snapshot from a hook can call an accessor instead. Call the hook
    `createStore()` makes to read fields off its result. Diagnostics also
    cover a `let` whose statements cannot move and a return left with
    `break` out of a labeled block.
  - The server writes a return decided on a memoized value (a context's
    value, a derived `const`, a `let`) as a region (`<!--$-->…<!--/$-->`),
    as it writes the other lowered returns, and hydration adopts it.
  - Of 311 JSX files (the repo's smoke apps, examples and benchmarks, and
    the what-starter templates), four starter pages compile differently
    (each guards on a function that reads an imported store), with the same
    DOM on every route.
    `packages/compiler/test/live-state-returns.test.js`,
    `react-habit-shapes.test.js`.
  - *Migration:*
    - A component whose return is decided by a module's signal, a hook's
      accessor, a store's field or a context's value now renders a reactive
      region between `<!--c:start-->`/`<!--c:end-->` markers, not a lone
      element. Code that called such a component directly and used the node
      it returned, or that reads `host.firstChild`, sees the region.
    - A `let` the compiler made a memo is read by handlers at its current
      value, as in React, where they saw the first one.
    - Code that meant to decide once reads the value with
      `untrack(() => …)`.
    - Snapshot tests of server output see `() =>` thunks and region markers
      for returns decided on memoized values.
- **A field or a method call on what a hook returned updates where JSX shows
  it** (what-compiler; API.md, "Stores and actions"). `const todos =
  useTodos()`, then `{todos.remaining}`, `class={todos.filter === 'all' ?
  'on' : ''}`, a component prop (`count={todos.remaining}`, now a live
  getter), `each`, `when`, a key or `{cart.total(tax)}`, follows the store
  with the store or the hook in any module, the usual layout; before, it
  was read once unless the store was made in the component's module. The
  same holds for a package's hook (`{snap.count}`, `{mouse.docX}`). What's
  `useRef`, `useCallback`, `useId`, `useEffect`, `useContext` and the route
  hooks are left out, and handlers are assigned as they are
  (`onClick={todos.clear}`). A text hole goes through `_$plain`, which keeps
  an effect only when the read tracked something; a spread of a method's
  result (`{...form.register('title')}`) is still made once. A field of a
  name destructured from a hook (`const { session } = useAuth()`, then
  `{session.user}`) is still read once. `{() => todos.remaining}` still works,
  and is what `h()` needs. Of the same 311 JSX files, one native program
  (examples/todomvc) compiles differently, with the same behaviour; every
  size scenario is unchanged. *Migration:* none for correctness; snapshot
  tests of compiled output see `_$plain` and `_$effect` where they saw a
  plain insert.

### Breaking: tools

- **eslint-plugin-what:** `what/no-signal-in-effect-deps` is now
  `what/no-signal-read-in-effect-deps` and reports the opposite case
  (`[count()]`, fixed to `[count]`). `what/no-destructured-props` is retired.
  `what/no-moved-imports` and `what/no-effect-self-write` are errors in
  `recommended`. *Migration:* rename or delete the rules in a config that
  lists them, then run `eslint --fix`.
- **what-devtools:** `subscribe()` events carry ids instead of registry
  entries, and `safeSerialize(value, depth)` is `safeSerialize(value, budget)`.
  *Migration:* look entries up by id in the exported `signals`, `effects` or
  `components` map.
- **what-devtools-mcp:** 0.14's 29 tools are now 25.
  - `what_component_tree`, `what_diff_snapshot`, `what_watch`,
    `what_record_window`, `what_validate` and `what_perf` are gone. *Migration:*
    UPGRADING's MCP table gives the call for each.
  - Every answer is compact JSON with a `seq` cursor; the prose `summary` is
    gone.
  - The Vite plugin pairs the page, and another dev server serves the same
    endpoint with `createDiscoveryHandler({ root })`.
  - `what_signals` counts include async computed rows (writable rows have
    `id`, async rows `effectId`).
  - Causal recording starts on connection. *Migration:* reproduce the action
    after connecting.
  - `what_diagnose`'s hot-effect cutoff defaults to 5 runs. *Migration:* pass
    `threshold: 50` for 0.14's cutoff.
  - `what_errors` returns hydration guidance in `mismatchFixes[kind]`.
- **`what dev` answers 403 to a Host it does not serve**, so a DNS-rebinding
  page cannot read the dev sources. It serves localhost, `*.localhost`, IP
  literals and `--host`. *Migration:* for a tunnel or a LAN name, add it to
  `allowedHosts` in the config or pass `--allowed-hosts a,b` (`true` allows
  any). `what preview` checks the same list, the Host is read as a host before
  any name test, and the HMR socket accepts the same origins.

### Added

- **`ERR_PROP_READ_ONCE`**, a compile-time warning in development builds for
  a destructured prop the compiler reads once, when the component runs (one
  assigned again, a computed key, one destructured twice, a default that
  reads another prop or calls something, a nested rest or array pattern, a
  `var` pattern), a component that picks what it returns from a prop in a
  shape the compiler cannot lower (a return inside a loop or a `try`; the
  usual shapes, `return on ? <A /> : <B />` and `if (!open) return null`,
  now follow the prop: Breaking: compiler), one that hands a prop to a JSX
  helper as a value (`return mk(value)`; `return mk({ value })` now follows
  it), and a value
  computed from a prop in the body and shown in JSX
  (`const label = name.toUpperCase()`, then `{label}`; a route page's
  `params` and `query`, a hook's seed and a handle called or spread are not
  reported): it names the prop, the component, `file:line:column` and the
  fix, so a prop never keeps its first value in silence. Compiling the
  repo's 184 app files reports one new case, a real one.
  `packages/compiler/test/derived-prop-read-once.test.js`.
- **`ERR_STATE_READ_ONCE`**, the same compile-time warning for state: a
  component that picks what it returns from its own state in a shape the
  compiler cannot lower (`if (loading()) return <p>Loading…</p>`, which
  showed "Loading…" forever, is now lowered and follows the state)
  and a value derived from state in the body and shown in JSX
  (`const valid = name().length > 0; … disabled={!valid}`, a button that
  never enabled). State is an accessor a What hook or primitive returns and
  the component declares; a read inside a function (a handler,
  `untrack(() => x())`) is not reported, and the suggested fix quotes the
  condition. Compiling the 188 What JSX, TSX and `h()` files in examples/,
  sites/, demo/, docs-site/, benchmark/ and smoke/ reports nothing.
  `packages/compiler/test/state-read-once.test.js`.
- **`ERR_CLEANUP_READS_LIVE`**, a compile-time warning in development
  builds for a `useEffect` cleanup that reads a prop or calls a state
  accessor when it runs. A cleanup the effect writes and returns now sees
  its run's values (Breaking: compiler), so the warning covers the shape
  that still reads live values: a function the component made once and the
  effect returns (`const stop = () => leave(roomId); … return stop;`),
  which leaves the new room. It is matched in the source, so it costs
  nothing at run time; a value reached through a helper or an object is not
  seen (GOTCHAS.md, section 27). The same 188 files report nothing.
  `packages/compiler/test/cleanup-reads-live.test.js`.
- **The page reports what the compiler found.** `ERR_PROP_READ_ONCE`,
  `ERR_STATE_READ_ONCE` and `ERR_CLEANUP_READS_LIVE` reached only the dev
  server's terminal. A development DOM build now ends such a module with
  `_$buildDiagnostics([...])` (what-framework/render), which reports each
  finding on the diagnostics channel when the module loads, with its source
  location as written and its component as the subject: the browser
  console, `getDiagnostics()`, `what_connection_status`, `what_errors` and
  `what_explain` show them. Production builds and builds without
  development metadata emit nothing. `what_why` on a target nothing reactive
  reads (a `disabled` computed in the body) adds a hint that the value was
  read once and that `what_errors` names the build's finding, where it
  answered only `reason: "no-live-bindings-or-effects-for-target"`.
  `packages/compiler/test/state-read-once.test.js`,
  `packages/devtools-mcp/test/tools.test.js`.
- **`useState` and `useSignal` state is named after its variable in
  development**: `const [count, setCount] = useState(0)` is `count`, at the
  `useState` call, as `signal()` is named, where the devtools showed
  `signal_12` at the JSX that rendered the component. `what_signals({ filter:
  "count" })`, the first step of the MCP "UI not updating" workflow, finds
  it. A production build is byte-identical.
  `packages/compiler/test/dev-metadata.test.js`.
- **`no-uncalled-signals` reports What state stored or sent as data**
  (eslint-plugin-what): an object or array literal given to a setter
  (`setSubmitted({ name, age })`), an argument of a function that reads
  values (`JSON.stringify`, `String`, `Number`, `console.*`,
  `localStorage.setItem` and the like) and anything nested in one
  (`fetch(url, { body: JSON.stringify({ name }) })`), and an array literal
  joined (`[a, b].join()`). Every report of the rule carries a suggestion
  that adds the call (`{ name }` to `{ name: name() }`), and a name is
  reported only where it resolves, through the scope, to state a What hook
  or primitive made: a local that shares a signal's name elsewhere in the
  file, and React's `useState` in a what-react file, are not. A prop, a
  dependency array, `untrack(name)` and `computed(name)` are not reported.
  Over the 142 What source files in examples/, sites/, demo/, docs-site/,
  smoke/ and benchmark/, the data shapes report nothing, and the repo's own
  lint has 9 fewer false reports. `what_lint` reports them too.
  `packages/eslint-plugin/test/accessor-as-data.test.js`.
- **`no-prop-read-once`, `no-state-read-once` and `no-cleanup-reads-live`**
  (eslint-plugin-what), the compiler's `ERR_PROP_READ_ONCE`,
  `ERR_STATE_READ_ONCE` and `ERR_CLEANUP_READS_LIVE` for code what-compiler
  does not build (the islands template, `h()`), with the catalogue's codes:
  on in `recommended` (warn) and `strict` (error), off in `compiler`, which
  reports them at build time. A React file is skipped. Over the 352 source
  files of those directories they report one shape, which what-compiler
  reports too. `packages/eslint-plugin/test/read-once-rules.test.js`.
- **`RouteComponentProps<TData>` types a page's `data`** (what-router), what
  its route's `preload` returned, as `TData | undefined`; plain
  `RouteComponentProps` keeps `any`. TYPESCRIPT.md's example is type-checked
  as written. `packages/router/test/types.test.js`.
- **create-what's `npm run lint` parses `.ts` and `.tsx`** (typescript-eslint
  in every template's `eslint.config.js`) and reports unused variables and
  imports; the scaffold moves to ESLint 10. It found an unused import in the
  full-stack template, now removed. `npm run smoke:scaffold` lints a
  TypeScript file in each template and checks that an unused local is
  reported. `packages/create-what/test/scaffold-eslint.test.js`.
- **Hydration reports an attribute it corrects, in development.** Where a
  claimed element's attribute differs between the server's markup and the
  client's first write, the client's value is written, as before, and is now
  reported once the walk is done as an `ERR_HYDRATION_MISMATCH` of kind
  `attribute`, with the attribute's name, both values, the element's path
  and the owner (`recovery: 'client-value'`). Compared: a template's static
  attributes and the ones its bindings own, an `h()` element's props, and any
  other attribute the server wrote that the client writes again, as written
  (class tokens in another order, or a URL written otherwise, differ); a
  boolean attribute present on both sides, the same style declarations, and
  an empty text-field value against none are equal. An attribute
  the client does not write (`data-hk`, a stale one), a custom element's own
  and what the user changed in a form field are not compared.
  `onHydrationError` hears the same records as before, in every build, and
  production carries none of it. `what_fix` takes kind `attribute`. The five
  server-rendered smoke apps, hydrated in development (18 pages), report
  nothing. `packages/core/test/hydration-attribute-mismatch.test.js`.
- **`ERR_SYMBOL_CHILD` (development).** A Symbol given as a child renders
  nothing, and development now says so (React warns), with the Symbol, the
  component and the path it was dropped on (`client`, `server` or
  `hydration`), once for each component and Symbol on each path: compiled
  JSX (a plain child, a reactive one, a keyed row's field), `h()` children
  and function children, what-server's string and compiled renderers, and
  the hydration walk. Production builds carry none of it.
  `packages/core/test/symbol-child-diagnostic.test.js`.

- **`live(source)`**, a read-only live view of the object an accessor returns:
  `view.name` reads the current value's `name`, through getters What reads as
  live props. A table hands its column render functions `live(() => row)`, and
  each cell is built once per row and keeps its state while its bindings follow
  a replaced item (docs/API.md, live views). Found dogfooding Vura, which wrote
  one for its Table.
- **A keyed row is built again only for a field its building code read.** A
  read of one field of the row's item while the row is built (`row.kind` in
  the row's own code, a `kind={row.kind}` prop a row component reads in its
  body, `props.item.kind` or a destructured `item.kind` in the body of a row
  component handed the whole item, which what-compiler writes as
  `_$propField`, `view.kind` through a live view) records that field; a replaced item that leaves every
  recorded field the same (`Object.is`) keeps the row, and its bindings follow
  the new item. A read of the whole item (handed to a function, a method
  called on it) still rebuilds the row on any replacement. Before, any read
  rebuilt it: a Vura row component that named its signal after `ev.id` lost its
  state on every refetch.
- **`ERR_REBUILT_COMPONENT` (development).** A reactive region that runs
  again and rebuilds a component holding state (it created a signal, or it is
  a React island) reports it once per region, with the rewrite that keeps the
  component: a JSX ternary or `<Show>`, with the changing value read in the
  props. Found dogfooding Vura, whose data-driven tabs rebuilt their charts and
  menus on every refetch.
- **Structural sharing in `useQuery` and `useSWR`** (TanStack Query's
  default, `structuralSharing`, default `true`): a refetch that answers data
  equal to the cache keeps the cached references, and a changed list keeps
  every row it did not change. Keyed rows follow an item replaced under their
  key, so without it every background refetch of an unchanged list rebuilt
  each row's rendered cells and lost their state (found dogfooding Vura's
  dashboard: a revealed secret re-masked, an open row menu closed).
- **`useQuery`/`useSWR` accessors are computeds**: a fetch that starts or
  lands without changing what `data()`, `isLoading()` or `error()` return
  re-runs nothing that reads them, so a region that reads them keeps what it
  rendered across a background refetch; `select` is memoized on the cached
  value, as in TanStack Query.
- **`staleTime: 0` data is stale at once**, as in TanStack Query: a reader
  mounted in the same millisecond as a `setQueryData` fetched nothing and never
  followed the signals its `queryFn` reads.
- **A forwarded live prop reaches the child as its value**
  (`<Leaf counts={props.data} />` with `data` a live prop): the child read the
  slot's read function, and now reads the value, live, wherever it reads it.
- **Route middleware gets `url`**, the destination's whole URL (path, search
  and hash: `/private?a=1#top`), on the client and the server, so a login
  redirect can carry it (`` `/login?next=${encodeURIComponent(url)}` ``).
  During a navigation `route` still reads the page being left. Found
  dogfooding Vura.
- **An element's event handlers type `e.currentTarget` as that element**
  (`HTMLInputElement` for an `<input>`, `HTMLFormElement` for a `<form>`, the
  SVG element types), as React's types do, so `e.currentTarget.value` needs
  no cast. `e.target` stays `Element`. Found dogfooding Vura.
- **`what-react/class`** installs class components for a program whose
  classes do not extend `Component` (a class marked `isReactComponent` by
  hand, as React accepts, or by a library). `reactCompat()` imports it into
  every module whose code has the name `isReactComponent` in it (any
  spelling of the marker; the name in a string or a comment counts too,
  which costs only the class code); a build without the plugin imports it
  once. `ERR_CLASS_COMPONENT_NOT_INSTALLED` names the fix when
  neither did.
- **what-devtools-mcp/vite looks for `what-devtools` where Vite resolves the
  bootstrap's import** (a node_modules at or above the root), not through
  `NODE_PATH`: under pnpm, whose bin shims set `NODE_PATH` to the hidden store,
  a copy there passed the check and the dev server then failed on the import.
- **vnodes render when what-core runs from source under Vite 5's SSR
  transform** (Vitest 2 inlining a linked or monorepo copy): h.js installs the
  vnode renderer through closures, so an import cycle that transform does not
  hoist no longer leaves it undefined ("vnodeRows is not a function").

- **React packages inside native What components, with plain JSX**
  (what-react, `packages/react-compat/MIXED.md`). With what-compiler's
  `what()` next to `reactCompat()`, files stay native What and a React
  component used as a tag (`<BarChart data={sales()} />` from recharts) renders
  as a React island: React's rules inside it, its props built again when a
  signal they read changes, its React state kept. A file that imports `react`,
  calls a React hook (from a React package, a store a React package builds, or
  a custom hook calling one) or carries `@jsxImportSource react` is a React
  file; a native component it renders runs once, keeps its state and reads its
  props live. React components are found through re-export barrels; React
  context and What context cross the boundary both ways; a React component in a
  native keyed list keeps its row. Islands render on the server with React's
  server rules (initial state, no effects, server snapshots, `<Suspense>`
  fallbacks), native components inside them included; hydration hands each
  island its server HTML and replaces it with the client render before the
  next paint, with no mismatch. A Vite server build bundles the app's React
  packages (`ssr.noExternal`) so they reach what-react. A signal read while a
  React component renders re-renders it. TypeScript: `what-react/mixed` in `compilerOptions.types` makes React
  components valid tags in native files; native-only apps keep What's stricter
  component types. `reactCompat()` returns its plugins as an array.
- **`create-what`'s React option scaffolds a native app with a React file in
  it** (`what()` and `reactCompat()`, a native `main.jsx`, zustand in
  `BearCounter.jsx`), instead of an app whose JSX all ran through what-react.
- **React islands hydrate by adopting the server's HTML** (what-react,
  `packages/react-compat/MIXED.md`, "Server rendering"). An island's elements
  and text nodes are the server's after hydration: nothing is created, moved
  or removed where the browser renders what the server did, so focus, text
  typed before the page hydrated, scroll positions, a playing video and a
  loaded image stay, as with React. Measured on the package matrix's 31
  server-rendered fixtures: every server node kept and no more nodes created
  than React's hydration creates (before: every island element built again),
  and in the 11 with a text field the focus kept in all 11 and the text in
  the 5 where React keeps it (before: lost in all 11); the matrix's `ssr` run
  now checks both against React. React's rules are followed where they can
  be seen: attributes the server wrote are kept as they are, `useId` gives
  the server's ids, `useSyncExternalStore` reads the server snapshot while
  hydrating, `suppressHydrationWarning` keeps the server's text, a form
  field keeps what the user did before hydration, a portal renders in the
  browser, a `<Suspense>` that suspends while hydrating keeps the server's
  HTML until it can hydrate. A text or an attribute that differs is mended
  where it is, children that differ in structure are rendered again for
  their element (React renders the nearest `<Suspense>` again), and each is
  reported as `ERR_HYDRATION_MISMATCH`, kind `attribute` for an attribute. The server writes a separator between two texts in a row
  and brackets a `<Suspense>` and native What content inside an island. The
  Vite plugin installs it in the JSX files what-compiler compiles for
  hydration (`_hydrateIslands()` from `what-react/mixed`; off with
  `reactCompat({ hydrateIslands: false })`): a client-only build does not
  carry it (`react-counter` grows 40 B for the hooks the runtime keeps for
  it, and an empty string child that renders no node). A native component
  a React tree renders, the React elements it places and the React elements
  native code places in a hole are adopted too; a What accessor or boundary
  placed in React elements is still built again in place of its server
  nodes (MIXED.md, Limits).
- **A browser matrix of 47 popular React packages** (`npm run
  test:browser:matrix`, `REACT-COMPAT.md`): Radix, MUI with Emotion, Ant
  Design, react-aria-components, Headless UI, react-router, Redux Toolkit,
  zustand, jotai, TanStack Query, Table and Virtual, SWR, react-hook-form,
  formik, Floating UI, cmdk, sonner, vaul, dnd-kit, react-select,
  react-day-picker, framer-motion, recharts, styled-components and others.
  Each fixture is driven in Chromium through a production Vite build, on real
  React 19 as the control, on what-react alone, as a React file inside a
  native What app, and (19 of them) rewritten as a native What file. All pass.
- **what-react has React 19's API**: `useOptimistic`, `useActionState`,
  `useEffectEvent`, `useFormStatus`, a function as a form's `action`, async
  transitions (their updates committed together; transitions render in the
  background: Breaking: rendering, lists and hydration), `<Context value>`
  as a provider, callback refs that return a cleanup, `Profiler` (measuring
  real render times), `Activity`, `cache`, and `react/compiler-runtime` for
  packages built with React Compiler.

- **`ERR_COMPILER_RUNTIME_MISMATCH`**: what-compiler/vite and the Babel plugin
  stop a build whose what-framework or what-core is a different release.
- **Engine.** A push-pull signal engine with an owner tree, equality cut-off
  and evaluation on a bounded stack, and the new `createSelector`.
  Development code sits behind a build-time `__DEV__` and is absent from
  production builds.
- **Async values.** `computed()` over a promise, a thenable or an async
  iterable, with `{ signal }`, supersede and abort, `.pending()` and
  `.peek()`. `refresh()`, `isPending()`, `startTransition()`/`useTransition()`,
  `useOptimistic()`, `use()` and `settled()`. `<Suspense>` catches async reads
  anywhere under it and reveals once dependent values have landed.
  `ErrorBoundary`'s `reset()` retries only the sources of the errors it
  caught. A rejected `useTransition` action shows in the nearest
  `<ErrorBoundary>`, as in React 19. `settled` is exported from
  `what-framework/testing`, and `act()` resolves after it.
- **Server rendering.** A compiled server target. Buffered and out-of-order
  streaming, with `applyStreamedBoundaries()` for `noScripts` pages. The
  request context survives `await`. Async values render on the server, are
  serialized and are adopted on hydrate. A render sets its status, headers and
  redirect: loaders get `response`, components call `getResponse()`,
  `response.redirect(path)` takes a same-origin path, and
  `response.redirectExternal(url)` leaves the site.
  `renderToString(vnode, { response })`, and `renderToStringAsync` returns
  `response`. `createRouteRenderer(documentOptions)` is the route renderer
  `createRequestHandler` uses, for a custom server. The create-what full-stack
  template uses it, so route middleware redirects, `response.redirect()`,
  status and headers work there. `createCacheEngine({ origin, origins })`
  names the origin a request-less regeneration renders at and the public
  origins to cache.
- **Hydration by adoption.** Matching markup creates no nodes, each reactive
  child runs once, and nothing the server sent is fetched again. Keyless
  server values are found by owner identity. A component that suspends while
  hydrating keeps the server's content. A streamed boundary hydrates when its
  content arrives. `onHydrationError` works in production, and
  `hydrateIslands`/`autoIslands` take it too.
- **Data.** `query(key, fetcher, options?)` in `what-framework/data`:
  reactive keys, one request per key, the last value with `pending()` while
  refetching, abort of keys nothing reads, `gcTime`, `refresh(q)`, and server
  rendering with adoption on hydrate. One cache under `query` and the hooks,
  with function keys, `keepPreviousData`, function `placeholderData`,
  `isPlaceholderData`, `dataUpdatedAt`, `refetchOnReconnect` and
  `initialData`. `invalidatePath(path)`.
- **Actions and forms.** `useActionState` and `useFormStatus` (React 19) on
  the root entry. Server actions are transitions on the client, with an
  `invalidates` option, and their revalidation commits with them. Actions run
  in their request's context, with `getRequest()` and a query cache of their
  own. `<Form>` accepts client actions. CSRF by Fetch Metadata and `Origin`,
  so forms on cached and streamed pages post without a token, with
  `trustedOrigins` for other origins. Server validation with and without
  JavaScript: `useActionState(serverAction, initial)` with
  `<Form action={dispatch}>` calls the action with `(previousState, fields)`.
  Without JavaScript the form posts to its own page, and
  `createRequestHandler` runs the action and renders that page with the
  result, `private, no-store` and outside the cache, for the form that posted
  only: a long draft comes back whole, two editors of one action keep their
  own results, and no Referer is needed. Reloading that page re-posts, as with
  any form POST. `getResponse().redirect(path)` inside an action redirects a
  no-JS post with 303 and a fetch call once its revalidation has landed, so a
  successful save can go to the record. A custom server uses
  `createFormPostHandler()` ([docs/DATA.md](docs/DATA.md), "An edit form with
  server validation"). The full-stack starter's `/edit/:slug` page uses it.
  Inside a keyed list (`<For key>`, `.map()` with `key`) a posted result
  follows its row's key, so it comes back to its own record when rows were
  added, removed or reordered in between; unkeyed repeated forms are matched
  by position. Row keys never appear in the page: the form posts a digest
  under the render's salt. `bodyLimit` (default 1 MB) on
  `createRequestHandler`, `nodeActionMiddleware` and the action endpoint sets
  the largest body read; a page post over it gets an HTML 413. A server-action
  form takes files: a multipart post reaches the action with each file as a
  Web `File`, with and without JavaScript, parsed by the platform under
  `bodyLimit`. A keyed list's identity is where it is written, so an earlier
  list that is empty in one render no longer moves the result.
  `toNodeListener(handler, { bodyLimit })` serves a wrapped handler, and
  `createFormPostHandler` takes `bodyLimit`.
- **Router.** Route `preload` with a `data` prop, `navigate(to,
  { flushSync })`, and `route.isNavigating` from the moment a navigation
  starts, including one started inside a transition.
- **Components and the compiler.** `<For>` takes an array or an accessor, and
  `<For key>` keeps rows per key on the runtime path. Compiled JSX makes
  `each={items().filter(f)}`, optional chains and calls given a reactive
  callback reactive. what-compiler's `hydratable` option, and
  `what-compiler/vite`'s `hydratable: 'auto' | true | false`. Compiled keyed
  rows write a plain item field (`{row.label}`) as a text node with no effect.
- **An app served below a base path routes below it** (what-router). Vite's
  `base` is the router's base: with `base: '/app/'`, `<Link href="/x">`
  renders and goes to `/app/x`, `navigate`, `redirect` and middleware go to
  `/app/x`, routes are written without the base, and `route.url`,
  `route.path`, params, `useRoute()`, active links, middleware, `preload` and
  the navigation hooks see the URL without it. A server render below the base
  renders the same page, hydrates without a mismatch and redirects below the
  base. A URL outside the base is not routed (the catch-all included), and
  `navigate()` and `<Link>` hand it to the browser. `setBase(base)` sets it
  without Vite (another bundler, or a server build that keeps what-router
  external), and `createRequestHandler({ basePath })` and
  `exportStatic({ basePath })` take the same path, written `'/app'` or
  `'/app/'`: server actions post to `<base>/__what_action`, `<Form>` writes
  its action, redirect and permalink below the base, a form posted without
  JavaScript is redirected below it, and a static export renders each page at
  its URL below it. An app with no base pays about 140 B gzip.
  `packages/router/test/base-path.test.js`, `base-path-server.test.js`,
  `base-path-vite.test.js`.
- **Field arrays, paths and `unregister` in `useForm`** (what-framework/form),
  with React Hook Form's names: a field's name is a path
  (`register('vehicles.0.vin')` is `values.vehicles[0].vin`), so values,
  `watch()`, `handleSubmit`'s values and a resolver's input are nested and a
  zod schema validates arrays, while errors, touched and `dirtyFields` stay
  keyed by the name. `unregister(name | names, options?)` forgets a field
  (value, default, error, touched, with RHF's keep options) and drops a
  validation still in flight for it; `shouldUnregister` on `useForm` or
  `register` forgets a field when its component goes. `useFieldArray({ form,
  name })` gives `fields()` with an `id` per item, `append`, `prepend`,
  `insert`, `remove`, `move`, `swap`, `update` and `replace`: an item's
  values, errors and touched state move with it and go when it is removed,
  and rows keyed by `field.id` keep their elements and focus. It is left out
  of a bundle that does not import it; paths and `unregister` cost a
  `useForm` app about 880 B gzip. `packages/core/test/form-field-array.test.js`,
  `form-paths.test.js`, `form-unregister.test.js`.
- **A React component's `useContext` reads a What context** (what-react)
  from the What providers around its island, and renders again when the
  value changes. It got the context's default.
  `packages/react-compat/test/mixed.test.js`.
- **what-compiler: a `verbose` option.** Notes on correct code (an
  auto-selector rewrite, `<For>` where `.map()` would do) print only with
  `what({ verbose: true })`; they printed on every build.
- **eslint-plugin-what: `no-moved-imports` reports router names imported
  from `what-framework`** (`Router`, `Link`, `navigate`, …) and `--fix` moves
  them to `what-framework/router`.
- **eslint-plugin-what: `reactive-jsx-children` reports any JSX child or
  element attribute that reads a signal once** without the compiler
  (`{count() * 2}`, `{items().map(...)}`, `{user().name}`, a template
  literal, `class={on() ? 'a' : 'b'}`), not only a bare `{count()}`. It
  leaves component props, handlers, refs, keys and JSX made inside a function
  alone. `packages/eslint-plugin/test/reactive-jsx-expressions.test.js`.
- **create-what:** the fullstack template's README says where a new page
  goes (its route and its `matchPage()` row), and every template recommends
  VS Code's ESLint extension.
- **Diagnostics.** One coded channel: `getDiagnostics()`,
  `subscribeDiagnostics()`, `clearDiagnostics()`, `getErrorDefinition()` and
  `WhatError` on the root entry, `captureDiagnostics()` in
  `what-framework/testing`. A catalogue of 86 codes, each with a fix and an
  example, rendered as [docs/ERRORS.md](docs/ERRORS.md), the site's errors
  page, and the `diagnostics.json` and generated `skills/` that ship in
  what-framework. New development codes include `ERR_ASYNC_COMPONENT`,
  `ERR_ASYNC_MEMO`, `ERR_SUSPEND_IN_TRANSITION`, `ERR_WRITE_AFTER_AWAIT`,
  `ERR_QUERY_OUTSIDE_RENDER` and `ERR_EFFECT_DEP_NOT_SIGNAL` (a function in a
  `useEffect` dependency array that is not a signal or a computed, such as
  `[() => props.count]`: it is never called, so the effect ran once, and
  until now nothing said so). The production build's catalogue keeps each
  code's severity and message and leaves the fix and example to `what_fix` and
  docs/ERRORS.md (5.3 KB gzip instead of 22.1 KB when this was measured;
  `dist/errors.min.js` is 6,229 B gzip with all 86 codes).
- **MCP tools.** `what_events` (a cursor over lifecycle, async, transition,
  Suspense and action events) and `what_why` (why a run, a skipped effect or a
  mount happened, back to the write or landing). Async flight details and
  stalled-work diagnosis (`what_diagnose({ focus: "async" })`), unread written
  signals with creation sites, repeated computeds, hydration adoption counts
  and kind-specific mismatch fixes. `what_cache` shows each key's status,
  readers, age and last fetch. `what_invalidate_cache` takes array prefixes.
  `what_lint` compiles the snippet with the project's ESLint config
  (`filePath`), and `what_scaffold` detects the project's template. The server
  exits on stdin EOF and frees its port. `what_navigate` loads the URL on a
  page with no client router. `what_connection_status` and `what_diagnose`
  name the files to pass to `what_lint`, and `what_events` folds repeated
  timer runs.
- **eslint-plugin-what.** `no-moved-imports` (with autofix),
  `no-signal-read-in-effect-deps`, `no-effect-self-write`, `effect-cleanup`,
  `no-unsafe-innerhtml`, `no-async-component`, `no-promise-in-usememo`,
  `no-optimistic-snapshot` and `prefer-async-computed` in `recommended`;
  `prefer-computed` and `signal-debug-name` in `strict`. `no-uncalled-signals`
  knows `pending()`, `useTransition()[0]` and `useOptimistic()[0]`.
- **Types.** `useOptimistic` accepts a signal or a computed. `<For>` has
  keyed and unkeyed signatures. An `async` component is a type error in JSX.
  `action()` accepts a synchronous function. `what-framework/router`
  re-exports what-router's declarations.
- **Benchmarks and gates.** Reactivity, SSR, size and krausest harnesses
  against Solid 1.9, Solid 2.0 and React 19 (`benchmark/`),
  `npm run bench:hydrate` in `benchmark/ssr`, `node page.mjs` there for an
  ordinary page against another checkout, size ceilings in
  `.size-budgets.json` with the cause of each change, and
  `npm run check:snippets`, which runs every code block shipped in the docs,
  READMEs, skills and MCP resources. `npm run check:node-floor` keeps APIs
  newer than Node 20 out of the shipped code and the tests, and CI runs the
  suite on Node 20, 22, 24 and 26. `npm run bench:gate` measures core and DX
  against a reference build (`benchmark/reference.json`) in interleaved runs
  of one session. The gate judges each operation by its throughput, median
  call and 95th-percentile call (`WHAT_BENCH_TOLERANCE_TAIL`, default 0.25),
  so a change that slows one call in twenty fails it. Every package declares
  `engines.node: ">=20"`. The gate re-runs once and fails only an operation
  that missed on both attempts, and each benchmark runs its queued effects
  after it is measured, so its warm-up measures that operation alone. The
  SSR benchmark has a page of 200 small components beside the 1,000-row
  table, measures each hydration against a client render of the same page
  from the same bundle, and puts the hydration tables of the same commit in
  its RESULTS.md. `npm run smoke:apps` runs sixteen apps in Chromium, or in
  WebKit or Firefox with `WHAT_SMOKE_BROWSER=webkit|firefox` (a check its
  browser cannot run is skipped with its reason; an app whose checks hang
  fails after five minutes and the run goes on), twelve of them under load:
  a native What shell hosting fifteen React packages (recharts, TanStack
  Table, react-window, react-hook-form, Radix, React Flow and more) with a
  signal store written 100 times a second into React and back, 35 route
  changes that release every React mount, a Radix dialog's focus over a What
  page, and a hydrated island typed into before it hydrates, an eight-step quote with a conditional step, dependent fields, nested field
  arrays moved from the keyboard, four kinds of validation, a draft saved as
  you type and errors the server maps back to their step, twelve code-split chapters whose chunks are delayed, failed, overtaken,
  prefetched on hover and guarded, a wall redrawn every frame with springs,
  tweens and enter/leave churn whose frame loops are counted, a 10,000-entry file
  tree drawn by one recursive component beside a 300-field form with an
  async check, a chat fed by a server stream that drops and reconnects
  (every message exactly once, a capped log, a composer that keeps every
  character during bursts), a 1,000-card board dragged between keyed lists
  with undo and redo, a 10,000-row grid with
  virtual scroll and time budgets, a feed of 200 updates a second checked
  for loss, unmount cleanup, heap growth and long tasks, a workspace whose
  chained workflows cross back/forward and a reload, the same workspace
  rendered on the server with server-side guards and 40 concurrent visitors,
  and a streamed news site with ISR articles, five islands, 100 concurrent
  requests and the server's heap across 2,000 requests. CI runs it in all
  three browsers, and its buildless apps run What's development build, so a
  development diagnostic fails their console checks. `npm run lint` fails on `no-uncalled-signals` and the three
  read-once rules in the example apps and sites, and
  `npm run smoke:workspace-apps` serves sites/showcase through its
  `serve.js` and drives it.
- **`ERR_ISLAND_WITHOUT_NAME`** (development only): a hand-written
  `h(_$Island, { component })` without `name` is named after the
  component's runtime name, which a minified build renames, so the server's
  `data-island` and the browser's differ. Compiled `client:*` islands always
  carry one.
- **`createCacheEngine({ basePath })`** (what-isr), the base a CDN purge and
  a regeneration with no request render below; `createRequestHandler` hands
  its `basePath` to an engine with none. Cloudflare's purge adapter takes
  `baseUrl`.
- **`WHAT_SMOKE_MODE=dev`** runs the Vite smoke apps' checks on their Vite
  dev servers, and CI's `app-smoke-dev` job runs it in Chromium: an app's
  console warnings from `[what]` and `[vite]` fail it unless it lists them,
  and admin-dashboard saves an edit and waits for the reload. workspace-ssr,
  mixed-desk and chat gain `npm run dev`.
- **Layouts nest** (what-router, what-compiler): a `nestedRoutes` or
  `routeGroup` layout goes around a route's own layout, a route's `layout`
  may be a list (outermost first), and the file router gives each page every
  enclosing `_layout`. In development, a read of the query in the body of a
  page kept across a query change is reported as `ERR_PROP_READ_ONCE`, with
  the fix (not for a component the change disposes: one under a key the
  query changes, or in a branch it closes), and the compiler reports a value
  derived from a route's `query` in the body.
- **`virtual:what-routes/server`** (what-compiler's Vite plugin): the file
  router's routes with each page's `loader`, `getStaticPaths` and `page`
  config, for a server entry. The plugin served only the browser's module, so
  a server entry wrote its routes by hand.
- **A file-router page's `preload` and `middleware` exports are its
  route's** (what-compiler, what-router), in the browser's routes module and
  the server's: a navigation to the page waits for what `preload` returns,
  and `middleware` decides whether it shows. A `loader` stays out of the
  browser's module.
- **smoke/apps/saas**, a multi-tenant console of file-router pages with a
  `_layout` per section nested three deep, server-rendered below a base path
  and hydrated: URL-driven filters and editor, loaders, one query cache, an
  optimistic action that redirects, a sign-in guard and a 2,000-row table,
  in every browser and in dev mode.
- **Hot replacement for native files in the dev server** (what-compiler,
  what-core; what-compiler's README, "Hot replacement"). Saving a native What
  file updates the page in place, without a reload.
  - Each mounted instance of a component whose code changed is built again
    where it stands, under the same owner, context and error boundaries. Its
    parent, its siblings, the DOM around it, the focus and typed text keep
    their state. The new code is built first for every instance of the
    component, and placed only when none of them threw: code that throws for
    one instance leaves all of them, and any mounted after it, on the code
    they had, and saving the same edit again tries it again.
  - The edited component keeps its state, as React's Fast Refresh keeps hook
    state: each `signal()`, `useState()`, `useSignal()` and `useReducer()`
    call in its body, and in the custom hooks of its file it calls, takes
    its value back while those calls are unchanged (in order, with what they
    are assigned to and their initial values). A signal keeps its identity;
    `useReducer`'s kept state runs through the new reducer. A changed call
    starts them all again, and `// @refresh reset` in a file starts them
    again on every edit. `what_signals` lists kept signals under the new
    instance.
  - An edited file router layout keeps the page inside it, and the layouts
    inside it, with their state, their DOM and what was typed, on a
    server-rendered page too; the field being edited keeps its focus and its
    selection. From then on the page finds context, error
    boundaries and Suspense from the new layout. When the new layout gives a
    context the page reads another value, the page is built again instead.
  - A component that renders one element is that element in development
    too: `<Comp />` returns the element, with no `<!--hot-->` markers,
    wherever it is placed in an element. Markers remain where a region, a
    list row or a component's output of several nodes holds an instance,
    and around hydrated instances.
  - Module-scope signals, stores and other values keep their instances
    across edits of their own file (`import.meta.hot.data`) while their line
    is unchanged, so editing a store's action keeps its state, and the
    components that import it pick up the new action.
  - It works with server rendering and hydration (the next request renders
    the new code), with the file router (a page edit keeps its layouts), and
    in mixed apps (native components inside React trees; a native edit never
    reloads a React file).
  - An edit that fails to compile, or whose new code throws while it runs or
    renders, shows in Vite's overlay and as the new `ERR_HOT_UPDATE_FAILED`.
    The page keeps the code it had, and the next good save applies. An error
    boundary that caught an error from replaced code retries on the next
    save.
  - Each update is an `hmr:update` devtools event, read with
    `what_events { types: ["hmr"] }`, whose line says when the state was
    kept. `what_signals` lists a component's signals only while a mounted
    component holds them, so the old versions of an edited component, and
    unmounted components, leave the list (`signal:disposed`).
  - Development only: no hot code in a production build or a server module,
    and none when `server.hmr` is false. The compiled dev code imports the
    new `what-framework/hot` (`what-core/hot`).
  - `npm run test:browser:hmr` (an app, the file router, SSR and hydration,
    and a mixed app, in Chromium, WebKit and Firefox; the MCP events in
    Chromium), also run in CI.
  - *Migration:*
    - the edited component keeps its state while its state calls are
      unchanged; add `// @refresh reset` to a file to start it again on
      every edit. The components inside it start again;
    - a file router layout edit keeps the page inside it, unless the new
      layout gives a context the page reads another value;
    - files named like `store`, `util`, `config` or `context` no longer
      reload the page on every edit;
    - a module that runs statements at its top level (the entry's `mount()`,
      a top-level `effect()`) reloads the page when edited, as does an edit to
      a page's `loader`;
    - in development an instance that a region, a list row or a
      component's output of several nodes holds, and every hydrated
      instance, stands between `<!--hot-->`/`<!--/hot-->` comments, so code
      that reads `childNodes` or `firstChild` there sees them (read
      `children`);
    - the undocumented `window.__WHAT_HMR_ACCEPT__` hook is gone;
    - `what({ hot: false })` restores reload-on-edit.
- **Fast Refresh for React files** (what-react; MIXED.md, "Fast Refresh"). In
  the dev server an edit to a React file renders its components again with
  the new code, with no reload, in mixed mode (`plugins: [what(),
  reactCompat()]`) and in full compat (`reactCompat()` alone).
  - A function component keeps its state when it calls the same hooks, by
    React's rules: their order, what they are assigned to, the initial state
    of `useState`/`useReducer`, and the custom hooks it calls. With other
    hooks, for a class component, or in a file marked `// @refresh reset`,
    it mounts fresh.
  - An edited component's effects run again after their cleanups, and its
    `useMemo` and `useCallback` values are made again, as React's Fast
    Refresh does, so an edit to an effect or a memo shows at once.
  - `memo`, `forwardRef` and `lazy` refresh the component inside them. A
    file that exports anything but components hands the update to the files
    that import it. In mixed mode, such an edit to a React file no longer
    resets the React islands of the native page that imports it: only the
    edited component mounts again (a default export with no name, which
    always mounts fresh, as in React), or none does (a default export a
    higher-order component made keeps its state). A native component whose
    own code reads a value that is not a component from the edited file is
    still built again, and the React islands inside it start again.
  - A render error after an edit shows in Vite's overlay, and the next good
    save recovers. An error boundary that caught an error retries after the
    next save.
  - Native components inside an edited React tree, and React islands in a
    native page, keep their state.
  - In mixed mode, an edit that adds a hook import to a React file, and a
    saved file that does not parse, no longer reload the page; the parse
    error shows in Vite's overlay.
  - Each refresh is an `hmr:update` devtools event of kind `refresh`, which
    `what_events { types: ["hmr"] }` lists as a `fast refresh` line with the
    components that rendered again with their state and those mounted
    fresh.
  - A React tree that an uncaught error emptied outside an edit (a click)
    comes back on the next save of any file, with the state its components
    kept; a first render that threw at the top of a root renders on the
    next save. React unmounts the root and its refresh mounts it fresh.
  - Development only: what-react's production bundle is byte-identical.
    `reactCompat({ refresh: false })` turns it off. Full compat needs
    `@babel/core` (an optional peer dependency); without it the dev server
    warns once and an edit reloads. The transform is what-react's own and
    follows react-refresh/babel's rules.
  - `npm run test:browser:refresh` (Chromium, WebKit, Firefox).
- **what-react server-renders on its own** (`what-react/dom/server`,
  `what-react/dom/static`; REACT-COMPAT.md, "Server rendering").
  `renderToString` and `renderToStaticMarkup`, `renderToReadableStream`
  (a web stream with `allReady`) and `renderToPipeableStream` (`pipe`,
  `abort`), and `prerender`, which waits for every `<Suspense>`. A suspended
  boundary sends its fallback in the shell and swaps its content in as soon
  as it is ready. Bootstrap scripts and modules, `nonce`, the readiness and
  error callbacks, an `AbortSignal` and Node's abort are supported. Vite and
  the manual alias maps resolve `react-dom/server` (and its `.browser`,
  `.node` and `.edge` variants) and `react-dom/static` to them.
  - React 19's resources: `<title>`, `<meta>`, `<link rel="stylesheet"
    precedence>`, `<style precedence>` and async scripts go to the head,
    deduplicated, with image preloads; `preload`, `preinit`, `preconnect`,
    `prefetchDNS`, `preloadModule` and `preinitModule` add a browser hint or
    are collected during a server render.
  - `Profiler` reports real render times through `onRender` (`mount` and
    `update` phases). It installs its timing on its first render, so an app
    without one carries none of it.
  - Hidden `<Activity>` content is left out of the HTML, and shown content
    is marked as React marks it (`<!--&-->…<!--/&-->`), in every server API
    and in mixed islands rendered by what-server; full-compat `hydrateRoot`
    and island hydration build the hidden content in the browser, with no
    mismatch reported. Only the streams and `prerender` write
    `<!DOCTYPE html>` before an `<html>` root; `renderToString` and
    `renderToStaticMarkup` write none, as React's do.
  - A native What component wrapped in `memo()` or `forwardRef()`, at any
    depth, renders as itself on the server and hydrates in place, so
    react-window's `memo(rowComponent)` server-renders its rows, as React
    DOM does.
  - `benchmark/ssr/compat-corpus.mjs` compares the output with React 19.3.1,
    byte for byte for these cases too; the stream's wire format differs
    from React's (nonce-bearing patches).
- **React packages reach native code natively, and native code reaches them**
  (what-react mixed mode; MIXED.md).
  - A component a native file makes with a React package is a React tag:
    `styled.button\`…\``, `styled(Button)\`…\``, `.attrs()`, Emotion's
    `styled('span')({…})`, `motion.create(Box)`, `connect(…)(View)` and a
    member of a React import (`lib.Chart`), also when another file of the app
    makes and exports it.
  - A native component given to a React package as a value inside its tag
    (`components={{ a: Link }}`, `rowComponent={Row}`) renders natively:
    once, keeping its state, with live props. React files get the same for
    native imports. The plugin emits the new `nativeValue()` from
    `what-react/mixed` for it.
  - JSX in the arguments of a React package's function
    (`toast.custom(() => <b />)`) is React elements.
  - Native code that renders a React component object it holds in a binding
    (a `memo()`, `forwardRef()`, `lazy()`, a context or its provider, a class
    marked `isReactComponent`) renders it as an island.
  - A native component inside a React tree takes a prop its React parent
    passes on a later render, in place: no rebuild, and the development
    warning is gone.
  - A React tree native code places takes the namespace of where it mounts,
    so a React component that renders bare `<g>`/`<path>` draws as SVG inside
    another file's `<svg>` or a native component's `<svg>`. MathML likewise.
  - *Migration:* none. The workarounds the release notes gave (passing every
    prop from the first render; `styled` components, row components and toast
    JSX in a React file; the `<svg>` in the same file) still work and are no
    longer needed. The hydration markers for slots changed, so the server and
    the browser come from the same build, as they always do.
- **TypeScript checks a mixed app's React files with React's types, without
  a pragma** (create-what; MIXED.md, "TypeScript"). The mixed TypeScript
  scaffold keeps React TSX in `src/react/`, a referenced project with React's
  `jsxImportSource`, and `npm run typecheck` runs `tsc --build`. The native
  project still reports native JSX type errors (`<input checked="yes" />` is
  TS2322). *Migration:* an existing mixed project can move its React TSX into
  a referenced directory and update its Vite `react` path and typecheck
  script, or keep the single project with per-file pragmas; the dev server
  still names a React TSX file that has neither the pragma nor a nearest
  `tsconfig.json` setting `jsxImportSource: "react"`.
- **JSX a dependency publishes** (what-compiler). The Vite plugin compiles
  the JSX of a package that declares `what-framework` or `what-core` in its
  `dependencies` or `peerDependencies`, in a build and through the dev
  optimizer, linked packages with `resolve.preserveSymlinks: true` included.
  Other dependency JSX stops the build with the new `ERR_DEPENDENCY_JSX`,
  which names the file and the `compileDependencies` option, in place of the
  bundler's parser error. A server build still needs `ssr.noExternal` for a
  package Vite would leave external.
  `packages/compiler/test/dependency-jsx.test.js`.
- **Translate mode: a React app's own components run on the native engine**
  (what-react mixed mode; MIXED.md, "Translate mode").
  `reactCompat({ translate: true })`, or the files to translate as for the
  `react` option, compiles the function components of the app's React files
  as native What components that run once, where they behave as React's
  do; the others stay on what-react, per component, so a file can hold
  both. It is off by default and acts only in mixed mode.
  - State is What's accessor, read where it is used; a value the body
    derives is a memo; destructured props are read live, defaults included;
    early returns and returned conditionals follow their values.
  - `useEffect`, `useLayoutEffect`, `useMemo` and `useCallback` keep React's
    deps (`Object.is`). Handlers, effects and callbacks see the values of the
    render they came from: two `setCount(count + 1)` add one, a timer or a
    continuation after `await` reads the click's value, a cleanup undoes its
    own run.
  - `useRef`, `useReducer`, `useId` and `useContext` are What's; `useContext`
    reads a React context from the nearest React provider and follows it. A
    custom hook of the same file translates with its callers.
  - Host elements keep React's DOM rules: style numbers are pixels, React's
    SVG prop names, `onFocus`/`onBlur` bubble, React 19 ref cleanups, React's
    event methods on events handed on. The props a spread hands a host
    element (`<div {...props} />`, an icon that spreads its props on
    `<svg>`) follow the same rules, on the client, on the server and in
    hydration, and a live prop among them stays live.
  - Translated components work inside React trees and React components
    inside them, in both directions, with state kept, on the server and
    while hydrating. Another file imports a translated component as a
    native one, and translated components compile to what-compiler's
    plain-function call, as native ones do.
  - **The root mounts natively.** In an entry, `createRoot(el).render(<App
    />)` whose `App` translated or is native (also `ReactDOM.createRoot`, a
    root held for that one render, and `<StrictMode>` around the element)
    mounts `App` as native What mounts a component, so an app whose
    components all translate ships no what-react runtime: translated code
    imports `what-react/translated`, which holds only the helpers. A root
    given options, one held and used again, one written inside a function,
    and `hydrateRoot()` stay React's, and a React component in the tree (a
    package's, one kept on what-react, a React context's provider, a
    `lazy()` route) is an island that brings what-react with it.
  - In the dev server, an edit that changes which components of a file
    translate compiles the page's modules again.
  - A component that cannot be shown to behave the same stays React, and a
    development build reports why and where: the new `ERR_NOT_TRANSLATED`,
    on the page and in `what_errors`. A component that what-compiler would
    refuse stays React with what-compiler's code as the reason.
  - Measured: the React-habit suite passes 16 of 16 patterns with every
    component translated (swapping the import passes 3), in Chromium, WebKit
    and Firefox; the unmodified js-framework-benchmark React app scores
    1.47 times vanilla JS in script time (geometric mean, Chromium), beside
    1.49 for native What with a component per row, 1.43 for native What with
    the rows inline, 3.61 on what-react and 5.67 on React 19
    (`benchmark/krausest/RESULTS.md` at fda18f23); with its root mounted
    natively the app is 13,119 B gzip, from 37,001 B when it carried
    what-react's runtime too (native What with a component per row:
    12,564 B; what-react: 21,397 B; React 19: 61,434 B; `node
    build-all.mjs` in `benchmark/krausest`, native-root build from the
    9edf04a5 work). In the paired timing run for 9edf04a5, the native-root
    build took 1.43 times vanilla at p25 and 1.48 times at the median
    (geometric means of script time). At 8245ca6b the integrated package
    matrix passes 41/41 with and without `--translate`.
  - `packages/react-compat/test/translate.test.js`,
    `translate-root.test.js`, `translate-root-build.test.js`.
  - *Migration:* none; translate mode is off by default. With it on, the
    differences from React that remain are listed in MIXED.md ("Translate
    mode"): an edit to a file with translated components reloads the page
    in the dev server (its React components lose Fast Refresh too), a
    custom hook of another file keeps its callers on what-react,
    `useLayoutEffect` runs with the passive effects in written order, an
    effect that lists an object a translated parent writes inline
    (`options={{ size: n }}`) runs when the object's values change rather
    than after each of the parent's renders, and an entry that mounts with
    `hydrateRoot()`, or a tree that holds a React component, carries
    what-react's runtime beside native What's. The native root rewrite
    removes a surrounding `StrictMode`, including its development replay
    checks on React islands under that root. The Vite plugin resolves
    `what-react/translated` for generated code. Rebuild through Vite to
    regenerate the helper imports.
- **Renderers built on `react-reconciler` run on what-react: ink,
  react-three-fiber and @react-pdf/renderer** (REACT-COMPAT.md, "Custom
  renderers").
  - `reactCompat()` aliases `react-reconciler` to the new
    `what-react/reconciler` (and `react-reconciler/constants` to
    `what-react/reconciler/constants`). It takes a host config and returns
    React's reconciler API (`createContainer`, `updateContainer`,
    `updateContainerSync`, `flushSyncWork`, `createPortal` and the rest),
    driven in React 19's mutation mode.
  - A renderer's components are what-react's, with the same hooks, effects,
    context, Suspense (hidden with `hideInstance`), error boundaries, refs
    and transitions as in the page.
  - A package that bundles its own copy of React's reconciler
    (react-three-fiber 9, @react-pdf/renderer) gets what-react's: the plugin
    rewrites the copy in builds and in the dev server's pre-bundles.
  - Context reaches a react-three-fiber `<Canvas>` scene from the page,
    through its-fine, which reads a fiber view of what-react's tree.
  - An app that does not import `react-reconciler` carries none of it.
  - New error codes: `ERR_RECONCILER_CHILD` (a DOM node, a react-dom portal
    or a native What component inside a custom renderer's tree) and
    `ERR_RECONCILER_PERSISTENCE` (persistence mode is not supported).
  - The `use-sync-external-store/with-selector` shim gained a default
    export, which react-three-fiber's store reads.
  - `packages/react-compat/test/reconciler.test.js` and
    `npm run test:reconciler` (each package on React and on what-react, in
    Node and in Chromium, after
    `npm ci --prefix packages/react-compat/test/fixtures/reconciler`).
  - *Migration:* none; nothing breaks.
- **`what-framework-cli`, `what-devtools-mcp` and `what-mcp` have typed
  roots.** A TypeScript import of the package root was a TS7016 under
  `strict`. The CLI's root declares the 12 helpers it exports
  (`packages/cli/src/cli.d.ts`); the two MCP roots are server programs and
  declare no values (`export {}`). `hygiene:types` checks them against
  their runtime exports, read from the source without running it.

### Fixed

- **A route layout stays mounted while the visitor moves between the routes
  that share it** (what-router), with its state, its DOM and what was typed
  into it, as React Router's `<Outlet>` layouts and Next.js layouts do. The
  router built every `layout` of `nestedRoutes(..., { layout })` again on
  each navigation, the router README's own `DashboardLayout` example
  included, and development blamed the router's region or the app's
  `{children}` with `ERR_REBUILT_COMPONENT`. The layout chain is a region of
  its own now, built again only when the chain of layouts changes: a change
  of query string or params (`?tab=2`, `/projects/1` to `/projects/2`) keeps
  the layout too. Its `params` and `query` props are live, so JSX in it that
  reads `params.id` or `query.tab` updates in place, and params or a query
  equal to the ones shown keep their object. A route with no layout, a 404
  and a page its middleware declines render as before, and pages are built
  again for each URL. `packages/router/test/nested-layout-persists.test.js`,
  and the smoke suite's workspace app.
- **A `<Suspense>` or `<ErrorBoundary>` that is a region's whole value leaves
  with it.** A route page whose root is `<Suspense>` over a query or a
  `lazy()` child (or a ternary branch that is one) stayed in the DOM beside
  the next page after a navigation, and so did an `<ErrorBoundary>` showing
  its fallback, with no diagnostic: the region removed only the nodes it had
  recorded, not the children the boundary inserted later.
  `packages/core/test/boundary-in-region.test.js`.
- **A controlled number field keeps what the user typed.** With
  `value={n()}` and `onChange={(e) => setN(Number(e.target.value))}`, typing
  `04` showed `4`; the field now keeps `04` while the state holds the same
  number, as React does. `packages/compiler/test/react-habits.test.js`.
- **`onChange` hears the next edit after a script wrote the field.** A chat
  box that clears its field on Enter (`e.target.value = ''`) while it keeps
  the focus missed onChange when the next keystrokes made the text the field
  held before the clear. The first time onChange hears a text field, What
  wraps the field's `value` setter, as React's value tracker does, so a
  script's write makes it forget what onChange saw; What's own writes keep
  it, and a field that already has its own `value` is left alone.
  `packages/core/test/onchange-script-write.test.js`, and
  `packages/compiler/test/onchange-real-input.test.js` in Chromium and
  WebKit.
- **`h('button', { ...props })` renders `props.children`**, as
  `createElement` does: an element given its children as a prop (a wrapper
  that spreads its props onto an element) rendered empty, on the client and
  the server. Children passed as arguments still win; a component's props are
  unchanged. `packages/core/test/h-children-prop.test.js`.
- **`ERR_EFFECT_DEP_NOT_FUNCTION` and `ERR_EFFECT_DEP_NOT_SIGNAL` are
  reported once per component.** They folded by their message, so the same
  mistake in two components was one diagnostic that named only the component
  reported last. The component is now the report's subject.
  `packages/core/test/dev-warnings.test.js`.
- **`ERR_EFFECT_DEP_NOT_FUNCTION` and `ERR_EFFECT_DEP_NOT_SIGNAL` point at
  the `useEffect` line.** A development build gives `useEffect` its call's
  location, as it gives `useState`'s, so the report and `what_explain`'s
  `loc` name `src/List.jsx:3:3` where they named the JSX that rendered the
  component. Code the compiler did not see is located from the stack,
  project relative, without the dev server's origin or `?t=` stamp. A
  production build is byte-identical.
  `packages/compiler/test/effect-location.test.js`.
- **`FocusTrap` keeps Tab inside the dialog in Safari.** Safari's default
  Tab skips buttons and links, and the trap stepped in only at its first and
  last element, so from the last field focus left the dialog. The trap now
  moves focus itself on every Tab and Shift+Tab, through its own list,
  wrapping. Found by the smoke suite's first WebKit run.
  `packages/core/test/a11y.test.js`.
- **A valueless `aria-*` or `data-*` attribute is `"true"` in client
  templates** (what-compiler), as on the server and in the runtime:
  `<span aria-hidden>` wrote `aria-hidden=""`, which leaves the element
  visible to assistive technology, and hydration rewrote the server's value
  with no report. A client-only app's `dataset.x` is now `'true'` where it
  was `''`. `packages/compiler/test/valueless-enumerated-attr.test.js`.
- **A form post's `_redirect` keeps its `#fragment`**, as
  `response.redirect()` does; the path is checked as before.
  `packages/server/test/csrf-form-actions.test.js`.
- **The `html` tagged template always ends.** It looped forever on a `<`
  that starts no tag (`a < b`), a comment, a stray or mismatched closing
  tag, a void element written without `/>` and `<${Component}>`. It keeps
  JSX's whitespace (`Hello ${name}` rendered `HelloAlice`), reads an
  unquoted attribute value (`class=foo` was a boolean `foo`), keeps a signal
  live inside a quoted attribute, spreads `...${props}`, and closes an
  interpolated component with `</${Component}>` or `<//>`. Interpolated
  values are never parsed as markup. Each shape is checked against the
  `h()` call JSX compiles to, on the server and the client.
  `packages/core/test/html-template.test.js`.
- **A Symbol child renders nothing**, as `null` and booleans do, on the
  server, the client and in hydration, where every path wrote `Symbol(x)`.
  `packages/server/test/odd-children.test.js`.
- **A keyed `.map()` row the compiler cannot follow shows an item replaced
  under its key.** A row whose item the row analysis gives up on (a field
  bound again by a nested function, assigned, incremented or used as a tag,
  a destructuring it cannot read the same way) kept the item it was built
  from after an immutable update; it is now built again for the new item. A
  row that reads only its key is unchanged.
  `packages/compiler/test/row-unsafe-shapes.test.js`.
- **`action(fn, { id })` with no binding is registered** (what-compiler),
  and checked for duplicates, without the "Could not derive a stable server
  action ID" warning that told the developer to pass `{ id }`.
  `packages/compiler/test/server-action-id.test.js`.
- **A page config's template literal reads a CRLF line break as `\n`**, as
  JavaScript does. `packages/compiler/test/file-router-page-config-scanner.test.js`.
- **The forms kit's `Input`, `Textarea`, `Select` and `Checkbox` follow
  their field after render**: `setValue()` and `reset()` changed the form
  state and not the screen. `Checkbox` registers as a checkbox, so a native
  submit sends `on`, and an unregistered one keeps its own `checked`.
  `packages/core/test/form-fields-components.test.js`.
- **DOM helpers.** `cls(['a', 'b'])` is `'a b'` (it was `'0 1'`);
  `style({ '--mainColor': 'red' })` keeps the custom property's name, as the
  style prop does; `useClickOutside({ current: null })` waits for its ref
  instead of throwing on every press; a second `onResize` on an element
  keeps the first callback, and either stop function stops only its own.
  `packages/core/test/helpers-public.test.js`,
  `packages/core/test/scheduler.test.js`.
- **Motion.** `tween(0, 100, { duration: 0 })` ends on its target (it ended
  on `NaN`) and a tween stops with its owner, as a spring does; `useGesture`
  starts each gesture from rest, so a tap after a swipe is a tap, and
  removes its window listeners with its owner.
  `packages/core/test/animation-loops.test.js`.
- **`useSkeleton` shows its latest run**, where a request that settled last
  overwrote newer data, keeps a function the call resolves to as its data,
  and the skeleton components render with no props, as ui.d.ts allows.
  **`useFocus().current()`** is `null` once focus has left for nothing.
  `packages/core/test/skeleton-focus-revalidate.test.js`.
- **`what-framework/testing`'s `expect`**: `toBeInTheDocument` fails for a
  detached tree, `toBeVisible` checks the element's ancestors, and
  `toBeDisabled` passes for a control in a disabled `<fieldset>`.
  `packages/core/test/testing-helpers.test.js`.
- **`boostIslandPriority` raises every waiting instance of an island and
  never lowers one** (what-server): it changed only the first, and its
  default of 100 lowered a `load` island.
  `packages/server/test/island-scheduling.test.js`.
- **`draggable`, `spellcheck` and `contenteditable` write `"true"` and
  `"false"`** on every path (`h()`, compiled JSX, the server).
  `draggable={true}` wrote `draggable=""`, which HTML reads as `auto`, so a
  `<div>` could not be dragged, and `false` removed the attribute, so an
  inherited spellcheck or contenteditable stayed on.
  `packages/server/test/markup-rules-parity.test.js`.
- **`useScheduledEffect(readFn, writeFn)` runs again when a signal `readFn`
  read changes.** `readFn` ran outside tracking, so the effect never ran a
  second time. Any number of changes before the next frame make one read, in
  the frame's read phase, and one write, in its write phase; disposing it,
  or its owner, cancels a frame still to come. It reads in the first frame,
  where it took two, and its type carries `readFn`'s result to `writeFn`.
  `packages/core/test/scheduled-effect.test.js`.
- **A route guard's re-check no longer replaces a navigation the app started
  after it** (what-router). Writing a signal the current route's middleware
  reads and then calling `navigate()` in the same tick (reset a wizard's
  draft, then go to the project it created; sign out, then go to sign-in)
  ended on the guard's redirect. The page being left keeps its verdict while
  a navigation to another page is in flight: a navigation that is cancelled,
  or that its destination's guard sends back, still gets the redirect, and
  a guard that re-runs with no navigation in flight redirects at once.
  `packages/router/test/guard-recheck-supersedes-navigate.test.js`.
- **`no-uncalled-signals` and `signal-call-in-jsx` leave React state alone**
  (eslint-plugin-what): `const [open] = useState(false)` imported from
  `'react'`, Preact or what-react holds a value, and the rules went by the
  hook's name. Each now reports only a name a What hook or signal declaration
  made. `packages/eslint-plugin/test/accessor-as-data.test.js`,
  `packages/eslint-plugin/test/flat-config.test.js`.
- **`what_lint` answers `{ error, hint }` when the project's ESLint config
  fails to load** (a config that throws, or names a plugin that is not
  installed), where it answered the bare error text.
  `packages/devtools-mcp/test/tools-agent.test.js`.
- **Examples and sites.** sites/showcase boots (its `serve.js` resolves the
  framework's imports through the packages' `exports` and `imports` maps,
  where `#env` failed to resolve) and reads its state the What way, where
  its clock threw on each tick; what-starter's
  empty state branches where it renders; react-compat's filter buttons and
  benchmark cards have keys; the playground's Effects example stops its
  interval in the effect's cleanup.
- **Docs.** what-server's ISR wiring example no longer passes `render` to
  `createRequestHandler`, which made `mode: 'server'` routes wait for the
  whole page (first chunk 1,204 ms where it is 26 ms, on a page with a
  1,200 ms query). A store's field read in compiled JSX
  (`{todos.remaining}`) updates wherever the store is made ("A field or a
  method call on what a hook returned updates where JSX shows it", under
  Breaking: compiler); the function form also updates, and is what `h()`
  needs (API.md, GOTCHAS.md).
- **Capture-phase handlers in compiled JSX fire.** `onClickCapture`,
  `onKeyDownCapture` and the rest listen for their event in the capture
  phase, with modifiers too (`onClickCapture__once`), as `h()` and spreads
  already did; the compiler lowered them to a listener for an event named
  `clickcapture`, which never fires. `onGotPointerCapture` and
  `onLostPointerCapture` are events of their own, in compiled JSX and in
  `h()` (which heard `gotpointer`). `packages/compiler/test/capture-events.test.js`.
- **`onDoubleClick` fires.** React's name for the DOM's `dblclick` listened
  for an event named `doubleclick`, which no browser sends, in compiled JSX
  (`onDoubleClickCapture` too), in `h()` props and through a spread, with no
  warning; only `onDblClick` worked. Both names are the same event now.
  `packages/compiler/test/double-click.test.js`.
- **The Vite plugin's default `exclude` is a `node_modules` directory**
  (`/\/node_modules\//`), not a path that holds the word: an app's own
  `my_node_modules_backup/Card.jsx` was skipped, and its build failed with the
  bundler's "Unexpected JSX expression".
- **what-react: island hydration, as a verification in real browsers found
  it.** Each item has a test that fails at 90c91c40, with React 19.3.1's
  result beside it.
  - An entry that defines its page and calls `hydrate()` at its top level, in
    the same module, now hydrates its islands by adopting the server's HTML.
    The plugin's install was a call it added at the end of the module, which
    ran after that `hydrate()`: the island was replaced, and a focused input
    the user had typed in lost its node, its text and its focus (React keeps
    all three). The plugin adds `import 'what-react/hydrate-islands'` instead,
    which runs before the module's code, in development, in a build and in
    the client build of a server-rendered app
    (`test/island-install.test.js`, production builds; the matrix's server
    mode checks the shape against React).
  - A `<Suspense>` whose content suspends while it hydrates is not live until
    it hydrates, as React's is not: the claim had already attached the
    handlers of the elements before the one that suspended (a click counted)
    and the putting back of a controlled field (what the user typed was
    replaced).
  - A `<template>` hydrates with its children as its own and an empty
    content fragment, as a client render makes it; the server's content
    stayed beside them, still showing the server's values.
  - Elements inside `<math>` are MathML elements, in a client render and
    where hydration renders part of an island again; they were made in the
    HTML namespace. Mounting, patching and claiming carry the namespace (HTML,
    SVG or MathML), not an SVG flag.
  - The matrix: the typing probe compares the field with what it held right
    after typing (react-markdown's editor puts the caret inside the text, and
    real React puts the controlled value back there), and each run builds in
    a folder of its own, so a run no longer deletes another's builds.
  The rest of what the verification listed is as React at 90c91c40 already:
  raw HTML the HTML parser repaired (`<p>` holding a `<div>`) shows, `useId`
  keeps the server's ids across a Suspense retry, a `<noscript>` runs no
  effects, and a mismatch is reported per element.

- **what-react: one React island that throws while it hydrates no longer
  takes the page down.** Before, `hydrate()` threw, every island's server
  HTML was removed and the native page stopped updating. Now what that
  island's render did is dropped (no ref or effect of it runs), it renders
  again in the browser, as React renders a root again, and if that throws
  too it is left empty, as React unmounts the root; the error is logged and
  handed to `onHydrationError` (kind `error`). The other islands and the
  native page hydrate.
- **what-react: children that differ from the server's in structure are
  rendered again, not mended by position.** A node the client does not
  render, one it renders that the server did not, or another tag made the
  claim skip or replace one node, so text typed into one list item could end
  up in another's field. The element's children are now rendered again by
  the client (React renders the nearest `<Suspense>` again); texts and
  attributes that differ are still mended in place. Mismatch reports are one
  per element and kind (before: one per region), and those of a region that
  is rendered again are dropped.
- **what-react: `useId` keeps the server's ids around `<Suspense>`.** A
  boundary whose content the server gave up on, or that suspends while it
  hydrates and hydrates later, shifted the ids after it (and its own), with
  a spurious attribute mismatch. A `<Suspense>` now takes one id and numbers
  its content behind it, on both sides; a portal's and a `<noscript>`'s
  content are numbered apart.
- **what-react: a form whose `action` is a function, submitted before its
  island hydrates, no longer navigates with its fields in the URL.** The
  server writes React's guard (`action="javascript:throw …"`) and a small
  capture script; once the island hydrates the action runs with what was
  submitted, as React 19 replays it into `useActionState`. what-server lets
  that one guard URL through its URL check.
- **what-react: attributes on the server and at hydration.** An attribute
  only the server wrote (an extension's `data-gramm`, a password manager's
  `autocomplete`) is kept and reported instead of removed. `draggable`,
  `spellCheck` and `contentEditable` set to `false` are written as `"false"`
  on the server (before: nothing, so an `<img draggable={false}>` stayed
  draggable after hydration). The server follows react-dom 19.3's rules
  where the browser sees them: an object, an array or `false` on a custom
  element writes nothing (before: `[object Object]`), a boolean on an
  attribute that is not a boolean one writes nothing, `selected` only on an
  `<option>`, `xlink:href` and `xml:lang` for `xlinkHref` and `xmlLang`,
  React's unitless CSS properties (`strokeWidth`, `aspectRatio`, `scale`,
  `columns`) and trimmed values.
- **what-react: hydration and server render, smaller items.** Nothing inside
  a `<noscript>` renders in the browser or runs an effect (hydrating or
  mounting); a differing `dangerouslySetInnerHTML` is reported in
  development; a controlled `<textarea>` shows its value after hydration;
  `useSyncExternalStore` without `getServerSnapshot` throws React's error on
  the server (the island renders in the browser), and while an island
  hydrates everything it renders, a portal's content included, reads the
  server snapshot; full-compat `hydrateRoot` honours `identifierPrefix` and
  `onRecoverableError`.
- **what-react: refs attach in the layout phase, beside their components'
  layout effects, children first,** on mount, on update (a ref that
  changed) and while an island hydrates, as React 18 and 19 order them
  (before: every ref of a commit, then every layout effect).
- **what-react: an Ant Design island renders in a dev-server render.** Its
  `@ant-design/cssinjs` imports `@emotion/hash` 0.8, whose CommonJS main
  Node loads with the whole exports object as the default
  (`(0 , __vite_ssr_import_0__.default) is not a function`): the plugin now
  bundles such a dependency of a React package in the dev server too, as a
  production build does.
- **what-react: a client build no longer carries the island server
  renderer.** The plugin leaves `server.js` out of a client production
  build; a client-only mixed app is 1.5 KB gzip smaller.

- **what-react: a class marked `isReactComponent` without extending
  `Component` renders in production.** It rendered nothing (`Class
  constructor … cannot be invoked without 'new'`): the class wrapper came
  with `Component`'s definition, which the bundler drops when nothing
  references `Component`. `Component` still installs it, so an app without
  classes carries none of it; `what-react/class` installs it on its own, and
  `reactCompat()` imports it into any module whose code has the name
  `isReactComponent` in it (`node_modules` included, the framework's own
  files excepted; the name in a string or a comment counts too, which costs
  only the class code). A build without the plugin that reaches such a class throws
  `ERR_CLASS_COMPONENT_NOT_INSTALLED` instead of rendering nothing. Tested in
  esbuild and Vite production builds (`packages/react-compat/test/bundle.test.js`).
- **what-react: a keyed list of React elements placed by native What code
  keeps its rows, and commits as React does.** A row was built again when an
  item was inserted ahead of it, losing its node, its React state, the text
  typed in it and the focus. In every build, whether its native code makes
  vnodes or not, what-core's regions hand what-react each value that holds a
  React element (what-core's `_installVNodeRuntime` and
  `_installForeignRows`, exported from `what-core/render`; a native-only app
  carries none of it), and a hole whose value holds React
  elements becomes a React container that what-react's reconciler renders,
  as a component renders what it returns. A row is kept by its key within
  its own array and its type, as React keeps it. Two arrays of one hole
  never take each other's rows, a key that moves to another array mounts
  again, and a top-level unkeyed fragment stands for its children
  (`[<Row key="a" />]` and `<><Row key="a" /></>` keep one row). Each run of
  the hole is one commit in React's order: a leaving row's ref and layout
  cleanups run while its nodes are still in the page, then nodes are
  placed, then a new row's ref, layout effect and `autoFocus` run on nodes
  in the page (before, its ref saw `isConnected` false and `autoFocus`
  focused nothing), and passive effects run on the microtask after it.
  Rows inside an `<svg>` are SVG. A controlled native `<select>` follows
  options placed as keyed React elements. An error boundary's or Suspense's
  fallback is in the page when `flushSync()` returns. An error no boundary
  catches unmounts the hole's rows and is reported, as React unmounts a
  root. A moved row that had the focus gets it back unless something else
  took it (MIXED.md, Limits;
  `packages/react-compat/test/native-keyed-list.test.js`,
  `native-keyed-scenes.test.js`, `native-keyed-commit.test.js`).
- **what-react: every root removes what leaves as React does.** A commit's
  removals (cleanups, ref detaches, nodes taken out of the page) run once
  its whole render is done, a list's leavers first, and before any ref that
  stays is detached or any layout effect runs, so a class's
  `getSnapshotBeforeUpdate` still sees the rows being removed. A list whose
  render throws or suspends after it began (a `memo` comparison that
  throws) unmounts what it showed with those removals: every ref, layout
  and passive cleanup runs once, and the rows the failed render built are
  never set up. A cleanup that a ref or an effect returns after its own
  callback unmounted the root runs at once (it was lost, and its listener
  kept firing), `root.unmount()` from a ref of the first render releases
  everything the root mounted, and a callback ref that a render from inside
  a commit changes and changes back attaches once. A keyed move gives the
  focus back, with its selection, to the field that had it, before layout
  effects, as React does: React Hook Form's `useFieldArray().swap()` keeps
  the edited field focused (it lost the focus). MIXED.md, Limits, lists
  what still differs (`packages/react-compat/test/commit-order.test.js`).
- **what-react: a `createRoot()` handle owns one root for its whole life.**
  `render()` and `unmount()` are scheduled as React's `updateContainer`
  schedules them, whether or not the root has mounted: at once when nothing
  is committing, otherwise once the running commit and its passive effects
  are done, with the calls made meanwhile merged into the last one. A
  layout effect that re-renders its root during the first commit no longer
  mounts a second tree that `unmount()` could not release (its cleanups
  never ran and its listeners kept firing). An `unmount()` cancels a render
  still waiting, so nothing that render would set up runs. A second
  `unmount()` on a handle does nothing, and an unmount removes only that
  root's nodes: an old handle's cleanup no longer empties a new root mounted
  in the same container. The first render into another root from inside an
  effect waits for the commit, as React's does. A controlled `value` the
  browser refuses (a non-empty value on a `type="file"` input) reaches the
  nearest error boundary instead of being logged, and a custom element's
  `connectedCallback` reads its sibling fields' new values
  (`packages/react-compat/test/root-lifecycle.test.js`,
  `commit-order.test.js`).
- **Spreads on one element resolve as React's props do.** Across any number
  of spreads and attributes each name has one writer, the last in source
  order, and it stays live:
  `<button {...rest} {...{ title: 'last', onClick: b }} />` shows `last` and
  fires only `b`, where 0.14 wrote each spread's keys in turn and both
  handlers fired. Names compare as React spells them:
  an event name in any case (`onClick`, `onclick`), `class` and
  `className`, `for` and `htmlFor`, `innerHTML` and
  `dangerouslySetInnerHTML`, `xlinkHref` and `xlink:href`, and `xmlLang`
  and `xml:lang` are one name each, an HTML attribute is one name in any
  case, and on SVG any other name keeps its case (`viewBox` and `viewbox`
  are two attributes). A spread whose object can come out different
  (`{...attrs()}`, `{...props.attrs}`, a keyed row's item, a literal that
  reads state, a call whose function or arguments read state such as
  `{...pick(props.kind)}`) is read again when it changes: a changed name is
  written, a new one added and one that went away removed, so an attribute
  written before the spread comes back
  (`<div title="fallback" {...attrs()} />` shows `fallback` once `attrs()`
  drops `title`), and dropping `dangerouslySetInnerHTML` clears the markup. A call with constant
  arguments (`{...register('title')}`) is read once, as before. Only a name
  whose writer or value changed is written again, and a getter is read once
  each time the spread runs. `value` and `checked` from such a spread are
  controlled as `value={v()}` is, a ref in it is released when its writer
  changes or the element goes, and on SVG `xlinkHref` and `xmlLang` are
  written in the XLink and XML namespaces
  (`packages/core/test/forwarded-props-react-habits.test.js`,
  `spread-svg-case-and-retype.test.js`).
- **An input whose `type`, or a `<select>` whose `multiple`, changes keeps
  its bound value**, however it changes (`type={t()}`, `multiple={m()}`, or
  through a spread): an input switched from `date` to `text` shows its value
  again, a controlled `0` survives `date` to `number`, and a select toggled
  between single and multiple keeps every option it had selected. Before,
  the browser's clean-up of the old kind emptied the field, or left the
  select one option, and the value was not written again. `TYPE` in capitals
  counts on HTML elements, and the held value is never written into a file
  field. Elements made with `h()` do not do this yet
  (`packages/compiler/test/field-kind-attributes.test.js`).
- **`useQuery`'s `queryFn` gets the reader's own key** (`['q', 'alpha']`),
  as in TanStack Query, not the spelling that created the cache entry they
  share (`'q:alpha'`), and a reactive key that changes only its spelling
  hands over the new one. `useSWR`, `query()`, `useInfiniteQuery` and
  `prefetchQuery` hand their fetchers the key the same way, and `onSuccess`
  and `onError` receive it. A fetch the cache starts itself (an
  invalidation) fetches as the active reader that attached last, with its
  fetcher, key and callbacks, as TanStack Query uses its last observer's
  options (it used the first reader); `prefetchQuery` fetches with its own
  fetcher and key even while readers are attached (it used a reader's), or
  joins a fetch already in flight, and runs to completion when the last
  reader unmounts (it was aborted and resolved `undefined`). An invalidation
  issued before a reader's key change has flushed goes to the readers whose
  current key still names the entry. Found dogfooding Vura.
- **A tag held in a binding is created in the namespace it stands in.**
  `as="circle"` in an `<svg>` and `as="mi"` were created as unknown HTML
  elements and did not draw: a name only SVG or MathML has is created in that
  namespace, and one SVG shares with HTML (`a`, `title`) in the namespace of
  the place its component is called in (`_$inNs`). The vnode renderer uses
  the same table of SVG names, which also has `desc`, `switch`, `view` and
  every filter primitive.
- **A tag held in a binding hydrates in place.** It was built on the client
  with a `not-hydratable` mismatch report; it claims the server's element as
  compiled `<a {...props}>` does, and the server renders its children.
- **Two copies of what-core:** `<option>`s one copy renders into the other
  copy's controlled `<select>` are selected as its value says (the select
  stayed on its first option), and an `h()` component of one copy renders in
  a copy that has no vnode renderer (it threw `ERR_NO_VNODE_RENDERER` in
  development and showed `[object Object]` in production): the select and
  the vnode carry the code that handles them.
- **An `<ErrorBoundary>` whose `fallback` is a class component** renders it
  with `{ error, reset }`; it called the class as a function and threw.

- **A tag held in a binding renders the element it names**, as in React:
  `const Tag = props.as || 'div'; <Tag {...rest}>…</Tag>` rendered nothing in
  production and threw `… is not a function`. A tag in a constant
  (`const Tag = 'select'`) compiles to the element itself on both targets;
  any other is rendered as its element at run time, its props spread on it
  (a field's `value` and `checked` bound as compiled JSX binds them, a
  `<select>`'s with the select code), in HTML.
- **`memo()` of a class component** runs it through the class component
  bridge; it threw `Class constructor … cannot be invoked without 'new'`.
- **The forms kit's `register()` on a `<select multiple>`** holds the array
  of the options picked: picking with the keyboard left the form's value as
  it was (a listbox fires only `change` for a key typed), and a pick a script
  dispatched `input` for stored one option's value as a string. The text and
  select registration now also returns `onchange`, taken only when it brings
  a value the form does not hold, and `<Input>`, `<Textarea>` and `<Select>`
  merge it with the caller's own `onChange` instead of replacing it.
- **Development locations name the line you wrote.** Vite reprints a
  .jsx/.tsx file with esbuild (oxc on Vite 8) before what-compiler's plugin
  runs, so every `file:line:col` in a diagnostic and in the devtools could
  point a line or more away (a leading comment was enough). The plugin maps
  each one back through the combined source map, and what-react's mixed JSX
  keeps every statement on its source line.
- **`<Show>` and `<Match>` take any value as `when`** in their types
  (`when={user()}`), as they do at run time.
- **`what/no-signal-write-in-render` checks render code in JSX:** a write in
  a JSX function child (`{() => { tab(0); ... }}`) or in a host element's
  non-event attribute function runs whenever the region does. **`what/prefer-
  computed` warns in every preset**: an effect that only writes one signal is
  a `computed()`.

- **`what/no-moved-imports` covers dynamic imports.** `const { useQuery } =
  await import('what-framework')`, `(await import(...)).name` and
  `import(...).then(({ name }) => ...)` are reported, and rewritten when every
  name they read moved to one subpath.
- **`lazy()` infers the props of the component its loader resolves to**,
  through `import('./Chart').then((m) => ({ default: m.Chart }))` as well.
- **what-router skips a scroll that would not move the page**, so a test DOM
  (jsdom) no longer logs "Not implemented: window.scrollTo" on navigation.
- **what-react writes `tabIndex` on SVG elements as `tabindex`**, the attribute
  that makes them focusable (recharts' chart surface).
- **what-react: four defects an independent verification found**
  (2026-11-24, the same apps on real React 19.3.1). A lone keyed child
  mounts again when its key changes: `return <Form key={user} />`, as a
  component's whole output or a Fragment's only child, kept the old `Form`
  with its state (a Recharts bar chart mounted 864 of its 2,068 elements).
  An event forces no layout: the synthetic event read `offsetX`, `offsetY`,
  `layerX` and `layerY` from every native event (300 clicks, 300 forced
  layouts; React 3), and now reads them when a handler asks; a copy of the
  event leaves the four out, as React's event has none. The update-loop
  guard never leaves the screen behind the state: it counted renders per
  component against the clock (250 in 200 ms) and skipped the rest, so 1,000
  clicks in separate tasks showed 249. A loop inside one flush now ends
  after 100 cycles by refusing the looping component's further updates until
  the event loop has turned (the state stays what the screen shows); a chain
  of updates through promises waits for the event loop after 1,000 flushes
  and goes on, losing none; updates made in separate tasks are never counted.
  react-virtuoso stopping short of the last row under heavy load also
  happens on real React (2 of 30 runs under a 10x CPU throttle, the same row
  and scroll position as on what-react); it stops when the library's 150 ms
  retry timer after a scroll is made longer. (`REACT-COMPAT.md`, known
  limitations, has the guard's rules.)
- **what-react matches React in the places a second review found it did
  not** (the same components run on real React 19.3 and 18.3;
  `REACT-COMPAT.md`, "What the second review found"). State updates are
  queued and applied by the render, so a reducer or an updater that throws
  reaches the error boundary. A controlled field is put back when its event's
  dispatch ends, a `<select multiple>` follows its array value, a refused
  click in a radio group leaves the group as its props say, and a field that
  stops being controlled keeps what it shows. An uncontrolled `<select>`
  starts on its first option or its `defaultValue` (it showed its last
  option). `onChange` fires only when the value changed, and on a form above
  a text field per keystroke. A commit runs every cleanup of a phase before
  its effects, insertion effects before refs and layout effects, and an
  unmount cleans up parents first with refs still set. Host elements keep
  `className` and `htmlFor` in their props (a Radix `Slot` lost the child's
  classes). `defaultProps` of function components apply (Radix Dialog did
  not lock the page's scroll). `Children.toArray` and `map` give React's
  keys. `Fragment`, `Context.Provider`, `Context.Consumer` and `forwardRef`
  have the shapes `react-is` 18 checks. Each React event type gets its own
  synthetic event, with `currentTarget` null outside a handler. A form
  action runs when `onSubmit` only stops propagation. `componentDidCatch`
  gets a component stack, `useDeferredValue` its initial value,
  `getSnapshotBeforeUpdate` runs after `render()`, and an effect whose deps
  changed in a render that suspended runs when the component is back. In
  mixed mode a hook called on a namespace import (`rhf.useForm()`) makes its
  file a React file, and a native component is handed several React children
  as an array it can count and index.
- **what-react: a keyed child is no longer handed the state of a nested
  list's child** whose place reads like its key: after
  `[[<Row />], <Row key="0:0" />]` became `[<Row key="0:0" />, <b key="tail" />]`,
  the keyed row kept the nested row's state and its own instance was dropped,
  silently (a regression of the reconciler rewrite; React 19.3.1 keeps the
  keyed row). A randomised differential run against React (30,015 states)
  found 19 DOM or identity differences before and none after.
- **what-react: `flushSync()` inside a render, a commit or an effect renders
  with the flush already under way**, as React defers it, instead of starting
  a flush of its own: a layout effect that called it to set state each time
  ended in "Maximum call stack size exceeded" at about 1,193 levels, past the
  update-loop guard; it now stops at the guard. From an event handler it
  still renders before it returns.
- **what-react: an empty string child renders no node**, as in React (it was
  an empty text node among its siblings).
- **what-react matches React in the five places a third review found it did
  not** (real React 19.3 against the rewritten reconciler; `REACT-COMPAT.md`,
  "What the third review found"). An element that goes from text to
  `dangerouslySetInnerHTML` shows the HTML (it was empty for one commit), and
  HTML is written only when its string changed (it replaced its nodes on
  every render). `null`, `false`, `undefined` and a portal leave no comment
  in the document, nor a text that became empty an empty text node, except at
  the top of a React island, where one comment keeps the island's place
  (code that walks `childNodes`, such as an editor's node views, saw them;
  three stood inside a TipTap editor's DOM). What a component with no node in
  the document renders next goes before the first node of what follows it,
  as React places it (it went to the end of its parent when a library had
  removed its comment), and a row inserted before a row a library moved
  elsewhere goes before the next row still in the list. A `<textarea>`'s
  children are its initial value only; later children no longer overwrite
  what the user typed. A component that sets its state every time it
  renders throws React's "Too many re-renders" to its error boundary instead
  of committing a partial state. *Behaviour change:* a component that
  renders nothing has no `<!--w:h-->` comment, and a portal no
  `<!--w:portal-->`, outside an island's top. In a production build the
  `ERR_HOOK_OUTSIDE_RENDER` error and the update-loop guard's two messages
  keep only their first sentence (development shows the explanation), which
  with an SVG attribute map built from its names keeps the `react-counter`
  bundle at 22,170 B gzip (22,251 before). The package matrix gains a TipTap
  fixture (typing, bold, undo and redo, React node views inside ProseMirror's
  DOM).
- **what-react works in `vite`, in a production server build and in a
  dev-server render of an installed app**, where the package matrix (production
  client builds from the workspace) could not see it fail. `vite dev` failed
  for React libraries with a CommonJS-only dependency (react-router, antd,
  react-markdown: `does not provide an export named ...`), because a list of
  library names kept them out of pre-bundling; the scaffolded React template
  broke as soon as react-router was added. A server render of an app installed
  from npm rendered every React island empty, with no warning in production:
  the bundle inlined what-react through the `react` alias and also imported
  `what-react/mixed` from node_modules, two runtimes that never saw each
  other's components. `reactCompat()` now aliases `react` to the package
  `what-react` (deduped to the app's root), keeps only what it replaces out of
  pre-bundling (no list of libraries), always bundles what-react into a server
  render, bundles CommonJS-only React packages and what React packages depend
  on into a production server build, converts a CommonJS file that a bundled
  package imports by path (`@mui/material` and react-transition-group) for a
  dev-server render, and refuses a server build that would hold two copies. A
  server render says when it leaves an island to the browser, in production
  too, and fails when a hook finds no component rendering. Also fixed: on Vite
  6 and earlier what-compiler processed React files as its own (esbuild
  dropped the comment that marks them), and on a hydrated page a native
  conditional between two React islands (`{open() ? <X /> : <Menu />}`) kept
  the first one on screen. The matrix now runs three ways, each a CI job:
  a production client build, Vite's dev server, and a production server build
  that the browser hydrates (`--serve=build|dev|ssr`), from a committed
  lockfile. The React scaffold installs `@types/react` and keeps its React
  files in a TypeScript project of their own (Added, "TypeScript checks a
  mixed app's React files"; MIXED.md, "TypeScript").
- **what-react follows React where popular packages depend on it** (found by
  the package matrix; `REACT-COMPAT.md` lists each cause). Children are
  matched by key or by index inside their own list, so an input no longer
  remounts when a keyed sibling leaves. A kept node is no longer re-inserted
  among nodes its list does not own (two portals in `<body>` blurred each
  other's focused field). Passive effects run before the next render, and a
  descendant's effects before its ancestor's. An event inside a portal reaches
  the portal's React parents. Handlers get a synthetic event object. A prop
  that is `undefined` is left out instead of written as `''` (`maxLength`
  became 0). `aria-*={false}` is written. `autoFocus` focuses. A controlled
  field goes back to its prop when the handler refuses an edit. Class
  components get context in the constructor, `shouldComponentUpdate` and
  `PureComponent`, a ref to the instance, and `this.state` that changes at the
  render. Content that suspends after it was shown keeps its state. An error
  in an effect reaches the error boundary. A portal into a library's own
  document (react-aria-components) works. `<motion.div>` and
  `<table.FlexRender>` compile in mixed mode.
  *Changed for code that relied on the old behaviour:* `Children.count()`
  counts empty children and `Children.toArray()` keys its result, as React's
  do; `unstable_batchedUpdates()` and `startTransition()` no longer render
  before they return (`flushSync()` does); `componentDidMount` runs in the
  commit, not after it.

- **A `<Head>` title, meta or link whose hole reads a value goes to the head
  on the server.** `<title>{name()}</title>` or `content={'about ' + name()}`
  stayed in the body; the server now evaluates the hole once and moves the tag.

- **Request isolation (security).** Loaders and actions run in their request's
  server context, so `prefetchQuery` and the query cache never serve one
  user's data to another, including on a server with a DOM global and no
  AsyncLocalStorage. Outside any render the server cache is never shared. On
  the server, route state (`route.url`, `route.query`, `useParams()`,
  `useSearch()`, `useRoute()`) is the request's own, also for ISR-cached
  pages. Process-wide registries are shared by every tier of the packages one
  process loads, so `node --conditions=production` no longer splits
  what-server's action registry (actions answered 404) or what-router's
  matcher. Each process-wide key names a protocol version
  (`Symbol.for('what.actions.v1')`, …), so a copy of another protocol keeps
  its own. Work that a second copy of what-core bundled into a library creates
  during a server render is released with the render, from its first
  operation. An async value such a copy makes during a server render throws
  `ERR_FOREIGN_ENGINE_IN_SSR`: bundle one copy of what-framework. One realm
  serves one app's actions: two apps in one process that register the same
  action id share it, and development reports `ERR_DUPLICATE_ACTION_ID`.
- **Redirects and URLs (security).** `_redirect` and `response.redirect()`
  refuse dot-segment targets such as `/.//evil`, and what-isr's path predicate
  matches what-server's. SVG `values`, `to`, `from` and `by` with
  `javascript:` are refused on every path. The Origin-only CSRF path compares
  the full origin, and the Node adapter sees TLS as https.
- **Request targets (security).** A target that is not a path (`GET //`, `*`,
  absolute or authority form) gets a 400 or goes to `next()` in `what dev`,
  `what preview`, the create-what full-stack server and its Vite middleware,
  and what-server's Node adapter and middlewares, so one request cannot end
  the process. The Host header must be a host (a DNS name, IPv4 address or
  bracketed IPv6 literal, with an optional port): anything else, including a
  path, a query, a backslash or userinfo, gets 400 from `toNodeListener`,
  `whatMiddleware`, `nodeActionMiddleware` and the Vura handler, with nothing
  logged. The path What routes on comes from the request target only.
  `what dev` and `what preview` answer 500 to a request that throws, and a
  module name such as `/@what/__proto__` no longer reaches what an object
  inherits, so no single request ends them. `nodeActionMiddleware` never
  rejects. The router's and the cache's URL parsing never throws on a
  request's path. HTTP/2 requests render and route like HTTP/1: pseudo-headers
  are skipped, and a validated `:authority` is the host when Host is absent.
  An HTTP/2 request whose Host and `:authority` differ gets 400.
  `ERR_REDIRECT_CYCLE` reports route patterns (`/verify/:token`), never the
  visitor's paths, query or fragment. `what dev`'s HMR socket accepts only
  loopback, `--host` and `allowedHosts` origins, not any IP address. Every
  entry point answers a body over `bodyLimit` by one rule, an HTML page for a
  browser's form post and JSON for an action call, and
  `nodeActionMiddleware`'s 413 now reaches the client instead of a reset
  connection.
- **Form data (security).** No-JS and enhanced form fields such as
  `constructor` and `__proto__` arrive as own fields. ISR loader `query`
  objects are null-prototype. A malformed cookie no longer fails every page. A
  cached ISR render sees exactly what its key is made of: the key holds the
  request's origin (scheme and host) as well as its path, so two hosts keep
  two entries and a Host one sender chose never reaches another host's
  visitors; a repeated cookie name counts once, with its first value. A stored
  ISR render sees the URL and params of its key: a trailing slash is dropped,
  and HEAD renders as GET. A posted `_state` is read as plain values: no
  member named `toString` or `valueOf` survives. ISR stores and serves only
  GET and HEAD renders: a POST to a cached route renders `private, no-store`
  and is never stored. A request for an origin outside `origins` is answered
  `private, no-store`. Behind a TLS proxy, the request URL, the CSRF check and
  the ISR origin all take the scheme from `X-Forwarded-Proto`.
- **Keyed hydration.** A server row is adopted only as its own key's row;
  rows in another order are moved and the rest rebuilt, with a report, so
  what was typed into a row stays with its key. A differing text takes exactly
  its share of the server's merged text.
- **Hydration.** Arrays, fragments and providers before a boundary adopt
  cleanly. Interaction islands hydrate on keyboard focus, and the click that
  hydrates one reaches its handler. `<Show>`, `<For>`, `<Switch>` and
  `<Match>` take no owner-path step, so mixed compiled and runtime JSX keeps
  its keys. A compiled `<Portal>`'s children and an island's slot hydrate
  where they render. Event handlers belong to their owner. A late streamed
  boundary's mismatch reaches `onHydrationError`, and a mismatch is reported
  once per region. Stale server attributes are removed from claimed elements.
  A custom element's own property is written on hydration even when the
  server's attribute matches. Hydration keeps what the user typed, checked or
  selected before it ran, controlled or not, on every path, and dispatches no
  event for it, as released React does, so a value the browser restored on
  Back is not taken for an edit. A field counts as edited only when the
  browser's own reset would change it (a range's midpoint, a color's default
  and a disabled first option group are untouched). Handlers see the edits
  made after hydration; a file chosen before it stays in the form and submits.
  On the client a `<noscript>`'s content is neither rendered nor hydrated.
  `onMount` and `useEffect` after hydration see the user's edits, so a
  dependent field can be updated from them there. A form field named after a
  form member (`reset`, `elements`, …) no longer breaks hydration or submit.
  Hydrating a controlled select is linear in its options again, an untouched
  field is not copied to decide whether it was edited, and the copies run no
  element constructors and load no images. A compiled component hydrates its
  children in place however it reads `children` (destructured, renamed, with a
  literal default or a rest element, or as `props.children`) and wherever it
  places them. A compiled array that mixes text, a reactive value, a list or a
  conditional with elements adopts in document order
  (`<Button>Save <Icon /></Button>`). `<Form>`, `<Link>`, `<NavLink>`,
  `<Outlet>`, `<Head>`, the form kit's `<Select>` and the a11y components take
  compiled children unbuilt, so they hydrate in place. A streamed `<Suspense>`
  with a `lazy()` child hydrates whatever the order of its content, its code
  and `hydrate()`. Hydration no longer copies a form-associated custom element
  that reports `type === 'radio'`.
- **Async values.** `settled()` waits for the reveal's effects and for
  streams, and never spins on a synchronous refetch. `refresh()` settles when
  the function answers at once or throws. Transitions that reach one binding
  commit together, and an urgent write no longer releases a held region. A
  second optimistic overlay shows while another action holds the view.
  `createResource().mutate()` during a transition aborts the request. A
  transition awaited inside an action no longer deadlocks.
  `ERR_PENDING_READ_UNTRACKED` is no longer reported for a `pending()` read in
  a binding during server rendering.
- **Retention.** Unmounted components, abandoned promises, held effects,
  dropped query flights, unmounted `useActionState` dispatches, rejected form
  actions, superseded navigations and `<Suspense>` boundaries unmounted while
  waiting retain nothing.
- **Forms.** A control named `reset` or `elements` no longer breaks a reset,
  and a reset that throws becomes the form's `form:error`. A multiple
  `<select>` keeps its array value through a reset. Getter-only properties
  such as an input's `form` and `list` are set as attributes, so
  `h('input', { form })` no longer throws. Value and checked bindings no
  longer rewrite the value they last wrote, so a refetch keeps what the user
  typed. `useFormStatus().data()` is the latest submission still pending. A
  value released to `null` or `undefined` makes the field uncontrolled, so a
  form reset restores its default, in `h()` and compiled output. A field's
  value, checkedness and selection are written as its state, and its defaults
  as its markup, on every path (h(), compiled, spread, hydration, and every
  server renderer), as React 19 does. A server-rendered field shows its value,
  or its default when the value is nullish, in its one content attribute, and
  a `<textarea>` carries it as its text. A multiple `<select>` given one value
  marks only the first option with that value. Option values are matched after
  HTML whitespace stripping, so a leading no-break space counts. A checkbox
  the user clicked still follows its signal. A value released to `null` keeps
  the field's default, and a select whose value starts `null` keeps its
  options' defaults. Unselecting every option of a single select leaves none
  selected. A radio's `defaultChecked` no longer unchecks a controlled
  sibling. `register(name, { type: 'radio' }).checked()` is `undefined`, not
  `false`, when the registration has no value. A server-rendered
  `<select value>` marks the options it names `selected` (in a multiple
  select, every one its array names), so a form posted before hydration
  carries them. A later write to a select's value supersedes a deferred
  earlier one, and `false` clears it. An action result whose `then` getter
  throws reaches `form:error`. Server rendering decides each `<option>`'s
  `selected` from the `<select>` it sits in, including options a `<Suspense>`
  streams inside a select, and never rewrites emitted markup, so a value or
  title containing `selected` is kept. A controlled `<select>` follows its
  value when its options change: added, removed or re-valued by a region,
  `<For>`, `<Show>` or `.map()`. A `style` going from an object to `null` no
  longer throws. A controlled select also follows an option whose text is its
  value, and an emptied keyed list of options; an uncontrolled select's
  default follows options that arrive later, a streamed `<Suspense>` included,
  until the user chooses. Style objects set CSS custom properties (`--accent`)
  on every path. Changing an option's label no longer re-selects a controlled
  select.
- **Data.** A fetcher that throws reaches the `<ErrorBoundary>`. A fetch that
  lands `undefined` is data. A superseded invalidation answers when its
  replacement lands. The query hooks and a `query()` on one key no longer
  report a hydration mismatch.
- **Router.** A delayed View Transition cannot commit a superseded navigation.
  A `preload` that throws renders the route's error boundary. `<Router>`
  server-renders the request's URL with its `preload`. A relative `<Link>` is
  active on the server as on the client, and a relative server `navigate()`
  resolves against the page. A nested Router's middleware and `preload` read
  its own route, and sibling server Routers keep their own URLs. A navigation
  started from inside a guard is released when the Router unmounts. An async
  page reads its nearest `<Router>`, its hooks and the context its parents
  provide after an `await`, also in a nested or sibling Router and in
  concurrent streams. A redirect loop reports `ERR_REDIRECT_CYCLE` with the
  URLs it went through and the routes whose guards sent it on. A `<Router>`
  that unmounts removes only its own action-redirect registration.
- **Compiler.** The callee analysis is iterative, so a module of thousands of
  chained helpers or aliases compiles. A getter read through a local alias is
  reactive, and a member replaced through a destructuring or a `for…of` loop
  is seen. An `Array.of()` or `Array.from()` array of primitives the compiler
  can see is static. `x?.map((item) => <Row key=… />)` and lists nested in
  keyed rows, ternaries and `&&` are keyed on the server as on the client. A
  keyed `.map()` row in a template literal no longer crashes it. A getter
  reached through property access, destructuring, a function's return or an
  array is reactive in JSX. A module of very deep expressions or very long
  chains of reassigned locals compiles, and its reads stay reactive. A
  differential test compiles thousands of generated modules both as analysed
  and fully reactive, and checks that both render the same. Tagged templates
  (the `html` tag included) and array and object spreads in JSX expressions
  are reactive unless the compiler proves them static.
- **Server.** A component given one child receives the child itself, as on
  the client. SSR style objects drop the declarations the client's CSSOM
  would drop. A no-JS action sees `getRequest()` before its first `await`
  without AsyncLocalStorage. what-server's bundler tier no longer writes SSR
  error details into pages.
- **Development builds report diagnostics in every bundler**: Vite's dev
  server, webpack's development mode, Rollup with node-resolve and
  `NODE_ENV=development`, and a default `bun build`. Markup that names a
  global `process` (`<form id="process">`) no longer switches what-core into
  development mode. An app's `Error.prepareStackTrace` that throws no longer
  breaks signal creation in development.
- **create-what full-stack.** A production build serves and publishes only the
  packages' production files (`dist/*.min.js`: no development tier, no source
  maps) whatever the host's `NODE_ENV`, `node server.js` names its mode on its
  first line, and `npm run smoke:clean` stops only its own checkout's servers.
  Its scheduled warm-up of the home page no longer throws, and the entry it
  renders is the one visitors read. `<Portal>` with no `target` renders into
  `document.body`, and a selector that matches nothing reports
  `ERR_PORTAL_TARGET_MISSING`. `what build` no longer changes whitespace
  inside attribute values, `<pre>` and `<textarea>`. `revalidatePath` and
  `revalidateTag` with `regenerate` and no `routeResolver` render from the
  route last rendered for the path instead of throwing.
- **Hydration keeps what the server rendered in more shapes:** JSX in a
  named prop (`<Layout header={<Search />}>`) and a `fallback` handed on
  through a wrapper adopt the server's nodes and keep what the user typed;
  a body child of `<Head>` hydrates in place; two components side by side
  that each return a fragment starting with text or an expression, component
  rows of an unkeyed `.map()`, several components in a `<Show>`, an array
  literal of text and JSX, and a boundary first in an array are adopted in
  order. A generated compiled-JSX hydration oracle checks hundreds of
  component trees for adoption, kept edits and in-place updates.
- **A form after a keyed list keeps its no-JS result** when rows were added
  or removed between the page and the post: a component's place no longer
  counts the components inside an earlier list's rows. A list in
  `<Suspense>` after a conditional list keeps its rows' results.
- **Form bodies parse in linear time on every Node version.** On Node 24, a
  1 MB urlencoded body of key-only pairs (`a&a&…`) blocked the server for
  about 5 seconds before any check.
- **`what dev`'s refused-origin log** escapes every character outside
  printable ASCII, says when it stops listing origins, and tells a page on
  the dev server's host but another port that the port is wrong. With
  `--host 0.0.0.0` or `::`, the machine's addresses are read at each check,
  so an address it gave up is refused.
- **Docs.** A file input with nothing chosen reaches the action as an empty
  `File` (`size` 0), not `''`. The server README hydrates the built-in
  document at `document.body`. SECURITY.md gives measured per-request memory
  for form parsing in place of "about three times `bodyLimit`".
- **No-JS form results land on the right row in more layouts:** a
  conditional component before its list
  (`{pinned.length > 0 && <Table rows={pinned} />}<Table rows={records} />`,
  and the h() function child), one helper rendering two lists, and a list in
  an h() `<Suspense>` or `<ErrorBoundary>`. An island's `useActionState`
  outside a keyed list hydrates into the server's key.
- **A field component that returns a fragment** (`<><label>…</label><input /></>`)
  followed by other controls hydrates in place inside `<Form>`, a wrapper, a
  `<Show>` or a provider: what the user typed or chose before the page's code
  ran is kept, a chosen file included. Before, the controls after it were
  built again and an upload field lost its file.
- **A layout whose header returns a fragment starting with a component,
  followed by `<Suspense>` or `<ErrorBoundary>`, hydrates in place.** Before,
  hydrating threw while revealing the boundary and left its content dead.
  Keyed rows of a fragment-returning component, a fragment among an element's
  children, `<Show>`/`<For>` in an array literal and a reactive expression in
  a `<Show>` arm are adopted in place too. The compiled-JSX hydration oracle
  now finds no divergence in 14,300 generated trees over 8 seeds.
- **JSX passed to a component and placed in a `<Show>` or a reactive
  condition keeps what the user typed** when a signal its JSX read changes
  (`<Modal body={<EditForm item={selected()} />} />`), as with `h()`.
- **A JSX prop read after the component's run** (a test in `onMount`, a
  handler that shows it in a dialog, a read after an `await`) is no longer
  built with no owner: before, it got every context's default, its effects
  outlived the page and its errors skipped the `<ErrorBoundary>`.
- **`items={links.map((l) => <li>{l}</li>)}` and JSX array props hydrate in
  place.** JSX a `.map()` builds into a variable is reported `prebuilt` with
  form state kept. Form state moves only to the control that corresponds to
  it (tag, type, name and `form` attribute), never into a `<noscript>`.
- **Form bodies keep a leading U+FEFF**, as every WHATWG reader does, and a
  refused action call rejects with its coded error whatever its body is (a
  proxy's page, `null`). The upload recipe and the starter show the error's
  message when a proxy's own 413 carries no `limit`.
- **A compiled `client:load` island inside keyed rows keeps its no-JS
  result** after hydration, under the server's keys.
- **The full-stack starter's `/new` form shows why the server refused a
  post** (a 413 with the limit, another refusal, a failed request), and
  what-react's `hydrateRoot()` names itself in `ERR_MOUNT_TARGET_MISSING`.

- **A `class` of `null`, `undefined` or `false` writes no attribute** on the
  client (compiled JSX and `h()`), as the server writes none. Before, the
  client wrote `class=""`, so a router `<Link>` with no active class differed
  from its server markup. `0` is written as `"0"`, as on the server and in
  React, and a `classList` composes over a class that wrote nothing as the
  server folds them. `packages/server/test/ssr-classlist.test.js`.
- **The server leaves out a style property whose value is `null`,
  `undefined`, a boolean or empty**, as the client and React do. Before, it
  wrote `color:null;padding:`. `style()` from `what-framework/dom` leaves out
  the same declarations, through the guard the `style` prop uses.
  `packages/server/test/ssr-security.test.js`,
  `packages/core/test/helpers-public.test.js`.
- **`<Link>` runs the caller's `onClick` first, and does not route a click it
  prevents.** Before, a Link given an `onClick` lost its routing and the click
  reloaded the page. A Link with a `target` other than `_self`, or with
  `download`, or to another origin or scheme (`mailto:`), is left to the
  browser, where it was routed inside the current tab or did nothing; hovering
  one no longer prefetches it. A relative Link that stays mounted (in a
  layout) is active for the page it resolves to now, and with scroll
  restoration on, a same-page hash link scrolls smoothly instead of jumping.
  `packages/router/test/link-clicks.test.js`,
  `packages/router/test/link-relative-active.test.js`.
- **Forms.** `formState.values`, `watch()`, `dirtyFields` and
  `formState.touched` follow fields registered after they first ran, so a
  summary rendered above a form's fields updates (it showed the defaults).
  `rules.min` and `rules.max` compare a numeric string, which is what a
  registered `<input type="number">` gives, as a number (they never fired on
  a number field). With an async resolver, an answer that lands after a newer
  validation of the same field or of the whole form started is dropped, so a
  slow "taken" no longer lands on the newer value, and `isValidating` stays
  true until the last validation lands.
  `packages/core/test/form-whole-form-readers.test.js`,
  `packages/core/test/form-number-rules.test.js`,
  `packages/core/test/form-async-validation-order.test.js`.
- **A refetch caused by a signal a query's fetcher reads runs `onSuccess` and
  `onSettled`**, as a refetch after an invalidation does.
  `packages/core/test/query-invalidation-lifecycle.test.js`.
- **A function in a query key array is read as part of the key.**
  `useQuery({ queryKey: ['search', term] })` with `term` a signal, or
  `['search', () => term()]`, names the entry of `term`'s current value,
  follows it to a new entry when it changes and hands the fetcher the values,
  as a function key does; `setQueryData`, `getQueryData`, `prefetchQuery` and
  `invalidateQueries` read it the same way, and in `useSWR` a part that throws
  means no key yet. Before, the function's source text was hashed into the
  key, so the key never changed, and the fetcher got the function.
  `packages/core/test/query-key-function-parts.test.js`.
- **`useGesture` attaches to a ref object, a ref function or a signal once the
  element exists.** It read the ref while the component ran, before the
  element existed, and attached nothing. A long press is no longer also a
  tap. `packages/core/test/animation-loops.test.js`.
- **The Node adapter neither logs nor passes on a request the client
  aborted** (a cancelled upload): it printed `request error: Error: aborted`
  with a stack, and `whatMiddleware` called `next(err)`.
  `packages/server/test/adapter-abort-cookies.test.js`.
- **`no-camelcase-events` leaves a file that imports from React, Preact or
  what-react alone**, as `no-uncalled-signals` does: React's `onClick` is
  correct there.
- **A conditional region adopted around text the HTML parser merged with a
  value removes all of that text when it shows something else.** A value
  written since hydrating, or one that became an element, stayed on the page
  beside the new content (`6none`). `packages/core/test/hydration-reuse.test.js`.
- **A form field path through `__proto__` writes nothing**, as React Hook
  Form's does: `setValue('__proto__.x', v)` or a registered
  `account.__proto__.admin` wrote into `Object.prototype`.
  `packages/core/test/form-paths.test.js`.
- **A field array outlives the component that first called
  `useFieldArray`**: a wizard step that went away left `formState.values`
  throwing once an item was added. `packages/core/test/form-field-array.test.js`.
- **A `client:*` island hands its component every prop**, `name`, `mode`,
  `mediaQuery` and `component` included, on the server and in the browser:
  the island's options and the component's props are separate objects. Its
  `data-island` (and `island:hydrated`'s `detail.name`) is the tag as
  written, where it was the component's runtime name, which a minified build
  renamed, so hydration rewrote the attribute on every compiled island.
  `packages/compiler/test/island-props.test.js`.
- **`hydrate(<Tag />)` with a tag held in a binding claims the server's
  element and its children**; it dropped them with a mismatch, and a
  compiled-only Vite build threw `adoptVNodeKinds is not a function`.
- **A regeneration with no request renders below `createRequestHandler`'s
  `basePath`** (what-server, what-isr): `revalidatePath(path, { regenerate:
  true })`, a scheduler tick or a stale entry's refresh rendered the path
  without the base and stored the Router's fallback for every visitor. The
  route match carries `base`. `packages/server/test/request-handler-base-path.test.js`.
- **A custom server's action endpoint answers a no-JS post below
  what-router's base** (`nodeActionMiddleware`, `fetchActionHandler`).
- **Back and forward work in an app served from its own scheme**
  (`capacitor://`, `tauri://`, `file:`): the unsafe-URL check refused the
  document's own URL. `packages/router/test/popstate-app-scheme.test.js`.
- **A catch-all below a param ranks before the root catch-all**
  (`/users/:id/*`, `/blog/[cat]/[...slug]`, and `/docs/:section/*` before
  `/docs/*`), and a route group no longer outranks an equal route listed
  before it. `packages/router/test/match.test.js`.
- **A React island rendered on the server reads a What context with
  `useContext`**, so it hydrates without a mismatch, and `use(context)` reads
  one too (what-react).
- **A redirect path is the app's, answered below the base by the response
  alone** (what-server, what-router): under `basePath: '/app'`, a loader's
  `response.redirect('/login')` and a component's
  `getResponse().redirect('/login')` answer `Location: /app/login`, as a
  server action's and what-router's `redirect()` do. The response adds the
  base once for every caller (a loader redirecting to `/app/x` answers
  `/app/app/x`), an action's `X-What-Redirect` carries the URL below the
  base as its 303 does, and a refused target goes to the app's root.
  `packages/server/test/request-handler-base-path.test.js`.
- **A server-rendered app below a base needs no `setBase` on the server**
  (what-server, what-router): `createRequestHandler({ basePath })` and
  `exportStatic({ basePath })` give what-router their base for each render
  when the app set none of its own (Vite's, or `setBase`, `setBase('')`
  included). Without it, a server build that kept what-router external
  rendered the fallback and links without the base while the browser showed
  the page. Two handlers with different bases in one process each render
  their own. `packages/server/test/base-path-router-default.test.js`.
- **A server render's redirect off the site follows the browser's rule**
  (what-router, what-server): `redirect()`, `navigate()` and a middleware
  verdict to an `http(s)`, `mailto:` or `tel:` URL of another origin answer a
  `Location` there, as they leave the page in the browser; the server sent
  the visitor to `/` instead. `response.redirectExternal()` takes `mailto:`
  and `tel:`. An unsafe target is refused on both sides with its code, and
  a URL with credentials (`https://trusted.example@evil.example`) is refused
  in the browser as on the server. `packages/router/test/server-redirect-external.test.js`.
- **A CDN purge names the page's URL below the base** (what-isr,
  what-server): `revalidatePath('/x')` under `basePath: '/app'` purged `/x`.
  `createCacheEngine({ basePath })` sets an engine's base, and
  `createRequestHandler` hands its own to an engine with none. Fastly's
  `baseUrl` keeps its path (`https://example.com/app`), and Cloudflare takes
  a `baseUrl` for the absolute URLs its API needs. `packages/cache/test/cdn.test.js`.
- **A base written `'app'`, `'app/'` or `'/app/'` is `/app`** in `setBase`,
  `createRequestHandler` and `exportStatic`, and `''` or `'/'` is none.
  Without the leading slash the server bypassed the cache for every request
  and answered a relative 303 `Location`, and the router used no base.
- **`exportStatic` renders a page at the URL its file is served at**:
  `/about/` for `about/index.html`, as a static host serves it, so
  `route.path` and relative links agree with hydration (the export rendered
  `/about`, and hydration reported the difference).
  `packages/server/test/static-export-trailing-slash.test.js`.
- **A fragment or query navigation at the base itself keeps the path the
  address bar shows** (what-router): at `/app`, `navigate('#x')`,
  `navigate('?q=1')`, `<Link href="#x">` and `<Link href="?q=1">` wrote
  `/app/#x` and `/app/?q=1`, so relative URLs resolved differently after.
- **A percent escape matches a route in either case** (what-router): a URL
  written `/caf%c3%a9` matches the route `/café`, on the client, on a server
  and in a static export, and its param still reads `café`.
  `packages/router/test/match.test.js`.
- **A `lazy()` component whose hover prefetch failed downloads again on its
  first render**, wherever it renders: a failure is kept only for a download
  a render or a navigation waited on. `packages/router/test/lazy-route-retry.test.js`.
- **`ERR_PROP_READ_ONCE` no longer reports a value a keyed row component
  derives from a field of its item** (`const label = item.title.toUpperCase()`),
  which the row rebuilds when the field changes. In Vite dev the page
  reports that shape where the component renders outside such a row.
- **In Vite dev, stack traces and the diagnostics located from them name the
  line of the `.jsx` source**, and development locations name the column
  written: the compiler keeps each statement on its source line, and Vite's
  own transformer, which had nothing to do for a `.jsx` file, no longer
  reprints it first (an app's own `oxc.exclude` or `esbuild.exclude` is
  kept). Measured: a diagnostic at source line 14 read 23, a throw at line 6
  read 14. A `.tsx` file still goes through the transformer for its types.
  `packages/compiler/test/vite-dev-locations.test.js`.
- **A value that renders nothing where the server's text starts no longer
  reports a false `ERR_HYDRATION_MISMATCH`** or rebuilds the text after it
  (`<p>{props.icon}{props.label}</p>` with no icon, `{props.prefix}static
  text` with an empty prefix): what the next part reads decides whose text
  it is. A value the server did render is still reported, with only its own
  text, and removed. `packages/core/test/hydration-reuse.test.js`.
- **A live prop that renders nothing no longer takes the markers of the
  reactive child after it** (`<p>{props.icon}{count()}</p>`), which reported
  extra and missing nodes and rebuilt the child.
- **A keyed list rendered with `h()` moves its rows with `moveBefore`**
  where the browser has it, as compiled lists do, so a field being edited in
  a moved row keeps the focus and caret (Chromium, Firefox).
  `packages/core/test/reconcile-move-keeps-focus.test.js`.
- **`what-core/render`'s `_installVNodeRuntime` (what-react's mixed mode)
  installs vnode adoption** in a client compiled for hydration, as `h()`
  does.
- **A form field named `constructor`, `toString` or `valueOf` registers,
  edits, validates, resets and submits like any other name**: its first edit
  threw `getFieldSignal(...).set is not a function`, its default read as
  `Object`, and a zod or yup issue on it became a root error. The form's
  maps have no prototype, and a path reads each segment as the object's own
  entry. A field named `__proto__` still writes nothing.
  `packages/core/test/form-prototype-names.test.js`.
- **A server action that returns nothing resolves with `undefined` on the
  client** (what-server): the call read the empty body as JSON and rejected
  with "Unexpected end of JSON input", so `action(async (f) => { await
  save(f) })` failed on every call made with JavaScript, `<Form>`
  submissions included, and a redirect it made was never followed.
  `packages/server/test/action-no-result-client.test.js`.
- **A caught `redirect()` is not reported as an error** (what-server): a
  component's `redirect()` in a server render went to the render's `onError`
  (`console.error` by default) as `ERR_REDIRECT_NOT_CAUGHT` on every guarded
  page, streamed, buffered or cached. `renderToString` and
  `renderToHydratableString` redirect the response for a component outside
  a `<Router>` too, as `renderToStringAsync` and the stream do, and
  `ERR_REDIRECT_NOT_CAUGHT` says to pass `renderToString` a response.
  `packages/server/test/redirect-signal-not-an-error.test.js`.
- **what-router's `redirect()` in a server action redirects the call's
  response** (`X-What-Redirect`, or a 303 without JavaScript), below the
  base, as Next.js's does, and the action's revalidation still runs; it was
  a 500. `packages/server/test/action-router-redirect.test.js`.
- **A custom server's action endpoint below a base** (`nodeActionMiddleware`,
  `fetchActionHandler`) answers an action's redirect below it with no
  `setBase` on the server: the endpoint's own path names the base.
- **A server render redirects to the URL the browser would go to**
  (what-router): a relative target that climbs out of the base (`'../../x'`
  at `/app/a/b`) answers `/x`, as the browser, `navigate()` and `<Link>` go,
  where the server refused it; a path that would name another host is still
  refused. A redirect to the page being rendered (a guard sending `/login`
  to itself, `redirect('')`) is none, where it answered a 302 to itself that
  the browser followed until it gave up. `ERR_SSR_UNSAFE_REDIRECT` names the
  root it goes to. `packages/router/test/server-redirect-relative.test.js`.
- **`revalidatePath` purges a page with and without its trailing slash**
  (what-isr), as the request handler serves both, and the Cloudflare and
  Fastly adapters skip a path when `baseUrl` is missing, with one warning:
  Cloudflare's API refused the local paths and failed the whole purge.
- **`<Link href="/café">` is active at `/caf%c3%a9`**, and only a real
  percent escape (`%` and two hex digits) matches in either case: at
  `/x%/about` the route `/x%/:page` read the param `About`. `prefetch()`
  never asks another site for anything. (what-router)
- **`ERR_PROP_READ_ONCE` is not reported for a prop whose getter reads
  nothing reactive** (`<TreeNode node={nodes[0]} />` of a plain array), and
  `ERR_REBUILT_COMPONENT` is not reported for the next route's
  `ErrorBoundary` after a navigation to another route (development only).
- **In Vite dev, a `.tsx` file names its source lines** in stack traces and
  diagnostics when `@babel/plugin-transform-typescript` (or
  `@babel/preset-typescript`) is installed: the plugin strips the types in
  its own pass with each statement on its line ([TYPESCRIPT.md](docs/TYPESCRIPT.md)).
- **A hydrated keyed row whose text a value holds survives hiding and
  reordering** (`<For>` or a keyed `.map()` of `<Label text={on ? label :
  null} />`, a `<Show>` per row, a component returning a function, rows from
  `renderToString`): removed text came back on the page ("abd" for "ad"), or
  a reorder threw NotFoundError and left the list in its old order, and a
  matching filtered list reported a false `ERR_HYDRATION_MISMATCH`. A row's
  walk claims its own markers, and a list the server rendered with other
  keys builds its rows as a client render does. `packages/core/test/hydration-reuse.test.js`.
- **An update to a value adopted inside merged server text shows**: a region
  without markers that starts inside the server's text kept the parts its
  children claimed there in a detached node (`h('p', null, 'st', () => [() =>
  a(), ' ', b()])` from `renderToString`; `a('Q')` showed nothing).
- **Two values side by side in `<title>`, `<textarea>`, `<style>` or
  `<script>` render in order** (what-compiler): a client render showed a
  literal `<!>` between them (`<Head><title>{a()}{b()}</title></Head>` set
  the page title to "A<!>B"), and `{a()}{b()}{a()}` in a textarea threw.
- **`unregister` after `reset()` leaves `dirtyFields` alone**: it put every
  array- or object-valued field (a multiple select, a checkbox group) in
  `dirtyFields`.
- **Moving between routes keeps every layout the two chains share**
  (what-router), from the outermost down to the first that differs, as React
  Router's nested `<Outlet>`s and Next.js's nested layouts do: `/app/x`
  (layouts App, X) to `/app/y` (App, Y) keeps App with its state and DOM and
  builds only Y, where any difference in the chain built all of it again. A
  layout whose own params change stays, with live `params`. A server-rendered
  chain hydrates with no mismatch, and its shared layouts stay the server's
  elements after a navigation. `packages/router/test/nested-layout-persists.test.js`,
  `nested-layout-hydration.test.js`.
- **A change of the query alone keeps the page mounted** (what-router), with
  its state, as React Router keeps the route's element and Next.js keeps a
  page on a search-param change: its `query` and `data` props are live, and
  no `loading:` screen shows. Other params, or another route, still build
  the page again. A route showing its error page builds it again.
  `packages/router/test/page-query-persists.test.js`.
- **A route group's `(auth)/_layout` wraps the group's pages** (what-compiler,
  file router): layouts were matched by URL prefix, so the group's layout and
  the root's shared one key and one replaced the other.
- **A `<Link>` follows its live props** (what-router): in a layout kept
  across navigations, `href={`/org/${params.orgId}/members`}`, a live
  `class`, `replace`, `transition`, `prefetch`, the active classes and each
  attribute it passes on (`aria-current`) follow their values, and a click
  goes where the href says now. It read them once while
  it was built, so a kept layout's links pointed at the params it was built
  for, and a link on a page kept across a query change was reported as
  reading the query once (`ERR_PROP_READ_ONCE`).
  `packages/router/test/link-live-href.test.js`,
  `page-query-read-once-diagnostic.test.js`.
- **A `key` outside a list starts its component or element again when its
  value changes** (what-compiler, what-core), as React's key does:
  `{editing() ? <EditIssue key={editing().id} issue={editing()} /> : null}`
  shows a fresh editor, with fresh state, for each record, and the old one's
  cleanups run; the same value keeps the instance. It holds on the client,
  on the server, through hydration and in a static export, and the server
  writes what the unkeyed component renders. The compiler dropped the key,
  so the editor kept the first record's state, with no warning. A key that
  cannot change (`key="a"`) costs nothing. `packages/compiler/test/lone-key.test.js`.
- **`useQuery` and `useSWR` render an entry the page's loader prefetched**
  (what-core, what-server) on the server and in the hydration walk, as
  TanStack Query renders a query prefetched on the server, and the client
  fetches nothing: they rendered their loading state. The document names
  those entries in its data channel. `packages/server/test/query-roundtrip.test.js`.
- **what-router and what-server errors thrown with a catalogue code read
  `[what] ERR_…` and the fix line in development**, as what-core's do;
  production keeps the `[what-router]` and `[what-server]` text.
- **`ERR_MISSING_SIGNAL_READ` names every coercion it reports** (a template
  literal, `+`, arithmetic, a comparison, a property key; it said "converted
  to a string" for `count > 0`) and is located where the signal was used, in
  the component that used it; where it was created is `data.createdAt`.
  `packages/core/test/signal-read-guard.test.js`.
- **An error core or what-react throws with a catalogue code names the code
  and its fix in development**: `[what] ERR_HOOK_OUTSIDE_COMPONENT …` and
  the `fix:` line a logged diagnostic prints. Production text is unchanged,
  and a reported `ERR_HOOK_OUTSIDE_COMPONENT` no longer prints `[what]`
  twice.
- **A React `onChange` above a native field hears only the fields
  what-react rendered**, as React does. A native field inside a React
  `<form onChange>` fired it on every keystroke and again on blur.
  `packages/react-compat/test/onchange-native-field.test.js`.
- **A React mouse handler no longer reads Firefox's deprecated
  `mozPressure` and `mozInputSource`**, which put two warnings in the
  console of every page with one.
- **eslint-plugin-what:** `no-moved-imports` no longer rewrites an import
  from what-core to a `what-core/<kit>` path that does not exist, and
  `no-camelcase-events` is a `suggestion`.
- **A spread of `register()` follows `setValue` and `reset` however
  `register` is called.** `const { register } = useForm(); <select
  {...register('x')} />`, the idiom the guides show, wrote the value the field
  had at mount and never updated it, because only `form.register(...)` marked
  its object as the framework's props: a form filled with `reset(fetched)`
  showed stale values while it held the new ones.
  `packages/compiler/test/register-spread-follows-field.test.js`.
- **A registered file input holds its `FileList`** (`values.photo[0]` is the
  `File`), as React Hook Form does; it held the browser's fake path
  (`C:\fakepath\…`), so no file reached the resolver or `handleSubmit`. A
  file input's `value` prop only ever clears it, where any other value threw
  as it mounted, so a step with a registered file input went blank when
  revisited. `packages/core/test/form-file-input.test.js`,
  `file-input-value.test.js`.
- **`reset(values)` makes the values the form's defaults**, as React Hook
  Form does: `dirtyFields` measures from them, a later `reset()` returns to
  them, and a field registered afterwards starts from them. `dirtyFields`
  measured from the first defaults, so a form filled from a fetch showed every
  field changed. `packages/core/test/form-reset-defaults.test.js`.
- **A keyed row moved while a field in it is being edited keeps the focus,
  caret and selection** in browsers with `Element.moveBefore` (Chromium,
  Firefox), and Chromium no longer fires `blur` for the move, which a form
  validating on blur took for the visitor leaving the field. WebKit, which
  has no `moveBefore`, still blurs it, and a list in a parent outside the
  document moves its rows as before.
  `packages/core/test/reconcile-move-keeps-focus.test.js`.
- **Hydration adopts text the HTML parser merged with a value** (`Card
  {id} of {total}`, written with no markers) without splitting it: a value
  that can change keeps its place in the server's text node until it first
  changes, and a reactive child that reads nothing reactive keeps no node or
  marker. The compiled 200-component page of `benchmark/ssr` created 600 text
  nodes while hydrating; it creates none.
  `packages/core/test/hydration-reuse.test.js`.
- **A trailing slash is ignored when matching** (what-router, what-server):
  `/about/` shows `/about`, a catch-all's param has no trailing slash, and
  `<Link href="/docs/">` is active on `/docs` and below. `route.path` keeps
  the slash as the address bar has it, and the request handler matches the
  same way, so a static export served at `/about/` (GitHub Pages) hydrates
  onto its page instead of the fallback.
  `packages/router/test/trailing-slash.test.js`,
  `packages/server/test/request-handler-trailing-slash.test.js`.
- **A `lazy()` component whose download failed downloads again** on the next
  attempt: an error boundary's reset, a later render, or the next navigation
  or hover to its route, which keeps the old page on screen while it
  downloads, as a first visit does. A route's error page's `reset` downloads
  the chunk before rebuilding the page. A loaded component is never loaded
  again. `packages/core/test/lazy-retry.test.js`,
  `packages/router/test/lazy-route-retry.test.js`.
- **`exportStatic` renders each page at its URL**, so a `<Router>` in an
  exported page shows that page and its loader gets `request`; every file
  held the root route.
- **A request outside the request handler's `basePath` is never cached.**
  `/about` and `/app/about` shared a cache key, so a request outside the base
  could store the Router's fallback and serve it to every visitor of the page.
- **Queries a page reads are filed under its path as the app writes it**
  (no base, no trailing slash), so `invalidatePath()` and an action's
  `revalidate` refetch them below a base, and a navigation waits for them.
- **Router:** `navigate('/.//x')` goes to `//x` on this origin instead of
  throwing in `pushState`; a relative `redirect()` or middleware verdict in a
  server render resolves against the page's URL instead of going to `/`; a
  relative middleware redirect to a route with a `loading` component no
  longer reports a false `ERR_REDIRECT_CYCLE`; a `routeGroup` route without
  middleware keeps its hover prefetch; and a relative href in a persistent
  layout is prefetched on every page.
- **Types:** a signal passed where an accessor is expected gives its value
  type (`<For each={todos}>` types the item, and `untrack(count)`,
  `use(count)` and `createSelector(sel)` were `void`);
  `useRef<HTMLInputElement>(null)` and `useRef<T>()` type-check; and
  `useForm<Values>()`, or a type inferred from `defaultValues`, types the
  submit handler, `formState.values` and `reset()`.
  `packages/core/test/signal-accessor-types.test.js`, `use-ref-types.test.js`,
  `use-form-types.test.js`.
- **what-compiler:** importing a router name from `what-framework` fails the
  build with `ERR_MOVED_IMPORT` and the line to write
  (`import { Router } from 'what-framework/router'`), where the page was
  blank with only the browser's missing-export error; and on Vite 8 the first
  `vite` run no longer prints "Failed to run dependency scan …
  react/jsx-dev-runtime".
- **eslint-plugin-what: no preset reports `onClick`.** `no-camelcase-events`
  said it does not work without the compiler, which is false; the rule is off
  in every preset and, turned on, asks for the lowercase name as a style.
- **Docs on the new-user path say what the code does:** a prop that reads a
  signal stays live, `<For each>` takes an array or a signal's array,
  `<Show when={props.user}>` follows the prop, the tutorial loads its
  stylesheet once and every `main.jsx` mounts, TYPESCRIPT.md covers refs,
  lists and forms without a VS Code extension that does not exist, and the
  migration guide says which read-once shapes the compiler reports.
- **`navigate()` to another origin or scheme hands it to the browser**, as
  `<Link>` does: `location.assign`, or `location.replace` with
  `{ replace: true }`, and no guard runs. Middleware and `redirect()` to
  another origin replace the entry. Before, `pushState` threw and the
  navigation did nothing. `packages/router/test/navigate-other-origin.test.js`.
- **A file-router catch-all page (`[...slug].jsx`) matches its URLs.** The
  compiler writes it as `'/docs/*slug'`, which the router read as a literal
  segment, so every catch-all page 404'd in `<FileRouter>` and the server's
  `matchRoute`. `packages/router/test/file-routes-match.test.js`.
- **Route ranking follows the params, whatever their syntax.** `[id]` and
  `[...rest]` rank like `:id` and `*` (they ranked as static, so `/u/[id]`
  took `/u/new`), and of two catch-alls the one under more static segments
  wins (a `*` listed first took `/docs/a/b` from `/docs/*`, the order the
  compiler lists file routes in). `packages/router/test/match.test.js`.
- **A route whose path has a space or a non-ASCII character matches its
  URL**, on the client and the server, and its Link is active: the browser's
  path is percent-encoded (`/caf%C3%A9`), and static segments are now encoded
  the way the URL parser encodes them. A hash link scrolls to an element
  whose id has one, found by id and then by its decoded id, so `#a.b` is the
  id `a.b`. `packages/router/test/url-parsing.test.js`,
  `hash-navigation.test.js`.
- **Back/forward restores scroll only once it has landed**: one a guard
  cancels, or a newer navigation overtakes, scrolled the page on screen to
  the other page's offset. With scroll restoration on, back/forward to a hash
  URL goes to its saved offset without first jumping to the anchor.
  `packages/router/test/popstate-scroll.test.js`.
- **A guard that cancels a navigation started during a pending back/forward
  puts the address bar back** on the page shown; it stayed on the URL of the
  back/forward. `packages/router/test/popstate-pending.test.js`.
- **A query with a repeated key keeps its object when it does not change**,
  so a layout's `props.query` readers no longer run again on every
  navigation under `?tag=a&tag=b`.
- **Hovering a `<Link>` downloads its route's `lazy()` chunk**, as
  `prefetch(href)` and `prefetchRoute(href)` now do, so the click shows the
  page without waiting for the network (818–841 ms to 5–22 ms in the smoke
  app with an 800 ms chunk). Prefetch added only `<link rel="prefetch">`,
  which in a client-routed app fetches the HTML page again. A route behind
  middleware is left for the navigation. `packages/router/test/lazy-route-prefetch.test.js`.
- **`createRequestHandler({ basePath })` strips the base on a segment
  boundary** (what-server): `'/app'` matched `/application` as `lication`,
  and `'/app/'` turned `/app/x` into `x`.
  `packages/server/test/request-handler-base-path.test.js`.
- **`useAnimatedValue` runs one animation at a time** (what-framework/motion):
  `spring()` or `timing()` stops the one in flight, and the owner going away
  stops it. Each call ran beside the others, so an older target could win (a
  spring to 0 started during one to 100 ended at 100), and an unmounted
  component's frame loop kept running. `packages/core/test/animation-interrupt.test.js`.
- **`useTween().start()` stops the run in flight** (its promise resolves, its
  callback does not run), and unmounting stops it. Two runs wrote the
  progress at once, `isTransitioning` went false while the newer one ran, and
  the replaced run's callback still ran. `packages/core/test/tween-restart.test.js`.
- **The docs site's copy buttons say "Copy failed"** when the clipboard
  refuses the write, instead of leaving an unhandled rejection.
- API.md says how `register()` behaves with `h()` (a spread copies the
  value once; two forms that follow `setValue` are given), and GOTCHAS
  explains that a `Date` child renders its local `toString()`, which differs
  between a server and a browser in another time zone.
- **A `key` on an `h()` vnode or an automatic-JSX-runtime one outside a list
  starts it again** (what-core, what-server), as compiled JSX's does.
  - Where the vnode is made once, the key that changes is a signal or a
    getter: `h(Editor, { key: id })`, `h(Editor, { key: () => doc().id })`,
    or `<Editor key={id} />` in the runtime. A new value builds a fresh
    instance, or element, in the same place, and the old one's cleanups run.
    The same value keeps it. A function key that takes an argument is a
    prop, as `<For key={(item) => item.id}>` needs.
  - Keys are compared as values, as before: `1` and `'1'` are two keys,
    where React compares `String(key)` (MIGRATION-FROM-REACT.md). React
    components on what-react compare as React does.
  - In a reactive child, `() => h(Editor, { key: doc().id })` keeps its
    instance while the key stays the same and the vnode renders what it did,
    as a keyed vnode row does; another key builds it again. Before, each run
    rebuilt it and development reported `ERR_REBUILT_COMPONENT`. With the
    same key and a new prop value the instance is built again, as a keyed
    vnode row is, where React would pass it the new props.
  - It holds on the client, on both server renderers and through hydration.
    A key that is a value costs nothing. The hydratable server output of
    such a region carries `<!--[]--><!--k:…-->…<!--/[]-->` (and `<!--$-->`
    for a signal key); the client still hydrates markup written without
    them. `packages/core/test/vnode-lone-key.test.js`.
- **An island's key reaches it** (what-compiler).
  `<Editor client:load key={id()} />` builds the island again for a new key
  value, as a component's key does, and the new island hydrates by its
  trigger (`client:visible` shows an empty host until it is visible). A
  `client:interaction` island built in the browser with no server HTML (a
  new key, a client navigation) renders at once, since an empty host can
  take no interaction; a server-rendered one still waits for its first
  interaction. The server writes the island's markers inside the function child
  the browser builds it in, so the page hydrates with no mismatch. A
  `client:static` island keeps the server's HTML. A key that cannot change
  compiles byte-identically. `packages/compiler/test/island-key.test.js`.
- **Two copies of what-core on one page run each delegated handler once**
  (what-core). The copies share one listener per event and root
  (`Symbol.for('what-core.delegation.v1')`), so a click runs each handler
  once, whichever copy set it, and a stop in either copy ends the walk.
  React's change event replaces another copy's plain change listener.
  Development reports each copy after the first, with the new
  `ERR_SECOND_CORE_COPY`, and its fix: one copy, with `peerDependencies` and
  `resolve.dedupe`. It is reported whenever any of the copies is a
  development build, so a production library loaded after a development
  app is reported too. A copy from 0.14 or earlier still adds its own
  listener.
  `packages/core/test/delegation-two-copies.test.js` and
  `delegation-two-copies-browser.test.js` (Chromium, WebKit, Firefox).
- **A form submitted before its React island hydrates is replayed under a
  strict Content Security Policy** (what-react, what-server). The `nonce`
  given to `renderDocument`, `renderDocumentStream`, `renderToStream` or
  `renderToStringAsync` is written on what-react's capture script, so a
  policy that allows scripts by nonce runs it. The synchronous
  `renderToHydratableString` takes no options, so no nonce.
  `packages/react-compat/test/form-capture-csp-browser.test.js` (a real CSP
  header, three browsers).
- **React elements native code places follow React's rules in every build**
  (what-react mixed mode). Keyed rows keep their node, state and focus
  through prop changes and moves, and unkeyed lists are patched in place,
  also with `h()` code, with native components inside React trees and on
  pages that hydrate, where only a client build did before. Hydration adopts
  their server nodes, and those of the React elements a native component
  places (its `children`, a slot prop), so focus, typed text and `useId`
  match the server.
- **React elements a React file made and native code placed in a hole
  rendered nothing on the server** ("document is not defined"). They render
  as islands there (what-react).
- **On a cold dev server, concurrent transforms could compile a React
  component as native** (what-react's mixed plugin): the classifier resolved
  imports through whichever transform had started last, so a React class
  imported into a React file was sometimes dead to clicks. Each transform
  now resolves through its own context.
- **A native component a React tree hands an array of children gets an
  array of placeholders on the server too**, as in the browser; a single
  child came through as itself (what-react).
- **A React island in an esbuild, Rollup or webpack production bundle adopts
  the server's HTML without an extra import** (what-react). `ReactIsland`
  from `what-react/mixed` installs adoption when the native hydration walk
  first reaches it, so a focused input keeps its node, its focus and what was
  typed in Chromium, WebKit and Firefox. React elements placed straight into
  a native hole still need `what-react/hydrate-islands` imported before
  `hydrate()`. Vite keeps choosing the hydration tier at build time.
  `packages/react-compat/test/tool-bundlers.mjs`.
- **A keyed React tag in a native file, outside a list, remounts in React's
  commit** (what-react mixed mode), with React's order of cleanups and
  effects, instead of rebuilding its island as a new React root. An island
  takes out the nodes React put in place of its first ones when it goes:
  before, a key change after an error boundary in it had recovered left
  the old tree in the page. `packages/react-compat/test/island-key.test.js`.
- **React's `flushSync` shows a native component's new props before it
  returns** (what-react mixed mode); a native component inside a React tree
  showed them a microtask later.
- **Standalone what-react can server-render translated components.**
  Its string, static and streaming renderers accept the server-compiled
  translated components. `hydrateRoot()` adopts matching string or stream
  HTML, preserving DOM nodes, focus and edited field values. *Migration:*
  rebuild the browser and server together, compile browser JSX for
  hydration, and use the matching server build's markup.
- **React islands measure attached DOM.** On normal mixed and translated
  mounts and updates, refs and layout effects run after native placement.
  Portal mirrors are synchronized before insertion effects. If code used
  an extra callback or frame just to wait for placement, measure in the
  ref or layout effect.
- **`what-react.cloneElement` follows React's children, key and ref rules.**
  Positional children take precedence. Otherwise an own config `children`
  replaces the original, even if its value is `undefined`. Omitting both
  keeps the element's children.
  Replacement keys are string-coerced, `undefined` keeps the original key
  or ref, and `ref: null` clears the ref. The package matrix now covers
  `react-tabs` selection and reciprocal ARIA links. *Migration:* omit
  `children` from the clone config if you meant to retain the original.
- **Vite dev SSR recognizes the selected ESM entry.** It resolves packages
  using the server import conditions, including ESM published under the
  `default` condition such as Material UI. Retry affected packages with
  automatic bundling if you added an `ssr.noExternal` workaround.
- **Compiled live props from hook getters, methods and accessors keep
  their identity until tracked inputs change.** Use a tracked input to
  request a new derived value rather than counting on each prop read
  recomputing it.
- **Compiled return guards follow hook methods and local helpers that
  read state, including calls with arguments.** Return-only switches
  evaluate their discriminant once per branch selection. Use
  `untrack(() => condition)` when the guard is intended as a snapshot.
  Development reports stateful hook snapshots where it can trace the
  read and leaves fixed flags alone. Return a getter or accessor when the
  guard should stay live.
- **`what build` preserves strings, template literals and regular expressions** (what-framework-cli). Its minifier removed every `/* … */` in
  a file, strings included, and the indentation and empty lines of template
  literals, so a string such as `'/api/*'` could take code after it away,
  and the error catalogue's examples in the copied runtime were mangled. A
  mangled example could then leave an `import` line of another example
  where the check for bare imports read it as a real one, and the build
  failed ("imports no browser can resolve"). The minifier now uses Babel's
  parser to find comments and literal text. It recognizes regular expressions
  after control heads, including `for await`, and preserves the line
  terminators that automatic semicolon insertion needs when comments go
  away. For a 3 MB file, the round-14 CLI fix lane measured a wall-clock
  median of 1.4 s before the parser change and 7.2 s after it (seven
  samples per build on Node 22.13.1, under shared load around 600).
  The cost is in the CLI build. `packages/cli/test/minify.test.js` checks the
  output against Babel's AST.
- **`what build` hashes in import order and points everything at the hashed
  names** (what-framework-cli). With default hashing, `index.html` kept
  `<script src="./main.js">` while the file was `main.<hash>.js`, and modules
  kept importing `./label.js` while the file was `label.<hash>.js`, so the
  page loaded nothing. Modules are now hashed after the modules they import,
  so changing a module renames every module that imports it, and modules
  that import each other share one hash. Each module's relative imports
  (static, `export … from`, side-effect and literal `import()`, including
  backtick literals), each literal `new URL(path, import.meta.url)` that
  names an app module (module workers, shared workers, a service worker's
  registration), and each page's `src`, `href` and inline-script imports
  are rewritten to the hashed names; copied assets keep their filenames.
  The parser recognizes real imports and leaves import text inside strings
  and comments alone. Pages are read with an HTML tokenizer (parse5), so a
  `<script>` written as text in a `<textarea>`, an attribute value, a
  comment or a `<template>`, and a data script (`application/json`,
  `text/template`), are left as they are; an executable inline script that
  does not parse fails the build with its file, line and column. An
  `import()` whose target cannot be resolved statically keeps the app filenames,
  prints the importer and writes an empty `manifest.json` (`{}`).
  *Migration:* consumers of the manifest should fall back to the app
  filename for missing entries. Use a lookup of functions with literal
  import paths to keep app filenames content-hashed.
  `packages/cli/test/build-browser.test.js` loads the built page in
  Chromium, WebKit and Firefox.
- **A value that fails inside a streamed `<Suspense>` no longer breaks the
  page's hydration** (what-server, what-core). The server writes the
  fallback of the `<ErrorBoundary>` around the component that read the
  value, called with the Error the client makes from the server's error
  record, so both sides show the same text; with no boundary the binding is
  empty, as a client render shows it. The hydrating client keeps that
  fallback and fetches nothing, and `reset()` renders the children again. A
  component, or a boundary's own JSX, that throws while it hydrates or
  renders hydratable output no longer leaves the hydration walk's cursor
  inside it, so the rest of the page hydrates with no mismatch.
  `packages/server/test/stream-failed-value-hydration.test.js`,
  `compiled-throw-hydration.test.js`. The synchronous string renderers
  still write an empty binding for a value that failed synchronously; the
  client shows the boundary's fallback once it hydrates.
- **`<Ctx value={store.theme}>` provides the signal**, as
  `<Ctx value={theme}>` does (what-core). The provider called any function
  value as an updater, which wrote the user's signal and handed readers
  `undefined`; a function value is now provided as it is, on the client, on
  the server and in hydration. `packages/server/test/context-function-value.test.js`.
- **`what_signals` stays the size of the page** (what-devtools). It no longer
  lists the signals of unmounted components, of the old versions of
  hot-edited components, or the router's preparation signal of each view a
  navigation replaced, and devtools no longer hold them. A signal a mounted
  component keeps as state stays listed, so do module-scope signals, and a
  dropped signal that something still writes is listed again from that
  write. `packages/devtools/test/component-signals.test.js`.
- **A compiled condition that calls `useContext` reads the provider from its
  first run** (what-core): `{useContext(Theme) === 'dark' ? <A /> : <B />}`
  found no provider on its first run (the default value, and
  `ERR_HOOK_OUTSIDE_COMPONENT` in development) and never updated. A
  compiled condition's memo now points at its owner before that run.
  `packages/core/test/context-and-cleanup.test.js`.
- **what-react: a native What component wrapped in `memo()` or
  `forwardRef()` is the component itself** in server rendering, hydration
  and transitions, at any depth: it renders as itself on the server,
  hydrates in its place, is not built or updated by a transition before it
  commits, and a custom renderer refuses it. A `forwardRef()` of a native
  component hands it the ref as a prop.
  `packages/react-compat/test/native-wrapped.test.js`.
- **what-react: in mixed mode, an event's handlers run in the order of its
  path through native and React code**: a native element inside a React
  component runs first, and its `stopPropagation()` stops the component's
  handler. A React root's listener runs native What's delegated handlers
  below it in their places, between React's own; portals keep React's
  semantics. `packages/react-compat/test/mixed-event-order.test.js` and
  `mixed-browser.mjs`.
- **what-react: a controlled field's `value` attribute and `defaultValue`
  follow its `value`**, as react-dom 19 writes them, so `form.reset()`
  leaves it showing its state. A controlled checkbox's default is its
  mounted state, and a number field that shows the value its own way
  (`"5.0"`) keeps that text.
- **what-react: server-rendered `useId` values stay server ids** after a
  `hydrateRoot(…, { identifierPrefix })` has run in the same process; they
  turned into client ids.

### Performance

- **Removing field-array items takes linear time**: removing every item of
  a 5-field array went from 245 ms to 4-8 ms for 1,000 items, and with
  errors on the items from seconds to a few milliseconds (Node, interleaved
  runs). The removed items are forgotten, and their errors cleared, in one
  pass.
- **Apps that render with `h()` are about 390 B smaller** (gzip; the
  counter 9654 B to 9266 B). A component the vnode renderer runs carries
  compiled JSX's lazy children only when a compiled component vnode is
  made; an element writes its props in the loop that creates it, a listener
  works out its options once, and a dropped keyed row removes its own nodes.
  The router names its state signals for devtools in development only (a
  routed app 46 B smaller).
- **A hydrating app whose compiled JSX builds no form field is about 1 KB
  smaller** (gzip, 995 B; the compiled hydrating counter is 16264 B with
  the hydration fixes of the same release). What
  the visitor changed in a form before hydration is carried into fields
  built before the walk reached them once something that can build a field
  is in the program: a compiled module whose JSX has an `input`, `select`
  or `textarea`, gives an element inner HTML or renders a tag held in a
  binding (what-compiler emits `_$carryFields()` once in it), or a vnode
  producer. An app that renders `h()`, a `<Router>`, `<Suspense>`,
  `<ErrorBoundary>` or a `<Portal>` installs a vnode producer and carries it
  as before.
- **A function component used inside a branch's element and again
  elsewhere in its module imports the plain-function component call**
  (what-compiler), with no form-field carrying: which helper the module
  imported depended on the order of its JSX.
- **useForm is 166 B smaller with the same behaviour, and a field array's
  values read about twice as fast.** The hooks app measured by
  `check:size` went from 16,530 B to 16,401 B gzip, the fix for fields named
  `constructor` included: field arrays install the lookups they need when
  `useFieldArray` is called, one map holds every field signal, and a field's
  ref uses render.js's. A keystroke plus a full values read with 1,000 items
  of 5 fields went from about 3.3 ms to 1.7 ms (jsdom, interleaved runs): a
  field's name in an array is kept until the array gets new items.
- **what-react carries only what an app uses.** Measured by `npm run
  check:size` (Node 22.13.1) against 90c91c40: a React counter on what-react
  22,160 B to 16,175 B gzip (React 19.3.1 ships 67,599 B for it); a native
  What page that draws a recharts chart, the chunk that holds what-core and
  what-react, 29,074 B to 23,672 B (React and ReactDOM: 67,383 B); a
  hydrating page with one island 44,964 B to 42,788 B; the krausest app on
  what-react 23,109 B to 16,953 B. what-react's elements are made by
  what-core's unbuilt component call instead of `h()`, which installed
  what-core's vnode renderer in every React app; the class lifecycle comes
  with `Component`, or with `what-react/class`, which the Vite plugin imports
  into a module whose code has the name `isReactComponent` in it (without either, such a class
  throws `ERR_CLASS_COMPONENT_NOT_INSTALLED`); `Suspense`, `StrictMode`, `Profiler` and `Activity` are
  dropped when unused; how an island claims the server's region is installed
  by the hydrating entry (`what-react/claim-islands`, which
  `what-react/hydrate-islands` includes, imported by every module
  what-compiler compiles for hydration), and an island's server branch lives
  in the server renderer, which a client
  build replaces; a portal that reaches native code renders as an island; the
  mixed plugin's island tag is an arrow the native module defines, which
  what-compiler calls as a plain function. Speed is unchanged: the krausest
  app on what-react is 3.32 times hand-written JS in script thread time (3.41
  before, React 5.71; 8 interleaved rounds), and a native list with a React
  component per row 1.29 times an all-native one (1.27 before).
  `npm run check:size` measures the recharts page (`mixed-recharts`, recharts
  from the mixed browser fixture's install), builds `mixed-hydrate` with a
  real island (its React file was compiled as a native component before), and
  fails when a native app built with `reactCompat()` too is not the same bytes
  as without it, or a client build carries island adoption or the island
  server renderer. `benchmark/size/why.mjs` attributes the what-react
  scenarios. REACT-COMPAT.md, "What an app carries".
  *Migration:* a build without what-react's Vite plugin that hydrates React
  islands imports `what-react/claim-islands` (or `what-react/hydrate-islands`,
  which adopts the server's HTML) before `hydrate()`. A build without the
  plugin whose classes are marked `isReactComponent` without extending
  `Component` imports `what-react/class` once. In an app with no
  native What code, a React element that reaches what-core (a function child
  that returns one) renders as an island, by React's rules.
  At the release, after the React commit-order fixes and the three React
  habits in native What (plain-object props, React's effect order, `onChange`
  per keystroke), the `onDoubleClick` fix, the field-writing fixes and the
  one-pass row-key check after it, and the hill climb's second, third and
  fourth rounds (props marked only with a getter, text compared with the
  text written last, hydration leaving bound attributes to their bindings, a
  Symbol child; `draggable`, `spellcheck` and `contenteditable` written as
  `"true"` and `"false"`; a nullish class writing no attribute, owner
  disposal that skips empty children, the sliding-list path), the three
  measured 16,340 B, 24,322 B and 44,306 B. With background transitions,
  root events, server rendering, React's resources, React's event order
  with native code, its Suspense throttle and its field defaults in
  what-react, they measured 18,977 B, 31,959 B and 48,712 B at 76b23d3c
  (see "Sizes after the round-14 fixes" for the integrated figures).

- **Smaller runtime with the rest-prop fixes in.** Measured by
  `npm run check:size` against the previous commit (638e7c49): hooks-app
  14,204 B to 14,079 B gzip, react-counter 22,203 to 22,153,
  compiled-h-counter 9,789 to 9,725, core-counter 9,059 to 9,006,
  scaffold-counter 9,107 to 9,058, error-boundary-counter 9,569 to 9,517,
  data-app 29,211 to 29,146, async-app 20,293 to 20,230, compiled-counter
  5,242 to 5,226; compiled-hydrate 20,224 to 20,231. A production hook error keeps its code and first sentence (the
  catalogue has the rest), a spread writes through the same setter as a
  prop, the vnode renderer shares the compiler-placed table of SVG names, and
  the list and region code calls the select code through one function rather
  than a null check at each of nine places.

- **A compiled app carries only the runtime its JSX uses.** Built as the
  scaffold builds it, the create-what counter is 5,242 B gzip (6,041 B
  before this change; 0.14: 7,731 B), the counter with one `computed()`
  9,172 B (9,873 B), and an app on hooks, a store and a form 14,131 B
  (15,378 B); every app `npm run check:size` builds is smaller. At the
  release, with plain-object props, React's effect order, `onChange` per
  keystroke, the `onDoubleClick` fix, the field-writing fixes and the
  cheaper effect order after it, and the hill climb's second, third and
  fourth rounds (props marked only with a getter, text compared with the
  text written last, a Symbol child; `draggable`, `spellcheck` and
  `contenteditable` written as `"true"` and `"false"`; owner disposal that
  skips empty children, the form fixes, the sliding-list path) in, the
  three are 5,514 B, 9,470 B and 15,541 B. A compiled
  module imports the component call it needs: with no component handed
  children or JSX in a prop it leaves out the lazy getters, and when every
  component is a function the module defines (or one of what-framework's or
  its router's) it leaves out the class component bridge and the rendering of
  a tag held in a binding, also when it hands children. A module whose every hole holds a
  function written in it imports the reactive region instead of `insert()`.
  The code that keeps a `<select>` and its `<option>`s in step with their
  props comes with a module whose JSX writes one (`_$selects()`), with
  `h()`, and with `spread()`, `setProp()` and `setValue()` written by hand;
  an app of inputs leaves it out (about 690 B). `useEffect`, `onMount` and
  the router read the server render store without making it, so a browser
  bundle leaves the store out (about 100 B). Smaller cuts: the walk to the
  nearest `<Suspense>` comes with what can suspend, a list rendered as a
  value brings its own fragment, and only the vnode renderer asks whether a
  parent is an SVG element. Nothing changes in what an app does: the krausest
  benchmark makes the same DOM calls for every operation, and
  `benchmark/size/why.mjs` says which declaration of a scenario's bundle
  costs what and why the bundler keeps it.
- **what-react does the DOM work React does, and an unmodified React app
  now runs faster on it than on React.** The krausest keyed benchmark as a
  React app writes it (memo rows, immutable updates), script time against
  hand-written JavaScript, geometric mean of the nine operations: React
  19.3.1 5.30, what-react 3.24 (it was 6.69); every operation is below
  React's (renderer thread time, 8 interleaved rounds, 2026-11-24). Creating
  1,000 rows inserts 8,000 nodes, as React does (23,000 before, each child
  through a fragment of its own, with 2,000 comments and 2,000 text nodes of
  the renderer's) and allocates 2.7 MB (6.3 MB; React 2.1 MB); swapping two
  rows moves 997 nodes (2,991); clearing removes 1,000 (3,000). A new element is built whole
  and inserted once; a list that kept its order is patched without a map, a
  set, or a DOM read; an element whose only child is text holds it as its
  text content; a component has no comment markers (one that renders nothing
  holds its place with one comment); the JSX runtime no longer copies an
  element's props to carry its key. A React component in a native list row
  is 6 inserts and 2 comments (18 and 6). `perf-counts.test.js` pins the
  counts, and `npm run check:size` now has a what-react scenario
  (`react-counter`).
- **A signal write that re-runs many `useEffect`s pays far less for React's
  effect order.** A useEffect or onMount carries the number it was first
  queued with on its node instead of in a WeakMap, and a round of re-runs in
  sibling components or list rows, the usual round, is run in that order
  with no Map, no tuples and no sort; only a round where a re-run's
  component holds another effect of the round below it takes the keyed
  sort. The order is unchanged. Measured in Chromium, interleaved builds,
  click to microtasks drained: one write re-running the useEffect of 10,000
  components 2.92 ms to 1.14 ms, 10,000 `onMount` components mount in 0.77
  of the time. `packages/core/test/effect-order-react.test.js` pins the
  order, including siblings written in the reverse of their order. Size:
  hooks-app +148 B gzip.
- **A component with a live prop is built faster.** Compiled JSX passes
  `_$marked({ get on() { … } })` where it passed
  `{ [_$props]: true, get on() { … } }`: V8 defined every property after the
  computed key one at a time, and the runtime then hid the mark in place.
  10,000 components with a live prop 16.9 ms to 15.8 ms in Chromium
  (interleaved builds); a props object marked in the literal still works.
  No size scenario changes. `packages/compiler/test/live-props.test.js`.
- **`hydrate()` checks a keyed list's server row keys in one pass**: the
  part of the hash every key of the list shares is computed once, each
  digest is compared digit by digit with the server's text, and no string is
  made per digest. Any other answer falls back to the comparison digest by
  digest, so what is adopted, moved or rebuilt is unchanged. Hydrating a
  compiled 1,000-row keyed table in Chromium 8.30 ms to 7.10 ms median (61
  fresh pages per side, interleaved, production dist; the client render of
  the same page 5.70 to 5.60). Size: compiled-hydrate +326 B gzip,
  mixed-hydrate +276 B. `packages/core/test/row-keys-in-order.test.js`.
- **Components with static props are built faster.** A props object is
  marked as What's only when it holds a getter; one with none is handed on
  as a plain copy. Measured in Chromium, interleaved builds, click to
  microtasks drained: 10,000 static-props components 8.69 ms to 7.93 ms,
  below the time before props were plain objects; 10,000 `onMount` or
  `useEffect` components mount in 0.85 and 0.82 of the time. Size: -12 to
  +25 B gzip per scenario. `packages/core/test/props-mark-when-needed.test.js`.
- **A reactive text child that changes writes its node without reading it
  back**, and only text in an `<option>`, an `<optgroup>` or a `<select>`
  reaches the select code. krausest's update of every 10th row 0.240 ms to
  0.185 ms of script (0.79 of the time, 12 interleaved rounds, every round
  faster). Size: +39 to +71 B gzip in the compiled scenarios. A keyed row's
  plain field compares with the text it wrote last too, so a row handed a new
  item with the same label neither looks its text node up nor reads it: the
  partial update of a krausest variant whose rows are immutable items (the
  label a row field) 0.94 of the script time, 0.87 at 4x CPU throttling (20
  interleaved rounds; the stock app's labels are regions, which do not take
  this path). `packages/core/test/text-last-written.test.js`,
  `packages/compiler/test/row-field-last-text.test.js`.
- **A keyed list's swap and its removals update its row arrays in place**,
  where every diff past the prefix and suffix scan allocated two arrays of
  the list's length and copied the rows through them. krausest swap 0.91
  and remove 0.89 of the script time (interleaved, every round faster);
  -23 to +2 B gzip. `packages/core/test/reconcile-in-place.test.js`.
- **Server components render faster.** Compiled server output calls a
  component with no children and no spread through `ssrLeaf`, which hands
  it its props literal instead of a copy; the string renderers call a
  component in its frame without a closure; a server frame is made with the
  fields every render gives it; keyed lists count repeated keys without a
  string per key and enter a row without `splice`. The SSR benchmark's page
  of 200 components renders in 0.89 of the time plain and 0.92 hydratable,
  with 8 to 9% less heap per render (interleaved builds); against Solid 2.0 it
  goes from 1.84x to 1.63x plain. The output is byte-identical.
  `packages/server/test/ssr-leaf-props.test.js`.
- **Hydration leaves a claimed element's bound attributes to their
  bindings.** A `class`, `id`, `title`, `data-*` or `aria-*` attribute that
  the element's bindings write in full is no longer removed and written
  again; any other attribute the server wrote and the client does not render
  is still removed. A warm hydration of the 1,000-row table in Chromium
  2.80 ms to 2.60 ms median; a cold one does not move beyond noise. Size:
  compiled-hydrate +67 B gzip, mixed-hydrate +73 B.
  `packages/core/test/hydration-owned-attrs.test.js`.
- **A list row that is a component costs close to the same row written
  inline.** A component that returns one element adds no DOM node: 1,000
  rows of `<Row key={item.id} item={item} />` leave 1,001 nodes in the list's
  parent where they left 4,001 (three comments more per row, and two
  fragments to carry them), and a moved or removed row is one node, not four.
  A child that only reads (`{props.item.label}`, `{item.price * item.qty}`:
  no call) makes no effect when what it reads is a plain value or the item of
  the row being built: the same 1,000 rows, showing two fields and one
  reactive class, keep 1,000 effects where they kept 3,000. The compiler
  places such a child with `_$plain`; a value that is not text, or that comes
  to depend on a signal, is the effect it always was. A field is the row's
  only while what built it lives exactly as long as the row (the row's own
  template, or a component with only components between it and the row):
  text in a region of the row that runs again, in a row of an inner list or
  in a component behind `<Show>` is an effect, so nothing of it is held or
  written once it is gone, and the same rule now applies to an inline row's
  `{row.label}`. Replacing a row's item creates nothing: 100 of 1,000
  component rows replaced make and dispose no effect. The compiler writes
  `fields: _$rowFields()` in the options of a list whose rows can hold such a
  field, which is what brings the code in: an app with no such list does not
  carry it.
- The compiled create-what counter is smaller than 0.14's: compiled output
  no longer carries the vnode reconciler, and an app with no computed leaves
  out the engine's pull phase. Apps written with `h()`, and apps that use
  async values or hydrate, are larger. UPGRADING's Bundle size section has
  the measured numbers and their causes.
- An app that makes no `computed()`, `useMemo()` or `createSelector()` does
  not bundle the engine's pull phase (the lazy computeds' verification, the
  deferral of deep chains, the release of unobserved computeds): about
  1.1 KB gzip. The first computed installs it, which costs an app that makes
  computeds about 70 B.
- `<ErrorBoundary>` and `<Portal>` carry their client renderers on their
  vnodes, as `<Suspense>` does, so an `h()` or runtime-JSX app that uses
  neither leaves them out (about 380 B gzip).
- Browser bundles leave out the server render's resource store: a server
  render installs it, not `hydrate()` or `query()` (about 410 B gzip in a
  hydrating app, 220 B in an app that uses the query cache).
- A swap of two rows among 1,000 reads about 12 keys instead of about 2,000.
- Development-tier signal writes, batches and effect runs take 0.72–0.93×
  0.14's time, and a page without devtools takes no stack trace per signal.
- `jsx()` no longer allocates an array per element (h() SSR heap −10% at 1k
  rows).
- The check that refuses an async value a second copy of what-core makes
  during a server render (`ERR_FOREIGN_ENGINE_IN_SSR`) comes with the server
  render, not with every async-capable value: about 120 B gzip off an app that
  calls `computed()`.
- A hydrating app that never sets a `<select>`'s value leaves out the option
  marking hydration repeats for controlled selects (about 160 B gzip), and
  browser bundles leave out the lookup a second copy adopts from a server
  render.
- In development, an effect flush no longer allocates a `Map` and a `Set` for
  its infinite-loop report.
- **Server rendering.** A keyed list (compiled and `h()`) enters keyed rows
  only once the app defines a server action, the only reader of them;
  compiled markup brand-checks a row or a deferred child once instead of up
  to four times; and a render's response is a class instance told by its
  private brand instead of an object literal kept in a `WeakSet`.
  `benchmark/ssr`'s 200-component page renders in 0.73× the time plain and
  0.75× hydratable, with 14–17% less heap: 1.19× and 1.06× Solid 2.0, from
  1.63× and 1.42× (20 interleaved rounds against 5d5fbe15). The output is
  byte for byte the same. `getResponse().committed` is a getter on the
  response's class, so `{ ...response }` leaves it out.
- **Server rendering of `h()` and automatic-JSX-runtime trees** is 30–40%
  faster and allocates 11–21% less. An element whose tag needs no further
  rule is written from a cached record of the tag name, a child is asked
  whether it is a vnode before whether it is compiled markup, and a start
  tag's last closing quote and `>` are written as one piece; renderToStream
  writes h() elements the same way, with one end-tag marker per tag name.
  `benchmark/ssr`'s 1,000-row table renders in 0.62× the time plain and 0.65×
  hydratable, 10,000 rows in 0.55×, the 200-component page in 0.75×, and the
  streams finish in 0.61–0.68× (7 interleaved rounds against 4d90477b).
  Compiled markup asks a component's vnode for the vnode first too: the
  compiled 200-component page renders in 0.87× plain and 0.93× hydratable.
  The output is byte for byte the same.
  `packages/server/test/element-tag-kinds.test.js`.
- **A compiled app built for hydration carries the hydration of `h()`
  elements, `<Suspense>`, `<ErrorBoundary>`, `<Portal>` and keyed `h()` rows
  only when its code makes them.** what-compiler/vite serves a stand-in for
  what-core's `vnode-adoption.js` in which the vnode producers install that
  adoption with the vnode renderer, so a compiled-only client leaves it out:
  `compiled-hydrate` is 3,426 B gzip smaller (17%), and its script loads and
  evaluates 8% faster. A build without the plugin reaches it from `hydrate()`
  as before. `packages/compiler/test/vnode-adoption.test.js`,
  `packages/core/test/feature-reach.test.js`.
- A hydrating app that creates no async value no longer carries async
  adoption: `hydrate()` installs it with the first seed it hands out, so a
  Vite build drops it. `compiled-hydrate` is 472 B gzip smaller and
  `mixed-hydrate` 479 B. `packages/core/test/feature-reach.test.js`.
- A recursive keyed component builds deeper before the stack runs out: a
  tree level costs 17 frames instead of 21, so a file tree holds 302 levels
  in Chromium instead of 210, 2,135 in WebKit instead of 1,801 and 454 in
  Firefox instead of 350. `insert()` starts a reactive child's effect
  itself, a keyed row's callback runs straight from its item scope, and the
  keyed reconcile's general path is a function of its own.
  `packages/core/test/recursion-depth.test.js`.
- Disposing an owner marks a child that has nothing to dispose in place:
  creating and disposing a root of 1,000 empty child roots takes 0.41× the
  time. `escapeHtml` returns a string with nothing to escape after one
  regex test.
- A field's own validation passes `{ names: [field] }` to the resolver as
  its third argument (React Hook Form's shape), and `simpleResolver` runs
  only that field's rules: a keystroke in a 300-field form in `onChange`
  mode ran every field's rules and every async check.
  `packages/core/test/form-field-validation-scope.test.js`.
- A keyed list that drops rows at its start and adds items at its end (a
  capped log, a chat) updates without a map of every key: on a 1,000-row
  log fed in bursts of 400, the reconcile takes about 45 µs per message
  instead of 115, and no task of a burst is over 50 ms (Chromium). It falls
  back to the general path whenever that would claim rows differently.
  `packages/core/test/reconcile-slide.test.js`.
- **Server rendering does less work per binding** (what-server, what-core).
  A stream writes a settled primitive value directly, without queueing
  separate text and closing-marker work, and builds its most frequent
  continuations without a separate fields object. Compiled markup settles a
  leading hydration key once, then renders the rest through the ordinary
  loop. Hydration advances its cursor directly over matching text and reads
  a live text node's value once (three DOM reads instead of four in the
  regression fixture). On the 200-card benchmark (Node 22.13.1, paired runs
  at load 435 to 466), CPU time fell 13% for compiled hydratable strings, 8%
  for compiled streams and 7.5% for `h()` streams: compiled hydratable
  strings are at Solid 2.0's CPU time, plain compiled strings took about
  1.15 times it and compiled streams about 1.50 times. This change left
  hydration at about 1.28 times a client mount on the 1,000-row table and
  1.49 times on the cards (21 fresh Chromium pages per side, load 400 to
  460); the next entry has the figures at the release.
  `packages/core/test/hydration-reuse.test.js`,
  `packages/server/test/compiled-stream-flow.test.js`.
- **Hydration claims cost less, and a stream runs components in place**
  (what-core, what-server).
  - A component's key is removed without rewriting the element's other
    attributes, an element at the cursor is claimed directly, and a
    component whose output is one element hands over that element, as a
    client render does. Compiled hydration in Chromium, against a client
    mount of the same page (`benchmark/ssr/hydrate.mjs`'s loading, 31 runs,
    load 148 to 191): the 1,000-row table 1.28 → 1.19 times, 200 cards 1.55
    → 1.46 times. Cold, cross-origin-isolated pages (41 runs, load 3 to 7):
    1.15 → 1.12 and 1.64 → 1.54.
  - The stream runs a component's output, and a reactive child or component
    inside compiled markup, where it stands instead of through its work
    stack, draws random words from a pool, and draws none for boundary ids
    until a boundary exists. A component-heavy compiled stream takes 12 to
    17% less CPU (0.83 to 0.88 times on Node 20, 22 and 25): 200 cards
    stream at 1.31 times Solid 2.0's CPU time on Node 22, from 1.49 (load
    12 to 14); on Node 25, where the per-component async context costs
    about 22%, about 2 times. Plain compiled strings are at 1.00 to 1.07
    times Solid 2.0, and the 1,000-row table's string renders are faster
    than Solid's. In the measurements at fda18f23 (`benchmark/ssr/RESULTS.md`):
    0.68 to 0.69 times Solid 2.0 on that table and 1.03 to 1.08 times on
    200 components; the table's plain stream finishes in 1.06 times Solid
    2.0's time at 1,000 rows and 0.86 times at 10,000.
  - `packages/core/test/hydration-claim-cost.test.js`,
    `packages/server/test/stream-in-place.test.js`. No migration is needed.
- **what-react's server renderer takes less CPU than React 19's on the
  repository's fixtures.** Output
  is built in bounded runs of chunks joined at the end, raw-text handling
  touches only its own chunks, prerender resolves placeholders in one pass
  per segment, hook frames are smaller and positional ids are numbers within
  30 bits. Rendering 10,000 rows takes about 10 to 11 times the CPU of 1,000
  rows. Against production React
  19.3.1 in one process, 41 samples each (`benchmark/ssr/compare-compat.mjs`,
  Node 22.13.1, load 206 to 260), median CPU ms, React → what-react:
  `renderToString` 1,000 rows 2.33 → 1.95, 10,000 rows 22.8 → 20.2;
  `renderToStaticMarkup` 2.17 → 1.84 and 21.7 → 20.7; 200 cards 0.364 →
  0.267; `renderToPipeableStream` completes faster at all three sizes. The
  10,000-row string renders' elapsed medians were still slower than React's
  on the loaded machine (127 ms against 116 ms for `renderToString`), so
  elapsed-time parity is not shown. The renderer also checks each attribute
  name and tag once, with a URL-attribute set made once. On rows whose
  components read context and state (a verifier's page with `useContext`,
  `useState`, boolean `aria-*`, a child component, `onClick` and a style
  object), it takes 1.06 to 1.19 times React 19's CPU at 1,000 rows, from
  1.24 to 1.36 before that, and 0.57 to 0.67 times at 10,000 rows
  (round-13 React fix lane, whose renderer landed in fda18f23, 21
  interleaved rounds, one-minute load 153 to 178 in the two cited runs).
  The round-14 React verifier used a different table at f79b3229, with
  two cells for the context and state values and different attributes.
  In production `renderToString`, that fixture took 1.14 to 1.29 times
  React's median CPU at 1,000 rows and 1.50 to 1.55 times at 10,000
  (12 and 30 samples per engine, one-minute load 515 to 518).
  In `benchmark/ssr/RESULTS.md` (fda18f23, quiet machine) what-react renders
  the 1,000-row table in 1.48 ms against React's 1.79, and 200 components in
  0.212 against 0.252 (hydratable).
- **Importing the public Node server entries defers HTTP and fetch
  initialization.** Both `what-framework/server` and `what-server` defer
  `node:http` until `createServer()` and initialize the shared-render
  `Request` subclass on first use. The public-entry regression covers
  development and production imports and checks that neither import loads
  HTTP or undici. `packages/server/test/import-cost.test.js`.
- **Sizes at 76b23d3c** (`npm run check:size`, gzip, Node
  22.13.1, against 4c10ba18). Native apps grow 26 to 268 B:
  core-counter 9,266 → 9,345 B, compiled-counter 5,509 → 5,541 B, hooks-app
  16,420 → 16,484 B, compiled-hydrate 16,264 → 16,532 B; what-error is
  2 B smaller and diagnostics-read is unchanged. Those bytes are one
  delegation registry that two copies of what-core share and an `h()` or
  JSX-runtime key a signal or a getter can change (about 30 B in every app,
  up to about 100 B in `h()` and hydrating apps), the binding what-react
  wraps to render React component objects (4 to 11 B in `h()` apps), in
  hydrating apps the region hook that hands React rows their server nodes
  and the shorter text claim (about 45 B), the hydration claim fast paths
  (121 B in compiled-hydrate, a few bytes elsewhere), a context provider
  that keeps a function value as it is (in apps with context or the
  router), the hydration cursor kept around an `<ErrorBoundary>` (about
  27 B in an app with one), and the owner a compiled condition's memo
  points at (7 B in hooks-app). Hot replacement adds none.
  what-react apps grow more: react-counter 16,379 → 18,977 B (+2,598),
  mixed-recharts 24,412 → 31,959 B (+7,547), mixed-hydrate 44,027 →
  48,712 B (+4,685). For react-counter, an app with no transition API, no
  Suspense and no StrictMode, the bytes are React's head resources
  (hoisting, deduplication, precedence and the metadata lifecycle, about
  +1,130 B), root and portal event delegation (about +870 B), the urgent
  path's hand-off to the background renderer and commits that remove before
  they insert (about +300 B), and native handlers run in their place on a
  React root's event path (about 110 B), the controlled-field defaults
  (about 70 B) and the fallback throttle (about 45 B). mixed-recharts
  carries every export, because recharts reads React through its
  namespace: the background renderer alone is +3,895 B there. mixed-hydrate
  adds positional ids and the streamed-boundary claim, the adoption of
  slots and hole rows, the hydration claim fast paths (about 140 B), and
  the hydration cursor kept where a component throws, with the server's
  caught-error records (about 200 B), less about 205 B now that the island
  hydration knows `<Suspense>` by its type and imports neither it nor
  `<Activity>`; about 90 B more are gzip's alone, since the minified bundle
  did not change when the SVG attribute table moved to a module of its own
  (`.size-budgets.json`, `$change-2026-11-29-tb`). The background renderer,
  the hidden-content walk, Profiler timing, the explicit resource hints,
  the standalone server renderer, `react-reconciler`, translate mode's
  runtime and Fast Refresh are absent from an app that does not use them,
  and a native app built with `reactCompat()` too is still the same bytes
  as without it. React 19.3.1 ships 67,599 B for the counter.
- **Sizes after the round-14 fixes.** The integrated `check:size` run
  at 8245ca6b measured react-counter at 19,037 B gzip (+60 B from
  76b23d3c), mixed-hydrate at 48,719 B (+7 B), and mixed-recharts at
  32,003 B (+44 B). The mixed-Recharts ceiling is now 32,064 B.
  All scenarios pass their budgets.

### Internal and tooling

- **Generated SPA, full-stack and islands apps declare
  `^20.19.0 || ^22.13.0 || >=24`** for their ESLint 10 toolchain. The
  scaffolder and runtime packages still support Node `>=20`.
  *Migration:* use a Node version in the app's range for strict installs
  with the generated toolchain.
- **Every package ships its MIT `LICENSE`.** Publish hygiene now checks
  each packed license. The published `what-mcp@0.12.4` remains frozen.
  The README manual setup includes an HTML page and app entry, and the
  docs include a full-stack walkthrough. The docs
  build checks internal links and fragments. Agent guides now describe
  live store-field reads, the manual Vite MCP setup shows its default
  import, and the deprecated `what-mcp` README maps old tools to their
  replacements or resources. CONTRIBUTING describes the current smoke
  gate.
- **The native-wrapped React SSR regression declares its `react-window`
  fixture dependency.** It skips when the fixture is absent, so clean
  checkouts can run the standard test command.
- **`bench:gate` measures each guarded core and DX operation in a process of
  its own** (`--only <name>` on `benchmark/run.js` and
  `benchmark/dx-microbench.js`), the reference and current sides still in
  turn, so an operation no longer measures the GC cycle the operations
  before it set off. `batch() 100 writes, 1 effect` had read 55% of the
  reference 8c6e572b with no change to its code: V8's major GC marked the
  heap the earlier operations left while its 6 ms ran. It now reads 98 to
  102%. `bench:record` records the guarded operations the same way
  (`recordedWith.guardedAlone`), so the first recording after this change
  prints large drops that are a change of method (each process starts
  colder). `npm run bench` still runs every operation in one process.
  `scripts/benchmark/test/ab-gate.test.mjs`; docs/DEVELOPMENT.md.
- **The regression gate's reference moves from 8c6e572b to 76b23d3c**
  (`npm run bench:record`, each guarded operation measured alone, in a quiet
  window). Against 8c6e572b every guarded core and DX operation passed, and
  the DOM stage too, except `formState.errors getter read`, whose fast call
  is about 9% slower (3.17 to 3.46 µs). That pays for features: one more
  signal per form, so a whole-form reader follows fields registered after it
  first ran (5c8a0705); the closures and maps of dotted paths, `unregister`
  and `useFieldArray` (52930104); and development bookkeeping for signals
  made outside any component. The DOM baseline is unchanged: `replace1k` is
  about 3% slower than in the 8c6e572b bundle that recorded it (three
  keyed-list commits, about 1% each), within its 10% tolerance. The release
  workflow's comment on why bench:gate does not run on shared runners now
  gives the real reasons.
- **The DOM and SSR benchmarks were regenerated at fda18f23**
  (`benchmark/krausest/RESULTS.md`, `benchmark/ssr/RESULTS.md`, each in a
  window where the machine's load stayed under about 8). Script time against
  vanilla JS, geometric mean, Chromium: native What 1.43, What with a
  component per row 1.49, the React app in translate mode 1.47, on
  what-react 3.61, React 19 5.67, Solid 1.9 1.56 and Solid 2.0 1.64.
  The translate timing predates native root mounting. The paired
  9edf04a5 timing run measured its native-root build at 1.43 times vanilla
  at p25 and 1.48 times at the median. Server rendering, against Solid 2.0: compiled What renders the 1,000-row table
  in 0.69 times its time (0.68 hydratable) and 10,000 rows in 0.61 (0.52),
  200 components in 1.08 (1.03), and hydrates the table in 6.4 ms against
  7.0 and the component page in 4.4 against 4.7, creating no node. The
  4x-throttled script-only row moves with vanilla's sub-0.1 ms operations
  and is not a measure of What.
- **`benchmark/krausest` runs the React app on what-react and in translate
  mode** (`react-compat`, `react-translate`). Both builds check for React
  aliases and run only when named. The fully translated build keeps the
  translation helpers while omitting the what-react runtime.
- **`hygiene:types` reads a program's exports without running it**: for an
  entry that starts with `#!`, `scripts/check-type-parity.mjs` takes the
  names from its export statements with Babel's parser, so checking the MCP
  roots starts no server. `hygiene:publish`'s packed consumer also packs
  what-compiler, what-framework, what-framework-cli and what-mcp, and
  imports the three newly typed roots.
- **The lowering-parity fuzz writes adjacent JSX text as one child** in its
  `h()` oracle, as JSX does; the four divergences seed 20261128 reported
  were the oracle's, not the compiler's.
  `packages/compiler/test/lowering-parity-fuzz.test.js`.

## [0.14.0] - 2026-10-13

Minor release: all 13 maintained packages move to 0.14.0 together. It adds
public API to `what-server` (`createVuraHandler`, `buildVuraOutput`) and a
build step to the create-what full-stack template. Deprecated `what-mcp` stays
frozen at 0.12.4.

### Deploy to Vura

- New Vura adapter in `what-server` (also reachable as `what-framework/server`
  under Node). `createVuraHandler(optionsOrHandler)` returns the Function
  module Vura loads, `{ fetch(request, env) }`. It accepts the same options as
  `createRequestHandler` or an existing handler, and rebuilds `request.url`
  from the edge's `x-forwarded-host` and `x-forwarded-proto` so the app sees its
  public origin.
- `buildVuraOutput({ entry, staticFiles })` writes Vura's build output:
  `dist/static/**` for the CDN, the entry bundled by esbuild into one
  self-contained `dist/functions/_/index.js`, and a v1 `dist/manifest.json`
  with one catch-all serverless route. The deploy needs only the `api` and
  `function-compute` features, with no dedicated compute. The manifest sets
  `"filesystemFirst": true` so the edge serves the client JS and CSS from
  `dist/static` before the catch-all Function. esbuild is resolved from the
  project and is never a runtime dependency.
- The what-isr poll scheduler does not run inside a Vura Function. Schedule
  revalidation with an external cron that calls `POST /__what_revalidate`.
- The create-what full-stack template now has `npm run build`, which writes
  Vura output. `function.js` reuses `createHandler()` from `server.js`, and the
  browser allowlist moved to `client-files.js`, one list that both the server
  and the build read. `npm run dev` and `npm start` are unchanged, except that
  framework sources are now served from `/node_modules/what-framework/src/` and
  `/node_modules/what-core/src/` only (what the import map points at), not from
  the whole package directory.

### Behaviour change: production without `WHAT_REVALIDATE_SECRET`

- The full-stack template's `server.js` used to exit at startup when
  `NODE_ENV=production` and `WHAT_REVALIDATE_SECRET` was unset, which would
  crash a serverless Function on every cold start. It now logs one warning and
  does not mount the revalidate webhook, so `POST /__what_revalidate` returns
  404. With the secret set, the webhook works as before. Development still
  generates a secret per run.
- The template's `what.config.js` no longer claims that `what build` and
  `what start` read it to pick a deploy adapter. Its comment now says what
  actually reads it.

## [0.13.11] - 2026-10-08

### Safer server rendering and private pages

- Server rendering rejects invalid attribute names before writing any value,
  including `false` values on data and accessibility attributes. Valid
  attributes keep their existing behavior.
- Concurrent page requests no longer share a render marked private or using
  request headers. Each waiting request renders with its own context; public
  page results still share work and private results remain uncached.
- Installing `what-server` on its own now installs its required `what-router`
  peer, so the Node server entry works without monorepo dependency hoisting.

### Reliable updates and recovery

- Reactive attributes on hydrated elements stop updating when those elements
  are disposed. Detached elements no longer retain these subscriptions.
- A throwing error-boundary fallback no longer leaves later components in the
  failed boundary's context.
- Stable effect failures are reported in production without stopping sibling
  effects or subsequent updates.
- DevTools report an effect's initial execution and dependencies before the
  first signal write, without executing the callback a second time. Lazy
  computed values remain lazy.

### Clearer development feedback

- Edits to imported components appear without a manual browser refresh. When
  no component-replacement runtime is installed, the compiler reloads the
  page; this fallback does not preserve local component state.
- The recommended ESLint configuration warns when native component props are
  destructured during setup, which can capture their initial values. React
  compatibility components are excluded.
- TypeScript and generated-project guidance now explain reactive prop access
  and the dependency graph accurately.

### Release verification

- Local verification and the publisher share one correctness-gate list,
  including declaration parity, error catalogue/docs checks, typechecks and
  lint. Local performance gates remain blocking; CI retains its separate
  non-blocking performance signal.
- Publishing requires the `main` branch. Already-published versions reconcile
  the requested npm tag only after missing cohort members publish; registry
  verification checks both exact versions and that tag before installing
  pinned packages.
- CI adds a bounded native WebKit qualification for hydration, inputs, radio
  controls, events, SVG and visible islands, plus packed standalone-server
  verification. These checks are not a claim of exhaustive browser coverage.

See `docs/releases/v0.13.11.md` for migration guidance and scope. No new runtime
dependencies or performance improvements are claimed. All 13 maintained
packages advance together; deprecated `what-mcp` stays frozen at 0.12.4.

## [0.13.10] - 2026-09-28

### Imported values in compiled JSX

- **what-compiler no longer calls an imported binding used as an attribute
  value.** `<a href={DOCS_URL}>` with `export const DOCS_URL = '/docs'` compiled
  to `DOCS_URL()` and threw `DOCS_URL is not a function` at render. The compiler
  treated every relative import as a signal, but an import can hold any value.
  The identifier is now passed through uncalled, and the runtime setters
  resolve a function value as a reactive accessor exactly as `h()` does. So an
  imported string, number, class name or style object renders, and an imported
  signal, computed or accessor function still updates the attribute. Named,
  default and namespace imports behave the same way. A local
  `const x = signal()` is still called, since the compiler can prove what it is.
- `<Show when={X}>` and `<Match when={X}>`, where `X` is an import or a
  destructured prop (bare, or the root of a plain member chain like `ns.open`),
  now compile to `typeof X === 'function' ? X() : X`. This matches the
  components' own runtime check. An imported boolean flag previously threw
  `FLAG is not a function`.
- The differential fuzzer gained an imported-bindings arm: 300 random trees that
  place constants, `null`, a signal, a computed, a function, a default import
  and namespace members in attribute, child and component-prop positions,
  compared against the `h()` tree before and after a write. On the previous
  compiler the first tree throws `DFLT is not a function`. All 300 now match.

### Attribute aliases on the server and in compiled templates

- **SSR now renames `htmlFor` to `for`.** `<label htmlFor="email">` was written
  to HTML as `htmlFor="email"`, which the browser parses as a meaningless
  `htmlfor` attribute. Hydration never corrects a static attribute, so the label
  stayed disconnected from its input after hydration too. `renderToString`,
  `renderToStream` and `renderDocument` now rename every prop whose attribute
  name differs by more than case: `htmlFor` to `for`, `httpEquiv` to
  `http-equiv`, `acceptCharset` to `accept-charset`, and `className` to `class`
  as before. Case-only names such as `tabIndex` and `readOnly` need no rename,
  because HTML attribute names are case-insensitive.
- what-compiler's static templates had the same gap for `httpEquiv` and
  `acceptCharset`: `<meta httpEquiv="refresh">` with a literal value became an
  `httpequiv` attribute, while the same prop with a dynamic value worked. Both
  are now renamed, so compiled, `h()` and server output agree.

### New `create-what` template: static site with islands

- `npm create what@latest my-site -- --template=islands` (or choice 3 at the
  template prompt) scaffolds JSX pages prerendered to static HTML with
  interactive islands: two pages, one shared layout, one island.
  - `npm run dev` renders each page on request through Vite.
  - `npm run build` writes `dist/index.html` and `dist/about/index.html`, with
    the island's markup already in the HTML.
  - `npm run preview` serves `dist/` the way a static host does.
- The island hydrates in place over the server markup when its `mode` fires.
  A page without islands loads one small entry script and no framework code.
- Pages use the automatic JSX runtime (`jsxImportSource: 'what-framework'`)
  rather than what-compiler, because every page is rendered on the server.
  Built on `renderDocument`, `exportStatic`, `Island` and `hydrateIslands`.
- `npm run smoke:scaffold` now covers the template end to end. It scaffolds and
  installs from local tarballs, checks dev-server pages and island hydration in
  a real browser, and builds. It then checks the static files, confirms the
  built island hydrates in place (the server-rendered button is the live one)
  and increments, and checks that a page without islands requests only the
  entry script.

## [0.13.9] - 2026-09-26

### Consistent static-page data

- Static and hybrid exports now run each concrete page's loader once and share
  its result between the rendered HTML and navigation data. Changing data can
  no longer produce one revision on first load and another on client navigation.
- Custom static renderers share a lazily resolved loader snapshot, preserving
  their ability to prepare loader context before its first read. Snapshots
  are isolated per URL and export run; the caller's route loader is not mutated.

### Release tooling

- Refresh the existing MCP tooling's locked Hono dependency to 4.13.9 to clear
  the repository audit gate. No dependency is added to the browser runtime.

## [0.13.8] - 2026-09-07

Published September 7, 2026 (UTC), including the declaration corrections
prepared in the unpublished 0.13.7 candidate. All 13 maintained packages were
published with provenance and passed registry and published-app verification.
The historical 0.13.7 preparation notes remain unchanged.

### Protected routes fail closed

- JavaScript callers returning a promise or thenable from route middleware now
  receive `ERR_ASYNC_MIDDLEWARE` before the protected component mounts. Rejected
  results are observed without treating an async result as authorization.
- Synchronous allow, deny and redirect behavior is unchanged. Async checks
  belong in `asyncGuard(check)(Component)`, not `middleware[]`. Client-side
  guards control rendering/navigation; enforce authorization on the server.

### More useful benchmark diagnostics

- DOM reports preserve raw samples, per-operation sample counts, and browser,
  machine and toolchain details so timing changes can be investigated with
  their context. The `samplesPerRound` field is now an operation-name map.
- This is diagnostic evidence, not a speed improvement claim. Timed operations,
  aggregation, baselines and tolerances are unchanged; historical measurements
  have not been relabeled as new measurements.

See `docs/releases/v0.13.8.md` for migration and candidate verification limits.
No new dependencies or rendering capabilities are introduced.

## [0.13.7] - 2026-09-06

### Strict TypeScript contracts for reactive applications

- Components and JSX now accept the reactive child values the runtime already
  supports, including function returns, arrays, text and empty values. Invalid
  object/promise returns and incorrect component props remain type errors.
- Reactive DOM attributes can return null or undefined to remove an attribute.
- Router middleware types now match the synchronous runtime: return true/void
  to continue, false to block, or a string to redirect. The context includes path.

### Middleware migration

Async middleware was incorrectly accepted by the old declarations; the router
does not await it. Wrap the route component with `asyncGuard(check)(Component)`
instead of putting an async function in `middleware[]`. This is a declaration
correction, not newly enforced runtime authorization. See
`docs/releases/v0.13.7.md`. No new runtime dependencies are introduced.

## [0.13.6] - 2026-09-06

### Safer full-stack scaffolds

- Generated full-stack servers return HTTP 400 for malformed URL paths instead
  of crashing the process. Subsequent valid requests continue to work.
- Generated servers start correctly from directories containing spaces, and
  printed POSIX `cd` commands safely handle spaces and option-like paths.
- Unknown, empty, or whitespace-only template selections fail explicitly
  instead of silently generating the SPA template.
- The maintained release group contains 13 packages. Deprecated `what-mcp`
  remains frozen at 0.12.4.

### Existing generated applications

Updating `create-what` does not rewrite an existing application's `server.js`.
Apply the generated-server request parsing and startup-guard changes described
in `docs/releases/v0.13.6.md`, or generate a new comparison project and port those
changes without overwriting application code. No new runtime dependencies or
rendering/SSR capabilities are introduced by this patch.

## [0.13.5] - 2026-09-05

### Reactive updates and request reliability

- Conditional reactive views keep updating when a new dependency appears after earlier renders. Ordinary effects no longer silently switch to inline scheduling after repeated single-dependency runs.
- Disposed roots release owned computed subscriptions; failed setup and throwing cleanup no longer leave orphaned effects or siblings running.
- Query decoding preserves `+`, `=`, malformed escapes and repeated parameters. ISR cache keys retain the order of repeated values, preventing one request from receiving another request's cached result.
- Mixed-version Vite workspaces configure JSX for the consuming app's Vite version. Package builds now return failure when an entry fails instead of printing a successful result.
- Compatible dependency security patches and TypeScript 7 source/declaration tooling improvements are included. Runtime support is unchanged.

### Upgrade note

Clear or rebuild persisted ISR entries produced by the previous duplicate-query normalization, or allow their normal expiry before relying on the new ordering. This release does not add paired fine-grained compiled-JSX SSR/hydration; the supported VNode/automatic JSX SSR path remains available.

### Compiler and rendering corrections

Five fixes to the **compiled** path, plus DOM parity between the three render
paths. Every one was found by executing the compiler's output and comparing it
against `h()` and against SSR, not by reading code, and none of them was visible
to the 2,566 tests that were already green.

### Fixed

- **A compiled component could silently vanish from a server-rendered page.**
  what-compiler's output is client-only: a component body lowers to a
  module-scope `_$template()` and a `cloneNode`, so it returns finished DOM and
  has no server-rendered form. Reaching a renderer with one produced
  `Invalid tag name in SSR: undefined` (`ERR_INVALID_SSR_TAG`), whose documented
  cause is a component returning a plain object. Worse, every render path
  degrades rather than 500s, so when the compiled node arrived through a reactive
  thunk, a keyed list, a stream or an `<ErrorBoundary>` the throw was absorbed
  and the component simply disappeared: `renderToString(h('main', null, () =>
  Compiled()))` returned `"<main></main>"`, with the warning dev-gated so
  production logged nothing and the server reported success. Measured by the
  lowering fuzzer: 250 of 500 generated tree-routes rendered a silent hole.

  There is now one named code, `ERR_COMPILED_JSX_IN_SSR`, raised at three seams.
  what-compiler's Vite plugin refuses the transform at **build time** when it is
  compiling for the SSR environment and the output builds DOM, naming the file
  and both supported alternatives; the verdict is read from the emitted code, so
  a server-action module and a `hydrate()`-only module still compile. what-server
  distinguishes a DOM node from a bad tag name. And all eleven degrading catches
  now rethrow this one code, because a build misconfiguration cannot be retried
  or fallen back from. A genuinely invalid tag still raises
  `ERR_INVALID_SSR_TAG`.

  This does **not** make compiled JSX server-render. Ordinary JSX already does,
  via the automatic runtime (`jsxImportSource: "what-framework"`), verified on a
  DOM-less Node process; what-compiler's fine-grained output is the case with no
  server form. A hydratable codegen target is scoped in
  `docs/SSR-COMPILED-JSX-SCOPING.md` and deliberately not attempted here.

- **Compiled fragments rendered their slots in the wrong order** (#65). Fragment
  lowering emitted one insert per slot against a shared parent, so a fragment
  with three dynamic slots could realize them out of source order. The lowering
  now emits one marker per slot and flattens children into the parent's entry
  list, which is the same shape `h()` produces. Found by differential fuzzing
  compiled JSX against `h()`: 1,417 of 2,000 randomly generated trees diverged
  before the fix, 0 of 2,000 after.

- **Compiled reactive regions leaked their effects** (#64). `insert()` anchored
  its effect disposer on the parent rather than on the region's own marker, so
  toggling a region on and off accumulated one live effect per cycle. Measured:
  after 30 toggles a single signal write ran the inner thunk 31 times; it now
  runs once.

- **`hydrate()` could blank the page** (#64). Given DOM a component had already
  built, the hydrate walk replaced the server's markup instead of claiming it.
  It now claims and replaces under the cursor, and warns once per `hydrate()`
  rather than once per node.

- **Compiled JSX could not hydrate at all.** `hydrate(<App />, container)` is the
  documented client entry and it lowered to
  `hydrate(_$createComponent(App, ...), container)`, which runs the component and
  builds its DOM before `hydrate()` is called. A built tree has its bindings
  wired to its own nodes, so the walk could only insert it and let the trim
  delete the server's markup: every compiled app that hydrated discarded its
  whole server render. The warning above made that visible in development, and
  warnings are stripped from production builds, so in production it was silent
  and the resulting markup was byte-identical to a correct hydration.

  JSX written directly inside a `hydrate()` call now lowers to `_$componentVNode`,
  which is `_$createComponent` stopping one step short of building. The walk
  reaches the server's nodes and claims them: proved by node identity, since
  markup equality is exactly what a client render also satisfies. The callee is
  resolved through Babel's scope, so an aliased or namespaced import is rewritten
  and a local `hydrate` that shadows the import is not.

  The root only. A host element lowers to a template clone, so `<App><p>hi</p></App>`
  still builds the `<p>`. That bounds less than it appears: a component whose own
  body the compiler lowered returns a template clone, and `renderToString` cannot
  render one either, so it has no server markup to adopt. Components in a
  hydrated tree are written with `h()` or the automatic JSX runtime, as the
  fullstack scaffold and every smoke app already do; only the client entry needs
  what-compiler.

- **Static attributes after a spread were applied in the wrong order** (#65).
  `<div id="a" {...props} />` and `<div {...props} id="a" />` compiled to the
  same thing. Static attributes from the first spread onward are now emitted as
  ordered calls, so the last writer in source order wins.

- **Accessor props were not auto-thunked** (#65). `{props.count()}` rendered once
  and never updated, contradicting the documented behaviour. The auto-thunk now
  widens to accessor calls and to a known set of pure built-in methods.

- **Boolean `data-*` disagreed across all three paths** (#66). `data-open={true}`
  produced `data-open="true"` from the compiler, `data-open=""` from `h()` and a
  bare `data-open` from SSR. `data-*` is enumerated, not a genuine HTML boolean:
  unlike `disabled`, `="false"` is a real value that CSS selectors and
  `element.dataset` both read. All three now emit `="true"`. Genuine HTML
  booleans, non-boolean `data-*` and nullish `data-*` are unchanged, each with
  its own control test.

- **`data-hk` outlived hydration** (#66). The server stamps it on component roots
  so the client can correlate the trees, and the client never reads it: the prop
  loop only skips the key. It was therefore left in the document forever, so a
  hydrated page and a client-rendered page disagreed on every component root,
  permanently. It is now stripped at the claim site, so only elements the walk
  actually claimed lose it; an element the client declares empty is left alone,
  because an island fills its host from the server markup still inside it and
  hydrates that markup later.

- **A reactive region removed the nodes it remembered, not the nodes it held**
  (#68). A region recorded the nodes its value produced at mount and reused that
  record as the removal set. That is sound for content the region built outright
  and wrong for content that manages itself: a list and a nested region each own
  an effect and go on replacing their own nodes. So hiding a conditional whose
  list had grown stranded every row added since mount, and showing it again
  rendered a second list beside the orphans, permanently. Broken on three paths
  (compiled `insert()`, `h()` via `createDOM`, and `hydrateNode`), all three
  fixed. **Not a regression** from the fragment work above: byte-identical at the
  commit before it, and it reproduces with no fragment present at all.

- **Component and island spreads ignored source order** (#69). An earlier spread
  was dropped *entirely* rather than overridden, so `<Box {...a} mid="m" {...b} />`
  emitted `Object.assign({}, b, {mid:"m"})` and every key in `a` vanished. That is
  data loss, not just precedence. Props are now built as an ordered argument list
  and merged left to right, which is what `h()` and the element path already did.
  Islands additionally keep `component`, `mode` and `mediaQuery` last, so user
  data written after a directive cannot reach the hydration machinery.

- **A lone component spread mutated the caller's object.** `_$createComponent`
  wrote `children` (and `_$lazyChildren`) onto the props object it was handed,
  and the compiler passed a single spread through uncopied. So
  `<Box {...reused}>FIRST</Box><Box {...reused}/>` rendered FIRST twice and left
  `reused` carrying a `children` key the user never wrote. The compiler now
  copies a non-literal single spread the same way a multi-prop merge already
  did (accessor VALUES copied, never invoked). The runtime copies before it
  attaches children, so hand-written `_$createComponent` calls are safe too.

### Known

- Island attributes with hyphens emit invalid JavaScript: `<Chart client:load
  data-x="1" />` compiles to `{data-x:"1"}`, a syntax error, because the island
  branch does not test the attribute name the way the component branch does.

## [0.13.4] - 2026-08-25

### Fixed

- **A keyless `createResource()` never resolved on the server.** `renderToStream`,
  `renderToStringAsync` and `renderDocument` all shipped the `<Suspense>`
  fallback as final HTML instead of the data, after paying for twelve
  sequential fetches of it.

  `createResource` names a keyless resource `__r${counter++}` from a counter on
  the render context. Both server resolve loops re-render the tree after
  awaiting the pending promises, and neither restored that counter: pass 0
  stored `__r0` and suspended, pass 1 asked for `__r1`, found nothing cached,
  started the fetch again and suspended again. Twelve passes later the loop gave
  up and emitted the fallback.

  Passing an explicit `key` bypassed the counter and worked, which is why the
  feature looked functional in any example that used one.

  A page with one 120 ms resource now streams its shell immediately and its
  resolved data at 125 ms. Before, it emitted "loading" at 1,453 ms.

  Nothing caught it because every `<Suspense>` test asserted boundary structure,
  that a fallback renders and that a marker tag does not leak into the output,
  and none asserted that data actually arrives.
  `packages/server/test/async-resource-resolution.test.js` now does, including
  that each resource is fetched exactly once.

## [0.13.3] - 2026-08-25: a custom render could set headers on half its routes

### Fixed

- **`render` result headers were dropped on the direct-render path.** A deploy
  adapter's custom `render` can return `headers` alongside `html` and `status`.
  The ISR cache path spread them onto the Response; the direct-render path
  (server mode, or any route with no cache engine) built its Response from
  `html` and `status` only and threw the rest away.

  So the same `render`, returning the same result, set response headers for a
  cached route and silently set nothing for an uncached one. The sharp edge is
  a redirect: a render returning `{ status: 302, headers: { Location } }` on a
  server-mode route produced a 302 with no `Location`, which a browser shows as
  a blank page with nothing to explain it. Vura hit exactly this implementing
  `throw ctx.redirect('/login')` in a page loader.

  The direct path now spreads `out.headers` the way the cache path always has.
  The spread happens before the CSRF cookie is applied, so a render still
  cannot drop the cookie half of the double-submit check, and server mode still
  gets its `Cache-Control: private, no-store`.

## [0.13.2] - 2026-08-25: a process-wide registry that was not process-wide

### Fixed

- **`revalidateTag()` and `revalidatePath()` silently did nothing when the caller
  was in a different bundle from the adapter.** The revalidation registry held
  its handler in a module-level `let`. That binding is process-wide only while
  there is exactly one instance of the module, and a bundler decides that, not
  the framework.

  Vura bundles its server entry and each API route separately: the entry inlined
  what-server and `createRequestHandler` bound *its* copy of the registry, while
  an API route imported `what-framework/server` as an external and read a
  *different* copy, permanently null. So `await revalidateTag('posts')` in a
  route handler returned without error, the dev warning that would have said so
  was suppressed by `NODE_ENV=production`, and the page stayed stale until its
  own revalidate window expired. Caching worked; purging did not; nothing said
  anything.

  The handler now lives at `Symbol.for('what.revalidationHandler')` on
  `globalThis`, which is the scope the thing being stored actually has. No API
  change: `setRevalidationHandler`, `getRevalidationHandler`, `revalidatePath`
  and `revalidateTag` all behave identically within a single instance.

### Internal

- **The benchmark gate and its baselines used different estimators.** The gate
  compared the best of N runs against a baseline recorded from a single run. A
  single draw from a one-sided noisy distribution that lands high permanently
  consumes the whole tolerance, so `batch() 100 writes, 1 effect` failed or
  passed on scheduling luck. `npm run bench:record` now produces baselines
  through the same best-of-N path the gate uses, and prints every guarded
  threshold's movement before overwriting. The DX suite, previously measured
  once per attempt, is best-of-6 like core.

  The baselines themselves were deliberately not re-recorded: nine of eleven
  guarded ops now measure 7-89% *faster* than their 2026-03-26 thresholds and
  two measure slower, which is what a stale baseline set looks like rather than
  a regression. Re-recording needs a measurement environment that can resolve
  10%, which this one cannot. See the 2026-08-25 section of
  WHAT-FW-GOLD-STANDARD-AUDIT-2026-08-23.md.

## [0.13.1] - 2026-08-25: fragments, and the gates that missed them

**One behaviour change, and it is a correction.** A JSX fragment used as a child
of an element now renders its content, in its place. It previously dropped part
of that content and appended the rest to the end of the parent. Any markup that
looks different after upgrading was rendering wrongly before.

### Fixed

- **A fragment child of an element keeps its content and its position.** The
  lowering handled only expression children and inserted them with no anchor, so
  three things went wrong at once and none of them made a sound:

  | Written | Rendered before | Rendered now |
  |---|---|---|
  | `<span><>plain</>{x}</span>` | `<span>x</span>` | `<span>plainx</span>` |
  | `<span><><b>c</b></>{x}</span>` | `<span>x</span>` | `<span><b>c</b>x</span>` |
  | `<span><>{"A"}</>{"C"}</span>` | `<span>CA</span>` | `<span>AC</span>` |

  The fragment now reserves one marker in the template and every child inserts
  before it, which keeps the children in order and the fragment among its
  siblings. Found by a new differential fuzzer: 62 of its first 300 random trees
  diverged from the equivalent `h()` tree, and all 62 were this.

- **Invalid HTML nesting says what happened.** `<p>a<div>b</div>c</p>` is markup
  the HTML parser is required to restructure, which left compiled output walking
  a tree that no longer matched the source and failing with
  `Cannot read properties of null (reading 'firstChild')` inside generated code.
  It now throws `ERR_INVALID_HTML_NESTING`, naming both tags. Dev builds only.

- **The npm registry verification no longer looks for a package it does not
  install.** Freezing `what-mcp` in 0.13.0 removed it from the install list but
  left `assertHelp(tmp, 'what-mcp')` behind, so the 0.13.0 release published all
  thirteen packages correctly and then failed its own verification. The bin list
  is now derived from the manifests of the packages actually installed.

### Added

- **`what-devtools` and `what-devtools-mcp` ship type declarations.** Both were
  published with none, so `installDevTools()`, `getSnapshot()`, `DevPanel`,
  `connectDevToolsMCP()` and the Vite plugin were all implicit `any` — the Vite
  plugin worst of all, since it goes in `vite.config.ts`.
- **A published error-code reference**, generated from the catalogue:
  [docs/ERRORS.md](docs/ERRORS.md) and `/docs/reference/errors` on the site. All
  31 codes with severity, raising package, suggestion and worked example. Until
  now the only way to read a code's fix was to call the `what_errors` MCP tool,
  which means running the framework; pasting `ERR_ISR_VARY_UNRESOLVED` into a
  search engine found nothing.
- **`ERR_INVALID_HTML_NESTING`**, bringing the catalogue to 31.
- **A differential fuzzer for the compiler's JSX lowering**
  (`packages/compiler/test/lowering-parity-fuzz.test.js`). Compiled JSX must
  render the same DOM as the `h()` tree it lowers to, before and after a signal
  write, over 300 seeded random trees. The compiler's other tests are all
  shape-by-shape and structurally blind to cases nobody thought to write.

### Changed

- **The type-parity gate now covers `.jsx` entry points.** It compiles them the
  way the framework does rather than reporting them unimportable, so
  `what-devtools/panel`'s new declarations are actually checked against its
  runtime. 32 declaration files checked before, 33 now.
- **`release-and-deploy` has no Depot counterpart, on purpose.** `secrets.NPM_TOKEN`
  is a GitHub secret and npm provenance is minted from GitHub's OIDC issuer, so a
  Depot run resolves the token to an empty string and fails at the publish step
  after ten minutes of green gates. A test asserts the copy stays gone, and the
  workflow gained a fail-fast preflight for the token.
- **`check:error-docs` and `lint` join `release:verify`.** `lint` was in CI but
  not in the release gate, so a release could be cut with a lint error that only
  surfaced on the PR. That is exactly what happened to the first push of this
  one.

## [0.13.0] - 2026-08-25: the implementation gets checked

Minor rather than patch for two reasons: there are new public exports
(`getErrorDefinition`), and two type declarations were widened. Nothing was
narrowed and no runtime behaviour was removed, so an upgrade from 0.12.4 should
be uneventful.

The theme is that the framework's own code was not being checked. `tsconfig.json`
only ever included `packages/*/*.d.ts` — its own comment said so — so all 106
implementation files had no static analysis, and until this release the repo
shipped `eslint-plugin-what` while having no ESLint config of its own. Turning
both on found real defects. So did running the stress tests, which no script
and no workflow had been executing.

### Fixed

- **`__setDevToolsHooks()` no longer crashes on a partial hooks object.**
  Fourteen call sites read `if (__DEV__ && __devtools) __devtools.onSignalCreate(sig)`,
  guarded on the object but never on the method. Installing a single hook — the
  obvious way to observe one kind of event, and exactly what `trackSignals()`
  builds when no devtools are present — made the next `signal()` throw
  `TypeError: __devtools.onSignalCreate is not a function`.
- **`trackSignals()` actually tracks signals.** It previously missed transitive
  reads through computeds and reported writes it should not have.
- **`VNodeChild` accepts a vnode with typed props.** `VNode<P>` is invariant in
  `P`, and `VNodeChild` referred to the default `VNode<Record<string, any>>`, so
  `h('div', {}, h('h1', { style: '…' }, '404'))` did not typecheck and neither
  did passing that tree to `mount()`. This never affected JSX authoring —
  `jsx()`/`jsxs()` return the default `VNode` — but it did affect what-router,
  the other packages that build vnodes with `h()`, and anyone calling `h()`
  directly in TypeScript.
- **`mount()` declares the `DocumentFragment` container it always accepted.**
  what-react mounts into a detached fragment on purpose; the declaration said
  `string | Element`.
- **`useDebugValue(value)` matches React's arity.** It was a zero-argument stub
  that every caller, including this package's own selector store, violated.
- **`what_search` no longer throws on a non-string query.**
- **The CLI dev and preview servers handle a request with no URL.**
- Eight stale assertions inside the stress tests, which had been failing on
  `main` unnoticed because nothing ran them.

### Added

- **Every error the framework throws now carries an `ERR_*` code.** 17 throw
  sites across what-server, what-react, what-text, what-isr, the compiler, the
  CLI and the MCP server. The catalogue in `packages/core/src/errors.js` grew to
  30 entries, each with a severity, a suggestion and a worked bad/good example.
  Messages are unchanged.
- **`getErrorDefinition(code)`** resolves a code to its catalogue entry, and
  `classifyError(err)` now consults `err.code` before falling back to matching
  on the message. A throw carries only its code so that the catalogue does not
  reach the client bundle; this is how the suggestion is recovered.
- **Type declarations for `eslint-plugin-what` and `what-text`**, which were
  both programmatically imported and shipped without any.
- **what-core's cross-package internals are declared** (`_isAriaAttr`,
  `_beginComponentSSR`, `_endComponentSSR`, `_mapArrayToArray`,
  `__installServerContextStorage`, `_setTextInsertHook`, `_$createComponent`).
  They are `@internal` and carry no compatibility promise, but they cross
  package boundaries, so a rename should be caught.

### Changed

- **`what-mcp` is frozen at 0.12.4 and no longer republished.** It is deprecated
  in favour of `what-devtools-mcp` and was being version-bumped on every release,
  which made an abandoned package look maintained.

### Repository

None of this changes the published packages, but it is why the fixes above were
findable:

- `typecheck:src` — `allowJs` + `checkJs` + `strict` over all 106 implementation
  files in all 14 packages
- `lint` — the framework passes its own ESLint rules
- `check:error-codes` — every `ERR_*` literal thrown anywhere is catalogued
- `test:stress` — the six stress-test files nothing was running
- the packed-consumer typecheck now exercises the shapes a user actually writes
- `ARCHITECTURE.md`, CODEOWNERS, issue and PR templates, `CODE_OF_CONDUCT.md`
- `CONTRIBUTING.md`'s error-code section described a `WF-XXXX` scheme that does
  not exist anywhere in the repository; it now describes the real one
- shared test helpers (`test-utils/`), replacing hand-rolled JSDOM setup in 66
  files that disagreed about which globals to install

## [0.12.4] - 2026-08-15: everything the documentation said was broken, and several things it did not

### Read this before upgrading

This is a patch release, but five of the fixes change behaviour you may be
relying on. None is a gratuitous change: in each case the old behaviour was the
defect. They are collected here so an `npm update` does not surprise you.

- **`zodResolver` and `yupResolver` now rethrow** anything that is not a
  validation error. They used to swallow it and report the form as VALID, which
  is why this release exists. If a schema of yours throws (a mis-built schema, a
  failed fetch inside an async `.refine()`), submission now fails loudly where it
  previously went through. That is the point, but it is a change.
- **`refetch()` now issues a request even inside `staleTime`.** It previously
  returned the cached value. An explicit refetch should refetch, but a component
  calling it on a timer will now do real work.
- **Type declarations were corrected to match the runtime**, so code written
  around the WRONG declarations will now fail `tsc`: `useState`'s first element
  is a signal accessor and not a `T`, `batch` returns undefined, `useMemo`
  returns a computed accessor, and `useReducer`'s state shape changed. Runtime
  behaviour is unchanged; only the types moved.
- **`enableScrollRestoration()` now restores a saved position on ordinary
  forward navigation**, not just on back/forward. A nav-bar link back to a page
  you scrolled earlier lands where you left it rather than at the top. Hash links
  still win over a saved position.
- **`<Radio>` writes its own `value`** instead of a boolean, and a `<Radio>` with
  no `value` now dev-warns and renders unregistered instead of writing the DOM
  default `"on"` and rendering the whole group checked.

Twenty-eight correctness fixes, all found by one technique and all kept honest by
another.

The technique that found them: reading every code sample on whatfw.com and then
RUNNING it. The docs describe what the framework is supposed to do, so each place
the docs were "wrong" was equally likely to be a place the framework was wrong.
That produced the first six fixes directly. It also produced a list of things the
docs had to describe as permanent limitations, because the audit's job was to be
accurate and the framework genuinely did not do them: `<For fallback>` silently
dropped by the compiler, `useQuery({ enabled: false })` permanently dead,
`generateStaticPage` unable to render any component with a hook, `Radio` exported
and inert, `cssTransition` never settling, `zodResolver` silently passing every
invalid form under Zod 4. That list became this release.

The technique that kept it honest: every fix was verified by an independent pass
whose instructions were to REFUTE it by running it, not to read it. That pass
rejected five of eleven groups. Several fixes were worse than the bugs they
closed. `useRovingTabIndex` located items by an id that `hydrate()` renumbers, so
with two islands on a page keyboard focus jumped out of the widget the user was
in and into an unrelated one. `clearCache()` wiped shared data but could not
reach the per-hook status signal, turning a stale render into a TypeError on
logout. A reactive `enabled` gate aborted an in-flight explicit `refetch()` and
resolved its promise with `undefined`. Boundary hydration desynced the cursor and
put a second copy of the trailing element on screen. Every one of those was
demonstrated with a public-API reproduction, repaired, and re-checked by a third
pass whose specific job was to confirm the repair had not quietly regressed to
the original bug in order to kill the regression.

The general lesson is in that paragraph rather than in any individual fix: a test
that asserts on the DOM cannot see an inserter leak, a type test written to the
fix passes for any fix, and a hydration test with no trailing sibling structurally
cannot detect a cursor desync. Four of the defects below shipped originally
because the test that should have caught them was shaped like the bug.

### Fixed

- **SSR emitted a function's source code into attributes.** `renderAttrs`
  skipped event handlers and then `String()`d whatever was left, and a function
  stringifies as its own source. So the documented way to make an attribute
  reactive, `<span className={() => theme()}>`, server-rendered as
  `class="() =&gt; theme()"`. The real class was absent from the HTML, so CSS
  keyed on it did not apply for crawlers or no-JS visitors, and hydration then
  replaced it, so a browser devtools pane showed the correct value and hid the
  problem. what-router's `<Link>` hit this on every link, since it always passes
  a thunk as `class`. Function values are now resolved the way every client path
  already resolved them.

- **`<ErrorBoundary>` did not catch on the server.** It has no server branch, so
  the marker vnode fell through to the generic element renderer and a component
  that threw during SSR propagated straight out of `renderToString` and
  `renderToHydratableString`, taking down the entire page response. The one
  construct whose whole purpose is to stop a subtree failure from becoming a page
  failure did nothing at all server-side. It now renders its fallback while the
  rest of the page continues. A thrown thenable still passes through to the
  nearest `<Suspense>`, because a suspended resource is not an error.

- **Boundary marker tags leaked into the HTML.** The same missing branch emitted
  a literal `<__errorBoundary>` element on all three server paths, and
  `<__suspense boundary="[object Object]" fallback="[object Object]">` on the
  hydratable path, along with the boundary's internal props stringified into
  attributes. Both now render their subtree and never themselves.

- **`<Portal>` server-rendered its contents inline under a DOM shim.** Portal is
  client-only by design and returns `null` when there is no `document`, but that
  guard is environmental rather than a server check, so SSR under jsdom or
  happy-dom sailed past it and produced
  `<__portal container="[object HTMLDivElement]">` with the portal's children
  emitted at the portal's own position instead of its target. It now renders
  nothing on the server either way, so a DOM shim cannot change the output.

- **`data-hk` was emitted once per component rather than once per element.**
  Every component injects the attribute into the first element of its own output,
  and a component that returns a component resolves to the SAME element at every
  level, so `Outer -> Middle -> Inner -> <p>` produced
  `<p data-hk="h0" data-hk="h1" data-hk="h2">`. A duplicate attribute is invalid
  HTML and browsers silently keep only the first. This is the most ordinary
  composition there is, so it affected essentially every server-rendered page.

- **The compiler emitted a key function with an unbound variable.** `key={i}`,
  the pattern the framework's own tutorial taught, compiled to
  `{ key: t => i }` with `i` free, because the key is hoisted out of the map
  callback and receives only its first parameter. The failure was the quiet kind:
  the list rendered correctly once, then the first update threw
  `ReferenceError: i is not defined` inside the reconciler's effect, the effect
  error handler swallowed it into a single `console.error`, and the list stayed
  frozen on its initial contents for the rest of the session. The compiler now
  detects a key it cannot reach (the index, or any variable declared inside the
  callback) and falls back to positional reconciliation. That is also the
  semantically correct answer: a key derived from the index IS the position, so
  it carries no identity across an update.

  A bare `key={i}` is silent, because it is a deliberate statement that position
  is identity and positional reconciliation is exactly that, so there is no edit
  that would improve the output. Anything that only PART-uses the index warns,
  because those look like a stable composite identity and are not:
  `key={`${item.type}-${i}`}` changes the moment a row moves. A key built from a
  variable declared in the callback body warns for the same reason it used to
  crash.

- **`zodResolver` silently disabled validation under Zod 4.** Zod 3 exposed the
  issue list as both `.issues` and a legacy `.errors` alias; Zod 4 dropped
  `.errors`. The resolver read `.errors` alone, collected nothing, returned an
  empty error map, and `handleSubmit` reads "no errors" as VALID, so every
  invalid form submitted. No test in CI could catch it: the repo only resolves
  zod 3.25.76, transitively, through devtools-mcp. Two adjacent holes went with
  it: anything thrown that was not a `ZodError` was swallowed and reported as
  zero errors, and a symbol path segment threw inside `path.join('.')` and
  discarded every issue in the list. `yupResolver` had the same non-validation
  hole. Every resolver now reports errors or rethrows. None can answer "no
  errors" because it failed to understand its own library.

- **`Radio` was exported and completely inert.** Its change handler called
  `registered.onInput`, a key `register` never defines, so nothing was ever
  written; it registered untyped, so it would have stored a boolean for a group
  sharing one field; and its `checked` was a one-shot read, which never updates
  because components run once. Fixing it surfaced that spreading a registration
  clobbers a caller's `onBlur`/`onFocus`, and that `setProp` keys listener
  bookkeeping by event NAME so a caller's `onChange` died against the
  registration's `onchange`. Handlers now compose.

- **`useQuery({ enabled: false })` had no working form at all.** `enabled` was
  captured once, `refetch()` was gated by the same check, and `status()` stayed
  `'loading'` forever, so a disabled query was indistinguishable from a loading
  one and the button-click-to-fetch pattern was unreachable. `enabled` now takes
  a boolean, signal or thunk; an explicit `refetch()` is ungated and cannot be
  cancelled by an unrelated re-render; a disabled query reports `idle`.

- **`clearCache()` permanently detached every mounted component.** It emptied the
  Maps while live components held the old signal objects, contradicting the
  documented promise that components sharing a key share one set of signals. It
  now resets in place, moving status and data together, clears
  `useInfiniteQuery` data, and drops rather than nulls a module-scope query's key.

- **`useInfiniteQuery` ignored every base option.** `enabled`, `staleTime`,
  `select`, `retry` and `onSuccess` fell into an unused rest parameter, it never
  joined the shared cache despite computing a normalized key, it had no error or
  status surface, and it duplicated `initialPageParam` in `pageParams`.

- **The ARIA prop helpers froze on the first read.** `buttonProps()`,
  `panelProps()`, `itemProps()`, `checkboxProps()` and `getItemProps()` returned
  plain objects built from an eager signal read, so the spread form every reader
  reaches for snapshotted the ARIA state at mount. An accordion's `aria-expanded`
  never changed. They now return accessor-valued props, and every enumerated
  value is emitted as the string `"true"`/`"false"`: a raw boolean renders as
  `aria-expanded=""` or drops the attribute, and neither is "false" to a screen
  reader.

- **`useRovingTabIndex` never moved focus**, which is the entire point of the
  WAI-ARIA pattern it is named after, and its container hard-coded
  `role="listbox"` over whatever the caller wrote. `focusItem()` is now
  bounds-checked and `focusIndex` is clamped when a dynamic count shrinks: both
  previously left every item at `tabindex="-1"`, dropping the widget out of the
  tab order entirely.

- **`cssTransition()` never settled.** It asks for a reflow READ from inside a
  WRITE, and `flushScheduler` drained reads before writes and cleared its
  `scheduled` flag last, while `schedule()` short-circuits while that flag is
  true, so the read landed in an already-drained queue with no frame armed. Fixed
  in the scheduler, because scheduling from within a flush is a property it
  should have regardless of the caller: leftover work arms another frame.

- **An `<ErrorBoundary>` or `<Portal>` lost its subtree on hydration.**
  `hydrateNode` had no branch for the marker tags, so a boundary anywhere in a
  server-rendered tree warned `expected <__errorBoundary>, got P` and dropped its
  children. Boundary end markers are on `claimNode`'s skip list so a cursor
  desync cannot destroy one.

- **`spread()` dropped `ref` on the compiled path.** Unlike `applyProps` and
  `setProp`, which both special-case it, `spread()` had no `ref` branch, so a ref
  landed in the reactive-prop branch and was invoked with NO ARGUMENT. Every
  `{...register(...)}` spread silently lost its ref.

- **`generateStaticPage` could not render a component that used a hook.** It
  called `page.component(data)` bare, outside the component frame
  `renderToString` establishes, so `useState`, `useSignal`, `useEffect`,
  `useMemo`, `useRef`, `onMount` and `Context.Provider` all threw. It was
  presented as the static-generation entry point while being unusable for most
  real pages.

- **A defaulted `children` prop rendered on the client but not the server.**
  `dom.js` passes `undefined` for a childless component so a JS default parameter
  applies; all three server call sites passed `children: vnode.children`, and
  `[]` is defined. `SkipLink` was the visible case, shipping a server-rendered
  link with no accessible name, a WCAG 2.4.4 failure.

- **`useLoaderData()` took the client path during a real server render.** It
  branched on `typeof document === 'undefined'`, so under jsdom or happy-dom it
  returned the stale hydration payload instead of the loader's result. Same
  defect class 0.12.0 fixed for `renderToString`.

- **`<Form>`'s dev warning was false.** It told developers `csrfToken` is passed
  to loaders. It was not, on any stock path, so following the runtime's own
  advice shipped a form with an empty token and a silent 403 on the no-JS
  submit. The token is threaded where it is legitimately available and the
  warning says when that is. It is deliberately NOT invented for a cached
  response, because cached HTML is shared between visitors.

- **A guarded JSX arm was hoisted out of its guard.** `{cond() && <p>{cond().message}</p>}`
  evaluated `cond().message` unconditionally at mount and threw, and so did the
  ternary form. That is the idiomatic React shape.

- **`<Show>` did not make its static children lazy when compiled.** Children were
  built alongside the enclosing component with their bindings running
  synchronously, so `<Show when={user}><p>{() => user().name}</p></Show>` threw
  when `user` was null. The same JSX was already correct uncompiled.

- **The compiler silently discarded `fallback` on `<For>`.** Its attribute loop
  read only `each` and `key` and emitted no diagnostic, while the runtime `For`
  implements it, so upgrading a buildless app to the Vite compiler lost its empty
  state with nothing on the console.

- **`extractPageConfig` silently returned `{ mode: 'client' }` for valid
  configs.** It quoted bare keys with a regex over the whole matched object, so a
  colon inside a string value corrupted `vary: ['cookie:theme']` into invalid
  JSON, and it stripped `//` comments AFTER collapsing trailing commas. Both
  failures were silent, and that config is what `what generate` reads, so a route
  that legitimately declared `vary` was quietly skipped by static generation.

- **`enableScrollRestoration()` could not restore a position.** Three writers
  disagreed about the stored shape and the key, so the restore effect handed
  `window.scrollTo` an object, which coerces to NaN and jumps to the top. A URL
  with a hash now reaches its anchor even when a position is saved for that exact
  URL, so clicking the same `#install` link twice lands on the section both
  times.

- **Type declarations contradicted the runtime.** `useState`'s first element is a
  signal accessor, not a `T`. `batch` returns undefined. `ActionOptions` omitted
  `revalidateTags` and `timeout`, both of which the runtime reads, so the
  documented working call failed excess-property checking. `pollInterval` was
  declared on `PageCacheConfig` and read by nothing.

### Known limitations, unchanged

- `<Suspense>` still does not hydrate. `hydrateNode`'s component branch swallows a
  thrown thenable instead of suspending, so a `lazy()` child whose chunk has not
  landed, which is always true on a real first load, never flips `loading`.
  `<ErrorBoundary>` and `<Portal>` hydration are fixed; Suspense is not.
- There is still no keyed reconciliation on the uncompiled runtime path, and no
  portable spelling for a keyed `<For>`: compiled keyed mode passes a signal
  accessor and uncompiled passes the raw item.
- There is still no cross-instance ISR regeneration lock, so with the Redis store
  and N instances, N concurrent regenerations of the same key can run.
- `renderToStream` still runs `useEffect` bodies on the server while
  `renderToString` suppresses them.

### Changed

- The bundle-size gate accepted any claim between 80% and 100% of the ceiling,
  a band wide enough to hide the exact drift it existed to catch: all three
  size claims in the repo still read "~5.6 KB" long after the bundle measured
  6.37 KB, and all three passed. The floor is now 95%, and the claims are
  corrected.
- `scripts/bump-version.mjs` now moves the What dependency ranges in every
  non-workspace manifest, not just `docs-site`. A caret range on a 0.x version
  pins the MINOR, so the twenty-odd apps under `examples/` reading
  `"what-framework": "^0.6.0"` installed a framework six minor releases old, and
  `sites/react-compat` and `sites/playground` had each frozen at whatever was
  current the day they were written. `file:` links and `*` are left alone.

### Added

- `docs-site/scripts/check-api-refs.mjs`, run as a `prebuild` gate: every
  `import { ... } from 'what-*'` in the documentation is checked against the
  real runtime exports, so a page cannot go on teaching an export that no longer
  exists. Entry points are discovered from each package's own `exports` map
  rather than hand-listed.
- whatfw.com now has a 404 page. Any unmatched path previously returned Vercel's
  raw platform error, with no nav, no search, no link home and none of the site's
  styling, which is the single most likely error state on a docs site.

## [0.12.3] - 2026-08-09: SSR could not render a component that used a hook, and hydration was discarding client state

Twenty-two correctness fixes across SSR, hydration, the compiler, the router and
the query layer. They were found the same way, and it is worth saying how,
because it is the reason there are twenty-two: by building four real
applications and driving them in a real browser, then adversarially reviewing
each round of fixes, then fuzzing the result.

Almost every one needed two features **combined** to reproduce: SSR *and* a hook;
SSR *and* hydration *and* a toggle; a query key *and* a signal *and* an
invalidation. The 1,900-test unit suite covers each of those alone and was fully
green through all of them.

**If you server-render, upgrade. If you use the compiler, upgrade.** Several of
these are visible on the first page load of an ordinary app; one means whole
categories of component could not be server-rendered at all; and three exist
only on the compiled path, which is the recommended one. The storefront app is
hand-written and uncompiled, the admin dashboard is a compiled Vite SPA, and
putting the compiler in the loop exposed a second set of bugs that no amount of
reviewing the first set would have reached.

A note on how the hydration fixes were verified, since three consecutive rounds
of hand-written fixes each closed the case in front of them and left the class
open. A differential fuzz now generates 400 random trees, server-renders each
with one set of values, hydrates with a different set, and asserts the result is
identical to a client-only render. Scored against the same trees: **0.12.2 under
browser conditions diverged on 186 of 400; this release diverges on 0.**

### Fixed

- **No component using a hook could be server-rendered.** `renderToString` called
  the component function directly, with nothing on the component stack, so every
  hook that resolves a context threw: `useState`, `useSignal`, `useComputed`,
  `useEffect`, `useMemo`, `useCallback`, `useRef`, `useReducer`, `onMount`,
  `onCleanup`, and `Context.Provider`. One of them anywhere in the tree and the
  page failed to render at all. This was not a hydration warning or a degraded
  render: `renderToString` threw. All three server paths
  (`renderToString`, `renderToHydratableString`, `renderToStream`) each had their
  own copy of the bare call. Components now run under a real context, which stays
  open while the subtree renders so `useContext` resolves through it, and is
  marked disposed on the way out so no `useEffect` body or `onMount` callback
  ever fires on the server.
- **A compiled keyed list rendered empty on the server and crashed hydration.**
  `.map()` with a `key` prop, and `<For>`, lower to a mapArray *inserter*, a
  function taking `(parent, marker)` rather than a thunk. Neither SSR nor
  hydration had a branch for it, so both called it with no arguments. On the
  server the throw was swallowed and the container rendered **empty**: a
  compiled app served HTML with no list rows in it. On the client the same throw
  escaped `hydrate()`, so the **whole page** stopped hydrating and stayed inert.
  This is the ordinary shape for a compiled app, whose server HTML comes from an
  uncompiled render and whose client bundle is compiled.
- **A reactive region lost its owning component on every re-run.** The effect
  behind `{() => ...}` re-runs with the component stack unwound, so anything it
  built after the first paint had no owner. `useContext` fell through to the
  context **default** for everything rendered after a state change, and an
  `<ErrorBoundary>` stopped catching throws from components created by an inner
  region. `dom.js` had this fix; `render.js`'s `insert()`, the path the compiler
  emits for every reactive expression, did not, so it was broken for exactly the
  users on the recommended build setup. Both are correct on first paint and only
  break once the app is interactive.
- **The compiler called every destructured prop as if it were a signal.**
  `function Badge({ label })` with `<span data-label={label}>` compiled to
  `setAttr(el, 'data-label', label())` and threw `label is not a function` on any
  ordinary string prop, rendering nothing for that component and everything under
  it. The same identifier as a *child* compiled uncalled, so the two positions
  disagreed inside one element. Props now pass through uncalled; the runtime
  setters already resolve a function value reactively, so an accessor prop stays
  reactive and a real `signal()` is still auto-invoked.
- **Hydration threw away the client's value in every browser.** Correcting a text
  mismatch lived inside the dev-only warning branch, and "dev mode" was decided by
  reading `process.env.NODE_ENV`, which no browser has. The check was therefore
  false in the only environment where hydration runs, and the correction never
  happened: the server's text stayed on screen until some later write happened to
  touch that node. Anything the server cannot know rendered stale, so a cart
  restored from `localStorage` showed 0 items, a saved theme showed the default,
  a relative timestamp showed the build time. It self-heals on the next write,
  which is why it reads like a broken store rather than a hydration bug. The
  correction is now unconditional; only the warning is dev-gated, and the dev
  check now uses `__DEV__`, which resolves correctly in a browser.
- **A hydrated `<Show>` (any reactive region) lost its position on the first
  toggle and stopped updating on the second.** The client render path wraps every
  reactive function child in `<!--fn-->` / `<!--/fn-->` markers; the hydration
  path created none. Without a marker, `reconcileInsert` had no insertion point
  and appended to the end of the parent, so a region flipping content jumped to
  the bottom of its container. And the effect's disposer was attached to the
  *content* node, so removing that content disposed the effect and the region
  went dead. Client-only rendering was always correct, which is why nothing
  caught it. Hydration now creates the same markers, keeps the hydration cursor
  aligned, and hands the end marker to `reconcileInsert`.
- **`enhanceForms()` could not talk to `/__what_action`.** `<Form>` emits
  `data-enhance`, and the enhancer posted a `FormData` object, which is
  multipart. The action endpoint parses `application/x-www-form-urlencoded` or
  JSON and nothing else, so the body failed to parse, the `_action` field went
  missing, and every enhanced form answered 400. The no-JS path kept working, so
  the feature looked healthy wherever it was tested with scripting off. Enhanced
  posts now use the same encoding as the plain submit they replace.
- **A `<Form>` inside a cached page could never submit.** The enhancer refused to
  post whenever the page had no `<meta name="what-csrf-token">`, but `static` and
  `hybrid` pages are shared between visitors and deliberately carry no per-visitor
  token. Token recovery now falls back meta -> the form's own hidden field ->
  the `what-csrf` cookie.
- **A query went permanently deaf to `invalidateQueries()` after its first
  refetch.** `useQuery` and `useSWR` subscribed to their key once, *outside* the
  effect that fetches, while that effect's cleanup unsubscribed. The effect
  re-runs whenever the query function reads a changed signal, which is the entire
  point of a reactive query key, so the first reactive refetch dropped the
  subscription and never restored it. The first invalidation, before any refetch,
  works, which is why a test that mounts a query and immediately invalidates it
  passes. The subscription now lives inside the effect.
- **Every fetch pinned the Node event loop for five minutes.** The cache-cleanup
  `setTimeout` was not unref'd, so any process that ran one query stayed alive for
  a full `cacheTime` after its work finished. It is opportunistic housekeeping and
  is now unref'd.
- **Nested reactive regions interleaved instead of nesting.** Hydration claims the
  inner content first, so an inner region's markers went in first and the outer
  region's start marker landed *inside* the inner pair. Switching the outer arm
  then removed the visible content but neither the inner markers nor the inner
  effect: the orphaned effect kept rendering into a region that was switched off,
  and its output came back doubled when the outer arm returned. `<Show>` wrapping
  `<Show>` or `<For>` is the canonical shape for this. A region now opens its
  marker before its value is hydrated, and owns everything between its markers.
- **A region that rendered nothing lost its position permanently.** `<Show>` with
  no fallback, or `{cond && <X/>}`, claims no node during hydration, so both
  markers were appended to the end of the parent. When the condition later
  flipped, the content appeared below every following sibling, forever, with no
  warning.
- **Empty reactive text destroyed its next sibling.** A reactive child rendering
  `''` claimed the following node, found an element where it wanted text, and
  replaced that element with an empty text node. The server's real markup was
  discarded and every later sibling shifted, cascading a warn-and-recreate through
  the rest of the parent: an `<input>` the visitor had already typed into was
  replaced and lost its value. An empty string now claims a text node if one is
  there, and claims nothing otherwise, so it can never consume a non-text
  sibling. The bogus "expected text node" warning that came with it is gone too.
- **Hydration left server markup on screen that the client never claimed.** The
  flip side of the above: a region that is empty on the client and was *not*
  empty on the server correctly refuses to claim that content, and so had nothing
  to remove it. No effect owned it and no update could reach it, so the server's
  signed-in header simply stayed visible to a signed-out visitor, underneath the
  region meant to replace it. Hydration now removes unclaimed nodes *after* the
  walk finishes, when anything unclaimed is unreferenced by definition, and never
  during it. Excluded, because the walk does not own them: an element whose
  client tree declares no children (this is how an island keeps the server HTML
  it will hydrate later, and how a `mode: 'static'` island keeps its content
  forever), `dangerouslySetInnerHTML` payloads, and `<body>` / `<html>` at the
  root, where the scripts and hydration payload live.
- **Every inline SVG went blank on hydration.** `nodeName` is uppercased for HTML
  elements but case-preserved for everything else, so an `<svg>`'s `nodeName` is
  `svg` and could never equal `tag.toUpperCase()`. Every server-rendered SVG
  failed to match, warned `expected <svg>, got svg`, and was destroyed, then
  rebuilt with `document.createElement`, which lands in the XHTML namespace and
  does not render as SVG at all. The comparison is now case-insensitive, and the
  mismatch fallback goes through the same `createDOM` path a client-only render
  uses, so a rebuild is namespace-correct and sets attributes rather than
  properties.
- **A component disposed itself the first time its own root updated.** A hydrated
  component's context is anchored to a DOM node so disposal can reach it. When
  the component's root is a reactive region, that node is the region's *content*,
  which the region replaces on its first update, taking the whole component
  context with it: every effect, cleanup and `onCleanup` died while the component
  was still mounted. A region root now anchors to the parent element instead.
- **A region could never remove content it created during hydration.** When the
  server rendered nothing and the client renders something, the content is
  created rather than claimed, and the mismatch fallback appended it past the
  hydration cursor. The region's end marker then landed *before* its own content,
  so the region owned nothing: switching the condition off left the content on
  screen permanently. The fallbacks now insert at the cursor and advance it.
- **`enhanceForms()` ignored the form's `enctype`, silently dropping file
  uploads.** Fixing the multipart-by-default bug above overcorrected into
  urlencoded-always, which meant a form that correctly declared
  `enctype="multipart/form-data"` posted without its file bytes. Encoding now
  follows the form's own `enctype`, as the browser does.
- **`enhanceForms()` leaked the CSRF token cross-origin, and broke on ordinary
  forms.** A form whose action pointed at another origin was handed this
  visitor's double-submit token; it is now only ever sent same-origin, and a
  cross-origin form is no longer blocked by our token policy. A GET form
  serialized its fields and then discarded them, fetching a bare URL. A field
  named `method` or `action` shadowed `form.method` / `form.action` with the input
  element itself (`HTMLFormElement` is `[LegacyOverrideBuiltIns]`), throwing after
  `preventDefault()` so the submit did nothing at all: no request, no error event,
  no native fallback. The submitter button's `name`/`value` was never sent, so a
  multi-button form could not tell the server which button was pressed. Newlines
  in text fields now normalize to CRLF, matching what a plain submit sends.
- **`invalidateQueries()` was answered from the freshness window.** A query with a
  `staleTime`, or a `useSWR` inside its default 2s `dedupingInterval`, returned
  cached data instead of refetching. Invalidation means "this data is wrong now",
  which is the one caller that must never be deduped. Ordinary reactive refetches
  still dedupe.
- **`invalidateQueries()` opened one request per subscriber.** "Dedupe window"
  named two different mechanisms sharing one map. Bypassing the *freshness*
  window on invalidation is right; bypassing request *coalescing* is not, because
  every component reading a key subscribes separately, so one call arrives at N
  subscribers and the in-flight map is what collapses them into a single fetch.
  Four components on one key issued four concurrent requests whose responses
  raced to write the cache. Invalidation now bumps a per-key epoch before waking
  anyone: siblings coalesce, and a request that started before the invalidation
  can never answer it. The epoch is a counter rather than a timestamp because
  `Date.now()` has 1ms resolution, and the tie was reachable.
- **Every guarded route logged a false redirect cycle in Chromium.** One guarded
  deep link produced 25 `[what-router] Redirect cycle detected` errors and a
  flash of the redirect-loop screen. `navigate()` sets `_isNavigating`
  immediately but defers the URL write into `document.startViewTransition`, and
  the router's matching reads `_isNavigating`, so the flag flip re-ran the match
  against the still-old URL and counted the same hop twice. The detector then
  cleared the navigation state mid-navigation. A redirect to a target that is
  already pending is now recognized as a re-match of the same hop.
- **An interrupted view transition surfaced as an uncaught page error.**
  `navigate()` awaited only the transition's `.finished`, leaving the `.ready`
  rejection unhandled, so two navigations in quick succession produced
  `pageerror: Transition was skipped` in any error reporter the app had
  installed, for a navigation that actually succeeded.
- **Polling intervals and retry timers kept Node processes alive.** `refetchInterval`
  and `refreshInterval` armed intervals that are never cleared outside a component
  lifecycle, so an SSR render leaked one per render and kept calling the query
  function after the HTML had been sent. Those, and the retry-backoff timer, are
  now unref'd, and each query keeps a single cleanup timer instead of arming a new
  one per fetch.

### Changed

- **`enhanceForms()` now navigates after a followed redirect.** The action
  endpoint answers 303, so the enhanced path lands where the unenhanced one
  would. Navigation is same-origin only: a native submit would follow an off-site
  redirect, but a framework default that lets a server move the page to another
  origin is not one worth having. Call `preventDefault()` on the `form:response`
  event to keep the page put and handle the response yourself.

### Added

- **An application smoke suite (`npm run smoke:apps`).** Real, demoable
  applications, driven in a real browser, run against either the workspace source
  or the **published** packages (`npm run smoke:apps:npm`). The published mode is
  the direct answer to the 0.12.0/0.12.1 packaging defects, which were invisible
  to every workspace test by construction. A capability contract fails the run
  when a framework capability has no app covering it, or when an app claims a
  capability that no passing check ever reported. Wired into `release:verify` and
  CI. See `smoke/README.md`, and `smoke/FINDINGS.md` for the full diagnosis behind
  every fix above.
- **A differential hydration fuzz** (`hydration-parity-fuzz.test.js`). 400
  generated trees, each server-rendered with one set of signal values and
  hydrated with a different set, asserted identical to a client-only render of
  the same tree. It knows nothing about markers or cursors, so unlike a
  hand-written case it cannot be satisfied by a narrow fix. It is what closed
  this bug class, after three rounds of hand-written fixes had not.

### Known gaps (not fixed here)

- `renderToString` still emits no `<!--fn-->` markers for a reactive region, so
  hydration has to infer the boundary of anything that serialized to nothing
  rather than being told it. The inference is now exact enough to score 0/400 on
  the fuzz, but emitting the markers is the durable fix. Deliberately deferred
  because it changes every server-rendered byte. Tracked for 0.13.0.
- `hydrateNode` has no branch for `<ErrorBoundary>` / `<Suspense>` boundary tags
  or for `<Portal>`. Tracked for 0.13.0. (Compiled `mapArray` output was listed
  here in error: fix 18 in this same release added exactly that branch,
  `render.js:1900`.)

- The **runtime** render path has no keyed reconciliation: `dom.js` never reads
  `vnode.key`, so a buildless app rebuilds every list row on each change. Keys
  work only on the compiled path. Tracked for 0.13.0.
- `<For>` passes **raw items** on the runtime path and **signal accessors** on the
  compiled path, so the same JSX behaves differently depending on whether the
  compiler ran. Unifying them is an API decision. Tracked for 0.13.0.

## [0.12.2] - 2026-08-09: what-server node-condition types are actually reachable

0.12.1 published `what-server/node.d.ts` but TypeScript still could not see the Node-only
exports. Two further causes, both now fixed and both now covered by a gate that fails
without them.

### Fixed

- **Export conditions resolve first-match, and `"types"` was listed before `"node"`.** The
  top-level `types` therefore won for every resolver and the `node` condition's
  declarations were unreachable, so `createServer`, `toNodeListener`, `whatMiddleware`,
  `exportStatic`, `createVercelHandler` and `buildVercelOutput` still did not typecheck.
  The `node` condition now comes first. Runtime resolution is unchanged: Node already
  ignored `types` and matched `node`.
- **`what-server/node.d.ts` referenced `node:http`**, which made `@types/node` a hard
  requirement for every consumer of what-server, including browser and edge consumers that
  never touch that entry point. `createServer` now returns a structural `NodeHttpServer`
  interface covering `listen`/`close`/`address`/`on`. The runtime value is still an
  `http.Server`.
- **`hygiene:publish`'s packed-consumer typecheck now imports node-only exports**, so a
  shadowed or unpublished condition fails the gate instead of reaching npm.

## [0.12.1] - 2026-08-09: packaging fix for what-server type declarations

### Fixed

- **`what-server` pointed its `node` export condition at a declaration file it did not publish.** 0.12.0 added `exports["."].node.types = "./node.d.ts"` but left `node.d.ts` out of `files`, so TypeScript consumers resolving the `node` condition (the normal case under `node16`/`nodenext`) got a dangling types path and "could not find a declaration file". JavaScript consumers were unaffected. If you are on 0.12.0 and use TypeScript with what-server, upgrade.
- **`hygiene:publish` now verifies that every `types` path declared anywhere in `exports` is actually in the package tarball**, walking nested export conditions rather than only the top-level key. Nothing caught the above: the workspace resolves the path fine and the failure only appears after a consumer installs. Verified by reintroducing the bug and watching the gate fail.

## [0.12.0] - 2026-08-09: competitive parity, and four headline features that never worked

Correctness work from the 2026-08-09 competitive parity audit. Almost every item here is a
feature that existed, was documented, and did not work.

Minor rather than patch for two reasons: `<Form>` is new public API, and the
`nestedRoutes()` path fix is breaking for anyone who worked around the index-route bug by
linking to the trailing-slash URL. See BREAKING below.

### Breaking

- **`nestedRoutes()` now joins paths on segment boundaries.** An index child previously
  produced `basePath + '/'` (`/dashboard/`), which the base URL never matched. It now
  produces the base itself (`/dashboard`). If you worked around this by linking to
  `/dashboard/`, point those links at `/dashboard`. `{ path: '' }` was already correct and
  is unchanged.
- **Node-only server exports moved to the `node` condition's declarations.** `createServer`,
  `toNodeListener`, `whatMiddleware`, `exportStatic`, `createVercelHandler` and
  `buildVercelOutput` are declared in `what-server/node.d.ts` instead of the root
  `index.d.ts`. TypeScript consumers resolving the `node` condition (the normal case) are
  unaffected; anyone resolving the browser/edge condition no longer sees types for
  functions their runtime never had.

### Added

- **`<Form>`.** The no-JS server-action path already worked, but reaching it meant hand-writing four exact things per form: the endpoint, the `_action` id, the `what-csrf-token` field and the `_redirect`. Misspelling the CSRF field is silent, the POST is simply rejected. `<Form action={createPost} redirect="/">` emits a real `<form method="post">` that submits with JavaScript disabled and is enhanced to a fetch when JS is present. It takes the action function itself, so the id cannot drift.
- **`invalidateQueries(['todos'])` accepts a prefix.** An array key now invalidates everything beneath it (`['todos', 1]`, `['todos', {done: true}]`), matching the shape's obvious meaning. Matching is on segment boundaries, so `['todo']` never matches `'todos'`. Pass `{exact: true}` for the single key.
- **`tsconfig.json` and a `typecheck` gate.** The `.d.ts` files are the only part of this repo TypeScript ever sees, they are written by hand, and nothing compiled them. Typechecking them under `NodeNext` (what a modern `"type": "module"` consumer uses) found 24 extensionless relative imports, which meant importing the framework's types under `node16`/`nodenext` resolution produced errors before a consumer wrote a line of code, plus three island interfaces declared twice. Runs in CI and `release:verify`.
- **Type declarations for 35 exports that had none**, including `hydrate`, `renderDocument`, `renderToStringAsync`, `serializeState`, the CSRF helpers, the action handlers, the deploy adapters and the testing utilities. The type-parity gate is now bidirectional and runs in CI and `release:verify`: it previously caught declarations with no runtime export but never the reverse, so shipped features stayed invisible to every TypeScript user.

### Fixed

- **`nestedRoutes()`'s index child never matched.** `path: basePath + child.path` turned the README's own documented example (`nestedRoutes('/dashboard', [{ path: '/' }, ...])`) into `/dashboard/`, which `/dashboard` does not match, so the documented shape 404s on its own index route. Paths are now joined on segment boundaries, and a base with a trailing slash or a child without a leading one both work.
- **`<FileRouter error={...}>` was declared, destructured, and never used.** A documented public prop that silently did nothing. `FileRouter` also dropped each route's own `loading` and `error` while mapping the file-router format, so neither convention could ever render. Route-level components now win, with the `error` prop as the default.
- **`RouteConfig.error` was typed `Component<{ error: Error }>`** while the runtime invokes it with `{ error, reset }`, so the recovery callback was invisible to TypeScript users.
- **The loading component shown during a navigation belonged to the route being LEFT.** `_url` only commits when the navigation finishes, so while an async guard ran the router still matched the departing route and rendered its `loading:`. A `loading:` declared on the page being navigated TO could never be shown. The destination's now wins, falling back to the departing route's for the case that was already deliberate and tested.
- **`ErrorBoundary` and `Suspense` stopped working the moment an app became interactive.** The reactive fn-child effect re-runs long after the render that created it, when the component stack is empty, so everything it built on a re-run got `parentCtx = null` and the owner chain was severed. The two mechanisms that walk that chain both went blind: `ErrorBoundary` did not catch a throw from any component rendered after a state change (the region simply went blank), and `Suspense` did not see a `lazy()` component reached by a state change, so its pending promise escaped as an uncaught error and the region stayed empty forever. Both worked on first paint, which is why no first-render test caught either. This also blocked route-level code splitting outright: navigating to a `lazy()` route rendered a permanently blank page. The compiled fine-grained path was unaffected; this was the runtime `h()` path, which is what the router itself renders through.
- **The router read bare `scrollX`/`scrollY` globals** in two places while using `window.scrollY` in others. Those only resolve when `window` IS the global object, so any environment that provides `window`/`document` without copying every window property onto `globalThis` (jsdom-based SSR tests, some worker shims) threw `ReferenceError` on the first navigation.
- **`client:*` island directives deleted their own component.** `<Counter client:idle />` rendered an empty marker div on *every* path: the server branch never rendered the component, and the client branch read `hydrated()` once inside a run-once component so the swap-in never fired. Islands now render their HTML on the server and hydrate in place over that exact DOM (verified: the server node is reused, not replaced, and no content is rendered twice). `mode: 'static'` ships HTML and attaches no JS at all.
- **Island children and spread props were dropped by the compiler.** The island branch handed the runtime an empty children array and `continue`d past every spread, so `<Panel client:visible {...cfg}>text</Panel>` lost both its text and every prop in `cfg`. Both now pass through the same children protocol as any other component, with explicit attributes winning over the spread and the directive's own `mode` winning over both.
- **`ref` never fired when hydrating.** `hydrateElementProps` skipped the prop outright, so any component that reached for its own DOM node through a ref got nothing under SSR while working correctly in a client-only render: a bug that only reproduces in production.
- **`aria-*` and `role` were serialized as HTML booleans.** A generic boolean branch ran before the ARIA branch, so `aria-checked={true}` became `aria-checked=""` (not a valid enumerated value) and `aria-checked={false}` removed the attribute entirely, which reads as "unsupported" rather than "unchecked" to assistive technology. The server dropped the `false` case too. Genuine HTML boolean attributes such as `disabled` keep HTML boolean semantics.
- **`useId()` allocated from a process-global counter.** Ids drifted between the SSR pass and hydration and interleaved across concurrent requests, breaking exactly the `for` / `aria-labelledby` relationships the primitive exists to create. The counter is now render-scoped, and `hydrate()` restarts the sequence so the client reproduces the server's ids.
- **SSR ran without a render scope under any DOM shim.** `renderToString` established its render context only when `typeof document === 'undefined'`, which is a proxy for "am I on the server" that is wrong under jsdom, happy-dom or a Workers polyfill. The scope is now established by "no scope yet", which is the actual condition.
- **Array query keys missed the cache from every API except `useQuery`.** `useQuery` joined `['todos', 1]` into a string while `invalidateQueries`, `prefetchQuery`, `setQueryData` and `getQueryData` used the raw value, so they looked up an `Array` object as a `Map` key and silently did nothing. Segments now escape `:`, so `['user', 'a:b']` can no longer collide with `['user', 'a', 'b']` and serve one query's data to another.
- **React elements carried no `$$typeof` brand.** Ecosystem libraries do not duck-type elements: MUI, emotion, styled-components, recharts and react-select all check the brand before treating a value as renderable, so compat elements were classified as plain objects and rendered nothing. `memo`, `lazy` and `Suspense` are branded too. The brand is also what makes elements XSS-safe against JSON injection, since a symbol cannot survive `JSON.parse`.
- **`what-framework/server` and `what-framework/testing` declarations had drifted 45 and 4 exports behind their runtimes.** Both runtimes are pure barrels; their declarations now mirror that with `export * from`, so they cannot drift again. Node-only adapters (`createServer`, `toNodeListener`, `whatMiddleware`, `exportStatic`, the Vercel pair) moved to a `node` condition declaration rather than being promised to browser and edge consumers.
- **The client form enhancer's CSRF error named a meta tag the framework never emits** (`csrf-token` instead of `what-csrf-token`), sending anyone who hit it to add the wrong tag.
- **`what_connection_status` under-reported the MCP tool catalogue by 41%.** The tool agents are told to call FIRST answered with a hand-maintained array of 17 entries while 29 tools were registered. The catalogue is now derived from registration itself, and additionally splits tools by what can answer with no browser attached, which is the distinction that actually costs an agent turns.

## [0.11.8] - 2026-08-09: security, correctness and release-gate remediation

The largest correctness release since 0.10. It closes both CRITICAL and all ten HIGH
findings from the 2026-07-26 product review, the four advertised features that were
broken in shipped code, and the follow-on defects the 2026-08-09 audit found in the
remediation itself. If you are on any 0.11.x, upgrade.

### Security

- **cache: `vary` declared as anything other than an array produced a shared cache key AND `Cache-Control: public`.** `vary: 'cookie:session'`, the most natural shorthand, was treated as an already-resolved map, so the key was built from the declaration string's character indices: one entry for every user. `buildCacheHeaders` independently re-tested `Array.isArray` and emitted `public` at the same time, so both failures pointed the same way and there was no second line of defence. A single `normalizeVaryDeclaration()` now feeds both; it accepts `string` and `string[]` and fails closed on every other shape.
- **cache: `redactVary()` had never actually redacted anything.** `cacheKey()` joined its fields with a NUL byte while `redactVary()` searched for a space, so it found no separator and returned every key verbatim, session token included. This affected the Redis store and the filesystem store equally. The separator is now one constant.
- **cache: the filesystem store never redacted at all**, so it wrote raw session cookies into the entry body and both reverse indexes, three copies per entry with no TTL on the index files.
- **release: the publish workflow ran its browser-backed gates in silently degraded mode.** It never installed Chromium, so on the exact run that ships to npm, 15 browser tests skipped and the scaffold smoke fell back to an HTTP-only marker check, skipping SSR hydration, the server-action round trip and the ISR cache assertion. The run still printed green.

### Changed

- **router: `parseQuery()` returns a null-prototype object.** `route.query` and the object returned by `parseQuery()` are created with `Object.create(null)`, which closes prototype-pollution via a crafted query string (`?__proto__=x`). This is observable: `query.hasOwnProperty(k)`, `query.toString()` and anything else inherited from `Object.prototype` is no longer available on the result. Use `Object.prototype.hasOwnProperty.call(query, k)` (or `k in query`) instead. Reading, spreading, `Object.keys()`, `JSON.stringify()` and destructuring are unaffected.
- **cache: Redis cache keys now store a hash of the `vary` segment instead of its raw value.** Redis keeps key names and set members verbatim, so raw `vary` values (which include session cookies) were readable via `SCAN`, echoed by `MONITOR` and captured in RDB/AOF backups. Path and query stay legible. Existing Redis entries for `vary` routes are keyed under the old scheme and will miss once; they expire on their own TTL.
- **cache: an explicit `revalidate: 0` in a page config is honoured** instead of being coerced to the 60s hybrid default.
- **router: `isSafeUrl()` rejects a backslash in any scheme-less URL**, not only in one starting with `/`. Browsers normalize the backslash to a forward slash, so `\evil.com` resolved off-origin. Allowlisted absolute URLs are unaffected.

### Fixed

- **cache: `revalidate: 0` meant cache forever.** The value propagated correctly and was then turned into `expiresAt: Infinity`, so the one setting a developer reaches for to disable caching did the opposite. An explicit `0` is now immediately stale; an undeclared revalidate on a static route still stays durable.
- **create-what: the full-stack template scaffolded MCP config it never wired up.** It shipped `.mcp.json`, `.cursor/mcp.json` and a CLAUDE.md promising 29 live tools while omitting `what-devtools`, the browser bridge the MCP server talks to, so every live tool reported no browser. It now installs, serves and bootstraps the bridge in dev.
- **devtools-mcp: `what_fix` accepts `errorCode` as well as `error`.** Every CLAUDE.md this project has scaffolded documented `{errorCode}` while the schema only took `{error}`, so the tool the guide tells agents to reach for FIRST returned a validation error. The docs are corrected and the alias is permanent.
- **repo: the root `package.json` version tracks the release again.** It read 0.11.0 while the group shipped 0.11.1 through 0.11.7.
- **core: hydrated components no longer leak.** The hydration path attached the component context to no DOM node, so `disposeTree` could not reach it and every hydrated component leaked its cleanups, `useEffect` disposers and reactive-child effects.
- **core: head dedup keys are escaped before entering a CSS selector.** A key containing selector metacharacters (including the `JSON.stringify` fallback used for a meta with no `name`/`property`) raised `DOMException: Invalid selector` and broke all client head management.
- **cache: the filesystem store reads the pre-0.11.8 reverse-index shape.** The index changed from one JSON array per tag/path to a directory of per-key files with no migration, so after an in-place upgrade `deleteByPath`/`deleteByTag` returned `[]` for pre-upgrade entries while the revalidate webhook still reported success.
- **cache: `revalidatePath()` and `revalidateTag()` no longer reject** when the resolved route cannot be keyed.
- **server: `what-server/islands` ships its type declarations.** `islands.d.ts` was in neither the `files` array nor the subpath's `types` condition.
- **core (types): `Component<P>` may return `null` again.** The narrowing to `() => VNode` made `Show`, `For` and any component that legitimately renders nothing fail typecheck.

## [0.11.7] - 2026-07-16

Patch release. All 14 packages move together to 0.11.7.

### Fixed

- **server: Node request and island state remain isolated across concurrent async rendering without leaking Node built-ins into browser or edge bundles.** `AsyncLocalStorage` now lives behind the Node server export condition; the default server entry stays browser-safe while Node SSR preserves request-local action and island state.
- **compiler: removed server actions no longer survive Vite hot reload.** The action registry now clears IDs owned by an updated or unlinked module before registering its current exports, preventing stale action dispatch after edits.
- **compiler: server action transforms keep stable, collision-resistant IDs and preserve the complete production Node server API.** Browser-bundle and packed-package regressions exercise the same public entry points consumers install.

### Verified

- Node 20 and 22: 1,493 regular tests plus 40 adversarial stress tests.
- Build, all 37 public subpath checks, packed declarations, production smoke, and packed SPA/full-stack scaffold smoke.

## [0.11.6] - 2026-07-11 — runtime `<Show>`/`<For>`/`<Switch>` are reactive

Patch release. All 14 packages move to 0.11.6 together (fixed-group release). One correctness fix (#22) surfaced by production app work, plus release-workflow hygiene (#20, #21). No API changes.

### Fixed
- **core: the runtime `<Show>`, `<For>`, and `<Switch>`/`<Match>` built-ins are now reactive.** When JSX goes through the automatic runtime (`jsxImportSource: "what-framework"` — the standard Vite/esbuild/tsc setup) or a direct `h()` / `_$createComponent()` call, these control-flow helpers are invoked as the `Show()`/`For()`/`Switch()` component *functions* in `packages/core/src/components.js`. Because components run once and never re-execute, these functions read their reactive prop (`when()` / `each()`, or each `<Match>`'s `when()`) eagerly in the run-once body and returned **static** content — so `<Show when={() => authed()}>` rendered once and never advanced when the signal flipped (the classic identity-gate trap), `<For each={() => items()}>` never re-rendered on list change, and `<Switch>`/`<Match when={() => sig()}>` never switched arms. All now return a reactive **thunk**, which `createDOM`'s fn-child path wraps in a fine-grained effect — the same reactive form the fine-grained babel plugin already lowers `<Show>`/`<For>` to. This aligns the JSX pipelines: for `<Show>`/`<For>` the compiler path was already reactive and the runtime path now matches; `<Switch>`/`<Match>` are **not** lowered by the compiler at all, so the runtime path is the only path and the thunk is what makes them reactive in the first place. `<For>`'s empty-list `fallback` and auto-key detection, and `<Switch>`'s fallback + `<Match>` resolution, are all preserved; `.map()` with a `key` prop (or the compiler-lowered `<For>`) remains the keyed-efficient list path. Note: PR #18 fixed a *different* bug (user-written thunks in a component's array child position) and did not touch these helpers, which never emit a thunk into a child position. Surfaced in a fresh 0.11.5 app whose `<Show>` identity gate never advanced.

### Verified
- New regression suite (`packages/core/test/reactive-show-for-runtime.test.js`, 7 cases) drives the runtime path exactly as the automatic JSX runtime emits it (`_$createComponent(Show|For|Switch, ...)`, with `<Match>` as a lazy `h(Match, ...)` marker vnode): `<Show>` flips on a `() => sig()` thunk and on a bare signal accessor; `<For>` re-renders when the list grows/shrinks and honors the empty-list fallback; `<Switch>` flips between `<Match>` arms and to fallback in both directions and reacts to a bare signal accessor; and a plain component with a thunk child updates. Fails on 0.11.5 (6 Show/For/Switch assertions render once and never update), passes now.
- Full suite green (1475 tests) plus the adversarial stress suite (40). Build, `check:size` (within budget), and `test:prod` (built-dist reactivity smoke) all pass.

## [0.11.5] - 2026-07-06 — nullish attribute values render as absent, not the literal string "undefined"

Patch release. All 14 packages move to 0.11.5 together (fixed-group release). One production-surfaced correctness fix, no API changes. Same family as the previously-fixed aria-boolean coercion bug.

### Fixed
- **core: `null`/`undefined` attribute values now mean "no attribute" (React/Solid semantics) instead of stamping the literal string `"undefined"` / `"null"`.** `<button title={maybeUndefined}>` previously rendered `title="undefined"` in the DOM; a `data-`/`aria-` attribute bound to an undefined value rendered `aria-label="undefined"`; and a reactive attribute thunk that returned `undefined` on a later update stamped `"undefined"` rather than removing the attribute. Both client-side `setProp` implementations — `dom.js` (the `h()`/`createDOM` path) and `render.js` (the fine-grained-compiler path, used for spreads and any name the compiler can't statically classify) — passed a nullish value straight through to `el.setAttribute(key, value)` (in the `data-*`/`aria-*`, SVG, and `key in el`/default branches), which coerces `undefined`/`null` to a string. Both now short-circuit a nullish value to `removeAttribute(key)` before those branches (resetting any reflected DOM property first, e.g. `el.title`, so the attribute and property clear together and a later reactive update re-adds cleanly). Legitimate falsy values are unchanged: `0` and `""` still set the attribute (`0` / empty), `false` still removes a boolean attribute, and `on*` handlers are unaffected. The compiler's statically-recognized `data-*`/`aria-*` path (`setAttr`) already removed on nullish; this closes the same gap in the two generic dispatchers. The SSR serializer (`what-server` `renderToString`) already skipped nullish attributes and is now covered by regression tests. Surfaced in production app work on 0.11.4.

### Verified
- New regression suite (`packages/core/test/attr-nullish.test.js`, 22 cases) covers both client `setProp` paths and the SSR serializer: static `undefined`/`null`, `data-*`/`aria-*` variants, a reactive attr transitioning value→undefined→value (removes then re-adds), spreads with nullish values, and the preserved semantics for `0`, `""`, `false`/`true` booleans, and `on*` handlers. Fails on 0.11.4 (13 client-path assertions stamp `"undefined"`), passes now.
- Full suite green (1462 tests) plus the adversarial stress suite. All release gates pass on clean `main`: `hygiene:publish`, `build`, `check:size` (within budget), `test:prod`, `bench:gate`, `smoke:scaffold`.

## [0.11.4] - 2026-07-04 — reactive branch-switch reconciler fix; exports-map CJS-resolve regression; devtools-mcp graceful degrade

Patch release. All 14 packages move to 0.11.4 together (fixed-group release). Three production-surfaced fixes, plus the devtools/MCP prod-leak hardening carried over from Unreleased. No API changes. 0.11.3 shipped an exports-map packaging regression that broke real consumers (see below), so this patch is warranted for that alone.

### Fixed
- **core: a reactive `() => cond ? <Component/> : <element>` thunk that is the direct child of an element no longer stacks copies of the component branch on repeated toggles.** A component realizes to a `DocumentFragment` bounded by comment markers (`<!--c:start--> … <!--c:end-->`). The single-node "replace" fast path in `reconcileInsert` treated that fragment `value` as one node and called `parent.replaceChild(fragment, current)` — but inserting a fragment moves its children into the DOM and leaves the fragment **empty**, so the value stored as the new `current` no longer referenced the real inserted nodes. The next switch away therefore could not find or remove them, and each return to the component branch **appended another copy** (a production dashboard stacked four empty-states). Branches returning a single intrinsic element swapped cleanly via a real `replaceChild`, which is exactly the asymmetry that hid the bug. `DocumentFragment` values (and `current`) are now excluded from that fast path on both sides, so a component branch always flows through `valuesToNodes`, which flattens the fragment to its child nodes and tracks each one for correct removal on the next reconcile. Distinct from the 0.11.3 thunk-in-array-child fix (that covered array child positions; this covers the direct single-value child position) and from the 0.11.2 component-swap fix (that covered `valuesToNodes` tracking; this covers the fast-path bypass of it). Surfaced in production dashboard work on 0.11.3.
- **packaging: every public package export resolves again under `require()` / `createRequire().resolve()`, not only `import()` — fixes a 0.11.3 regression.** In 0.11.3, `what-react`'s subpath exports were rewritten from plain-string targets (which resolve under *every* condition) to conditional objects listing only `types` + `import`, with **no** `require`/`default` fallback. A bare-string export like `".": "./src/index.js"` resolves for both ESM and CJS; a `{ types, import }` object does not — the CJS resolver has no `import` condition, so `createRequire(...).resolve('what-react')` (and `/dom`, `/vite`, `/jsx-runtime`, `/jsx-dev-runtime`) threw `ERR_PACKAGE_PATH_NOT_EXPORTED`, breaking a real consumer's `vite.config` + Vitest, which resolve our packages through Node's CJS resolver. Every public package's conditional exports entry now ends with a `default` condition pointing at its ESM source, so all 37 public subpaths across the 14 packages resolve under `require()` as well as `import()`. (The other conditional-export packages — `what-framework`, `what-core`, `what-router`, `what-server`, `what-isr`, `what-compiler`, `what-text` — never had a `default`/`require` condition either; they are hardened here in the same pass.)
- **devtools-mcp: the Vite plugin no longer crashes `vite dev` when the optional `what-devtools` peer is not installed.** The injected bootstrap does `import { installDevTools } from 'what-devtools'`; with the peer absent, Vite's dev transform could not resolve that bare import and the whole dev server died with a transform error. `what-devtools` is now a formally optional peer (`peerDependenciesMeta`), and the plugin probes for it up front (resolve from the project root). When it's missing, the plugin degrades gracefully — `resolveId`/`load`/`transformIndexHtml` inject nothing and it logs one clear, non-fatal `console.info` ("`what-devtools` is not installed — skipping DevTools/MCP dev injection") — instead of crashing dev.
- **devtools-mcp: the DevTools/MCP client can no longer leak into a production build.** The Vite plugin (`what-devtools-mcp/vite-plugin`) injects a `<script src="/@id/…virtual:what-devtools-mcp/bootstrap">` that installs the devtools client and opens a WebSocket to a local bridge. It was guarded only by `apply: 'serve'`, which excludes it from `vite build` — correct, but a single point of failure: a meta-framework that flattens plugin arrays and re-invokes hooks, a consumer that spreads the plugin into another plugin's returned list, or a config that forgets its own command guard can defeat `apply` and ship the dev-only bootstrap into prod. When that happened on a real deploy, the production page requested `virtual:what-devtools-mcp/bootstrap` (500 in prod) and, with a dev server live on the machine, could follow it to `localhost`. The plugin now also captures the resolved Vite command in `configResolved` and makes `resolveId`/`load`/`transformIndexHtml` no-op whenever `command === 'build'`, and the injected bootstrap wraps its side effects in `if (import.meta.env.DEV)` so that even a directly-imported bootstrap dead-code-eliminates and tree-shakes to nothing in a prod bundle. Net effect: a production build now contains **zero** devtools/MCP code regardless of how the plugin is wired. (The browser client already refused to connect under `import.meta.env.PROD`; it performs no cross-origin navigation.) (PR #19)

### Verified
- New regression test (`packages/core/test/reactive-thunk-branch-switch.test.js`) toggles a direct-child thunk between a bare component and an intrinsic element, a bare component and another bare component, and a bare component and `null`, asserting exactly one copy after repeated cycles (fails on 0.11.3 — orphaned/stacked component fragments — passes now).
- New hygiene guard in `scripts/check-publish-surface.mjs` (run by `hygiene:publish`) exercises `createRequire().resolve()` for every public exports subpath across all 14 packages, so an exports map can never silently drop its CJS entry point again. Verified it fails with `ERR_PACKAGE_PATH_NOT_EXPORTED` against the 0.11.3-style map and passes after the fix.
- New regression test (`packages/devtools-mcp/test/vite-plugin-missing-peer.test.js`) drives `configResolved` with a project root outside the workspace (peer unresolvable) and asserts no injection + one notice + no throw; and, with the peer present, that injection still happens. The prod-build regression suite (`vite-plugin-prod-build.test.js`) — real `vite build`, zero devtools refs, with and without `apply` — still passes.
- Full suite green (1440 tests) plus the adversarial stress suite. All release gates pass on clean `main`: `hygiene:publish`, `build`, `check:size` (within budget), `test:prod`, `smoke:scaffold`, `bench:gate`.

## [0.11.3] - 2026-07-04 — reactive thunk-in-array-child fix; TypeScript declarations (JSX, what-react, what-compiler)

Patch release. All 14 packages move to 0.11.3 together (fixed-group release). No API changes — one reactivity fix plus additive TypeScript declarations.

### Fixed
- **core: reactive `() => expr` thunks passed as a component child or prop are now live wherever they land in a render position.** Previously a thunk only stayed reactive when it was the direct child of an *intrinsic* element (`<div>{() => count()}</div>`). Passed to a component with a sibling — e.g. `<Card><Header/>{() => body()}</Card>` — the compiler lowers the children to an array (`_$createComponent(Card, null, [<Header/>, () => body()])`), so `props.children` is an array and `{props.children}` compiles to `_$insert(el, props.children)`. That array skipped `insert()`'s function/effect branch and reached `valuesToNodes`, which resolved the thunk exactly once (`value()`) with **no** reactive subscription — the child rendered its initial value and never updated, silently. (A single-child thunk worked by luck: `props.children` *was* the thunk, hitting `insert()`'s function branch.) `valuesToNodes` now routes function values through `createDOM`'s reactive fn-child path — a dedicated effect between stable comment markers — so a thunk in an array position updates exactly like one that's the direct child of an element. Event handlers and manually-called render props are unaffected (only functions in a render/child position reach `valuesToNodes`). Surfaced in production dashboard work on 0.11.2.

### Added
- **JSX TypeScript types.** `what-framework/jsx-runtime` and `what-core/jsx-runtime` (and their `jsx-dev-runtime` counterparts) now ship type declarations, including a `JSX` namespace with `IntrinsicElements`. TypeScript users authoring JSX with `"jsxImportSource": "what-framework"` previously got `TS7026` (no `JSX.IntrinsicElements`) and `TS7016` (no declaration for `what-framework/jsx-runtime`) on every element under `strict`; JSX now type-checks. Types mirror What's lenient runtime — both `class`/`className`, camelCase and lowercase event handlers, reactive `() => value` attribute values, `data-`/`aria-`/custom attributes, and SVG — while still rejecting genuinely wrong props (e.g. a non-function `onclick`). Works under `jsx: "react-jsx"`, `"react-jsxdev"`, and `"preserve"` (the create-what scaffold config).
- **`what-react` TypeScript types.** The React compatibility layer previously shipped no declarations — `import { useState } from 'what-react'` and JSX authored with `"jsxImportSource": "what-react"` resolved to `any`. `what-react` now ships `.d.ts` for its full public surface: hooks (`useState`/`useReducer`/`useMemo`/`useRef`/`useContext`/… with React generics), `createElement`/`forwardRef`/`memo`/`lazy`/`Suspense`/`Children`/`cloneElement`, class-component bases, the `React` default object, `what-react/dom` (`createRoot`/`hydrateRoot`/`createPortal`/…), `what-react/vite`, and a React-flavored `JSX` namespace (camelCase events, `className`, object `style`). Wrong props/hook arguments are rejected (not blanket `any`).
- **`what-compiler` TypeScript types.** The compiler's public API now ships declarations for the Vite plugin (`what`/`vitePlugin` with typed `WhatVitePluginOptions`), the Babel plugin, the file-router codegen (`scanPages`/`extractPageConfig`/`generateRoutesModule`/…), and the runtime re-exports — so `vite.config` / `babel.config` authoring against `what-compiler` is type-checked.

### Verified
- Full suite green (1431 tests) plus adversarial stress suite. New regression test covers the thunk-in-array-child reactive path; the TypeScript declarations are type-checked against fixture JSX/TS under `strict`.
- All release gates pass on clean `main`: `hygiene:publish`, `build`, `check:size` (within budget), `test:prod`, `smoke:scaffold`, `bench:gate`.

## [0.11.2] - 2026-06-26 — recharts SVG portal fix; persistent router layout; component-swap reconciler fix

### Fixed
- **react-compat:** SVG portal children are now created in the SVG namespace (recharts 3.x renders its chart layers via `createPortal` into SVG `<g>` targets — previously they were created in the HTML namespace and never painted).
- **react-compat:** camelCase SVG presentation props (`strokeWidth`, `fillOpacity`, `clipPath`, `strokeDasharray`, …) now map to the correct kebab-case SVG attributes instead of being written as invalid lowercase attributes.
- **router:** `globalLayout` is now persistent across navigations. The layout was wrapped around the matched element *inside* the per-URL reactive thunk, so every `navigate()` rebuilt the global layout — re-instantiating the app shell and everything it mounts (sidebars, toasters, command palettes, global key listeners) on each route change. The layout is now rendered once around a reactive `content` child, so navigation reconciles only the matched page in place. 404/403/redirect screens now render inside the shell. The no-`globalLayout` path is unchanged.
- **core:** component-subtree swaps via a reactive `{expr}` child no longer orphan the previous subtree. `reconcileInsert`/`valuesToNodes` tracked the whole `DocumentFragment` a component realizes to (`<!--c:start--> … <!--c:end-->`), which empties on insertion — so the next swap could not find or remove the old nodes and appended instead of replaced. Fragment children are now flattened into the tracked set (mirroring the `createDOM` reactive fn-child path). Surfaced by the router `globalLayout` change; affects any app swapping components through a reactive expression.

### Verified
- recharts 3.8.1 added to the verified compat matrix (browser-tested); replaced the prior fake-green recharts fixture with a real acceptance section.
- Full suite green (1416 tests). New regression tests: router globalLayout persistence; `insert()` component-subtree swap removes the old subtree.

## [0.11.1] - 2026-06-10 — Audit fixes: release hygiene, scaffold security, browser production mode

A focused follow-up to 0.11.0 from a full public-surface + engineering audit.
All 14 packages move to 0.11.1 together (fixed-group release). No API changes.

### Fixed
- **`what-framework-cli init` produced a non-working scaffold** — it generated
  only `package.json` + config, with scripts calling a `what` bin no dependency
  provided. `init` now delegates to the create-what scaffolder and produces a
  runnable app (regression-tested so a phantom-bin script can't return).
- **Fullstack template served all of `/src/` over HTTP** — `src/db.js` and
  `src/actions/**` (server-only code) were fetchable in dev *and* prod. Static
  serving is now deny-by-default: only client assets resolve; server-only
  modules 404. Verified against a path-traversal/encoding attack battery.
- **Production bundles ran in dev mode in the browser** — `__DEV__` defaulted to
  `true` whenever there was no `process` global (i.e. every browser), shipping
  dev warnings/guards and surfacing a spurious internal `template()` XSS warning
  on production sites. `__DEV__` now resolves production-safe
  (`globalThis.__WHAT_DEV__` › `import.meta.env.DEV` › `process.env.NODE_ENV` ›
  `false`); production builds dead-code-eliminate all dev branches.
- **No-JS form submission failed** — SSR forms omitted the `_action`/CSRF inputs
  the server required; the server now also accepts the CSRF token from the form
  body, so rendered forms submit without JavaScript.
- **Unknown routes returned cacheable soft-404s** — now real `404`s with
  `no-store`, never ISR-cached.

### Changed
- **Playground teaches JSX, not `h()`** — examples are authored in JSX and
  compiled in-browser by the real What compiler (added a "view compiled output"
  toggle). Previously 238 hand-written `h()` calls.
- **Docs & marketing sites** — working docs search (`/` + Cmd-K), honest
  react-compat hero, build-time version badges, favicons; one consistent version
  across every surface (was three).
- **Release hygiene is now mechanical** — `bump-version` sweeps version strings,
  the CHANGELOG stub, and the SECURITY window so versions can't drift again.

### Build & publish
- **what-core npm payload 4.2 MB → 423 KB** (clean `dist/` before build, ship
  only `dist/**/*.min.js`, no sourcemaps in the tarball); new size-budget CI gate.
- Compiler Vite 8 support (`oxc`), MCP `--help` on both bins, and the
  devtools-mcp `localhost:9230` console-noise fix (same-origin discovery).

## [0.11.0] - 2026-06-09 — React compat that actually runs React libraries, fullstack scaffold, compiler perf

All 14 packages move to 0.11.0 together (fixed-group release). The test suite
grew from 1068 to 1300+ tests.

### Changed — react-compat rework (breaking within the compat layer)
- **Real React hook semantics** — `useState`/`useReducer`/`useMemo`/etc. now
  return plain values (not signal accessors) and a compat re-render runtime
  re-executes compat components on state change, matching what React libraries
  actually expect. This is what unblocked real third-party libraries.
- **CJS React-ecosystem libraries load** (react-select, @emotion/* and friends)
  — the alias loader now handles CommonJS interop.
- **Six real libraries verified in CI on every push** (the `react-compat-libs`
  pillar job runs them against a live fixture, failing — not skipping — when the
  fixture is missing): zustand, @tanstack/react-query, react-hook-form,
  react-hot-toast, @headlessui/react, and framer-motion (browser-verified).

### Added — fullstack scaffold & CI gates
- **`npm create what -- --fullstack` produces a working app** — the template
  installs, builds, serves, and hydrates (file-routed SSR pages, a server
  action, origin-first ISR `server.js`). Previously the scaffold shipped broken
  (missing entry-client, unpublished dep name).
- **Scaffold smoke gate in CI** — every push scaffolds both templates from
  local tarballs, runs them, and asserts hydration in a real Chromium.
- **Deploy adapters verified end-to-end** (node / static / vercel / cloudflare)
  with full test coverage, plus a krausest-style benchmark harness
  (~1.06x vanilla JS on keyed list operations).

### Performance — compiler & runtime
- Branch memoization for conditional JSX (ternary/`&&` arms compile to cached
  templates instead of re-creating DOM).
- Specialized property setters emitted per attribute kind (class/style/value/
  generic) instead of one megamorphic `setProp`.
- Single-evaluation mount path and a zero-dependency effect release pool.
- Tree-shakeable compiled output — unused runtime helpers no longer anchor the
  whole module graph.

### Security
- Blocked backslash open-redirect variants (`/\evil.com`) in the server
  redirect path.
- Action request bodies are size-capped on the fetch-handler path (parity with
  the Node path).
- CSRF cookie is now issued with the `Secure` attribute.

### Fixed
- Reactive fragment expression children update correctly (previously static
  after first render in some fragment positions).
- `setStyle` clears stale keys when a style object loses properties.
- `what-devtools-mcp` handles WebSocket `EADDRINUSE` gracefully instead of
  crashing; MCP client console noise quieted; devtools test-runner hang fixed.
- ESLint presets (`plugin:what/recommended`) actually resolve; guardrails wired
  into the dev runtime; `what_eval` denylist hardened.

### Docs & claims honesty
- Removed fabricated benchmark numbers; standardized bundle-size claims to
  measured numbers; React-lib compat count corrected; MCP snippet fixed;
  tool count corrected 28 → 29.
- whatfw.com docs site is now itself built with What (SSG via
  `renderToString`, 40 pages).
- Shipped `llms.txt` / `llms-full.txt`.

## [0.10.0] - 2026-06-08 — Full-stack: SSR data, served actions, origin-first ISR

A complete full-stack story, built additively (no breaking changes; the 0.9
suite stays green and grew to 1068 tests). Everything is new files, new exports,
and new optional params.

> **Note:** `0.9.0` was never published to npm, so this release also delivers all
> of the `0.9.0` production-readiness fixes below — including the critical
> production blank-screen fix (`what-core` code-splitting). Upgrading from
> `0.8.4` gets both the fixes and the full-stack features.

### Added — SSR & data
- **Render-scoped server context** (`what-core` `server-context.js`) — the
  concurrency keystone. Sync `renderToString` uses a set/cleared module global
  within one tick; async paths (`renderToStream`, loaders, resources) thread the
  context explicitly, so SSR state never leaks across concurrent requests.
- **SSR `<Head>` collection** — `Head()` now writes title/meta/link into the
  render context (same dedup keys as the client) and returns its children on the
  server. New `renderToStringWithHead(vnode) → { body, head }`. `renderToString`
  is unchanged for existing callers.
- **Server data loaders** — co-locate `export const loader = ({ params, query,
  request }) => data` with a page; resolved before render and delivered via the
  isomorphic `useLoaderData()` (server reads the context, client reads the
  hydration payload). New `renderPage` / `renderDocument` seams.
- **Async Suspense streaming** — `renderToStream` resolves thrown promises;
  server-aware `createResource` suspends and serializes its result. A single
  consolidated hydration payload (`<script id="__what_data">`) carries
  `{ loaderData, resources, islandStores }`, XSS-escaped via `serializeState`.

### Added — actions
- **Served server actions** — `createActionHandler` mounts `POST /__what_action`
  (CSRF-validated, fail-closed, errors masked). `nodeActionMiddleware` and
  `fetchActionHandler` cover connect/express and edge/Deno/Bun. `action()` gains
  `revalidate` / `revalidateTags` that fire after success.

### Added — caching / ISR (`what-isr`, new package, zero runtime deps)
- **Origin-first ISR engine** — stale-while-revalidate, in-flight dedupe (one
  render for N concurrent misses), `getStaticPaths` fallbacks
  (`'blocking'`/`true`/`false`).
- **Stores** — memory (LRU + tag/path reverse indexes), filesystem (atomic
  tmp+rename, sharded), redis (injected client). Swappable without touching pages.
- **Invalidation** — `revalidatePath` / `revalidateTag` purge the origin store
  (and any CDN), wired into `what-server` via a registry indirection (no hard
  dep). Constant-time-secret revalidation webhook at `POST /__what_revalidate`.
- **Poll regeneration** — a zero-dep scheduler (`pollInterval`), self-rescheduling
  with jitter, a concurrency cap, joining the same in-flight lock.
- **CDN bonus** — `buildCacheHeaders` (`s-maxage` / `stale-while-revalidate` /
  `Cache-Tag` / `Surrogate-Key` / `X-What-Cache`) and `CDNAdapter` purge impls
  for Cloudflare / Fastly / Vercel. All optional — the engine no-ops without one.

### Added — routing, adapters, DX
- **Isomorphic matcher** — `what-router/match` (DOM-free `matchRoute`/`parseQuery`)
  for server use. File-router codegen now emits live `loader`/`getStaticPaths`/
  `page` bindings (SPA output byte-identical; server module separate).
- **Deploy adapters** — one Web-Fetch core powering `node`, `static`
  (`exportStatic`), `vercel` (`buildVercelOutput`), and `cloudflare`
  (`createCloudflareHandler`). `createServer` wires the poll scheduler + SIGTERM.
- **CLI `what start`** — runs the project `server.js` (Node adapter), forwarding
  SIGINT/SIGTERM for scheduler cleanup.
- **`create-what --fullstack`** — scaffolds a file-routed SSR app (loaders,
  `getStaticPaths`, a server action, origin-first ISR `server.js`,
  `what.config.js`) with a `what-isr` dep and a `start` script.
- **Examples** — `examples/blog` (loaders, ISR, action revalidation) and
  `examples/shop` (ISR grid, `mode:'server'` dashboard, cart actions), each with
  an end-to-end test proving the full SSR → loader → ISR → action → revalidate loop.
- **Docs** — new Full-Stack guides: Data Loading, Server Actions, Caching & ISR
  (with the no-CDN vs CDN graceful-degradation matrix), and Deployment.

## [0.9.0] - 2026-06-06 — Production-readiness pass

This release folds in the fixes from a full production-readiness audit. Highlights:

### Fixed (critical)
- **Production build no longer renders a blank page.** `what-core` is now built
  with code-splitting so `dom.js` (the component stack) and `reactive.js` (the
  tracking context) are a single shared instance across every entry. Previously
  the minified `index`/`render` bundles each inlined their own copy, so
  `useSignal()` read a different component stack than the compiler's
  `_$createComponent` pushed — blanking every production build. Added a
  `test:prod` smoke gate (run under `--conditions=production`) wired into
  `release:verify` and CI.
- **`npm install` resolves cleanly** — internal `what-*` peer/deps bumped to
  `^0.9.0` (were pinned `^0.8.4`, causing ERESOLVE).
- **Component disposal runs on list-item removal** — removing items from a list
  (keyed or unkeyed) now disposes the item's component context, fixing a leak of
  effects/cleanups/`onCleanup`/listeners/devtools registrations on every
  mutation.
- **DevTools MCP bridge locked to loopback origins** — the token endpoint no
  longer sends a wildcard CORS header and the WebSocket handshake requires a
  loopback `Origin`, closing a cross-origin token-theft / app-takeover vector.
- **Island SSR state is escaped** — `serializeIslandStores()` (and the new
  exported `serializeState()` helper) escape `</script>` breakout, fixing a
  stored-XSS vector for user-controlled store values.

### Fixed
- **Compiler: `.map()` inside a ternary/`&&` stays reactive** — the surrounding
  condition is now re-tracked instead of read once at mount.
- **Compiler is no longer O(n²)** for elements with many dynamic children —
  per-scope memoization of signal collection + a shared forward cursor walk for
  child markers make compile time and emitted size linear (an 800-child element
  went from ~366ms/3.8MB to ~20ms/88KB).
- **Effect errors are isolated during flush** — one throwing effect no longer
  aborts the rest of the batch; errors are reported, not swallowed silently.
- `what_eval` executes the same validated string it checks; `ws` floor raised to
  `^8.18.0`; `what-devtools-mcp` gains `repository`/`homepage` metadata.

### Changed
- **Canonical signal API unified on `signal()`.** `signal()` is now the single
  documented primitive for creating reactive state everywhere — module scope,
  component bodies, and stores. Because components run once, a `signal()` in a
  component body executes exactly once (no hook-ordering rule), so it fully
  supersedes the component-only `useSignal()`. `useSignal()`/`useComputed()`/
  `useEffect()` remain as a documented React-familiarity compat shim (they
  return the same objects). The `create-what` scaffold, landing page, Learn
  guide, and READMEs now lead with `signal()` + call-to-write (`count(v)`, with
  `count.set(v)` as the explicit alias); the React-migration guide keeps the
  `use*` mapping but points to `signal()` as canonical.
- Honest size/claims: docs and sites now state ~8KB gzip for a typical app
  (~31KB full runtime before tree-shaking) instead of the previous "12KB", the
  React-compat count is unified at 90+, and site versions are aligned to 0.9.0.
- CI runs on `ubuntu-latest` with Playwright Chromium installed; server tests
  are now part of `npm test`.

---

## [0.9.0-dev] - 2026-05-27

### Added
- **Interactive playground** (`examples/playground/`): CodeMirror 6 editor
  with sandboxed iframe preview, 5 starter examples, CSP-locked, infinite
  loop watchdog. No server-side execution.
- **Kanban example** (`examples/kanban/`): multi-board kanban with HTML5
  DnD, `what-router`, and localStorage persistence.
- New MCP tool `what_record_window`: effect-run delta over a sampling
  window. Answers "which effects fired during this action?"
- `what_set_signal` gains `rawString` parameter to bypass auto-coercion
- Compiler: `.map()` lowering now walks into ternary (`cond ? arr.map(...) : fallback`)
  and logical `&&` expressions for keyed reconciliation
- Compiler: `<For key={...}>` support
- Compiler: event modifier `__` syntax (JSX-safe, e.g., `onclick__prevent`)
- Devtools: component-scope attribution via stack-trace matching
- Devtools: pre-install signal buffer retroactively registers module-scope
  signals created before `installDevTools` runs
- 2 new lint rules: `destructured-props-lose-reactivity`,
  `module-scope-signal-missing-name`

### Fixed
- **Reconciler: adjacent-item removal corruption** — live-DOM boundary walk
  replaces stale marker references
- **Reconciler: adjacent swap infinite loop** — dedicated path for adjacent
  items avoids pre-computed boundary invalidation
- **Reconciler: general-case ref bug** — suffix items were positioned
  incorrectly when reorder occurred before a suffix
- **Compiler: TDZ ReferenceError** on early-return JSX with interpolation
  inside if/while/single-statement parents
- **Compiler: `<Show>` double-evaluated `when`** — hoisted into a local
- **Compiler: `<Show>` invoked non-functions** (member/literal expressions)
  as signal accessors
- `h()` stringified DOM-node children (`[object HTMLDivElement]`)
- JSX text trimmed adjacent to expressions (`"5items"` instead of `"5 items"`)
- `createStore` action return values silently dropped
- `setProp` and `spread()` effect disposers now tracked on `_propEffects`
  so `disposeTree` tears them down on unmount
- `what_set_signal` no longer corrupts non-primitive values (was double-
  stringifying arrays/objects)
- Vite devtools plugin works out of the box (virtual module pattern
  replaces broken inline bare-specifier script)
- `__drainPreinstallBuffer` was defined but not exported — devtools
  registry reported 0 signals in real apps
- SELECT value timing: shared `_setSelectValue` with microtask retry
- SVG class attribute: uses `setAttribute` instead of `className`
- Component invocation wrapped in `untrack()` — parent effects no longer
  capture inner subscriptions
- DnD drop-indicator flicker in kanban (dragleave debounce)
- Bench innerHTML warnings: 276 → 0

### Security
- `what_navigate`: reject `javascript:`, `data:`, `vbscript:` URLs
- Props proxy: block `__proto__`/`constructor`/`prototype` in get+set traps
- SSR URL sanitization: block `data:` protocol (was missing, client-side
  already blocked it)
- `what_eval` safe-read: strict property-access regex with proto denylist
- `dangerouslySetInnerHTML`: dev-mode XSS pattern warning
- Bridge: auth token redacted from startup logs

### Performance
- **Keyed reconciler swap/single-move fast paths**: single-item reorder
  drops from ~78ms to ~0.5ms in 420-card lists
- Multi-node item reconciliation via per-item markers (components returning
  fragments now reorder correctly under LIS)

### Docs
- README + QUICKSTART: fixed API examples (`useSignal` → `signal`)
- MCP tool count corrected: 18 → 29
- API.md: `h()` is public (was incorrectly claimed non-existent)
- MIGRATION-FROM-REACT: `what-core` → `what-framework`
- CLAUDE.md: Lists section with .map() vs <For> comparison table

### Tests
- 808 → 900 tests (+92)
- Server package: 36 tests from zero (SSR rendering + security)
- Security boundaries: 25 tests (URL validation, proto guard, XSS warn)
- Reconciler: swap, adjacent, multi-node, reuse-vs-dispose, untrack
- Compiler: Show variants, .map lowering, ternary, TDZ, event modifiers

## [0.8.4] - 2026-05-11

### Fixed
- CLI `what build` crash (`_configCache` initialization-order) when invoked via `npx --package what-framework-cli`
- CLI tests added for build and init commands

## [0.8.3] - 2026-05-11

### Fixed
- `create-what` scaffolded stale `^0.6.0` dependencies instead of the current release line
- `create-what --help` no longer accidentally creates an app
- CI workflow opts into Node 24 Actions runtime (preempt deprecation warnings)
- Benchmark gate tolerance loosened for GitHub-hosted runner noise

## [0.8.2] - 2026-05-11

### Changed
- Hardening release: corrected package metadata and cross-package dependency ranges
- Stress tests moved from `tmp/` to `stress-tests/` with README
- Server package gets built `dist/index.js` entry point

## [0.8.1] - 2026-05-11

### Fixed
- Corrected cross-package dependency version ranges to `^0.8.0`

## [0.8.0] - 2026-05-11

### Added
- `what-text` package — optional text engine integration with `@chenglou/pretext`
- Text components: `TextFlow`, `TextCanvas`, `TextSVG` (alpha)
- Core text hook: `configureText` / `getTextConfig` with `/text` subpath export
- Lazy Pretext loader, LRU `measureText` cache, font-ready gate
- `measureTextIfEnabled` hook in `insert()` (config-gated, skipped during hydration)
- Interactive Pretext demo at `/pretext.html`
- Text engine benchmark suite (6 scenarios)
- Playground moved to `playground.whatfw.com`

## [0.7.0] - 2026-04-06

### Added
- Interactive playground with 10 live examples
- Cross-framework benchmark harness (What vs React vs Svelte) with viewer dashboard
- MCP DevTools iterations R4–R15: tool audit, parallel-safe tools, diff metrics, Quick Start onboarding, offline scenarios, configurable port
- `create-what` scaffold includes MCP devtools, CLAUDE.md, `.mcp.json` by default
- CONTRIBUTING.md with git/PR/issue workflow rules
- Standalone MCP tool test runner

### Changed
- Signal read performance: 4.01x overhead reduced to 1.26x vanilla (rest-args allocation eliminated)
- Computed create+read: +64% faster; diamond dependency: +81% faster (WeakMap to direct property)
- DOM rendering pipeline optimizations (stable effects, lightweight scopes)

### Fixed
- Compiler: strip `key` props (no VDOM diffing), scope-aware transforms
- 4 blocking compiler/runtime issues (#1–#4)
- MCP tool fixes: component tree, eval safe-read, signal trace, watch flush

### Security
- Removed hardcoded MCP token

## [0.6.0] - 2026-03-26

### Added
- Agent-first MCP tools, structured error system (`WhatError`, `ERR_*` codes), and guardrails
- Error overlay, testing utilities (`renderTest`, `act`, `waitFor`), and dev panel improvements
- Benchmark regression gate (`npm run bench:gate`) in CI
- SECURITY.md with responsible disclosure policy
- CHANGELOG.md
- Parallel CI jobs: test (Node 20+22 matrix), build, audit, bench-gate

### Changed
- ErrorBoundary and Suspense boundaries now use comment node markers (`<!-- eb:start -->` / `<!-- eb:end -->`) instead of `<span style="display:contents">` wrappers, eliminating DOM pollution, CSS selector breakage, and a11y issues
- Component boundaries use comment nodes (`<!-- c:start -->` / `<!-- c:end -->`) with `_commentCtxMap` WeakMap pattern
- Build size reporting now shows minified bundle sizes instead of misleading source-vs-bundle reduction percentages
- `generateActionId` uses a counter-based fallback instead of `Math.random()`
- Rebrand: "the web framework built for AI agents"

### Fixed
- Compiler: scope-aware signal transforms, no IIFE wrapping, event delegation
- Security: innerHTML XSS prevention via `{ __html }` safety marker, SSR input hardening
- Memo glitch with stale signal reads
- Hooks, Router, and react-compat for run-once component model
- Hydration mismatch detection and reporting
- Guard reconciler `insertBefore` against stale refs from nested reconciliation

### Security
- Added `npm audit --audit-level=moderate` to CI pipeline
- innerHTML requires explicit `{ __html: content }` opt-in to prevent XSS
- SSR input sanitization hardened

## [0.5.0] - 2026-03-01

### Added
- Fine-grained reactive DOM runtime (no VDOM, no diffing)
- Signal-driven rendering: components run once, signals drive updates
- Islands architecture for partial hydration
- Server-side rendering with streaming support
- File-based router with nested layouts
- Real-world example suite with Playwright tests

### Changed
- Architecture shift from VDOM reconciler to direct DOM manipulation
- Components execute once at mount time, not on every state change
