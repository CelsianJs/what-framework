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
A page with `revalidate: 0` and no `swr` renders on every request, and its
render is never written to the store, since no request could be served it
(unless `onMiss: 'stale-if-error'` keeps it to serve when a render fails).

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
  rendered from a GET request at `createCacheEngine({ origin })`. A request
  whose origin has no entry of its own is served it. No visitor's request
  makes it, so no sender's Host reaches anyone through it.

With no `origin` set there is no default entry: rendered at
`http://localhost`, it would be served with localhost in its links. A
scheduler's tick renders only the origins stored for the path, and logs once
per path that it skipped the default entry. A purge with `regenerate: true`
purges the default entry without rendering it again, and a request never reads
one an older version made.

So a scheduler warms a page before its first visit once `origin` is set to the
public origin. The render is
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
`createRedisStore({ client, namespace })` and `createKvStore({ namespace, prefix })`
share one async interface (`get`, `set`, `delete`, `deleteByTag`,
`deleteByPath`, `clear`, `keys`). `namespace` starts every Redis key name
(default `what`).

### Across deploys

The filesystem, Redis and KV stores outlive a deploy, so each keeps its
entries per deployment: the store's `deployment` option, else
`VURA_DEPLOYMENT_ID`, else `WHAT_BUILD_ID`.

- A new deploy starts with an empty cache, so it never serves HTML that
  points at the last build's hashed assets. A rolled-back deployment reads its
  own entries again.
- A purge writes a mark: the time the tag, path or whole cache was purged, on
  the engine's clock. A read drops an entry whose render started at or before
  the newest mark. Marks are shared by every deployment and every server or
  process, so a rollback does not serve a page a newer deployment purged, and
  a render that another server started before a purge is not served after it.
- A mark lives a week and an hour, whatever the store's `maxTtl`, so it
  outlives every entry it hides in any deployment. Each purge adds its time
  to the mark, then drops the older times it sees, so two purges at once
  never move it back.
- Run Redis with `noeviction`. Under any other eviction policy, Redis can
  evict a mark before the entries it hides, and a rollback would then serve
  them. `volatile-ttl` only tends to evict those entries first: it samples
  keys, so it does not guarantee the order.
- The Redis store's tag and path indexes are per deployment, with one member
  per page, and expire with its entries. A purge deletes this deployment's
  entries, in batches, and returns their keys; another deployment's entries
  it hides stay until they expire. The filesystem store deletes every
  deployment's.
- An entry lives at most `maxTtl` seconds (default and at most a week),
  counted from when its render started, so an old deployment's entries leave
  on their own. The filesystem store removes a deployment's directory once
  nothing has used it for `maxTtl` plus its sweep interval (an hour, or a
  quarter of `maxTtl` when that is shorter).
- `buildVuraOutput` defines `WHAT_BUILD_ID` in the bundle, and Vura sets
  `VURA_DEPLOYMENT_ID`. On Node, set `WHAT_BUILD_ID` to a value that changes
  every deploy (the git commit), or pass `deployment`.
- With no deployment id, a store cannot tell this deploy's pages from the last
  one's. It neither caches nor serves a page with no `revalidate`, and logs
  that once. It still caches a timed page, so one the last deploy rendered is
  served until its `revalidate` (plus `swr`) runs out, and it may link to
  hashed assets the new build removed.
- Upgrading from v0.16: run `store.clear()` once on a Redis or filesystem
  store, or delete the filesystem store's `dir/entries`. v0.16's entries have
  no expiry, and a store with a deployment id never reads or removes them.

```js
const store = createRedisStore({ client, namespace: 'shop', deployment: process.env.GIT_SHA });
```

### KV

`createKvStore` keeps the cache in a Cloudflare Workers KV namespace, so every
isolate of a Worker shares it. Pass the binding, or a function that returns it
(`namespace: () => env.WHAT_ISR_KV`, with `env` from `cloudflare:workers`).

- A purge (`deleteByTag`, `deleteByPath`, `clear`) writes one key: the time of
  the purge, on the engine's clock. Two purges of one tag within a moment
  keep the last write, which may be the earlier time. A read drops an entry
  whose render started at or before it. A purge never lists the namespace,
  and it returns no keys (see Invalidation for what `regenerate: true` does
  then).
- KV takes one write a second to a key. When it refuses a purge's write with
  429, the store writes it once more after `retryDelayMs` (default 1000).
- KV failing never fails a request. A failed read renders the page, a failed
  write is logged, and with no binding the store logs once and caches nothing.
- A key, tag or path longer than KV's 512-byte name limit, or an entry over
  its 25 MiB value limit, is not cached, and the store logs it.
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

- A store that returns no purged keys (KV) regenerates a path for the origins
  the engine has served it at, else those the store lists. `revalidateTag`
  with `regenerate` on such a store purges only, and logs that: KV keeps no
  tag index, so nothing says which pages carried the tag.
- With no `origin` set, a path's default entry is purged but not rendered
  again, with a warning (see Regenerations with no request).
- A render that started before a purge of its tag or path is not stored. Its
  request still gets it, and the next request renders the page again.
`createRevalidateWebhook(engine, { secret })` exposes them over HTTP, and
`createScheduler()` regenerates registered routes on an interval.

## License

MIT
