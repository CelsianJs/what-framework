# Framework bundle size baseline

What ships 13969 fewer raw JS bytes than Solid 2 for hello and 5824 more for todo. With Brotli it ships 5668 fewer bytes for hello and 485 more for todo.

## Size in bytes

| App | Framework | Raw | Gzip 9 | Brotli 11 | Mapped framework JS |
| --- | --- | --- | --- | --- | --- |
| hello | what | 14413 | 5625 | 5119 | 13540 |
| hello | solid1 | 8797 | 3640 | 3293 | 7877 |
| hello | solid2 | 28382 | 11785 | 10787 | 27488 |
| hello | react | 222667 | 69203 | 59694 | 221611 |
| todo | what | 40326 | 14914 | 13503 | 38664 |
| todo | solid1 | 11243 | 4684 | 4226 | 9571 |
| todo | solid2 | 34502 | 14264 | 13018 | 32828 |
| todo | react | 223682 | 69638 | 60060 | 221616 |
| krausest | react | 196314 | 61526 | 53062 | — |
| krausest | react-compat | 60736 | 21364 | 19256 | — |
| krausest | react-translate | 35896 | 13168 | 11876 | — |
| krausest | solid | 13224 | 5441 | 4921 | — |
| krausest | solid-rows | 13325 | 5476 | 4956 | — |
| krausest | solid2 | 62145 | 24083 | 21988 | 59554 |
| krausest | solid2-rows | 62245 | 24115 | 22047 | — |
| krausest | vanilla | 3936 | 1602 | 1384 | — |
| krausest | what | 30871 | 11638 | 10527 | 28368 |
| krausest | what-rows | 34066 | 12615 | 11395 | — |


Krausest rows use the existing sibling builds as-is, including their own toolchain and compiler options. A dash means no module attribution was available. The files were measured and exercised in Chromium.

- solid2 attribution — byte-identical shadow rebuild.
- what attribution — byte-identical shadow rebuild.

## Method and provenance

- Each matched app is a separate Vite production build targeting ES2022 with esbuild minification and default module preload support. What uses the workspace compiler and aliases from the krausest harness. Solid 1 uses the 1.x Babel preset and Solid 2 uses the stable `@solidjs/babel-plugin` 2.x compiler. React uses Vite’s automatic JSX transform. The compiler-specific defaults are part of each measured stack.
- Plain JS asset byte counts exclude HTML, CSS and hidden maps. Gzip level 9 and Brotli quality 11 run independently on each complete JS asset. Framework overhead is the sum of attributed minified spans owned by runtime source packages, including dependencies. Compression is measured for whole assets.
- Rollup `renderedLength` counts characters after tree-shaking and before minification. Minified bytes attribute UTF-8 spans between source map segments to their mapped source. Synthetic code, uncovered parts and line terminators appear in the unmapped count. Per-module and per-symbol values are estimates based on generated mappings. The raw JS and compressed asset sizes are exact.
- Every listed app passed a production smoke test with the root Playwright dependency. Todo checks add, toggle, count, filter, keyed row identity and removal. Krausest checks create, update, remove and clear.
- When the existing Krausest What and Solid 2 assets have no maps, the runner attempts to rebuild them with hidden maps and the sibling toolchain. The original artifacts supply all headline sizes. The reports use the rebuilt attribution only when all JS asset hashes match.
- Both Solid majors emitted mapped bytes from their expected production browser modules. The script asserts the package versions and rejects the other major’s modules. `results.json` includes the verified module paths and per-asset SHA-256 digests.
- Machine `linux / 7.2.8-9-omarchy / x64 / AMD RYZEN AI MAX+ 395 w/ Radeon 8060S`.
- Toolchain `node v24.22.3`, `npm 11.19.1`, `zlib 1.3.2.1-motley-285e94b`, `brotli 1.2.1`, `solid1 1.9.20`, `solid-js 2.0.3`, `@solidjs/web 2.0.3`, `@solidjs/signals 2.0.3`, `react 19.3.1`, `react-dom 19.3.1`, `vite 7.3.8`, `esbuild 0.28.2`, `rollup 4.68.7`, `@babel/core 7.29.0`, `babel-preset-solid 1.9.19`, `@solidjs/babel-plugin 2.0.2`, `playwright 1.64.0`, `what-compiler 0.15.0`, `chromium 156.0.8078.4`.
- What working-tree build at `fc5dd5c6b0cda70fecf79e3972729abf07c2e523`. Git reported no local core or compiler changes.

