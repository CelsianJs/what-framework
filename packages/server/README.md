# what-server

Server-side rendering, streaming, islands architecture, and static site generation for [What Framework](https://whatfw.com). Zero JavaScript shipped by default -- islands opt in to client interactivity.

## Install

```bash
npm install what-framework
```

Or use via the main package:

```js
import { renderToString, renderToStream } from 'what-framework/server';
```

## Render to String

```js
import { renderToString } from 'what-framework/server';
import { h } from 'what-framework';

function App() {
  return h('div', null,
    h('h1', null, 'Hello from the server'),
    h('p', null, 'This page ships zero JavaScript.')
  );
}

const html = renderToString(h(App));
// <div><h1>Hello from the server</h1><p>This page ships zero JavaScript.</p></div>
```

Views written in JSX render on the server too. what-compiler/vite compiles a
module Vite transforms for the server with the server target (its `ssr`
option, on by default), and every renderer here accepts that output; with the
Babel plugin, pass `generate: 'ssr'` for the server build.

A synchronous error from a reactive JSX child reaches the nearest
`<ErrorBoundary>`. If no boundary catches it, `renderToString` and
`renderToHydratableString` throw the error. The streaming engine reports an
uncaught reactive child error via `onError` and leaves the child's region
empty. That behavior also applies to its buffered forms. When an error
boundary's fallback function throws, the synchronous renderers pass the error
to the next enclosing boundary. Without one, they throw the fallback error.
The streaming engine passes the error to the next boundary in its segment.
When no boundary can catch it, the stream calls `onError` and keeps rendering
siblings. A detached Suspense segment can use the nearest inherited boundary;
it cannot replace a second enclosing boundary's rendered content.

## Hydration

A page the client will hydrate is rendered with `renderToHydratableString`, or
any of the async and streaming renderers below, which all write the same
hydratable markup: `data-hk="<owner path>"` on the first element of each
component, `<!--$-->…<!--/$-->` around a reactive child, `<!--[]-->…<!--/[]-->`
around an array, and `<!--b-->…<!--/b-->` around a `<Suspense>` or
`<ErrorBoundary>` (`<!--b!-->` when it rendered its fallback). The children of
a `<textarea>` or `<title>` are written as escaped text with no markers (the
parser reads a comment there as text), and every renderer writes a newline
right after `<pre>`, `<textarea>` and `<listing>`, the one the parser drops, so
content that begins with a newline keeps it. The protocol is described in
[docs/ARCHITECTURE.md](https://github.com/CelsianJs/what-framework/blob/main/docs/ARCHITECTURE.md#server-rendering).

```js
// client (what-framework), for the full-page document what-server renders
// (renderDocument, createRequestHandler, the scaffold): the route is written
// directly under <body>
import { hydrate } from 'what-framework';
const unmount = hydrate(<App />, document.body, {
  onHydrationError: (mismatch) => report(mismatch), // optional; production too
});
```

A page that writes its own wrapper around the markup hydrates that wrapper:

```js
// server
import { renderToHydratableString } from 'what-framework/server';
const page = `<div id="app">${renderToHydratableString(<App />)}</div>`;

// client
hydrate(<App />, '#app');
```

`hydrate()` and `mount()` given no element (`null`, or a selector that matches
nothing) throw `ERR_MOUNT_TARGET_MISSING`.

`hydrate()` adopts the server's nodes instead of creating new ones: where the
markup matches, it adds no node, runs each reactive child once and fetches no
resource or async `computed` the server already sent. It returns the unmount function, and
hydrating the same container again disposes the first root.

- **Compiled JSX** on the client must be compiled for hydration. The Vite
  plugin (`what-compiler/vite`) does that when its config says the project
  renders on the server (`appType: 'custom'`, an SSR build, or a client build
  with `build.ssrManifest`); otherwise set `what({ hydratable: true })` for the
  client build. JSX compiled without it renders the page again on the client and
  reports an `ERR_HYDRATION_MISMATCH` of kind `not-hydratable` once.
- **`h()` and the JSX runtime** (`jsxImportSource: 'what-framework'`) hydrate
  as they are.
- **Mismatches** (the client renders something the server did not) are reported
  as `ERR_HYDRATION_MISMATCH` in development and to `onHydrationError` in every
  build, one per region, with the kind, the component, its owner path and the
  DOM path; the one element or text node that differs is rendered on the
  client. A late streamed boundary reports to the same hook.
- **Nothing the server wrote that the client does not render survives**
  (SECURITY.md, Hydration): an attribute stays only where a prop renders
  exactly its value, an element the client leaves empty is emptied (an
  island's host and matching `{ __html }` excepted), and an element hosting a
  declarative shadow root is replaced (kind `shadow-root`). Event handlers
  belong to their owner, so a handler of a root that a later `hydrate()`
  replaced never runs again.
- **Server data is found by identity.** A component takes its owner path from
  the `data-hk` the server put where its output starts, so a branch only one
  side renders, or a boundary's fallback, never hands it a neighbour's value.
- **Vnodes are branded.** Only `h()`, the JSX runtime and the boundaries make
  vnodes: an object from JSON shaped like one renders as text on every server
  path and on the client. An island prop that is a vnode is revived on the
  client by the path the server recorded (`data-island-vnodes`).

## Streaming SSR

`renderToStream` sends the shell first: everything outside a `<Suspense>` that
is still waiting goes out in one chunk, with each fallback in place. Each
boundary follows as soon as its data is ready, as a `<template>` and a small
swap script, with its resolved data sent ahead of it so the client hydrates
without fetching again.

```js
import { renderToStream } from 'what-framework/server';
import { h } from 'what-framework';

function App() {
  return h('main', null, h('h1', null, 'Hello from the server'));
}

// Node: pipe into the response (honours backpressure, ends it when done).
export async function handleNode(req, res) {
  const stream = renderToStream(h(App), {
    onError: (error, { phase }) => console.error(`[ssr ${phase}]`, error),
  });
  await stream.shellReady;          // status and headers are final from here
  res.writeHead(200, { 'content-type': 'text/html' });
  stream.pipe(res);
}

// Fetch-style hosts (Workers, Deno, Bun, Vercel): a pull-based ReadableStream.
export function handleFetch(request) {
  return new Response(renderToStream(h(App), { request }).readable, {
    headers: { 'content-type': 'text/html' },
  });
}

// Or iterate string chunks.
export async function renderChunks(write) {
  for await (const chunk of renderToStream(h(App))) write(chunk);
}
```

Consume a stream once, one way. It is not a promise: for the whole page as one
settled string (caches, ISR, crawlers), use `renderDocument` or
`renderToStringAsync`. Options: `nonce` (set on every script, what-react's
form capture script included), `noScripts` (no
inline scripts; the client entry calls what-core's `applyStreamedBoundaries()`
before hydrating), `signal` (abort), `onError` (called for every error the
render contains or fails on), `loaderData`, `request`, `response` (a
`createResponse()`; the stream also exposes it as `stream.response`), `idPrefix`
(a letter, then letters, digits, `_` or `-`; anything else throws
`ERR_SSR_INVALID_ID_PREFIX`). `renderDocumentStream(pageModule, reqCtx,
options)` streams a whole document; the deploy adapters use it for
`mode: 'server'` routes unless the route sets `page.stream: false` or the
handler has a custom `render`.

The buffered forms (`renderToStringAsync`, `renderDocument`, and on top of them
ISR, `exportStatic` and `page.stream: false`) run on the same engine: they wait
for everything the stream waits for (a resource inside or outside a
`<Suspense>`, an async component, `lazy()`), and their body is the streamed
page once every boundary has been swapped in. A render that cannot complete
rejects with the `Error` that failed it.

How a stream ends:

- `allReady` resolves when the last boundary has been sent. When the render
  fails, or is aborted before then, it rejects with the reason.
- Stopping a stream from the consumer side (`abort()`, a destroyed writable,
  cancelling `readable`, leaving the loop) aborts the render's own signal: the
  loader and every resource fetcher see it. After the shell, the document's
  closing tags are still written and pending boundaries keep their fallbacks.
- Ending a render, in any of these ways, removes its listener from the signal
  you passed and disposes every `effect()` and `computed()` its components
  created, so a finished request never runs code in a later one.
- A boundary the server cannot render (its data never settled) keeps its
  fallback: the stream sends its `failed` record and removes the placeholder,
  so the fallback hydrates as one and the client renders the boundary itself.
- `<Head>` tags set inside a boundary that streams after the shell travel with
  that boundary and are applied to `document.head` (development warns once with
  `ERR_SSR_LATE_HEAD`, since the HTML `<head>` does not carry them).
- Boundary ids are `${idPrefix}${random}-${n}`, new for every stream, and the
  swap finds its nodes as `<template>` elements, so page markup carrying any id
  cannot take a boundary over.

The client entry of a streamed page should run once the document has loaded (a
`type="module"` script does) and call `applyStreamedBoundaries()` before
`hydrate()` when the stream used `noScripts`; it is harmless to call it on any
streamed page.

Error details stay on the server unless `NODE_ENV` is exactly `development`: a
resource's error record and a component's `<!-- SSR Error -->` comment carry a
generic message otherwise (no `NODE_ENV`, `staging`, or a runtime without
`process`), and only framework `ERR_*` codes travel as `code`.

## Loaders, status and redirects

A page's `loader` receives `{ params, query, request, signal, response }`.
`signal` aborts when the client disconnects. `response` sets the status,
headers and redirects; components reach the same object with what-core's
`getResponse()`:

```js
export async function loader({ params, signal, response }) {
  const post = await db.post(params.id, { signal });
  if (!post) response.setStatus(404);
  if (post?.movedTo) response.redirect(post.movedTo, 301);
  response.setHeader('set-cookie', 'seen=1; Path=/');   // Set-Cookie appends
  return post;
}
```

The response is committed with the first byte. A buffered render
(`renderToString(vnode, { response })`, `renderToStringAsync`, which returns
it as `response`, `renderDocument`, a route with `page.stream: false`) sends
nothing before it has finished, so whatever a component sets counts. A
streamed render sends its shell first: what the shell's components set counts,
including a status decided by data read outside any `<Suspense>` (the shell
waits for it), and a redirect made by then is a real 3xx. After the shell,
`setStatus` and `setHeader` do nothing (with a development warning) and a
redirect is sent as a script. The Node and edge adapters send exactly what the
tree set. Server resource fetchers receive `{ signal, request }`; `signal` is the
render's own, which aborts when the client goes away or the stream's consumer
stops reading.

`redirect(path, status = 302)` takes a same-origin path only (`/account?tab=2`,
fragment kept), by the same rule as the action handler's `_redirect` field, so
it is safe to hand request data (`redirect(query.next)`). The path is the
app's: below a base (the request handler's `basePath: '/app'`, else
what-router's base), `redirect('/login')` answers `Location: /app/login`, as
a server action's redirect and what-router's `redirect()` do. Leaving the site
is a separate, explicit call:

```js
response.redirectExternal('https://billing.example.com/portal', 303);
```

`redirectExternal` takes an absolute `http:` or `https:` URL with no
credentials, or a `mailto:` or `tel:` URL. A target either method refuses (`https://evil.example` through
`redirect`, `//host`, `/\host`, `javascript:`) is not an error: the response
redirects to the app's root (`/`, or `/app/` below a base) instead, and
development logs `ERR_SSR_UNSAFE_REDIRECT`.
A status that is not a redirect status throws a `RangeError`.

### Cached routes and the response

A `static` or `hybrid` route served through an ISR cache (`what-isr`) shares
one render between visitors, so what a render sets decides what can be shared:

- **Private renders are never stored.** A render is private when it sets a
  cookie, sets `Cache-Control` with `private`, `no-store` or `no-cache`, sets
  `Vary`, or reads a request header the route's `vary` does not name (a
  cookie, `Authorization`, `Accept-Language`; development warns which). The
  Cookie header carries every cookie, so reading it reads each cookie the
  request has: with `vary: ['cookie:theme']`, a visitor who also sends `uid`
  gets a private render. A copy of the request (`request.clone()`) counts the
  same. The request is a real `Request`, so it can be used whole
  (`new Request(request)`, `fetch(request)`); used that way it carries only the
  headers and cookies the route's `vary` names. A private render is
  sent to its own visitor only, with its own headers and cookies, as
  `private, no-store` (or the private `Cache-Control` it set), and every
  visitor waiting on the same regeneration renders for themselves.
- **Redirects and other statuses go to their own visitor only**, with their
  status and `Location`, and are never stored or shared.
- **A stored page keeps its own headers.** On a public 200 render, the headers
  it set (`Content-Language`, `Link`, an `X-*` header) are stored with the
  entry and sent again on every HIT and STALE. The cache owns `Cache-Control`
  (from the route's `revalidate`/`swr`), `Vary`, `X-What-Cache`, `Cache-Tag`
  and `Surrogate-Key`. `Set-Cookie` is never stored or replayed.
- **No public response carries a cookie.** When the CSRF cookie has to be set
  on a cached page (a visitor without one), that response is sent
  `private, no-store`, so no shared cache keeps one visitor's token.
- **A regeneration is shared work.** Its loader and fetchers get a signal that
  aborts only when every visitor waiting on it has gone (never for a background
  refresh). A visitor who disconnects stops waiting at once; the others still
  get the page.

Declare per-visitor variation with `vary` (`page: { vary: ['cookie:session'] }`)
to cache one entry per value, or use `mode: 'server'` for pages that are
different for every visitor.

## Page Modes

```js
import { definePage } from 'what-framework/server';

export const page = definePage({
  mode: 'static',  // Pre-render at build time (default)
  // mode: 'server'  // Render on each request
  // mode: 'client'  // Render in browser (SPA)
  // mode: 'hybrid'  // Static shell + interactive islands
});
```

## Static Generation

```js
import { generateStaticPage } from 'what-framework/server';

const html = generateStaticPage({
  component: App,
  title: 'My Page',
  meta: { description: 'A statically generated page' },
  mode: 'static',
});
```

## Server Components

Mark components as server-only. They render on the server and ship no JavaScript to the client.

```js
import { h } from 'what-framework';
import { server } from 'what-framework/server';

const Header = server(({ title }) => h('header', null, title));
```

## Server Actions

```js
import { action, Form } from 'what-framework/server';
import { h, useActionState, useFormStatus, startTransition } from 'what-framework';

// Define a server action. `revalidate` purges the cached pages on the server
// and refetches what was read on those paths on the client; `invalidates`
// refetches query keys on the client.
export const addTodo = action(async ({ text }) => {
  await db.todos.create({ text });
  return { ok: true };
}, { id: 'addTodo', revalidate: ['/todos'], invalidates: [['todos']] });

// A form: a real <form method="post"> without JavaScript; with it, a
// transition whose status useFormStatus() reads.
function SaveButton() {
  const status = useFormStatus();
  return h('button', { disabled: () => status.pending() }, () => (status.pending() ? 'Adding…' : 'Add'));
}
function TodoForm() {
  return h(Form, { action: addTodo, redirect: '/todos' }, h('input', { name: 'text' }), h(SaveButton));
}

// Action IDs belong to the JavaScript realm: one realm serves one app's
// actions (an ID registered twice warns in development,
// ERR_DUPLICATE_ACTION_ID, and the later registration is called).

// Or call it: on the client it runs as a transition (or joins the one it is
// called in) and resolves once what it revalidates has landed.
function AddButton() {
  const [result, run, isPending] = useActionState((_, text) => addTodo({ text }), null);
  return h('button', { onclick: () => run('New todo'), disabled: () => isPending() }, () => (result() ? 'Added' : 'Add'));
}

// Inside your own transition, with an optimistic overlay.
function addLater(text, addOptimistic) {
  return startTransition(async () => {
    addOptimistic(text);
    await addTodo({ text });
  });
}
```

### An edit form with server validation

`<Form action={serverAction} redirect>` is fire and redirect: without
JavaScript what the action returns is not carried back. A form that shows what
the server said uses the dispatch of `useActionState(serverAction, initial)`:

```js
import { action, Form } from 'what-framework/server';
import { getResponse, h, useActionState } from 'what-framework';

export const saveTitle = action(async (previous, fields) => {
  const typed = String(fields.title ?? '');
  const title = typed.trim();
  if (title.length < 3) return { error: 'Title needs three characters', fields: { title: typed } };
  await db.posts.update(fields.slug, { title });
  getResponse().redirect(`/posts/${fields.slug}`);   // a save goes to the post
  return { saved: true };
}, { id: 'saveTitle' });

function EditTitle({ post }) {
  const [state, save] = useActionState(saveTitle, null);
  return h(Form, { action: save },
    h('input', { type: 'hidden', name: 'slug', value: post.slug }),
    h('input', { name: 'title', defaultValue: () => state()?.fields?.title ?? post.title }),
    () => state()?.error && h('p', { role: 'alert' }, state().error),
    h('button', { type: 'submit' }, 'Save'));
}
```

The action is called as `saveTitle(previousState, fields)`. With JavaScript
its result becomes `state`, then the form resets to the defaults that state
gives, so the typed title stays. Without JavaScript the form posts to the page
it is on (it has no `action` attribute; `useActionState`'s `permalink` names
another URL), with its state in a hidden `_state` field and the hook's key in
`_actionKey`. `createRequestHandler` runs the action by the action endpoint's
rules (the CSRF checks, the body limit, registered ids only, the reserved
fields, the request's context) and renders the matched page with what it
returned, seeded into that form's `useActionState` alone, with the render's
status and
`cache-control: private, no-store`, outside the ISR cache. There is no size
limit but the body's. Reloading that page, or going back to it, posts the form
again, as with any form POST; a redirect on success avoids it. The state is the visitor's to set: show it, trust it for nothing.

The body limit is `bodyLimit` (bytes, 1 MB by default) on `createRequestHandler`,
`nodeActionMiddleware`, `fetchActionHandler` and `createFormPostHandler`, and it
covers every body the handler reads: an action call, a form posted to a page
(read to look for `_action`, so a page's own urlencoded or multipart POST is
held to it too) and the revalidate webhook. A body over it is answered 413, by
one rule on every entry point: a short HTML page for a browser's form post (an
urlencoded or multipart body, or a request that accepts `text/html`), JSON for
an action call (`X-What-Action`, what the action client sends) and anything
else. The recipe above returns the fields as typed in the state, so a re-post
carries the draft twice (its field, and `_state`'s `fields`): a draft fits in
about half the limit. A site that takes long drafts raises it,
`createRequestHandler({ routes, bodyLimit: 4 * 1024 * 1024 })`.

**A form with a file.** Give the form `enctype="multipart/form-data"`, as HTML
requires, and the action gets the file as a Web `File` in its fields, with and
without JavaScript: the endpoint and a page post read a multipart body with the
platform's own parser into the same fields an urlencoded one gives (a repeated
name an array), and the action client sends a call whose fields hold a file as
that form, multipart, the state as `_state`. As in any form, a name sent once
is one value: a call's `{ tags: ['a'] }` arrives as `tags: 'a'`, so read a
field that can repeat as `[].concat(fields.tags)`. A file input with nothing chosen
is an empty `File` (`size` 0, name `''`), as the platform's parser gives it:
test `size === 0`, not the empty string. The whole body, every field and file in it, is within
`bodyLimit`: raise it for uploads. A form without the multipart `enctype`
posts a file's name alone, with JavaScript too, as the browser's own submit of
it does. An action's result never carries a file (JSON has no form for its
bytes): a `File` in it is `null` in the state, with and without JavaScript, so
return what the page shows about the file (its name, its size) and echo the
text fields only. A file input cannot be filled in again after a validation
error (a browser rule): the visitor chooses the file again.

```js
export const signup = action(async (previous, fields) => {
  const avatar = fields.avatar;                     // a File; an empty one (size 0) when none was chosen
  if (!(avatar instanceof File) || avatar.size === 0) {
    return { error: 'Attach an avatar', fields: { email: fields.email } };
  }
  await saveAvatar(fields.email, await avatar.arrayBuffer());
  getResponse().redirect('/welcome');
  return { saved: true };
}, { id: 'signup' });
```

A body over `bodyLimit` runs nothing. Without JavaScript the visitor gets the
server's 413 page, which names the limit. With JavaScript the call rejects with
`ERR_PAYLOAD_TOO_LARGE` (`status` 413, `limit` the bytes allowed; a proxy's or
platform's own 413 carries no `limit`, and the message then says the server
accepts less in one request), which, as any
error an action throws, reaches the nearest `<ErrorBoundary>` above the
component that dispatched it: a page with none shows nothing. Check a file's size before the form is sent, which keeps what the
visitor typed and tells them why, and put the form in a boundary for the rest
(another refused call is `ERR_ACTION_FAILED` with its `status`):

```jsx
const MAX_UPLOAD = 1_000_000; // bodyLimit, less room for the other fields

function Signup() {
  const [state, save] = useActionState(signup, null);
  return <Form action={save} enctype="multipart/form-data">
    <input name="email" defaultValue={state()?.fields?.email ?? ''} />
    <input type="file" name="avatar" onChange={(e) => {
      const file = e.target.files[0];
      e.target.setCustomValidity(file && file.size > MAX_UPLOAD ? 'Choose a file under 1 MB' : '');
    }} />
    <button type="submit">Create account</button>
  </Form>;
}

// The boundary goes around the component whose useActionState dispatched the
// action: that component is where the action's error is thrown.
<ErrorBoundary fallback={({ error, reset }) => (
  <p role="alert">
    {error.code === 'ERR_PAYLOAD_TOO_LARGE' && error.limit !== undefined ? `Too large: the limit is ${error.limit} bytes.` : error.message}
    <button onClick={reset}>Try again</button>
  </p>
)}>
  <Signup />
</ErrorBoundary>
```

Which form is "that form" is the hook's key. Inside a keyed list (a `<For key>`
row, a `.map()` row with a `key`) the key follows the row's key, as React's key
path does, so a record's editor gets its own result back when records were
added, removed or reordered between the page and the post. Another form of the
same action keeps its own state. A list's or a component's place is where it
is written, so a list or a component before it that is there in one render and
not in the other (a Pinned table the record joins, a section shown while it
has rows) moves no other list's rows. A helper function called twice in a
component renders the same JSX twice, told apart by order: write it as a
component when one of its calls is conditional (docs/DATA.md). Forms that
repeat without a key are told apart by position only, and a
change in their order in between hands the result to the form now in that
place. A row key is a string or a finite number. The page carries it as a
digest under the render's salt, which hides a long random key but not one
that can be guessed: the salt is in the page, so a guess is checked in a
moment, and a small number or an email address is found. Keep secrets out of
row keys (docs/DATA.md).

`getResponse()` in an action is the response of its call: `redirect(path)`
(a same-origin path, as in a loader) answers a no-JS post with 303 and, with
JavaScript, sends `X-What-Redirect`, which the client follows once the
action's revalidation has landed (through the mounted `<Router>`, else by
loading the page). what-router's `redirect(to)` thrown in the action does the
same, as Next.js's does. `setHeader()` (a cookie) reaches the response either
way.

