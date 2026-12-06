# App smoke suite

Real applications, built the way a user would build them, driven in a real
browser, run against a chosen build of the framework.

```bash
npm run smoke:apps                              # workspace source (pre-release)
npm run smoke:apps:npm                          # published `latest`
node smoke/run.mjs --source=npm --version=0.12.2 # a specific release
node smoke/run.mjs --apps=storefront --keep      # one app, keep the workdir
WHAT_SMOKE_BROWSER=webkit npm run smoke:apps     # every app in WebKit (or firefox)
WHAT_SMOKE_MODE=dev npm run smoke:apps          # the Vite apps on their dev servers
node smoke/run.mjs --mode=production             # the buildless apps' servers in production

npm run smoke:ports                             # what is still holding a smoke port
npm run smoke:clean                             # stop the ones that are ours
```

App servers are started detached, because a dev server spawns children that
outlive a bare `child.kill()` and keep holding the port. The harness kills the
whole group on exit, SIGINT and SIGTERM, which covers a normal run and a Ctrl-C.
It cannot cover the runner being SIGKILLed, the machine sleeping mid-run, or
someone running `npm run dev` in an app directory by hand. Those leak, and a
leaked server is not harmless: `assertPortFree` refuses to start against a busy
port, so the next run reports a stale process instead of a result. `smoke:clean`
is the reaper, and it only stops processes working inside this repo or a runner
temp directory, because this machine runs dev servers for other projects too.

## Why this exists

0.12.0 and 0.12.1 shipped a `what-server` packaging defect that every unit test,
both type gates and the scaffold smoke passed. It was only visible to something
that INSTALLED the published artifact and used it. `--source=npm` is that
something.

Then the suite's first app found five more defects that the 1,900-test unit suite
could not see, because each needed two features combined: SSR **and** hydration
**and** a toggle; a query key **and** a signal **and** an invalidation. See
`FINDINGS.md`.

## The two modes

| mode | what it installs | what it catches |
|---|---|---|
| `--source=workspace` (default) | `npm pack` of each workspace package | source regressions, before a release exists |
| `--source=npm` | `name@version` from the registry | packaging defects: a types path declared but not published, an export condition shadowed by another, a dependency that only resolves inside the monorepo |

Workspace mode is blind to every packaging defect by construction, which is
exactly how 0.12.0 shipped. Both modes assert afterwards that the installed tree
really came from the source that was asked for, so a resolution fallback cannot
turn a green run into a lie about which bytes were tested.

## The capability contract

`harness/capabilities.mjs` lists the framework capabilities this suite is
responsible for. Each app declares `covers: [...]`, and the runner fails when:

- a capability has no app covering it, or
- an app declares a capability that no passing check ever reported.

Adding a capability without covering it turns the suite red. That is the point:
a gap becomes visible the day it appears rather than in the next audit.

A filtered run (`--apps=...`) skips both contract checks, since covering a subset
is the whole reason to filter.

## The apps

Each app is a genuine, demoable application. It is checked in whole, so
`cd smoke/apps/<name> && npm install && npm run dev` works and gives you
something to look at, and the runner copies it to a temp workdir so a run never
dirties the demo.