## Krausest package provenance

These are the sibling harness’s own package-level, pre-minifier Rollup totals. The module tables below give mapped minified bytes where available.

| Framework | Package | Rendered length |
| --- | --- | --- |
| react | `react@19.2.7` | 20048 |
| react | `react-dom@19.2.7` | 561127 |
| react | `scheduler@0.27.0` | 11360 |
| react | `what-krausest-benchmark@0.0.0` | 5452 |
| react-compat | `what-core@0.15.0` | 155287 |
| react-compat | `what-krausest-benchmark@0.0.0` | 4360 |
| react-compat | `what-react@0.15.0` | 165125 |
| react-translate | `what-core@0.15.0` | 246300 |
| react-translate | `what-krausest-benchmark@0.0.0` | 5545 |
| react-translate | `what-react@0.15.0` | 5003 |
| solid | `solid-js@1.9.20` | 22362 |
| solid | `what-krausest-benchmark@0.0.0` | 4372 |
| solid-rows | `solid-js@1.9.20` | 22362 |
| solid-rows | `what-krausest-benchmark@0.0.0` | 4514 |
| solid2 | `@solidjs/signals@2.0.3` | 289896 |
| solid2 | `@solidjs/web@2.0.3` | 16447 |
| solid2 | `solid-js@2.0.3` | 850 |
| solid2 | `what-krausest-solid2@0.0.0` | 4448 |
| solid2-rows | `@solidjs/signals@2.0.3` | 289896 |
| solid2-rows | `@solidjs/web@2.0.3` | 16447 |
| solid2-rows | `solid-js@2.0.3` | 850 |
| solid2-rows | `what-krausest-solid2@0.0.0` | 4576 |
| vanilla | `what-krausest-benchmark@0.0.0` | 4723 |
| what | `what-core@0.15.0` | 227653 |
| what | `what-krausest-benchmark@0.0.0` | 4687 |
| what-rows | `what-core@0.15.0` | 244681 |
| what-rows | `what-krausest-benchmark@0.0.0` | 4938 |


## What and Solid 2 module composition

### hello / what

| Module | Minified bytes by map | Rollup rendered length |
| --- | --- | --- |
| `packages/core/src/reactive.js` | 7304 | 36157 |
| `packages/core/src/render.js` | 5321 | 29743 |
| `packages/core/src/dom.js` | 892 | 6191 |
| `benchmark/size/apps/what/hello.jsx` | 162 | 543 |
| `packages/core/src/vnode-renderer.js` | 12 | 1371 |
| `packages/core/src/env.js` | 11 | 23 |
| `benchmark/size/index.html` | 0 | 0 |
| `packages/core/src/diagnostics.js` | 0 | 5412 |
| `packages/core/src/errors.js` | 0 | 94111 |
| `vite/modulepreload-polyfill.js` | 0 | 1168 |
| Unmapped (including generated bundler code) | 711 | — |

### hello / solid2