**Below a base path** (what-router's `setBase('/app')`, or Vite's
`base: '/app/'`), an action posts to `/app/__what_action`, and a `<Form>`'s
action, `redirect` and permalink are written below the base. A path an action
redirects to is a URL of the app, as a loader's and the router's are: the
response of its call sends `/app/x`, in a no-JS post's 303 (a request handler
with `basePath: '/app'`) and in `X-What-Redirect` alike, and with JavaScript
the `<Router>` goes there. A custom server's endpoint
(`nodeActionMiddleware({ basePath: '/app/__what_action' })`,
`fetchActionHandler`) with no base set on the server takes the base from the
path it was posted to, `/app` for `/app/__what_action`.

**A custom server.** `nodeActionMiddleware` serves only the action endpoint.
For page-posted forms, run the post with `createFormPostHandler(options)` (the
action endpoint's options, `bodyLimit` among them) before rendering the page,
and render with what it resolved to. Pass the Web `request` and leave `body`
out, and it reads an urlencoded or multipart body itself, from a copy, up to
`bodyLimit` (a body you parsed yourself goes in `body`, a file as a `File`):

```js
import { createFormPostHandler, renderDocument } from 'what-server';

// The same options as the action endpoint: here the token is the app's own CSRF cookie.
const runFormPost = createFormPostHandler({ getCsrfToken: (req) => /(?:^|;\s*)app-csrf=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] });

// `request` is the Web Request: the handler reads its form body itself.
export async function answerPage(page, { request, ctx }) {
  const posted = await runFormPost({ method: 'POST', headers: Object.fromEntries(request.headers), url: request.url, request });
  if (posted === null) return { html: await renderDocument(page, ctx) };       // not a form the framework runs
  if (posted.response) return posted.response;                                // a refusal, a failure, or the action's 303
  const html = await renderDocument(page, { ...ctx, actionState: posted.actionState });
  return { html, headers: { ...posted.headers, 'cache-control': 'private, no-store' } };
}
```

The client callable posts JSON to `/__what_action` (a form's fields with a file
in them as multipart), rejects with the action's
error (`ERR_ACTION_FAILED`, or `TIMEOUT` after `timeout`, default 30 s), and
rolls back the optimistic overlays of its transition when it fails. See
the installed `what-framework/skills/what/SKILL.md` and the [online data guide](https://github.com/CelsianJs/what-framework/blob/main/docs/DATA.md).

**An action is a public endpoint.** Its id is in the page (`_action`,
`data-action`) and can be computed from the source, so anyone can post it,
with any arguments: CSRF protection stops other sites from posting in a
visitor's name, not a client from calling an action itself. An action checks
its caller and its arguments. The built-in endpoints (`createRequestHandler`,
`nodeActionMiddleware`, `fetchActionHandler`, `createActionHandler`) run each
call in a context of its own: `getRequest()` there is the request, with its
cookies and headers, and the query cache it reads is the call's own. Where
the runtime has no AsyncLocalStorage (Workers without `nodejs_compat`), the
context lasts until the action's first `await`: read `getRequest()` before
it, as below. After it, `getRequest()` is null and a query read gets an empty
cache of its own, never another caller's.

```js
import { action, getRequest } from 'what-server';

export const deleteTodo = action(async (id) => {
  const user = await sessionUser(getRequest());   // your session lookup
  if (!user) throw new Error('Not signed in');
  if (typeof id !== 'string') throw new Error('Bad id');
  await db.todos.delete({ id, owner: user.id });
}, { id: 'deleteTodo' });
```

## Request Handler & CSRF (on by default)

`createRequestHandler` is the full-stack entry: route match → render → action
dispatch, as a Web-Fetch `(Request) => Response` handler.

```js
import { createRequestHandler } from 'what-framework/server';

const handle = createRequestHandler({ routes }); // CSRF protection is ON — zero config
```

Its built-in renderer answers each page with the status, headers and redirect
the loader and the page set on `response` (`response.redirect()` in a loader, a
`<Router>` middleware's redirect, `response.setStatus(404)`), and hands the
loader the visitor's `csrfToken` on an uncached route. `createRouteRenderer(document)`
returns that renderer, for an ISR engine's `render` (scheduled regeneration)
or to wrap it, so an app never re-implements it. A scheduled regeneration has
no request: the engine renders it from a GET request for the path, at the
origin of each entry it refreshes, or the path's default entry when none is
stored (what-isr's README, "Regenerations with no request"), and the renderer
renders a match with no request as a GET of its path too:

```js
import { createRequestHandler, createRouteRenderer } from 'what-framework/server';
import { createCacheEngine, createMemoryStore } from 'what-isr';

const document = { clientEntry: '/src/entry-client.js' };
const cache = createCacheEngine({ store: createMemoryStore(), render: createRouteRenderer(document) });
const handle = createRequestHandler({ routes, cache, document });
```

The renderer goes to the engine, not to the handler: the handler renders
requests with its built-in renderer already, and a handler given a `render`
of its own (even this one) renders `mode: 'server'` routes buffered instead
of streaming them.

How the default CSRF protection works:

1. `POST /__what_action` refuses a request the browser marks cross-site
   (`Sec-Fetch-Site: cross-site` or `same-site`, or an `Origin` that is not
   this host) with `403`, and accepts one it marks same-origin. That is how a
   form on a cached or streamed page posts: its shared HTML carries no
   visitor's token. `csrf: { trustedOrigins: ['https://app.example'] }` lets
   other origins of the app post. An `Origin` is compared with this server's
   origin, scheme included: the scheme is the connection's (a TLS socket, or
   the URL the platform hands the handler), or `X-Forwarded-Proto` when a proxy
   sends it. That header is believed without configuration, because a page on
   another site cannot set it on a visitor's request. Behind a TLS-terminating
   proxy, have the proxy send it (nginx: `proxy_set_header X-Forwarded-Proto
   $scheme;`), or list the `https://` origin in `trustedOrigins`; otherwise the
   server takes itself for `http`. The Node adapter's `request.url` and the ISR
   cache take their scheme by the same rule; on a fetch platform (Bun, Deno,
   Cloudflare, Vercel) a loader's `request.url` and an action's
   `getRequest().url` stay the URL the platform hands the handler.
2. A request that carries neither header (an old browser, a script) must
   carry the double-submit token: every HTML response ensures a `what-csrf`
   cookie (`SameSite=Lax`, readable by JS so the fetch client can echo it),
   uncached HTML renders also embed `<meta name="what-csrf-token">` and hand
   the token to the loader as `ctx.csrfToken` (ISR-cached pages never carry
   one), and the endpoint checks the token (`X-CSRF-Token` header for fetch
   clients, `_csrf` or `what-csrf-token` field for plain HTML forms) against
   the cookie. Mismatch or missing token → `403`. A token sent with a
   same-origin request is checked too.

Opt out explicitly (e.g. token-authed APIs behind another gateway):

```js
createRequestHandler({ routes, csrf: false });
```

Passing your own `actionHandler` also disables the auto-provisioning — a
custom handler owns its CSRF policy via `createActionHandler({ getCsrfToken })`
or `{ skipCsrf: true }`. A form posted to a page is checked by the `csrf`
option either way (the `what-csrf` cookie as its token).

### Plain HTML form posts (progressive enhancement)

`POST /__what_action` accepts `application/x-www-form-urlencoded` and
`multipart/form-data` bodies (a form with a file input), so forms work without
any client JavaScript:

```html
<form method="post" action="/__what_action">
  <input type="hidden" name="_action" value="my-action-id">
  <input type="hidden" name="_csrf" value="{token from the what-csrf-token meta tag}">
  <input type="hidden" name="_redirect" value="/thanks">
  <input name="email">
  <button>Subscribe</button>
</form>
```

- Action id: `_action` (or `data-action`) hidden field, or `?action=` query param.
- The action receives **one argument**: the form fields as a plain object
  (reserved `_action` / `_csrf` / `_redirect` / `_state` / `_actionKey` fields
  stripped; repeated field names become arrays; a file is a Web `File`). A form that posts `_state`
  (JSON) is called with two, `(state, fields)`; a `_state` that is not JSON is
  a `400`.
- Success responds `303 See Other` (POST/redirect/GET) to the action's
  `getResponse().redirect()`, else `_redirect` (must be a local path; `<Form>`
  writes the page it is on when it has no `redirect`), else the Referer path,
  else `/`.
- Failures respond with an HTML error page and a matching status (`403` bad
  CSRF, `404` unknown action, `500` action error).

The JSON path is unchanged: fetch clients send `X-What-Action` + JSON
`{ args }` and get JSON back.

## Deploying

All five deploy adapters wrap the same Web-Fetch core (`createRequestHandler`),
so routes, actions, CSRF, and ISR behave identically everywhere. Node, static,
Vercel and Cloudflare are covered by `test/deploy-readiness.test.js`, Vura by
`test/adapter-vura.test.js`.

### Node (self-hosted: VPS, Docker, Fly, Railway)

```js
// server.js
import { createServer } from 'what-framework/server';
import { routes } from './routes.js';

createServer({ routes }).listen(process.env.PORT || 3000);
```

Run `node server.js`. The Node adapter loads `node:http` when `createServer()`
is called. The factory synchronously returns a Node HTTP server and accepts
the same options as `createRequestHandler` (`cache` for ISR, `scheduler` for background
revalidation — the scheduler is stopped cleanly on SIGTERM/SIGINT), plus
`shutdownTimeout`. With `createServer({ routes, shutdownTimeout: 10_000 })`,
SIGTERM or SIGINT stops the server from taking connections, closes the idle
ones, and gives the requests in flight 10 seconds before it closes their
connections, so the process exits (a container's stop, a deploy). A second
signal ends the process at once. Without `shutdownTimeout` or a scheduler,
no signal handler is installed and Node's default applies. To mount
inside an existing Express/connect app use `whatMiddleware(options)` (calls
`next()` on 404), or convert any Web-Fetch handler with `toNodeListener(handler)`.
The listener reads each body before the handler, up to the `bodyLimit`
`createRequestHandler` gave its handler: a handler you wrap in a function of
your own (logging, headers) has none, so pass the limit,
`toNodeListener(wrapped, { bodyLimit: 4 * 1024 * 1024 })`.

### Buildless pages on Node: import map, preloads, static files

A buildless app (the `create-what --fullstack` template) loads the framework
in the browser as native ES modules through an import map. Three Node-only
helpers serve it:

```js
import { fileURLToPath } from 'node:url';
import { clientPackages, importMapFor, modulePreloads, modulePreloadTags, sendFile } from 'what-framework/server';
import { resolveStaticFile } from './static-files.js'; // your allowlist: a URL path -> an absolute file, or null

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const isProd = process.env.NODE_ENV === 'production';
// Every subpath what-framework, what-core, what-router and what-server
// export, at /node_modules/<name>/: production builds in production (see
// below), sources in development.
const importMap = importMapFor(clientPackages({ root: ROOT, production: isProd }));
// <link rel="modulepreload"> for the entry's static import graph. Only URLs
// your own static file check accepts are listed. They go after the map, and
// after the stylesheet so the render-blocking CSS is not queued behind them.
const css = '<link rel="stylesheet" href="/src/styles.css">';
const preloads = modulePreloadTags(modulePreloads('/src/entry-client.js', { importMap, resolveFile: resolveStaticFile }));
export const documentOptions = {
  clientEntry: '/src/entry-client.js',
  head: `<script type="importmap">${JSON.stringify(importMap)}</script>${css}${preloads}`,
};

export function serveStatic(req, res) {
  const file = resolveStaticFile(new URL(req.url, 'http://localhost').pathname);
  if (!file) return false;
  sendFile(req, res, file, { production: isProd });
  return true;
}
```

In production each export maps to its package's production build. For
what-core that is its buildless tier, `dist/buildless/` (the `buildless`
export condition): every browser entry re-exports from one shared `core.js`,
so a page loads the what-core entries it imports plus `core.js`, one module
instance, instead of one `dist/*.min.js` per source module (about 30). Every
what-core export has a buildless file, so no page loads the tier and the
per-module build together. The other packages map to their `dist/*.min.js`.
`clientPackages()` lists
exactly those files as served, which is what a static allowlist or a deploy
should publish.

`sendFile(req, res, file, options)` answers GET and HEAD. Text (JS, CSS,
JSON, SVG, HTML, plain text) of 1 KB to 4 MB goes out br or gzip as
`Accept-Encoding` allows, compressed once per file version (path, size and
mtime) and kept in memory up to `maxCacheBytes` (64 MiB). Compression runs on
libuv's thread pool: the requests for a copy not made yet wait for it, and
every other request is served meanwhile. Other files are streamed. Every response has a strong ETag (one per encoding) and
`Vary: Accept-Encoding` where it compresses, and a matching `If-None-Match`
gets 304. `Cache-Control` is `no-cache` in production, so a browser
revalidates each URL (these URLs carry no content hash, so they cannot be
cached as immutable) and gets a 304 when nothing changed, and `no-store` in
development. Pass `cacheControl` for content-hashed URLs. Deciding which
files may be served stays with the caller: `sendFile` serves the path it is
given. Use it for static files only, never for HTML documents or action
responses. A file that cannot be read (its permissions, removed after the
check, a disk error) gets a 500 and one `console.error` line, like any other
failed request, and the server goes on serving. Range requests are not
supported: a `Range` header is ignored and the whole file is sent with 200.

### Static export (any CDN: Nginx, S3, GitHub Pages, Netlify)

```js
import { exportStatic } from 'what-framework/server';
const { pages } = await exportStatic({
  routes,
  outDir: 'dist',
  documentOptions: ({ path }) => ({
    htmlAttrs: { 'data-route': path },
    bodyAttrs: { class: 'static-page' },
    viewport: 'width=device-width, initial-scale=1',
  }),
});
```

`documentOptions` accepts either a static `DocumentOptions` object or a sync/async resolver `(ctx) => DocumentOptions` receiving `{ path, route, params, pageModule }`. Route-level (`route.documentOptions`, `route.page.documentOptions`) and page-level (`pageModule.documentOptions`) options merge cleanly on top, and custom `render` hooks receive `reqCtx.path` and `reqCtx.route`. `DocumentOptions` supports `viewport` (`string | false`, auto-deduplicated when `<Head>` or `options.head` emits a viewport meta tag), `htmlAttrs` (merged with `lang`), and `bodyAttrs` (merged with `bodyClass`), with strict attribute-name validation and HTML escaping.

Renders every `static`/`hybrid` route to `dist/<path>/index.html` plus a
`__what_data.json` per page (loader data for client-side navigation). Dynamic
routes need `getStaticPaths`. Each page's loader and components get a
`request` (a GET of the URL the page's file is served at, `/about/` for
`about/index.html`, so a `<Router>` in the page shows its route, and its
route state and relative links are the ones the browser hydrates with at
that URL) and a `response` as on a server: a page that redirects is written as a
redirect stub (a meta refresh to the target and a canonical link) and listed in
`redirects`; a page that sets another status than 200 is not written (a static
host cannot send it) and is listed in `skipped`, with a warning. The result is
`{ pages, redirects, skipped }`. A site served below a path (a GitHub Pages
project site) passes it as `basePath` (`'/app'`, `'/app/'` or `'app'`), the
router's base: each page is rendered for its URL below it (what-router renders
below it with no `setBase` of its own), and the files are still written to
`dist/<path>/index.html`. Upload `dist/` to any static host — no special
server config required (the layout is plain `path/index.html`). Note: server
actions and per-user CSRF need a runtime — pair a static export with one of
the runtime adapters if you use actions.

### Vercel

```js
// build.mjs — emit a Build Output API v3 directory
import { buildVercelOutput } from 'what-framework/server';

await buildVercelOutput({
  files: { 'index.mjs': bundledHandlerCode }, // your build bundles routes + createVercelHandler into this
  staticDir: 'public',                         // optional: CDN-served assets
});
```

The function entry must export the Web-Fetch handler:

```js
// (bundled into index.mjs)
import { createVercelHandler } from 'what-framework/server';
import { routes } from './routes.js';
export default createVercelHandler({ routes });
```

Then deploy the prebuilt output: `vercel deploy --prebuilt`. The emitted
layout is `config.json` (version 3, filesystem-first routing) +
`functions/render.func/{.vc-config.json,index.mjs}` + `static/`. ISR maps to
Vercel's native `s-maxage`/`stale-while-revalidate` headers emitted by the
cache engine. Calling `buildVercelOutput()` without `files` writes
`config.json` only (your build step owns `functions/` — backward compatible).

### Vura

A Vura deploy is static files plus ONE scale-to-zero Function, which Vura runs
as one Cloudflare Worker in its Workers for Platforms namespace (`nodejs_compat`
on). The Function entry exports the handler:

```js
// function.js
import { createVuraHandler } from 'what-framework/server';
import { routes } from './routes.js';
export default createVuraHandler({ routes });
```

`createVuraHandler` also accepts an existing Web-Fetch handler, so an app that
already builds one (the create-what full-stack `server.js` exports
`createHandler()`) reuses it: `export default createVuraHandler(createHandler())`.
It returns the Cloudflare adapter's Worker entry, `{ fetch(request, env, ctx) }`
(the same one `createCloudflareHandler` returns), and rebuilds `request.url`
from the edge's `x-forwarded-host` and `x-forwarded-proto` headers, so absolute
URLs, Secure cookies and origin checks see the public origin. A request that
reached the Worker over `https` stays `https`. `env` holds the project's
environment variables (also on `process.env`, through `nodejs_compat`) and is
exposed to loaders as `request.__env`; `ctx` is the Worker's ExecutionContext,
exposed as `request.__ctx`.

The build script writes Vura's output directory:

```js
// build.js
import { buildVuraOutput } from 'what-framework/server';

await buildVuraOutput({
  entry: 'function.js',
  staticFiles: [
    { from: 'public', to: '/' },  // public/favicon.svg -> /favicon.svg
    'src/entry-client.js',        // served at /src/entry-client.js
    'src/pages',                  // whole directories work too
  ],
});
```

It deletes and rewrites `dist/` with:

- `dist/static/**`: the listed files at their URL paths, served by the CDN.
- `dist/functions/_/index.js`: `entry` bundled by esbuild into one ESM Worker
  module with every dependency inlined, because the Worker has no
  `node_modules`. The build adds the `workerd` and `worker` export conditions
  to esbuild's own (`node`, `module`, `import` or `require`, `default`), and
  esbuild takes the first key in a package's own `exports` order that is one
  of them. A package that lists `workerd` before `node` gets its Worker build;
  one that lists `node` first still gets its Node build, which runs on
  `nodejs_compat`. Node builtins stay external as `node:` imports for
  `nodejs_compat` to provide, and so do `cloudflare:*` modules. A CommonJS
  `require()` of a builtin by its literal name becomes an import, and a
  computed `require(name)` goes through a `createRequire(import.meta.url)`
  banner, as before. esbuild is resolved from the
  project, so add it as a devDependency (`npm i -D esbuild`); `buildVuraOutput`
  throws a clear error without it.
- `dist/manifest.json`: a Vura manifest v1 with one catch-all serverless route
  (`/*`, all HTTP methods, compute class `function`). Its `requiredFeatures`
  are `["api", "function-compute"]`, so the deploy needs no dedicated compute.
  It also sets `"filesystemFirst": true`, which tells the edge to serve a file
  from `dist/static` before routing to the catch-all Function. Without it the
  client JS and CSS would reach the Function and 404.

The CDN answers requests for files in `dist/static`; every other request
(pages, `POST /__what_action`, `POST /__what_revalidate`) reaches the Function.
Options are `projectRoot` (default `process.cwd()`), `outDir` (default `dist`,
must be inside the project), `entry`, `staticFiles` and `memory` (`1gb` by
default). `memory` is written to the manifest, which declares it, but Workers
for Platforms does not read it: a Worker has Cloudflare's fixed memory limit.
Paths with
`..` segments, absolute sources, and targets that would leave `dist/static` are
refused before anything is written, and so is a Function that does not bundle
or is over 10 MiB gzipped, the Workers for Platforms script limit. Missing
sources are skipped and returned in `skipped`.

#### ISR and revalidation on Vura

ISR uses the origin cache engine inside the Worker. A stale page is served at
once and regenerated after the response is sent: the core handler hands the
Worker's `ctx.waitUntil` to the engine, so the refresh is not cut off when the
response goes out. An in-memory store lives in one Worker isolate, and Vura
runs many: a new isolate starts empty, and a purge reaches only the isolate
that ran it (the others refresh when their copy goes stale). Pass a shared
what-isr store for one cache across isolates.

For a shared cache on Vura, build with `isrStore: 'kv'`. Vura then gives the
project a Workers KV namespace per environment, bound as `WHAT_ISR_KV`, and
what-isr's KV store reads it:

```js
// function.js
import { env } from 'cloudflare:workers';
import { createVuraHandler } from 'what-framework/server';
import { createCacheEngine, createKvStore } from 'what-isr';
import { routes } from './routes.js';

const cache = createCacheEngine({ store: createKvStore({ namespace: () => env.WHAT_ISR_KV }) });
export default createVuraHandler({ routes, cache });
```

Preview and production get separate namespaces, and the store scopes its keys
to the deployment (`VURA_DEPLOYMENT_ID`, else the build id), so a promoted or
rolled-back deployment serves its own pages. Entries live at most a week. A
purge writes one timestamp per tag or path, and KV is eventually consistent:
it reaches every location within about a minute. If KV fails, or the binding
is missing, pages are served uncached instead of failing. The binding needs a
Vura release that provisions it and a team Vura has turned KV on for.

A cached page's loader gets `request.__env` and `request.__ctx`, as an
uncached one does; neither is part of the cache key. A regeneration with no
visitor request behind it (the scheduler, a webhook created with
`regenerate: true`, or a refresh of the path's default entry) renders from a
request the engine makes, which has no `request.__env`. Read `process.env`
there: on Vura it holds the same variables.

The poll scheduler (`createScheduler`) does not run inside a Worker, which only
runs while it serves a request. Scheduled revalidation is a call to the
webhook. On Vura, declare it at build time and Vura's scheduler makes the
call, on production deployments, with the project's secret:

```js
await buildVuraOutput({
  entry: 'function.js',
  revalidate: [{ name: 'home', schedule: '*/10 * * * *', paths: ['/'], tags: ['posts'] }],
});
```

Running these jobs needs a Vura release with manifest jobs. Until it is live
on your Vura, the deploy works and the jobs do not run: call the webhook
from another cron.

Each job needs a name (letters, digits, `_` and `-`, in segments joined by
`.`), a five-field cron schedule (numbers, `*`, ranges, steps and lists, no
month or day names) and up to 100 paths and tags of at most 1024 characters.
An app has at most 50 jobs.
`buildVuraOutput` checks them by Vura's rules, so a bad job fails the build,
not the deploy. When the
project has no `WHAT_REVALIDATE_SECRET`, Vura creates a random one for the
environment before it deploys, so the webhook below is mounted. A secret you
set yourself is never replaced. Any other cron can make the same call:

```http
POST /__what_revalidate
x-what-revalidate-secret: <WHAT_REVALIDATE_SECRET>
content-type: application/json

{ "paths": ["/"], "tags": ["posts"] }
```

Mount the webhook only when the app has a secret, as the create-what
full-stack `server.js` does:

```js
const secret = process.env.WHAT_REVALIDATE_SECRET;
const handle = createRequestHandler({
  routes,
  cache,
  ...(secret ? { revalidateWebhook: createRevalidateWebhook(cache, { secret }) } : {}),
});
```

Mounted that way, `POST /__what_revalidate` answers 404 while the secret is
unset, and 401 to a call with a missing or wrong `x-what-revalidate-secret`
header. A webhook created with an empty or missing secret is still mounted
and refuses every call with 401. Either way the endpoint is never open to the
public. Vura sets `WHAT_REVALIDATE_SECRET` for a build with `revalidate`
jobs. Without them, set it in the project's environment yourself.

### Cloudflare Workers

```js
// worker.js
import { createCloudflareHandler } from 'what-framework/server';
import { routes } from './routes.js';
export default createCloudflareHandler({ routes });
```

```toml
# wrangler.toml
name = "my-what-app"
main = "worker.js"
compatibility_date = "2026-01-01"
```

Enable AsyncLocalStorage with the `nodejs_compat` compatibility flag
(`compatibility_flags = ["nodejs_compat"]`): without it, code a component or
a server action runs after an `await` loses its request (`getRequest()` is
null), and the queries it reads get an empty cache of their own instead of the
request's (their data is then not in the page's data channel). An action's
code before its first `await` still sees its request.

`wrangler dev` to verify locally, `wrangler deploy` to ship. The handler is a
standard ES module worker (`{ fetch(request, env, ctx) }`); `env`/`ctx` are
exposed to loaders/renderers as `request.__env` / `request.__ctx` for KV/D1
bindings and `ctx.waitUntil`. The core handler hands `ctx.waitUntil` to the ISR
engine, so a stale page's background regeneration finishes after the response
is sent. For ISR across isolates, pass a KV/redis-backed `what-isr` store as
`cache` (in-memory caches don't survive isolate recycling). The Worker entry
runs in workerd in the test suite through the Vura adapter, which is built on
it (`test/adapter-vura-workerd.test.js`).

## Sub-path Exports

| Path | Contents |
|---|---|
| `what-server` | `renderToString`, `renderToStream`, `definePage`, `generateStaticPage`, `server` |
| `what-server/islands` | Full islands hydration runtime (`Island`, `island`, `hydrateIslands`, `autoIslands`, `createIslandStore`; preserves `data-island` after hydration and marks `data-island-hydrated="true"`; supports `<Island as class style clientOnly>`) |
| `what-server/islands-lite` | Lightweight zero-core client-only island loader (`registerLightIsland`, `mountLightIslands`, `onMount`, `onLightMount`, ~1.8 KB gzipped vs ~27 KB full islands; also mirrored via `what-framework/islands-lite`) |
| `what-server/actions` | Server actions and mutations, `revalidatePath`, `revalidateTag` |
| `what-server/form` | `<Form>` and `ACTION_ENDPOINT`, without the renderer or adapters |
| `what-server/ssr-runtime` | The runtime half of what-compiler's server target (compiled output imports it as `what-framework/ssr-runtime`); not for application code |

## API

| Export | Description |
|---|---|
| `renderToString(vnode)` | Render a component tree to an HTML string |
| `renderToHydratableString(vnode)` | The same, with the hydration keys and markers `hydrate()` reads |
| `renderToStream(vnode, options?)` | Stream HTML shell-first; returns `{ shellReady, allReady, response, pipe, readable, abort }`, also async-iterable |
| `renderToStringAsync(vnode, init?, options?)` | The settled page as a string: `{ body, head, loaderData, resources, owned, ctx, response }`. `init` is `{ loaderData?, signal?, request?, response? }` (a `createResponse()`); any other field rejects with a `TypeError` |
| `renderDocument(page, reqCtx?, options?)` | Run the loader and render a whole document, settled |
| `renderDocumentStream(page, reqCtx?, options?)` | Run the loader and stream a whole document |
| `createResponse()` | A response object to pass as `reqCtx.response` from a custom server |
| `getRequest()` | The request being answered: in a server render, a loader, or an action the built-in endpoints run; else null |
| `ensureServerRuntime()` | Install the async request context where the host has one (every render calls it) |
| `definePage(config)` | Define page rendering mode and metadata |
| `generateStaticPage(page, data?)` | Generate a full HTML document |
| `server(Component)` | Mark a component as server-only |
| `action(fn, options?)` | Define a server action; on the client a transition that revalidates `revalidate` paths and `invalidates` query keys inside it |
| `Form` | `<Form action={serverActionOrDispatch} redirect?>`: a real form that runs as a transition when mounted; `useFormStatus()` reads it. Without JavaScript the dispatch of `useActionState(serverAction)` posts to its page, which renders with the action's result for that form |
| `createFormPostHandler(options?)` | Run a form posted to a page by the action endpoint's rules, for a custom server: `null`, `{ response }` or `{ actionState, headers }` |
| `useOptimistic(state, update?)` | The root entry's `useOptimistic`, re-exported: `[optimistic, addOptimistic]` as in React 19; call `addOptimistic` inside `startTransition` and the overlay drops when the action's transition commits ([ASYNC.md](https://github.com/CelsianJs/what-framework/blob/main/docs/ASYNC.md)) |
| `sendFile(req, res, file, options?)` | Node: answer GET or HEAD with an allowed file, br or gzip for text, ETag and 304 |
| `clientPackages({ root, dev?, production? })` / `importMapFor(packages)` | Node: the framework packages a buildless page loads, and their import map |
| `modulePreloads(entry, { importMap, resolveFile })` / `modulePreloadTags(urls)` | Node: the entry's static import closure, and its `<link rel="modulepreload">` tags |
| `invalidatePath(path)` / `onRevalidate(path, cb)` | what-framework/data's, re-exported: refetch what was read on `path` and run its callbacks |

## Links

- [Documentation](https://whatfw.com)
- [GitHub](https://github.com/CelsianJs/what-framework)

## License

MIT