| app | shape | proves |
|---|---|---|
| `storefront` | buildless full-stack ecommerce | static/hybrid/server render modes, ISR MISS/HIT and tag revalidation, a global cart store with localStorage persistence, cookie auth read in a loader, server actions with and without JavaScript, CSRF rejection, `useQuery` + prefix invalidation, `Show`/`For`, batching |
| `admin-dashboard` | compiled JSX single-page app | a persistent shell, nested layouts, a sign-in guard, loading and error routes, context, a Portal dialog, a keyed table |
| `ops-console` | server-rendered console that hydrates | Suspense and lazy panes, ErrorBoundary, infinite and optimistic queries, validated forms, a focus-trapped dialog, `useId` across hydration |
| `scrollytelling` | server-rendered essay with islands | all five island hydration modes, scroll progress, intersect reveals, spring and tween, an enter/leave transition |
| `data-grid` | compiled SPA over 10,000 rows | virtual scrolling with a bounded DOM, sort, filter, select-all, inline cell editing, a summary derived over every row, a 1,000-row bulk update, each with a time budget |
| `live-feed` | compiled SPA fed 200 updates a second | a keyed tape with no dropped or repeated rows, SVG sparklines, store counters, pause/resume, panels mounting and unmounting under load with nothing left behind, a level heap, no long tasks |
| `workspace` | compiled SPA chaining a product's workflows | a guarded deep link, nested layouts, a queried list, an optimistic edit and its rollback, a three-step wizard across back/forward and a reload, a focus-trapped portal dialog, a toast live region |
| `newsroom` | buildless server-rendered news site under load | a streamed front page whose first byte beats its slow query, out-of-order Suspense boundaries, query-string pagination, 3,000-word ISR articles that hydrate without creating a node, all five island modes on one page, text typed before hydration surviving it, comments as server actions with and without JavaScript and their tag revalidation, 100 concurrent renders each with only its own content, a level server heap over 2,000 requests |
| `workspace-ssr` | the workspace's routes, server-rendered (Vite client and `--ssr` builds) and hydrated | middleware redirects that are real 3xx responses, a deep link to a nested route rendered on the server, a layout chain that hydrates onto the server's nodes and stays through client navigation, a wizard reload rendered from the visitor's cookies, 40 concurrent visitors each with their own state |
| `board` | compiled SPA: 1,000 cards in five keyed columns inside a keyed list of columns, dragged with pointer events | 24 drags within and between columns each leave every column exactly as a model of the board has it, one element per key; a move within a column keeps the card's element and its state, a move between columns builds one card and disposes one; undoing every move restores the seed and redoing restores the end; a card that never changed column keeps its element throughout; each drop, undo and redo settles within a budget timed in the page |
| `chat` | compiled SPA on its own server-sent-event server, which drops every stream after 0.5 to 1.5 s (cleanly, mid-event, or all at once) | ~15,000 messages at 600 a second plus bursts of 400 reach the page exactly once across a dozen reconnects; a keyed log capped at 1,000 rows stays in order and follows the bottom (an effect after an append sees the new row), holds still while the reader is scrolled up, and a post's pending row keeps its element when the server's echo replaces it; typing into the composer during bursts loses no character and keeps the caret; the 99th-percentile frame stays within a bound; the heap stays level |
| `explorer` | compiled SPA: a 10,000-entry tree from one recursive component beside a 300-field form | expand all builds 10,000 components nested 101 deep in order, collapse all disposes every component, effect and binding (counted, and the heap returns), a filter shows exactly the matches and their folders, each within a budget; a keystroke in one of 300 fields runs only that field's rules and re-renders only that field, a summary over every field follows each edit, out-of-order answers of an async registry check never leave a stale error |
| `handbook` | compiled SPA: twelve code-split chapters and a guarded editor desk, each its own chunk, with the network for those chunks delayed, failed and overtaken by page routing | a deep link downloads only its chapter; while a chunk downloads the page being left stays at its URL, marked busy; hovering a link downloads its chunk so the click shows the page at once; a navigation overtaken by a newer one never shows and leaves one history entry; a failed chunk shows the route's error page inside the layout and the app keeps navigating, and a later visit and the error page's "Try again" download it again while the error page stays, in the same document; back and forward through loaded chapters download nothing; a guest sent to sign-in never downloads the desk; every page left releases its component and timer |
| `wizard` | compiled SPA: an eight-step insurance quote, one route per step under a shared layout, on Vite's server with a quote API whose answers take different times | the progress follows a Business step that a vehicle's use adds and removes, and deep links go only as far as the steps done; errors on blur, on change and on Next, from rules, a zod schema, a server's email check answering out of order (never a stale error) and rules that read other fields (postal format by country, an end date after a start, an incident after the licence); a state list loaded per country, last choice winning; vehicles and drivers with incidents as `useFieldArray`s added, duplicated, removed and moved from the keyboard with the focus and caret kept, validated by zod schemas over the nested arrays, a removed item taking its values, errors, components and listeners; 200 characters typed at full speed exactly; a reload right after a keystroke and back and forward through every step show exactly what was left; the server's error on a VIN lands on its field, on its step; a file and a double-clicked submit reach the server once |
| `mixed-desk` | compiled SPA with a native What shell (router, layout, signals store) hosting components from fifteen React packages (recharts, TanStack Table, react-window, react-hook-form, Radix Dialog, sonner, framer-motion, and react-toastify, react-dropzone, React Flow, @hello-pangea/dnd, react-intl, react-spring, valtio and embla outside REACT-COMPAT.md's matrix), plus a server-rendered quote page | 100 store writes a second for 10 s reach React islands, memo rows and React readers of the signals with none stale, each rendering only for its own data (counted); React state lifted into the store 100 times a second arrives once each, in order; 35 route changes while the feed runs release every React component, listener, timer, observer and node, with a clean console; React context through a native layer and What context into React (`useContext`), refs, a Radix dialog over a What page (focus in, trapped, back), toasts from native handlers, a React `onChange` beside a native field and around one; a write to one of 10,000 deals reaches its react-window row and a TanStack table within a budget; a react-hook-form island and a `client:load` island hosting a React stepper hydrate onto the server's elements, keeping text typed before hydration |
| `saas` | Northstar, a multi-tenant console: file-router pages with a `_layout` per section nested three deep (frame, org shell, projects), server-rendered below `/console` by `createRequestHandler({ basePath })` and hydrated, per-route loaders feeding `useQuery` over one cache every section reads | the server sends a signed-out deep link to sign-in below the base, and back after it; every entry route hydrates with no mismatch and no request for the data its loader carried, which `useQuery` renders on the server; the org shell, its search text and the projects layout stay while the visitor moves between sections, projects and tabs, and a kept layout's links follow the new org or project; filters, sort, page and an open editor live in the query string and back and forward restore each, scroll included; an optimistic server action shows the edit at once, redirects and refetches another section's count, and rolls back when the server refuses; five sorts of 2,000 keyed rows within a budget; a level heap over 30 section changes; hydration and a first click within budget on a 4x-throttled CPU; every link, redirect and request below `/console/`. Two checks hold React Router's behaviour the router lacks (a shared parent layout kept when the chain below it changes, a page kept on a query change): they skip, naming the gap, until they pass |
| `pulse` | compiled SPA that moves every frame, with `requestAnimationFrame` wrapped before it loads so the check counts the frame loops waiting | an SVG chart redrawn every frame from one signal keeps all its nodes within a frame budget; a threshold dragged with pointer events follows a spring and settles where it was let go; a gauge needle (`useAnimatedValue`) re-aimed twice mid-spring ends on the last reading with one loop; a ring (`useTween`) restarted twice mid-fill fills once from 0, busy until it ends, with one completion; a panel closed mid-spring 40 times leaves nothing; 150 alerts entering and leaving with `cssTransition` leave no node, component, timer or loop |

The buildless apps (`storefront`, `newsroom`, `ops-console`, `scrollytelling`)
run the framework's development tier in the browser, as `npm run dev` does for
someone working on them: outside `NODE_ENV=production` their server sets
`globalThis.__WHAT_DEV__ = true` in the page before the framework loads. So the
console checks see the development diagnostics, a hydration mismatch report
among them, and not only what production code logs.

## Writing a new app

1. Build the app under `smoke/apps/<name>/`. Make it something you would show
   someone, not a test fixture.
2. Add `smoke.config.mjs`:

```js
export default {
  description: 'one line',
  covers: ['render:static', 'state:signal'],       // capability ids
  async check({ workDir, appPort, browser, browserName, check, skip, reporter, log, run }) {
    // check(capability, condition, name, detail) -> tags a capability
    // skip(capability, name, reason)             -> this browser cannot run it
    // reporter.assert(condition, name, detail)   -> untagged supporting check
  },
};
```

3. Run `node smoke/run.mjs --apps=<name> --keep` until green.

Ports start at 4700 (`WHAT_SMOKE_APP_PORT_BASE` moves them) and increment per app. The runner refuses to start if the
port is already answering, because a stale process serving a DIFFERENT app makes
every downstream assertion lie.

One app's checks may run for five minutes (`WHAT_SMOKE_APP_TIMEOUT_MS` changes
the limit). A check still waiting then, on an event the browser never sent or a
promise that never settles, fails its app with `app harness: no result after
300s`; the runner starts a fresh browser and goes on to the next app, so one
hang costs five minutes, not the CI job's whole time limit.

