# what-isr

Origin-first incremental static regeneration for [What Framework](https://whatfw.com):
stale-while-revalidate at the origin, on-demand and poll regeneration, and
Cache-Control headers that let any standards-compliant CDN cache at the edge
too. It works on any host with no CDN, and never imports what-server.

```bash
npm install what-isr
```

```js
import { createRequestHandler } from 'what-server';
import { createCacheEngine, createMemoryStore } from 'what-isr';

const cache = createCacheEngine({ store: createMemoryStore() });
const handle = createRequestHandler({ routes, cache });
```

Routes with `page: { mode: 'static' }` or `'hybrid'` go through the cache;
`mode: 'server'` routes never do. A fresh entry is served as a `HIT`; an entry
past `revalidate` but within `swr` is served at once as `STALE` while one
background regeneration refreshes it; a cold or expired entry renders
(`MISS`). Concurrent requests for the same key share one regeneration.

## What is stored, and what a render's response changes

A render may set its own response: a loader's `response`, or `getResponse()`
in a component (what-server). Because an entry is shared between visitors, the
engine applies one rule to it:

| The render... | Stored? | Shared with waiting requests? | Sent as |
|---|---|---|---|
| answers 200 and sets nothing private | yes | yes | `public, s-maxage=…, stale-while-revalidate=…`, with the headers it set |
| sets `Set-Cookie` | no | no | its own headers and cookies, `private, no-store` |
| sets `Cache-Control` with `private`, `no-store` or `no-cache` | no | no | its own headers, with that `Cache-Control` |
| sets `Vary` | no | no | its own headers, `private, no-store` |
| reads a request header the route's `vary` does not name (what-server marks it `usedRequestHeaders`) | no | no | its own headers, `private, no-store` |
| redirects, or answers any status but 200 | no | no | its status, its `Location`, its own headers, `private, no-store` |

- **Replayed headers.** A stored entry keeps the headers the render set
  (`Content-Language`, `Link`, an app's `X-*` header) and sends them on every
  `HIT` and `STALE`.
- **Headers the engine owns.** `Cache-Control`, `Vary`, `X-What-Cache`,
  `Cache-Tag` and `Surrogate-Key` come from the route's config, not from the
  render. Framing and hop-by-hop headers (`Content-Length`,
  `Transfer-Encoding`, `Connection`, …) and `Location` are never stored.
- **Cookies.** `Set-Cookie` is never stored and never replayed. A render that
  sets one is private: its cookie reaches its own requester only.
- **Waiting requests.** A request that waited on a regeneration whose result is
  not a public 200 renders for itself, with its own request; it never receives
  another visitor's private page, cookie or redirect.

Declare `vary` on a route (`page: { vary: ['cookie:session', 'accept-language'] }`)
to keep one entry per value instead of refusing to cache it.

A render that may be stored sees the request its key is made of:

- The key ignores tracking parameters (`utm_*`, `fbclid`, `gclid`, `mc_cid`,
  `mc_eid`, `_`), so the render's `query` and its request's URL arrive
  without them: `?utm_source=…` cannot put text into the page every visitor
  of the path is served.
- A cookie name the request repeats counts once, with its first value, as the
  `cookie` package and what-server read it: in the key a `cookie:` vary entry
  resolves to, and in the Cookie header the render reads.

## Shared regenerations and aborts

A regeneration is shared work, so it is not tied to the request that started
it. `render(routeMatch, ctx)` receives `ctx.signal`, which aborts only when
every request waiting on that regeneration has gone, and never for a
background refresh (a `STALE` hit, `revalidatePath(..., { regenerate: true })`,
the poll scheduler). A request's own signal is `routeMatch.signal` (the deploy
adapter sets it from the `Request`): when it aborts, that request stops waiting
at once and is rejected with its abort reason, and the regeneration carries on
for everyone else.

## Regenerations with no request

An entry a request rendered is keyed on that request's origin, so a Host one
sender chose never reaches another host's visitors. A regeneration with no
request (`engine.regenerate(route)`, which the scheduler calls, and
`revalidatePath`/`revalidateTag` with `regenerate`) refreshes what visitors
read:

- every origin's entry stored for the path and query, each rendered from a GET
  request the engine makes at that origin (at most 16 per regeneration: those
  a request read most recently, then those stored most recently; a sender can
  make the engine store an entry for any host it names). The engine keeps an
  index of each path's origins, read from the store's keys once per path, so
  a tick does not list the store (a Redis store SCANs its namespace);
- with none stored, the path's default entry, keyed without an origin and
  rendered from a GET request at `createCacheEngine({ origin })` (default
  `http://localhost`). A request whose origin has no entry of its own is served
  it. No visitor's request makes it, so no sender's Host reaches anyone through
  it.

So a scheduler warms a page before its first visit. Set `origin` to the public
origin when the page builds absolute URLs from `request.url`. The render is
what-server's `createRouteRenderer`, as for a request; it also renders a match
that has no request, as a GET of its path.

Name the site's public origins and only they are cached:

```js
const cache = createCacheEngine({ store, render, origins: [process.env.PUBLIC_ORIGIN || 'http://localhost:3000'] });
```

A request for any other origin (a Host someone planted) is rendered for that
request alone: never stored, never served from the store. A regeneration with
no request renders each named origin's entry, and there is no default entry.
The full-stack starter sets it from `PUBLIC_ORIGIN`.

## Stores

`createMemoryStore({ max })`, `createFilesystemStore({ dir })`,
`createRedisStore({ client, prefix })` and `createKvStore({ namespace, prefix })`
share one async interface (`get`, `set`, `delete`, `deleteByTag`,
`deleteByPath`, `clear`, `keys`).

`createKvStore` keeps the cache in a Cloudflare Workers KV namespace, so every
isolate of a Worker shares it. Pass the binding, or a function that returns it
(`namespace: () => env.WHAT_ISR_KV`, with `env` from `cloudflare:workers`).

- Keys are scoped to the deployment: `VURA_DEPLOYMENT_ID`, else the build id
  `buildVuraOutput` defines, or the `deployment` option. A new deploy starts
  empty, and a promoted or rolled-back deployment reads only its own entries.
- An entry expires after its stale window, and any entry after `maxTtl`
  seconds (default a week), so an old deployment's entries leave on their own.
- A purge (`deleteByTag`, `deleteByPath`, `clear`) writes one key: the time of
  the purge. A read drops an entry rendered at or before it. A purge never
  lists the namespace, and it returns no keys, so `regenerate: true` renders
  only a path's default entry; the next request renders the rest.
- KV failing never fails a request. A failed read renders the page, a failed
  write is logged, and with no binding the store logs once and caches nothing.
- A key, tag or path longer than KV's 512-byte name limit, or an entry over
  its 25 MiB value limit, is not cached.
- KV is eventually consistent: a write or purge reaches every location within
  about a minute.

The Redis and filesystem stores, like KV, keep entries as JSON and read a
page with no `revalidate` back as durable. Build entries with
`makeEntry(out, config, now)`, which fills the time fields and decides
`private` and the stored `headers` from `out.headers` by the rule above.

## Invalidation

`engine.revalidatePath(path, { regenerate })` and
`engine.revalidateTag(tag, { regenerate })` purge the origin store (and the CDN,
when a CDN adapter is configured). Only same-origin local paths are accepted.
A path is the app's (`/x`): for a site served below a base, the CDN is handed
the URLs it caches, below the base, with and without the trailing slash the
request handler serves both with (`/app/x` and `/app/x/`; the root is `/app`
and `/app/`). The base is the request handler's
`basePath`, which `createRequestHandler({ cache, basePath })` gives the engine,
or `createCacheEngine({ basePath })`'s own. The Fastly and Cloudflare adapters
join a path to their `baseUrl`, the site's URL at the CDN (its origin, or with
a path for a CDN that serves the site below one: `https://cdn.example/site`
purges `/app/x` at `https://cdn.example/site/app/x`); give it the origin when
the site's own base is the request handler's `basePath`. Without `baseUrl`
an adapter cannot name a path's URL: it skips the path, with one warning.
With `regenerate`, what was purged is rendered again from `routeResolver`'s
route, else from the route the engine last rendered for it; a path the engine
never rendered (a fresh process, no resolver) is only purged, with a warning,
and its next request renders it.
`createRevalidateWebhook(engine, { secret })` exposes them over HTTP, and
`createScheduler()` regenerates registered routes on an interval.

## License

MIT