| Module | Minified bytes by map | Rollup rendered length |
| --- | --- | --- |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/core.js` | 6428 | 38486 |
| `benchmark/size/node_modules/@solidjs/web/dist/web.js` | 5902 | 13683 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/scheduler.js` | 4940 | 42618 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/async.js` | 4013 | 19970 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/owner.js` | 1564 | 12419 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/heap.js` | 1248 | 5015 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/graph.js` | 857 | 6296 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/effect.js` | 831 | 6096 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/flatten.js` | 670 | 2162 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/constants.js` | 411 | 12519 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/error.js` | 322 | 2098 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/signals.js` | 235 | 1653 |
| `benchmark/size/apps/solid2/hello.jsx` | 183 | 421 |
| `benchmark/size/node_modules/solid-js/dist/solid.js` | 67 | 209 |
| `benchmark/size/index.html` | 0 | 0 |
| `vite/modulepreload-polyfill.js` | 0 | 1168 |
| Unmapped (including generated bundler code) | 711 | — |

### todo / what

| Module | Minified bytes by map | Rollup rendered length |
| --- | --- | --- |
| `packages/core/src/reactive.js` | 19585 | 82861 |
| `packages/core/src/render.js` | 14846 | 68467 |
| `packages/core/src/dom.js` | 3096 | 21768 |
| `benchmark/size/apps/what/todo.jsx` | 951 | 2534 |
| `packages/core/src/markup-rules.js` | 606 | 3702 |
| `packages/core/src/async.js` | 451 | 1356 |
| `packages/core/src/hydration-data.js` | 56 | 2770 |
| `packages/core/src/env.js` | 12 | 23 |
| `packages/core/src/vnode-renderer.js` | 12 | 1371 |
| `benchmark/size/index.html` | 0 | 0 |
| `packages/core/src/diagnostics.js` | 0 | 5412 |
| `packages/core/src/errors.js` | 0 | 94111 |
| `vite/modulepreload-polyfill.js` | 0 | 1168 |
| Unmapped (including generated bundler code) | 711 | — |

### todo / solid2

| Module | Minified bytes by map | Rollup rendered length |
| --- | --- | --- |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/core.js` | 6434 | 38486 |
| `benchmark/size/node_modules/@solidjs/web/dist/web.js` | 6180 | 13683 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/scheduler.js` | 4941 | 42618 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/map.js` | 4794 | 19200 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/async.js` | 4014 | 19970 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/owner.js` | 1564 | 12419 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/heap.js` | 1248 | 5015 |
| `benchmark/size/apps/solid2/todo.jsx` | 963 | 2285 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/graph.js` | 857 | 6296 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/effect.js` | 831 | 6096 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/flatten.js` | 670 | 2162 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/constants.js` | 412 | 12519 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/error.js` | 322 | 2098 |
| `benchmark/size/node_modules/solid-js/dist/solid.js` | 275 | 657 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/signals.js` | 267 | 1723 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/store/types.js` | 19 | 89 |
| `benchmark/size/index.html` | 0 | 0 |
| `benchmark/size/node_modules/@solidjs/signals/dist/prod/core/attribution-hooks.js` | 0 | 21 |
| `vite/modulepreload-polyfill.js` | 0 | 1168 |
| Unmapped (including generated bundler code) | 711 | — |

### krausest / solid2