## Dev mode

`WHAT_SMOKE_MODE=dev` runs the apps on Vite's dev server instead of `vite build`
and `vite preview`, which is where people and agents spend their day:

```bash
WHAT_SMOKE_MODE=dev npm run smoke:apps
WHAT_SMOKE_MODE=dev node smoke/run.mjs --apps=handbook
```

- An app whose checks serve it with `serveViteApp` from the harness declares
  `dev: true`, and in dev mode that call starts the app's own dev server (its
  `vite.config.js`, its installed Vite, `harness/vite-dev-server.mjs`) on the
  app's port, with the HMR socket on that same port. `workspace-ssr`,
  `mixed-desk` and `chat` run their `npm run dev` (`server.js --dev`: Vite in
  middleware mode serves the client's modules, and renders the server's pages
  from the source, its HMR socket on the server's port).
- An app with no dev server says why in `dev`, a string printed as the skip:
  the buildless apps, which run their development tier in either mode.
- A check that means nothing on a dev server reads `mode` from the check's
  arguments and skips there with the reason (`skip(capability, name, reason)`,
  or `reporter.skip(name, reason)` for an untagged one), as a WebKit or Firefox
  skip does: handbook's check that each chapter was built into a chunk of its
  own. The time and heap budgets hold on the dev server too, so they run there.
- Every page is watched for What's development diagnostics: a console warning
  or error starting with `[what]` or `[vite]` fails the app. One the app expects
  is listed in its `devDiagnostics` (a piece of the message, and why), which then
  prints with its reason instead.
- Only the apps that ran in dev mode owe their declared capabilities, and the
  run writes `artifacts/smoke-apps-dev.json`.

## Production mode

`--mode=production` starts the buildless apps' servers (storefront, ops-console,
scrollytelling, newsroom) as they are deployed. Without it the run is unchanged:
`--mode=development` is the default.

```bash
node smoke/run.mjs --mode=production
node smoke/run.mjs --apps=storefront,ops-console,scrollytelling,newsroom --mode=production
```

- An app opts in with `production: true` in its `smoke.config.mjs`. The others
  print `not covered in production mode` as a skip: the Vite apps, whose
  production bundle the default build mode already serves through `vite
  preview`, and the other server apps (`chat`, `saas`, `mixed-desk`,
  `workspace-ssr`).
- A config starts its server with `appServerEnv(vars)` from the harness, which
  reads the mode the runner sets: `NODE_ENV=production`, plus a fixed test value
  for each secret an app refuses to start without in production
  (`WHAT_REVALIDATE_SECRET`). In development it unsets `NODE_ENV`. The caller
  prepares nothing and no file is rewritten.
- Each app also asserts that its pages requested
  `what-core/dist/buildless/core.js` and no `what-core/dist/*.min.js` or
  `what-core/src/` file: the tier `clientPackages({ production: true })` serves.
- It cannot run with `WHAT_SMOKE_MODE=dev`. Only the apps that ran owe their
  declared capabilities, and the run writes `artifacts/smoke-apps-production.json`.

## Browsers

`WHAT_SMOKE_BROWSER` picks Playwright's `chromium` (the default), `webkit` or
`firefox`; the run prints it and `artifacts/smoke-apps.json` records it. Every
app runs in each, and CI runs the suite in all three: `app-smoke` in Chromium,
`webkit-native` in WebKit and `firefox-native` in Firefox. A check that needs what only one browser has (forcing a GC
and reading the heap through the devtools protocol) calls
`skip(capability, name, reason)` elsewhere: the skip is printed with its
reason, counted apart from the passes, and satisfies the capability audit
without claiming a pass. Where the behaviour is the same in every browser, a
check measures it in a way every browser supports rather than skipping.

## Reading a failure

The run writes `artifacts/smoke-apps.json` with every check, its capability, and
its detail string. Failures print the detail, which is written to carry the
observed value (`badge=0`, `MISS then MISS`) rather than just "expected true".

If a check fails only under `--source=npm`, it is a packaging or release defect,
not a source defect: the same code passed in workspace mode.