| Module | Minified bytes by map | Rollup rendered length |
| --- | --- | --- |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/store/store.js` | 17494 | 85290 |
| `benchmark/krausest/frameworks/solid2/node_modules/@solidjs/web/dist/web.js` | 8281 | 16447 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/core/core.js` | 6652 | 39738 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/core/scheduler.js` | 5066 | 43918 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/map.js` | 4811 | 19229 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/core/async.js` | 4208 | 20866 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/store/reconcile.js` | 2930 | 10785 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/store/projection.js` | 2485 | 15768 |
| `benchmark/krausest/frameworks/solid2/main.jsx` | 1880 | 4448 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/core/owner.js` | 1628 | 13581 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/core/heap.js` | 1257 | 5015 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/core/graph.js` | 879 | 6367 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/core/effect.js` | 834 | 6096 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/store/types.js` | 691 | 2513 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/flatten.js` | 670 | 2162 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/core/constants.js` | 423 | 12815 |
| `benchmark/krausest/frameworks/solid2/node_modules/solid-js/dist/solid.js` | 370 | 850 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/core/error.js` | 322 | 2098 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/store/target.js` | 241 | 1665 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/signals.js` | 235 | 1653 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/store/index.js` | 65 | 136 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/store/hooks.js` | 12 | 180 |
| `benchmark/krausest/frameworks/solid2/index.html` | 0 | 0 |
| `benchmark/krausest/node_modules/@solidjs/signals/dist/prod/core/attribution-hooks.js` | 0 | 21 |
| `benchmark/krausest/shared/main.css` | 0 | 0 |
| `vite/modulepreload-polyfill.js` | 0 | 1168 |
| Unmapped (including generated bundler code) | 711 | — |

### krausest / what

| Module | Minified bytes by map | Rollup rendered length |
| --- | --- | --- |
| `packages/core/src/render.js` | 13771 | 60114 |
| `packages/core/src/reactive.js` | 13552 | 59045 |
| `benchmark/krausest/frameworks/what/main.jsx` | 1792 | 4687 |
| `packages/core/src/dom.js` | 897 | 6191 |
| `packages/core/src/selector.js` | 124 | 1386 |
| `packages/core/src/env.js` | 12 | 23 |
| `packages/core/src/vnode-renderer.js` | 12 | 1371 |
| `benchmark/krausest/frameworks/what/index.html` | 0 | 0 |
| `benchmark/krausest/shared/main.css` | 0 | 0 |
| `packages/core/src/diagnostics.js` | 0 | 5412 |
| `packages/core/src/errors.js` | 0 | 94111 |
| `vite/modulepreload-polyfill.js` | 0 | 1168 |
| Unmapped (including generated bundler code) | 711 | — |


## What’s largest retained runtime regions

The largest retained What costs are listed below. The source ranges are disjoint within each module. They measure how much code ships in those regions, independently of how much a refactor would save.

| What runtime region | Source | Hello bytes | Todo bytes |
| --- | --- | --- | --- |
| Hydration entry, walker and boundaries | [`packages/core/src/render.js:1770`](../../packages/core/src/render.js#L1770)–2927 | 2066 | 8714 |
| Generic insertion, conversion and reconciliation | [`packages/core/src/render.js:235`](../../packages/core/src/render.js#L235)–592 | 917 | 1327 |
| Fallback element creation and generic prop handling | [`packages/core/src/dom.js:977`](../../packages/core/src/dom.js#L977)–1300 | 0 | 919 |
| Keyed and unkeyed list reconciliation | [`packages/core/src/render.js:601`](../../packages/core/src/render.js#L601)–1450 | 325 | 912 |
| VNode error/suspense boundaries and portal | [`packages/core/src/dom.js:773`](../../packages/core/src/dom.js#L773)–976 | 0 | 784 |
| Disposal and live range tracking | [`packages/core/src/dom.js:108`](../../packages/core/src/dom.js#L108)–263 | 556 | 562 |
| VNode class bridge, component context and lifecycle | [`packages/core/src/dom.js:616`](../../packages/core/src/dom.js#L616)–772 | 90 | 278 |
| Compiled templates and SVG/table fallback | [`packages/core/src/render.js:94`](../../packages/core/src/render.js#L94)–219 | 50 | 50 |
| Generic VNode dispatcher | [`packages/core/src/dom.js:281`](../../packages/core/src/dom.js#L281)–456 | 0 | 0 |
| Development-only preinstall buffer | [`packages/core/src/reactive.js:934`](../../packages/core/src/reactive.js#L934)–960 | 0 | 0 |

- **General renderer.** Compiled JSX invokes [`packages/core/src/render.js:82`](../../packages/core/src/render.js#L82) and public mount invokes [`packages/core/src/dom.js:265`](../../packages/core/src/dom.js#L265). Both call the generic VNode dispatcher. Dispatch branches retain uncompiled elements, the class bridge, boundary and portal fallback, and generic props even for a component that returns compiled DOM. Separating a compiler-specific entry could keep those branches out of apps that never use them. The generic entry still needs those behaviors.
- **Insertion and lists.** The counter uses the text fast path inside a generic compiled insert helper. Its type-changing fallback keeps conversion, reconciliation, and disposal reachable. The todo adds the keyed and unkeyed branches of What’s shared mapper. Solid 2’s `map.js` contributes 4794 bytes in this run. A keyed-only entry or a compiler-proven text binding could narrow these call graphs. These are candidates for testing with conditional children, ownership and disposal cases.
- **Templates.** Generic template parsing retains SVG and table wrapping because it dispatches on an HTML string. Compiler specialization could move those branches to call sites that need them.
- **Hydration.** The hydration walker contributes zero mapped bytes in these two builds. [`packages/core/src/render.js:1934`](../../packages/core/src/render.js#L1934)


## What hello runtime exports

The table covers surviving definitions from What source modules. Re-exports are counted at their defining module. An export can remain because internal code calls it, even when the app imports a different symbol.

| Definition | Source | Minified bytes | Why retained |
| --- | --- | --- | --- |
| `signal` | [`packages/core/src/reactive.js:725`](../../packages/core/src/reactive.js#L725) | 196 | App counter state. Also used within the reached DOM runtime. |
| `effect` | [`packages/core/src/reactive.js:2733`](../../packages/core/src/reactive.js#L2733) | 463 | Compiler insertion and general DOM binders use tracked effects. |
| `_holdUser` | [`packages/core/src/reactive.js:2905`](../../packages/core/src/reactive.js#L2905) | 31 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_releaseUser` | [`packages/core/src/reactive.js:2911`](../../packages/core/src/reactive.js#L2911) | 41 | Retained in this build. No reviewed call path is recorded for this helper. |
| `HANDLED` | [`packages/core/src/reactive.js:3189`](../../packages/core/src/reactive.js#L3189) | 20 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_handleError` | [`packages/core/src/reactive.js:3198`](../../packages/core/src/reactive.js#L3198) | 146 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_setOwnerFallback` | [`packages/core/src/reactive.js:3395`](../../packages/core/src/reactive.js#L3395) | 25 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_engine` | [`packages/core/src/reactive.js:3401`](../../packages/core/src/reactive.js#L3401) | 41 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_serverStoreKey` | [`packages/core/src/reactive.js:3425`](../../packages/core/src/reactive.js#L3425) | 39 | Retained in this build. No reviewed call path is recorded for this helper. |
| `getOwner` | [`packages/core/src/reactive.js:3472`](../../packages/core/src/reactive.js#L3472) | 52 | Retained in this build. No reviewed call path is recorded for this helper. |
| `createRoot` | [`packages/core/src/reactive.js:3522`](../../packages/core/src/reactive.js#L3522) | 110 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_componentOwner` | [`packages/core/src/reactive.js:3621`](../../packages/core/src/reactive.js#L3621) | 277 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_runOwned` | [`packages/core/src/reactive.js:3704`](../../packages/core/src/reactive.js#L3704) | 97 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_adoptOwner` | [`packages/core/src/reactive.js:3725`](../../packages/core/src/reactive.js#L3725) | 119 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_disposeOwner` | [`packages/core/src/reactive.js:3735`](../../packages/core/src/reactive.js#L3735) | 20 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_isDisposed` | [`packages/core/src/reactive.js:3765`](../../packages/core/src/reactive.js#L3765) | 37 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_$createFn` | [`packages/core/src/render.js:276`](../../packages/core/src/render.js#L276) | 47 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_renderComponent` | [`packages/core/src/render.js:440`](../../packages/core/src/render.js#L440) | 412 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_adoptDetached` | [`packages/core/src/render.js:514`](../../packages/core/src/render.js#L514) | 56 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_$template` | [`packages/core/src/render.js:1358`](../../packages/core/src/render.js#L1358) | 79 | Compiler-emitted template used for the main element and its children. |
| `_$childrenChanged` | [`packages/core/src/render.js:1423`](../../packages/core/src/render.js#L1423) | 63 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_$reactive` | [`packages/core/src/render.js:1473`](../../packages/core/src/render.js#L1473) | 54 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_isDomNode` | [`packages/core/src/render.js:1737`](../../packages/core/src/render.js#L1737) | 142 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_region` | [`packages/core/src/render.js:1756`](../../packages/core/src/render.js#L1756) | 335 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_valuesToNodes` | [`packages/core/src/render.js:1977`](../../packages/core/src/render.js#L1977) | 663 | Retained in this build. No reviewed call path is recorded for this helper. |
| `delegateEvents` | [`packages/core/src/render.js:3566`](../../packages/core/src/render.js#L3566) | 184 | Compiler-emitted click event registration executes at module load. |
| `_$own` | [`packages/core/src/render.js:3749`](../../packages/core/src/render.js#L3749) | 151 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_liveRegionNodes` | [`packages/core/src/dom.js:91`](../../packages/core/src/dom.js#L91) | 210 | Called by reactive and generic replacement to walk live ranges between paired markers. |
| `mount` | [`packages/core/src/dom.js:123`](../../packages/core/src/dom.js#L123) | 165 | Direct app entry. Disposes the previous tree and dispatches the input through createDOM. |
| `_mountTarget` | [`packages/core/src/dom.js:138`](../../packages/core/src/dom.js#L138) | 228 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_trackRoot` | [`packages/core/src/dom.js:156`](../../packages/core/src/dom.js#L156) | 130 | Retained in this build. No reviewed call path is recorded for this helper. |
| `_handleNavigationSignal` | [`packages/core/src/dom.js:616`](../../packages/core/src/dom.js#L616) | 90 | General component error handling checks for router navigation before sending errors to a boundary. |
| `vnodeRows` | [`packages/core/src/vnode-renderer.js:86`](../../packages/core/src/vnode-renderer.js#L86) | 8 | Retained in this build. No reviewed call path is recorded for this helper. |
| `__DEV__` | [`packages/core/src/env.js:29`](../../packages/core/src/env.js#L29) | 5 | Runtime global override keeps the development condition live in framework modules. |
| `VERSION` | [`packages/core/src/diagnostics.js:32`](../../packages/core/src/diagnostics.js#L32) | 0 | Retained in this build. No reviewed call path is recorded for this helper. |
| `report` | [`packages/core/src/diagnostics.js:105`](../../packages/core/src/diagnostics.js#L105) | 0 | Retained in this build. No reviewed call path is recorded for this helper. |
| `ERROR_CODES` | [`packages/core/src/errors.js:11`](../../packages/core/src/errors.js#L11) | 0 | Retained in this build. No reviewed call path is recorded for this helper. |
| `getErrorDefinition` | [`packages/core/src/errors.js:1496`](../../packages/core/src/errors.js#L1496) | 0 | Retained in this build. No reviewed call path is recorded for this helper. |

Other exports from the same included modules were removed, including `__devtools`, `__setDevToolsHooks`, `_rowItem`, `_readRowItem`, `_propField`, `_readKey`, `_setRowItem`, `_livesWithRow`, `_readAlone`, `computed`, `memo`, `_createSelector`, `_isNotReady`, `_isPending`, `_asyncComputed`, `_installSeedOps`, `_installStoreSeedOps`, `_refresh`, `_asyncStatus`, `_asyncError`, `_setAsyncValue`, `_errorSource`, `_retryErrors`, `_beginWork`, `_trackWork`, `_onQuiet`, `_busy`, `_latestComputed`, `_startTransition`, `_currentTransition`, `_onCommit`, `_urgent`, `_runHeldReaders`, `_committingTransition`, `_effectWhenNeeded`, `_userEffect`, `_setUserEffectGate`, `_releaseUserEffect`, `batch`, `flushSync`, `untrack`, `_detached`, `_handlePending`, `_ownerRecord`, `runWithOwner`, `_createItemScope`, `_itemScope`, `_runScope`, `_serverComponentOwner`, `_enterFrame`, `_exitFrame`, `_enterOwner`, `_exitOwner`, `_tracking`, `_contextOf`, `_provide`, `_currentComponent`, `_symbolChild`, `onCleanup`, `_devMounted`, `_devError`, `_devAction`, `_devCallSite`, `_devStackLoc`, `__depsOf`, `__subsOf`, `__currentEffect`, `__ownerOf`, `__ownerPath`, `_devAnchor`, `_devAsyncWork`, `_devHoldsState`, `_devHot`, `_devNewContent`, `_devDropped`, `__drainPreinstallBuffer`, `_$buildDiagnostics`, `_setTextInsertHook`, `_$componentVNode`, `_$hcomponentVNode`, `_$keyed`, `_signalKeyed`, `_$slots`, `_$createComponent`, `_$createLazyFn`, `_$createLeaf`, `_$inNs`, `_placedNamespace`, `_$merge`, `_toFunctionComponent`, `_setForeignComponent`, `_enableSuspense`, `_installHot`, `_hotState`, `_hotKeep`, `_hotSwap`, `template`, `svgTemplate`, `_installOptionsChanged`, `insert`, `_$plain`, `_$rowFields`, `_isSvgParent`, `_listFragment`, `_vnodeRows`, `mapArray`, `_$mapKeyed`, `_mapArrayToArray`, `_$retype`, `_$spreads`, `_$xlink`, `className`, `setClass`, `_writeClass`, `setClassList`, `applyRef`, `setStyle`, `setAttr`, `setChecked`, `spread`, `setProp`, `setValue`, `_$spread`, `_$setProp`, `_$setValue`, `_$controlled`, `_$changes`, `_delegatedWalk`, `on`, `classList`, `_rowKeyDigest`, `_rowKeysInOrder`, `_rowKeySalt`, `_$control`, `_$claimControl`, `isHydrating`, `_afterWalk`, `_claimRegion`, `_takeOwnerStep`, `_hydrateRange`, `_hydrationErrorHook`, `_withCursor`, `hydrate`, `_installRowEntry`, `_carryFields`, `_adoptVNodeKinds`, `_adoptVNodeRows`, `_resumeBoundary`, `_$htemplate`, `_$claim`, `_$skip`, `_$next`, `_$hole`, `_$field`, `_$hfield`, `_$hplain`, `_$exit`, `_$hcreateComponent`, `_$hcreateFn`, `_$members`, `_$member`, `_headChildren`, `_$outside`, `_isEventProp`, `_isUnsafeAttr`, `createDOM`, `getCurrentComponent`, `_beginComponentSSR`, `_endComponentSSR`, `_runInComponentSSR`, `_setOutsideRead`, `_place`, `PROPS`, `_markProps`, `_ownProps`, `_isOwnProps`, `_isLiveProp`, `_copyProps`, `_copyProp`, `_setOwnProp`, `_placeFlat`, `_takeFlat`, `_installLazyChildren`, `_installVNodeLazyProps`, `createPortalDOM`, `_setFieldProp`, `_installSelects`, `_selectsFor`, `_controlFields`, `_onChange`, `_showControlled`, `_selectionKeeper`, `_changedFields`, `_restoreFields`, `_writableProp`, `_setVNodeProp`, `_formMember`, `_resetForm`, `VNode`, `isVNode`, `vnodeRenderer`, `SVG_TAG`, `vnodeProp`, `vnodeRefuses`, `_installVNodeRuntime`, `_installForeignRows`, `_setOwnerSource`, `_thrownMessage`, `subscribe`, `capture`, `getDiagnostics`, `clearDiagnostics`, `nextBinding`, `setNextBinding`, `clearNextBinding`, `recordObservation`, `WhatError`, `createWhatError`, `classifyError`.

## What production output

Vite builds in production mode, where `what-compiler/vite` defines `__WHAT_DEV__` as `false` and the development tier folds away. Each marker is searched for in the emitted JS.

| Output marker | Hello | Todo |
| --- | --- | --- |
| Runtime development override (`reactive.js:23`) | — | — |
| WeakRef devtools preinstall buffer (`reactive.js:934`) | — | — |
| Signal update hook (`reactive.js:106`) | — | — |
| Effect run hook (`reactive.js:353`) | — | — |
| Component mount/unmount hooks (`dom.js:142`) | — | — |
| Invalid template nesting diagnostic (`render.js:157`) | — | — |
| Invalid insertion parent warning (`render.js:495`) | — | — |
| Potential XSS warning for raw HTML (`dom.js:1127`) | — | — |
| Effect loop developer guidance (`reactive.js:1346`) | — | — |
| Unsafe URL warning and block (`dom.js:1089`) | — | yes |
| Uncaught reactive-update error reporting (`reactive.js:610`) | — | — |
| Production effect-loop warning (`reactive.js:1083`) | yes | yes |
| Hydration diagnostic (`render.js:1955`) | — | — |

