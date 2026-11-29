# Native What and React in one app

Write your app in native What and use React packages inside it, with plain
JSX on both sides:

```jsx
// src/Dashboard.jsx: a native What file
import { signal } from 'what-framework';
import { BarChart, Bar, XAxis } from 'recharts';

const sales = signal([{ day: 'Mon', total: 3 }]);

export function Dashboard() {
  return (
    <main>
      <h1>{sales().length} days</h1>
      <BarChart width={300} height={150} data={sales()}>
        <XAxis dataKey="day" />
        <Bar dataKey="total" />
      </BarChart>
    </main>
  );
}
```

`<h1>` is native What: the component runs once and only that text updates.
`<BarChart>` is a React component: it renders with React's rules, and when
`sales` changes it gets the new `data` and re-renders without being rebuilt.

## Setup

```js
// vite.config.js
import { defineConfig } from 'vite';
import what from 'what-compiler/vite';
import { reactCompat } from 'what-react/vite';

export default defineConfig({
  plugins: [what(), reactCompat()],
});
```

With both plugins, what-react compiles in mixed mode. With `reactCompat()`
alone, every JSX file is React code (REACT-COMPAT.md).

`npm create what` with "Add React library support" scaffolds this setup.

### TypeScript

- Add `what-react/mixed` to `compilerOptions.types` (or
  `/// <reference types="what-react/mixed" />` in `src/vite-env.d.ts`). React
  components then type-check as tags in native files, with their props
  checked. A native-only app leaves it out and keeps What's stricter
  component types.
- Install `@types/react` and `@types/react-dom`: they are what
  `import { useState, type ChangeEvent } from 'react'` means to `tsc`.
  what-react's own declarations cover its runtime exports, not React's type
  vocabulary (`ChangeEvent`, `CSSProperties`, …).
- The mixed TypeScript scaffold checks `src/react/` as a referenced project
  with React's `jsxImportSource`. Put React TSX there and run
  `npm run typecheck` (`tsc --build`). TypeScript writes the React project's
  declarations and build info to `node_modules/.cache/`; the native project
  uses those declarations and checks its own JSX with What's types. Neither
  project emits JavaScript. The scaffold's Vite config uses
  `reactCompat({ react: ['src/react/'] })` to compile the same directory as
  React. The React project can import library declarations and files in its
  own directory. For source imports that cross the boundary in both
  directions, a single TS project with per-file pragmas remains an option.

```tsx
// src/react/Field.tsx
import { useState, type ChangeEvent } from 'react';

export function Field() {
  const [text, setText] = useState('');
  return <input value={text} onChange={(e: ChangeEvent<HTMLInputElement>) => setText(e.target.value)} />;
}
```

A single-config app can keep React files anywhere and start each React TSX
file with `/** @jsxImportSource react */`. TypeScript selects JSX types per
project or from a file's pragma. The dev server names a React TSX file that
has neither the pragma nor a nearest `tsconfig.json` setting
`jsxImportSource: "react"`. A clean `tsc --noEmit` invocation does not
build the declarations of referenced projects.

## Which files are React files

A `.jsx`/`.tsx` file of your app is a **React file** when it:

- imports `react` or `react-dom` (type-only imports do not count),
- calls a hook it imports from React code (`useForm()` from
  `react-hook-form`, `useStore()` from a zustand store file), also as a
  member of a namespace or default import (`rhf.useForm()` with
  `import * as rhf from 'react-hook-form'`),
- starts with `/** @jsxImportSource react */`, or
- matches the `react` option: `reactCompat({ react: ['src/legacy/'] })`
  (path prefixes from the project root, RegExps or functions).

Every other file is a **native file**. `/** @jsxImportSource what-framework */`
makes a file native whatever it imports.

In the dev server, an edit that turns a file from one kind into the other
(adding or removing its `react` import, say) reloads the page, but the files
that import it stay compiled for what it was. Restart the dev server after
such an edit (a known issue in 0.15.0).

## In a native file

A JSX tag whose component comes from React (an npm package that depends on
`react`, or a React file of your app, also through `export ... from` barrels)
starts a **React island**. A member tag counts by its object: `<motion.div>`
and `<Dialog.Root>` are React tags when `motion` and `Dialog` come from React.
Everything inside that tag follows React's rules:

- Props are values. They are built again whenever a signal they read
  changes, and the React tree below is reconciled, so React state survives.
- Host elements inside the tag (`<span>`, `<button>`) are React elements, so
  libraries that inspect or clone their children (`asChild`, Recharts' axes)
  see what they expect.
- A native component written inside the tag still runs once and keeps its
  state; each React render hands it the new prop values.

A component the file makes with a React package is React code too, and a
tag of it is a React tag: `const Button = styled.button\`…\``,
`styled(Button)\`…\``, `styled.input.attrs({…})\`…\``, Emotion's
`styled('span')({…})`, `motion.create(Box)`, a member of a React import
(`const Chart = lib.Chart`), also when another file of the app makes it and
exports it. A component is React code where it is made.

Two things a native file hands React code are handled where they are
written:

- A native component given to a React package as a value
  (`components={{ a: Link }}` for react-markdown, `rowComponent={Row}` for
  react-window) renders as the native component it is: it runs once, keeps
  its state and reads its props live, as a native component written inside
  a React tag does. A library that calls it as a plain function (a
  formatter) gets the function's own result.
- JSX in the arguments of a React package's function
  (`toast.custom(() => <b>…</b>)`, `toast(<span>…</span>)`, in a native
  click handler) is React elements, as in a React file: the package renders
  them again in place, and a native component in them keeps its state.

What the plugin cannot see from the source is found when the page runs:
native code that renders a React component object it holds in a binding
(`<props.as />`, `const Tag = pick()`), a `memo()`, `forwardRef()`,
`lazy()`, a context, a context's provider or a class marked
`isReactComponent`, renders it as an island.

Outside React tags, the file is native What, compiled by what-compiler as
always. A native file that uses no React component compiles exactly as it
would without what-react.

## In a React file

Its components are React components: hooks return values and components
re-render. A native component it renders (imported from a native file or a
native package) runs once and keeps its state, also where the file hands it
to a React package as a value (`components={{ a: Link }}` with `Link`
imported from a native file of the app). It reads its props live, so
each React render shows the new values, a prop the React parent passes on a
later render reaches it in place, and a callback prop always calls the
latest one. React elements it is handed (`children`, a `header` prop) are
rendered by React where it places them, keeping their state and context.

One React element is handed over as one placeholder to place. Several
(`children` with more than one child, any array that holds an element) are
an array with a placeholder per child, so the native component can count
them, take one by index and place each where it wants:

```jsx
// Native: the first child in the header, the rest in the body.
export function Split(props) {
  return (
    <section>
      <header>{props.children[0]}</header>
      <main>{props.children.slice(1)}</main>
    </section>
  );
}
```

The array is what a native component gets from native JSX: nested arrays
are flat and empty children (`null`, `false`) are left out, so
`{open && <Body />}` adds an entry when `open` turns true. Text children are
placeholders too. Each placeholder carries a key (the child's key, or its
position in React's list): when the list changes, what-core keeps the ones
that stayed, and React state inside them survives. While the list keeps its
shape the native component is not told anything: React patches each child
in place.

A What signal read while a React component renders re-renders that component
when it changes, so React files can read native state directly.

## Translate mode

`reactCompat({ translate: true })` compiles the function components of the
app's React files as native What components, which run once, where the
result behaves as React's. A component it cannot show to behave the same
stays a React component on what-react, as in a React file without it: the
choice is per component, so a file can hold both. `translate` also takes
the files it applies to, as the `react` option does
(`translate: ['src/screens/']`).

```js
// vite.config.js
export default defineConfig({ plugins: [what(), reactCompat({ translate: true })] });
```

```jsx
// src/Counter.jsx: a React file, compiled as a native What component
import { useState, useEffect } from 'react';

export function Counter({ step }) {
  const [count, setCount] = useState(0);
  const label = `${count} clicks`;
  useEffect(() => { document.title = label; }, [label]);
  return <button onClick={() => setCount(count + step)}>{label}</button>;
}
```

What it compiles that to, in React's terms:

- **State.** `count` is What's accessor, and each read of it is a call
  where it stands, so `{label}` is a binding and a click updates that one
  text node. The setter is What's: a value or an updater, `Object.is`
  equality, and the DOM updates when the task's microtasks run, as React's
  do.
- **Values the body derives.** A `const` that reads state, a prop, context
  or another such value (`const total = count * 2`, `const { name } =
  user`, `items.filter(…)`) is a lazy memo read where it is used. A
  destructured prop is read as `props.<key>` where it is used, defaults
  included.
- **Branches.** An early return or a returned conditional on those values
  follows them (the compiler's branch lowering, GOTCHAS.md section 12).
- **Hooks with deps.** `useEffect` and `useLayoutEffect` run again, and
  `useMemo` and `useCallback` compute again, only when a dependency changes
  by `Object.is`, as React's do. Without deps a memo follows what it reads,
  and an effect runs again when a value it read changes.
- **Functions React would call later** (an event handler, an effect, a
  callback) see the values of the render they came from: each reads the
  values it uses when it starts, and what it makes (a timer's callback, a
  promise's continuation, the cleanup an effect returns) reads those.
  `setCount(count + 1)` twice in one handler adds one, a timeout reads the
  count of the click, and a cleanup undoes what its run did. A function that
  renders (JSX, a row of `.map()`) reads them where they are used.
- **useRef, useContext, useReducer, useId** are What's, and so is a custom
  hook the file declares, with the components that call it: its arguments
  are handed to it as accessors and its result is one. `useContext` reads a
  React context from the nearest React provider above (a provider in a React
  tree, or in a translated component's JSX) and follows it.
- **memo()** around a translated component is dropped: it renders once.
- **Host elements** keep React's DOM rules: a `style` number is pixels
  (React's unitless properties excepted), `strokeWidth` on an SVG element is
  `stroke-width`, `onFocus` and `onBlur` bubble with React's types, a
  callback ref's cleanup runs (or the ref is called with `null`) when the
  element goes, and a handler handed in (a prop, a React package's
  callback) gets React's event methods (`isPropagationStopped`,
  `isDefaultPrevented`, `persist`, `nativeEvent`). The props a spread hands
  an element (`function Box(props) { return <div {...props} />; }`, an icon
  that spreads its props on `<svg>`) get the same rules when the element
  is made, and a live prop among them stays live.

A translated component works in both directions with React code. React code
that renders it (an element of it, by value, `memo()` of it, on the server
and while hydrating) mounts it once as a native component, keeps its state
and hands it each render's props in place. JSX of a translated component
whose tag is React's (a package's component, a component of the file that
stays React, a React context's provider) is a React island, as in a native
file; the `children` it hands such a tag are built where React mounts them,
so the native components among them find the React context around them.
Another file imports a translated component as a native one: a native file
renders it without an island. An error an effect or a reducer of a
translated component throws inside a React tree goes to the React error
boundary above, and React's `flushSync` shows a native component's new
props before it returns.

**The root.** In an entry, `createRoot(el).render(<App />)` whose `App` is a
component translate mode made native (the file's own or an imported one),
or a native component, mounts `App` as native What mounts a component:
React's root would only hand it to its native leaf. The entry then imports
nothing of what-react's runtime, so an app whose components all translated
ships native What and translate mode's few helpers (`what-react/translated`,
under 1 kB gzip). `ReactDOM.createRoot(el)`, `const root = createRoot(el);
root.render(<App />)` with `root` used nowhere else, and `<StrictMode>`
around the element mount natively too. A root given options
(`createRoot(el, { identifierPrefix })`), one the app holds and uses again
(`root.unmount()`, a second `render`), one written inside a function or a
block, and one whose element is anything else (a component that stays
React, a host element, two children of `<StrictMode>`) stay React's, and so
does `hydrateRoot()`. A React component in the translated tree (a package's
component, one kept on what-react, a React context's provider, a `lazy()`
route) is an island: it brings what-react's runtime into the bundle and
renders by React's rules, as in a native file. React code the plugin does
not compile (a `.js` file's `createRoot(el).render(createElement(App))`)
renders a translated component natively as well.

To hydrate a translated app, build the server with what-compiler and
`reactCompat({ translate: true })`, and compile the browser JSX for
hydration (`what({ hydratable: true })`, or an SSR-oriented Vite configuration
that enables it automatically). The standalone `react-dom/server` string and
stream renderers write the native hydration markers. `hydrateRoot()` uses
them to claim the server nodes, preserving focus and values typed before
hydration. Use the HTML from the matching translated server build. HTML from
React, manually written HTML, and `renderToStaticMarkup()` output lack the
markers needed by translated components.

`what-react/translated` is an internal import in generated code. The
`reactCompat()` Vite plugin resolves it. Translate mode requires that plugin
and what-compiler for both builds.

What keeps a component on what-react, and the reason a development build
reports for it (`ERR_NOT_TRANSLATED` with the construct's location, on the
page and in `what_errors`):

- a hook it does not translate: a React package's (`useForm()`), a custom
  hook of another file, `useSyncExternalStore`, `useTransition`,
  `useDeferredValue`, `useImperativeHandle`, `useOptimistic`,
  `useActionState`, `use`, `useInsertionEffect`, `useEffectEvent`;
- a call of React's own API in it (`createPortal`, `cloneElement`,
  `Children.map`, `startTransition`, `flushSync`), which works on React's
  elements and tree;
- a `let` assigned again while it renders, a statement that runs while it
  renders (`console.log(…)`, `items.push(…)`, a loop), state set while it
  renders, a `ref.current` read while it renders, `this`, `arguments`;
- a tag held in a value (`<Icon />` with `Icon` a prop);
- `forwardRef()`, and `memo()` with a comparison function;
- an event handler that builds JSX;
- a ternary that switches between two `<input>` (or `<textarea>`,
  `<select>`) elements in one place, which React keeps as one element;
- an effect, memo or callback with deps that hands on a function of the
  component (a listener, an interval) that reads a value missing from those
  deps: React's keeps the value of the render that made it;
- JSX that what-compiler does not compile as React renders it (a static
  `data:` URL, a `<tr>` written straight in a `<table>`): the reason quotes
  what-compiler's code (`ERR_UNSAFE_STATIC_MARKUP`,
  `ERR_INVALID_HTML_NESTING`).

Measured on 2026-11-28 (Chromium): the React-habit suite passes 16 of 16
patterns in translate mode with every component translated, where swapping
the import to native What passes 3. The unmodified js-framework-benchmark
React app scores 1.47 (script time, geomean against vanilla JS) in translate
mode, against 1.49 for native What with a component per row, 1.43 for
native What with the rows inline, 3.61 on what-react and 5.67 on React 19
(`benchmark/krausest/RESULTS.md`, at fda18f23 on a quiet machine; `node
build-all.mjs && node bench.mjs --throttle 1 vanilla what what-rows react
react-compat react-translate` in `benchmark/krausest` runs these columns
alone; a loaded machine moves each figure by about a tenth). Its bundle is 13.1 kB gzip in
translate mode, every component translated and its root mounted natively,
against 12.6 kB for native What with a component per row, 21.4 kB on
what-react and 61.4 kB with React 19 (2026-11-29, `node build-all.mjs`).

What is not the same as React:

- A function a component keeps from an earlier render (a callback a child
  stored in a ref, a listener an effect with `[]` registered from a
  function the component declares when that function's values are in the
  deps) reads the latest values: React's stale closure, where it does not
  matter for the result, is not kept. The shapes where it does are kept on
  what-react (above).
- An effect without deps runs again when a value it read changes, not after
  every render; a translated component has no renders to count.
- `useLayoutEffect` runs with the passive effects, in the order they are
  written, before the browser paints; React runs every layout effect of a
  commit before any passive one.
- `useCallback` returns the same function for the component's life, which
  calls the callback of the latest deps; React returns a new one when they
  change, so an effect that lists it runs again there.
- An object or an array a translated parent writes in its JSX
  (`options={{ size: n }}`) is made again when a value it reads changes,
  not on every render of the parent, and a function written there
  (`onPick={() => pick(id)}`) is made once and reads the values when it is
  called. A child's effect, memo or callback that lists one in its deps
  runs again when `n` changes (the object) or never (the function), where
  React runs it after each of the parent's renders, for any reason (React's
  lint warns that such a dependency changes on every render). A parent on
  what-react hands a new object or array on each of its renders, as React
  does, and a function as one that calls the latest, the same for the
  child's life ("In a React file", above).
- An inline callback ref is called once; React calls it again on every
  render, with `null` and then the element.
- In the dev server an edit to a file that has translated components
  reloads the page (Fast Refresh is for React files that translate
  nothing). An edit that makes a component translate, or stay React,
  compiles the page's modules again, so the files that import it render it
  the new way.
- A component exported as `export default () => …` or
  `export default function () {}` has no name: it is not translated.
- A root that mounts natively has no React root around the tree: the
  passive effects another React root has pending do not run before it
  mounts, as they do before a React root renders.
- A translated component a file declares with `function` is in the bundle
  even where nothing renders it: it is marked when the module runs, and
  what its JSX holds comes with it (an island in it brings what-react's
  runtime). One written `const Row = memo(function Row() {…})` is left out
  where nothing reads it.

Tests: `test/translate.test.js` (the rules above, kept components and their
reasons, both directions, server rendering and hydration),
`test/translate-root.test.js` and `test/translate-root-build.test.js` (the
root, in Vite builds and the dev server too),
`test/matrix-browser.mjs --translate` (the 40 package fixtures with their
own components translated).

## Context

React context crosses native layers: a React component inside a native
component inside a React provider finds the provider. What context crosses
React layers: a native component inside a React island finds the What
providers around the island, and a React component reads What context with
React's `useContext`, given the context what-framework's `createContext`
made. It gets the value the What providers around its island give (the
context's default outside them) and renders again when that value changes.
What's own `useContext` is for native components: in a React component it
finds no provider and returns the default.

## Server rendering

React islands render on the server with React's server rules: each
component renders once, hooks give their initial values, effects do not run,
`useSyncExternalStore` reads its server snapshot (without one it throws
React's error, and the island renders in the browser), a `<Suspense>`
whose children suspend writes its fallback, and an `<Activity mode="hidden">`
writes nothing (hydration builds its content in the browser, hidden, as
React does). Host elements' props are
written as React's server renderer writes them where the browser can tell
the difference (an object on a custom element writes nothing,
`draggable={false}` writes `draggable="false"`, `title={true}` nothing,
`xlinkHref` `xlink:href`, `strokeWidth: 2` is unitless; REACT-COMPAT.md,
Known limitations, lists what differs only in the HTML text). Native components inside an island
render on the server too, and React context reaches React components inside
them. what-server writes each island between `<!--[]-->` markers (its
hydratable renderers, the stream and `renderToStringAsync`).

Hydration adopts the server's native nodes as always and hands each island
its markers. Once the walk is done, the island renders as it would in the
browser, but every element and text node it mounts is the server's node at
that place (src/hydrate.js): nothing is created, moved or removed where the
browser renders what the server did. Event handlers and refs attach to the
server's nodes, layout effects see them, and effects run once, in the
browser. Whatever the page held in those nodes stays: focus, a selection,
text typed before the page hydrated, a scroll position, a playing video, an
image that has loaded, a CSS transition. What-react's Vite plugin installs
this in a build what-compiler compiles for hydration (below); without it, an
island renders in the browser and replaces the server's HTML.

What that looks like, measured on the 40 package fixtures
(`matrix-browser.mjs --serve=ssr`, Chromium; 32 of them render on the
server with real React, each as a React file and, for 19, as a native file
too):

- Every element and text node the server wrote for an island is in the page
  afterwards wherever React's hydration keeps it (a library that removes
  nodes in an effect removes them on both; the island of `hydration-edges`
  that throws while it hydrates is left empty, by design), and hydration
  creates no more nodes than React's does: none in 21 fixtures (React: none
  in 20); in the other 11 a
  library builds nodes in an effect once it has mounted (Recharts draws its
  chart, the virtualized lists their rows, TipTap its editor), and the count
  is React's. The matrix checks both against the real React run of each
  fixture.
- A field of an island that the user focused and typed into before the page
  hydrated keeps the focus in all 12 fixtures that have one, and the text
  in the 6 where React keeps it (Ant Design, cmdk, hydration-edges,
  input-otp, react-hook-form, TanStack Table). In the other 6 React itself
  puts the field's value back
  (a controlled field that renders again), and so does what-react. The
  matrix checks it against the React run: what React keeps, what-react has
  to keep.
- No frame shows less than React's hydration shows, and the layout shift
  Chromium reports is React's (0 to 0.59, the largest for Ant Design).

Before this, an island's server HTML was replaced: every island element was
built again, and focus and typed text were lost in all 11.

React's rules, where they can be seen (react-dom 19.3.0 and 19.3.1, measured
in `test/island-adopt.test.js` and `test/island-adopt-faults.test.js`):

- The server writes `<!--$--><!--/$-->` between two texts in a row, where
  React writes `<!-- -->`, so the browser keeps them as two text nodes to
  adopt. An empty string renders nothing, on the server and in the browser,
  as in React.
- An attribute the server wrote stays as it is when it is the client's: no
  attribute is written again. One that differs takes the client's value and
  is reported (React keeps the server's and warns in development). One the
  client does not render (an extension's `data-gramm`, a password manager's
  `autocomplete`) stays, and is reported, as React keeps it and warns.
- A text that differs takes the client's text in the server's node and is
  reported. Where an element's children differ from the server's in
  structure (a node the client does not render, one the server did not,
  another tag), the client renders that element's children again, all of
  them, in place of the server's: one item's typed text, focus, scroll
  position or open `<details>` never ends up in another's node. React
  renders the nearest `<Suspense>` boundary again (the root when there is
  none). At an island's top, or a `<Suspense>`'s, the island or that
  boundary's content is rendered again. Each report is one
  `ERR_HYDRATION_MISMATCH` per element and kind, with what-core's record
  (kind `text`, `tag`, `missing`, `extra-nodes`, `marker` or `attribute`),
  as a development diagnostic and to hydrate()'s `onHydrationError` in every
  build. A form and a button keep nodes the client does not render at their
  end, unreported, as React keeps them (a password manager's). Raw HTML
  (`dangerouslySetInnerHTML`) that differs keeps the server's; development
  reports it, as React warns.
- `suppressHydrationWarning` keeps an element's own attributes and text as
  the server wrote them, unreported (React's rule).
- A form field keeps what the user did to it before hydration: its value is
  not written, onChange fires at the next edit with the whole text, and a
  controlled field shows its value again when it renders again, as in React.
  An uncontrolled textarea keeps typed text too, where React puts back a
  default that is not empty; a controlled one shows its value at once, as
  in React.
- A form whose `action` is a function (a button's `formAction`, a
  `useActionState` action) has React's guard as its action on the server
  (`javascript:throw new Error('React form unexpectedly submitted.')`), and
  the page a small capture script (the form's last child, once a page): a
  submit before the island hydrates neither navigates nor puts the fields in
  the URL, and the action runs with what was submitted once the island has
  hydrated, as React replays it. Under a Content Security Policy that allows
  scripts by nonce, pass the nonce to what-server's renderer (`nonce` in
  `renderDocument`, `renderDocumentStream`, `renderToStream` or
  `renderToStringAsync` options): the capture script carries it and runs.
  A policy that refuses the script (no nonce given, or none allowed) keeps
  the guard working (the javascript: URL is refused too), and the
  submission is lost.
- An island that throws while it hydrates, with no error boundary above it,
  takes nothing else down: the walk, the other islands and the native page
  hydrate. What its render did goes (no ref or effect of it runs), and it
  renders again in the browser, as React renders a root again after an error
  while hydrating; if that throws too, the island is left empty, as React
  unmounts such a root (the server's HTML of a component that cannot render
  in the browser would look live and do nothing). The error goes to the
  console in every build and to `onHydrationError` as `{ kind: 'error',
  recovery: 'client-render' | 'none', error }`. An error boundary inside
  the island catches it first, as always.
- `useId` combines the island's owner path with the position of each
  component in the React tree. A portal or server-only `<noscript>` can
  render independently of the siblings around it. Each React element that
  native code places in a hole has its own owner path there, as an island
  does. The React elements a native component is handed (its `children`, a
  slot prop) take the component's position, each slot apart from the
  others.
- Hoistable React metadata, precedence styles, async scripts and preload
  hints are collected into the server document's head. Use a document
  renderer or `renderToStringWithHead` when you need the collected tags.
- `useSyncExternalStore` reads the server snapshot in everything the island
  renders while it hydrates (a portal's content and what is rendered anew
  included, so two readers of one store agree in that commit), then renders
  again with the client's when it differs.
- A portal renders nothing on the server (React's server renderer throws
  on one) and its children are created in the browser, as in React.
- What a `<noscript>` holds is rendered on the server; in the browser no
  component in it renders or runs an effect, as in React.
- Refs attach and layout effects run in one pass, children first, as React
  interleaves them; insertion effects before, passive effects after.
- A native component that a React library wraps in `memo()` or `forwardRef()`
  (react-window memoizes its `rowComponent`) renders and hydrates as the
  native component itself does.
- A `<Suspense>` the server rendered is adopted; one whose fallback the
  server wrote (its children suspended there) renders afresh in the browser,
  as React renders such a boundary. When something inside a boundary
  suspends while it hydrates, the boundary keeps the server's HTML as it is,
  shows no fallback, and hydrates once the promise settles; if it renders
  again on the client first, its server HTML goes and it renders as any
  boundary does. Both are React's behaviour.

A native component a React tree renders hydrates in place too, an island
inside it included: the server brackets it (`<!--[]-->…<!--/[]-->`), and
what-core walks that bracket (render.js `_hydrateRange`, called from
hydrate.js claimNative). React elements it places (its `children`, a slot
prop) are adopted too: the server writes what each one renders between
region markers (`<!--$-->…<!--/$-->`, server.js `placed`), and the
browser's placeholder for it takes that region and claims its nodes once
the native walk is done (hydrate.js adoptSlot). So are React elements
native code places in a hole itself (a value a React file made): the server
writes each as an island, and the hole's React container takes those nodes
as one list (hydrate.js unwrapRows). What is not adopted yet: a What
accessor or boundary placed in React elements. The browser builds those
again in place of the bracketed nodes, so focus and typed text inside them
are lost. React elements around them are adopted.

With Vite, the plugin selects island adoption in a hydratable client
build by adding `import 'what-react/hydrate-islands'` to the JSX modules
what-compiler compiles for hydration. This runs before a top-level
`hydrate()` and leaves the adoption code out of mount-only builds.
`reactCompat({ hydrateIslands: false })` selects `what-react/claim-islands`
to render over the server's island region.

With esbuild, Rollup, webpack, or another standalone bundler,
`ReactIsland` from `what-react/mixed` installs adoption as the native
hydration walk reaches its first island. Build the native page for hydration.
An explicit `import 'what-react/claim-islands'` before hydration selects
replacement instead of adoption. For a page that places React elements
directly into native holes, use `what-react/hydrate-islands` to install
adoption before the walk reaches any holes.

A component that throws on the server leaves its island empty there and the
browser renders it; the server prints a warning that names the error, in
production too. A hook that finds no component rendering fails the page's
render instead: on a server that means two copies of what-react are loaded
(below), and every island would be empty.

The client build that hydrates has to be compiled for it (what-compiler's
`hydratable`). The plugin decides from the Vite config (`appType: 'custom'`,
an SSR build, `--ssrManifest`); a plain `vite build` whose pages a server
renders needs `what({ hydratable: true })`, or hydration reports
`ERR_HYDRATION_MISMATCH` and renders the page again.

A library can still need the browser to draw: Recharts 3 measures its chart
in an effect, so the server writes its sized wrapper and the browser draws
the SVG into it, as React's own server renderer does. Eight of the 40
fixtures do not render on the server with real React either (a store that
reads `localStorage` or `window` as it loads, a browser router, a portal
target read while rendering); an island like that is left to the browser.

### What a server render bundles

A package that Node loads itself (an external) gets Node's `react`, which is
React, not what-react. So `reactCompat()` tells Vite to bundle, in a server
render (`ssr.noExternal`):

- `what-react`, always. Left external, Node loads a second copy beside the
  one the `react` alias bundles, hooks and the island renderer never see
  each other's components, and every island renders empty. A server build
  that would hold two copies is refused with an error that says so.
- the React packages the app depends on (found from its package.json) and
  the React packages those depend on.
- in a production server build (`vite build --ssr`), also the React packages
  that ship CommonJS only, and everything a React package depends on. A
  bundled package's imports are otherwise left in the bundle for Node to
  resolve, and Node refuses what bundlers accept (a directory import:
  react-transition-group's `dom-helpers/addClass`).
- in the dev server, automatic detection checks the package entry selected
  for a Node SSR import, including nested export conditions and `default`
  targets. For example, Material UI 7.3.11 selects an ES module from a
  directory with its own `package.json`. CommonJS files imported by a
  bundled package are converted as they load, such as
  `react-transition-group/cjs/TransitionGroupContext.js` imported by Material
  UI. A React package with a CommonJS-only entry stays external there. An
  island that depends on it may fall back to the browser with the warning
  above. The production server build bundles CommonJS packages as well.

`reactCompat({ autoDetect: false })` adds only `what-react`; the list is then
yours (`ssr.noExternal`). `ssr.external` in your config wins over it.

## Fast Refresh

In the dev server an edit to a React file is a hot update, as React's Fast
Refresh makes it: the page stays, and each of the file's components on it
renders again with the new code.

- A function component keeps its state (`useState`, `useReducer`, `useRef`
  and the rest) when it calls the same hooks as before, in the same order,
  assigned to the same names, with the same initial state for `useState` and
  `useReducer`, and when the custom hooks it calls do too. Otherwise it
  mounts fresh, and so does a class component on every edit, and every
  component of a file that has `// @refresh reset` in it.
- An edited component's effects run again, each after its last run's
  cleanup, and its `useMemo` and `useCallback` values are made again,
  whatever their deps say, as React's Fast Refresh does: the new code of an
  effect or a memo shows. The renders after the edit compare deps as before.
- `memo()`, `forwardRef()` and `lazy()` refresh the component inside them; a
  ref keeps pointing at what it pointed at, and a lazy component does not
  load again. The default export a higher-order component made
  (`export default withRouter(Page)`) keeps its state.
- A file that exports only components accepts its own update. One that
  exports anything else (a hook, a context, an object; a value that stays
  the same, like a number, is allowed) is not a refresh boundary: the update
  goes to the files that import it, as Vite sends any module's, and the
  React files among them refresh, with the components of the edited file.
- A component with no name (`export default () => …`, `export default
  function () {}`) mounts fresh on every edit of its file, as React's does,
  and nothing else does.
- A native component in the edited React tree keeps its state, and a React
  island refreshes inside its native page, whose state stays. That holds
  when the edited file is not a refresh boundary too: the native file that
  imports it takes the update without building itself again for a React
  component's new version, so its other islands keep their state. A native
  component whose own code reads a value the edited file exports (not a
  component) is built again, and the islands inside it start again.
- A render error after an edit that no error boundary catches shows in Vite's
  error overlay, the page keeps what it showed, and the save that fixes it
  renders it again. An error boundary that caught an error (after an edit or
  not) is mounted again by the next save, so it tries its children again
  with the new code.
- A render error no boundary catches outside an edit (a click) empties the
  React tree that was rendering, as React's does; the next save renders it
  again, with the state its components kept, and a first render that threw
  at the top of a root renders on the next save too.
- Each refresh is a hot update in the devtools: `what_events { types:
  ["hmr"] }` lists it as `fast refresh` with the components that rendered
  again with their state, those mounted fresh, and what failed.

The plugin registers each component of a React file under its file and name,
with the hooks it calls (`src/refresh-transform.js`), and adds the module's
`import.meta.hot.accept`; what-react renders every mounted instance with the
newest version of its component (`src/refresh.js`). None of it is in a
production build. `reactCompat({ refresh: false })` turns it off, and an edit
reloads the page. Tests: `test/refresh.test.js`, and
`npm run test:browser:refresh` (a mixed app and a full-compat app in a real
dev server, in Chromium, WebKit and Firefox).

## Limits

- A `<StrictMode>` wrapper removed by the native `createRoot` rewrite does
  not run React's development double render or effect replay. This includes
  React islands inside that native root. React-only roots still run
  StrictMode checks on their React subtrees.

- A React element that native code places in a hole itself (a value a React
  file made and handed over, not a React tag and not `children` given to a
  native component) renders as an island of its own, by React's rules. A
  keyed list of such elements keeps each row by key when the list changes:
  its nodes, its React state, the text typed in it and the focus
  (`test/native-keyed-list.test.js`, `test/native-keyed-scenes.test.js`,
  `test/native-placed-elements.test.js`). In every build, whether its native
  code makes vnodes (h()) or not, what-core's regions hand what-react each
  value that holds a React element (vnode-renderer.js
  `_installForeignRows`), and the hole becomes a
  React container: what-react's reconciler renders the value there as a
  component renders what it returns, with the same keys, arrays, fragments,
  commit order, error boundaries and Suspense as anywhere else in
  what-react. Each array of the hole is a list of its own, a row is kept by
  its key (unkeyed, its place) and its type and renders its new props, a
  key that moves to another array mounts again, and what leaves is removed
  once the rows have rendered, before what stays detaches a ref or runs a
  layout effect (a what-react commit, below). A top-level unkeyed fragment
  stands for its children, rows in an `<svg>` are SVG, a controlled native
  `<select>` takes its value when the option for it arrives (until then it
  selects none; React's selects its first option), and a row that moves
  gets the focus back if the move took it. Each run of the hole is a
  commit, run untracked; a fallback an error boundary or Suspense queued
  inside the hole renders before the run returns. An error no boundary
  catches unmounts the hole's rows and is reported, as React unmounts a
  root. The hole's first rows run
  their refs and layout effects once native code has placed the page (on
  the microtask after its build). The rows go with the native owner of the
  hole, at once: what-core takes the owner's nodes out of the page as it
  stops, so when a callback of the hole's own commit stops it (a removed
  row's cleanup, a ref, an effect), the commit sets nothing more up on
  nodes out of the page, every cleanup of what it set up runs, and the
  callback's own cleanup runs as it returns. React finishes such a commit
  on nodes still in the page (the incoming rows' refs and effects run) and
  then unmounts; what-react cannot keep what-core's nodes in the page, so
  it ends the commit there (`test/native-keyed-commit.test.js`). An unmount
  the hole asks for itself (an error no boundary caught) runs with the
  commit's passive effects. Passive effects run on the microtask
  after a commit (React runs them before a `flushSync` returns), and
  insertion effects at the commit's end, not between the DOM changes of
  each component.
  A page that hydrates adopts the server's nodes for the hole's elements
  (Server rendering), and keeps them by these rules from then on. This comes
  with `what-react/mixed`, which a React file's JSX imports once
  what-react's plugin lowers it, so elements made only without JSX
  (`React.createElement` in a file with no JSX, or a package) are built
  again. what-react wraps the vnode rows installed when it loads; where
  native code first calls h() in a chunk loaded after it (a lazy route that
  alone uses h()), what-core's keyed rows take such a value from then on
  (a row whose props change is built again there).
- A what-react commit of an urgent update (in a root, an island or a hole)
  renders each component and updates its nodes as it goes, and removes
  what leaves (cleanups, ref detaches, nodes out of the page) once the
  whole render is done, or as soon as it is to put a node into the page,
  before it does; React renders everything first, then removes, then
  updates. A transition renders first, in the background, and commits
  after (REACT-COMPAT.md, Transitions). A
  controlled field's `value` (and any element's `value` prop) is written
  after the removals, as React writes it in its mutation phase: a
  `<select>` whose option for the value left and came back under another
  key selects the new one, a class's `getSnapshotBeforeUpdate` reads a
  field's value as it was, and a field's new value is written before any
  element of the commit goes into the page, so a custom element's
  `connectedCallback` reads it, as in React (a snapshot rendered after an
  element went into the page in the same commit reads the new value). A value the browser refuses
  (a controlled text value on a field that became a file input) goes to the
  error boundary of the component that rendered the field, as in React.
  Where a class with `getSnapshotBeforeUpdate` is mounted, a commit renders
  every component first, then takes every snapshot, then changes the page,
  as React does: a snapshot sees none of the commit's changes, and the rows
  it removes are still there. A removed row's layout and ref cleanups run
  before any row that stays detaches a ref or runs a layout effect, and
  before any new row goes into the page, as in React, but after the rows
  before them in the tree got their new props and text (React runs them
  before those changes). New and moved nodes go in left to right, each
  before the next node that stayed, as React places them: a custom
  element's `connectedCallback` sees the same siblings, and none of the rows
  the commit removes. Components that are queued on their own in one flush
  (each its own state update) render one after another, and what one
  removed is removed before the next renders, so a component its parent
  removed is never rendered again. An element whose children become text,
  and a portal moved to another container, take their old children out as
  they render. A keyed move that took
  the focus from an element gives it back, with its selection, before the
  layout phase, as React does (an autoFocus or a layout effect that moves
  it still wins); in an iframe's document it does not (React's does)
  (`test/commit-order.test.js`).
- A list whose render throws after it began (a `memo` comparison that
  throws or suspends) unmounts what it showed with the commit's removals:
  every ref, layout and passive cleanup runs once, on nodes still in the
  page, and rows the failed render built are never set up. Under an error
  boundary this is React's order. Under `<Suspense>` React keeps the old
  rows, hidden, detaches their refs and layout effects and keeps their
  passive effects until they show again or unmount; what-react unmounts
  them and mounts them again when the content loads. A render error that
  a component's own body throws, or a component that suspends, is caught
  where it is, and the boundary renders its fallback in the same commit,
  before the commit's removals and effects: the siblings it replaces set
  up no ref or effect, as in React (their nodes went into the page, and
  leave it). A `<Suspense>` whose content suspends after it was shown keeps
  that content mounted and hidden, its refs and layout effects detached
  until it shows again, as in React; siblings that rendered in the same
  urgent update keep that render (React throws it away), so their new
  passive effects run.
- A `createRoot()` handle owns one root, and its `render()` goes the same
  way whether the root is mounted or not, as React's updateContainer:
  outside a render, a commit or its effects it commits before it returns;
  asked for while one runs (a layout effect of the root's own first commit,
  another root's removed row's cleanup, a passive effect), it commits once
  that commit is done, after its passive effects, and the renders asked
  for until then are one, the last element's, as React batches them. Each
  root rendered that way runs its own passive effects before the next one
  renders, as React flushes a synchronous commit's. React renders one asked
  for from a layout effect or a cleanup there too; one asked for from a
  passive effect React renders in a task after it, what-react before
  `flushSync` returns. A render asked for in the root's first commit
  replaces that tree once the commit is done; a root's first render asked
  for from an effect sets nothing up for the elements it is merged past.
- `unmount()` is a render of nothing that goes the same way, as React's is:
  asked for from a callback of the root's own commit (a removed row's
  cleanup, a ref, an effect, the first commit's included), it runs once
  the commit is done: the commit finishes on nodes in the page, its
  passive effects run, every callback has returned its cleanup, and then
  every cleanup runs, of everything the root held then. With `flushSync`
  all of it happens before it returns, as in React; without it, with the
  commit's passive effects on the next microtask (React unmounts at the end
  of the commit either way). It takes the place of a render of the root
  still waiting, which sets nothing up. A passive effect still waiting when
  the root renders again runs first, as React runs them before it
  renders; if it unmounts the root, that render is not done. `render()`
  after `unmount()` throws React's error 409 ("Cannot update an unmounted
  root."), also while the unmount waits; a second `unmount()` on a handle
  does nothing, so an old handle never touches a new root in the same
  container. Unmounting removes only the root's own nodes, as React does
  (a root that never rendered empties its container, as React's first
  commit does).
- `render()` outside a render, a commit or its effects commits before it
  returns, where React schedules it: two `render()` calls in one task
  commit one after the other, where React commits only the last. If the
  first one's passive effect unmounts the root, it runs before the second
  render, which is not done (React commits the second and releases it at
  the unmount); nothing either set up outlives the unmount
  (`test/root-lifecycle.test.js`).
- React hooks run only in React files. Calling one in a native component
  throws `ERR_HOOK_OUTSIDE_RENDER`.
- A native component inside a React tree gets a prop its React parent
  passes on a later render, and not on the first, where it reads it, in
  place and with its state: what-core takes a key its props do not hold yet
  for a live prop (dom.js `_isLiveProp`), so a binding or a placed child
  that reads it shows it once it comes. A copy or spread of the props made
  before then (`<input {...props} />`, a rest element) holds the keys it
  saw, as a spread always does in native code; read the prop by its name
  where a later one matters.
- A native component that reads one child by index in an expression that
  runs again (`{props.children[0]}`) builds that child again when the list
  of children changes (a child came, went or moved), and React state inside
  it is lost. Rendering the list (`{props.children}`, or a slice of it)
  keeps every child that stayed; so does a child placed once, outside JSX
  expressions (`const first = props.children[0]`).
- A React tree native code places (a React tag, a hole's elements, React
  children a native component places) takes the namespace of the element
  it mounts in (runtime.js `_placeMode`): known where the tree is placed in
  a parent element, or where compiled JSX placed the native code inside an
  `<svg>` or a `<math>` (a component called there, and what it builds).
  Where native code builds the tree before it places it and nothing names
  the place (children a native component of another file puts in its
  `<svg>`), an element only SVG has (`<g>`, `<path>`, `<circle>`) is SVG
  and so is what it holds, as what-core creates such an element; a tag SVG
  shares with HTML (`<a>`, `<title>`, `<style>`, `<script>`) at the very
  top of that tree is HTML there. Put it inside a `<g>`, or let the React
  component render its own `<svg>`.
- Imports are followed through static `export { X } from`, `export * from`
  and `import X` + `export { X }`, and a module-level binding made from a
  React import (`styled.button\`…\``, `lib.Chart`, `connect(…)(View)`). A
  plain React function component reached any other way (a function's
  return value, a computed member `lib[name]`) is native unless its file is
  a React file; use the `react` option or the pragma. A `memo()`,
  `forwardRef()`, `lazy()`, context or class reached that way is found when
  it renders.
- What the plugin hands React code as a native component is a name it
  sees in the React tag's props or the React call's arguments: a native
  component of the file, or one imported from a native file of the app
  (`components={{ a: Link }}`). One placed in an object written elsewhere
  (`const components = { a: Link }` at the top of the file, then
  `components={components}`) is called by React as a React function
  component: built again on each render, with no state of its own. Write
  the object in the tag's props. JSX built outside a React tag and outside
  a React call's arguments, then handed to React code (`const body = <b />;
  toast(body)`), is native DOM, placed once as it is.
- In development an edit to a React file is a hot update (Fast Refresh,
  above). A change to what makes a file a React file or a native one
  (removing its `react` import, a re-export other files' tags depend on)
  reloads the page. A
  component exported as `export default () => …` or
  `export default function () {}` has no name, so its file is not a refresh
  boundary and its importers take the update (React's rule too); the
  component mounts fresh, and the components beside it keep their state. A
  native component that reads a value a React file exports (not a
  component) is built again when that file is edited, and the React islands
  inside it start again, where a React parent would render again and keep
  its children's state. A `lazy()` written in an edited file keeps the component it loaded,
  even where its loader now names another file.
- In development a saved edit to a native file is applied in place, as in an
  app with no React file (what-compiler's README, "Hot replacement"): each
  instance of a native component whose code changed is built again where it
  stands, with its own state while its state calls are unchanged, inside a
  React tree too, and the React components and islands around it keep their
  state and their nodes. what-compiler leaves a React
  file's output alone (it carries what-react's marker), so a native edit
  never touches a React file.
- Inside a React tag the cost is React's; outside, What's.
- An event runs its handlers in the order of its path through both kinds
  of code, innermost first, as it would if every layer were React or every
  layer native: a native button inside a React card runs before the card's
  `onClick`, and its `stopPropagation()` keeps that `onClick` from running;
  a React button inside native code runs before the native handlers around
  it and can stop them. The React root's listener runs the native handlers
  below it in their places between its own, and what-core's listener on the
  document runs the ones above it. React's change event follows its own
  event the same way (all the `onInput`s, then all the `onChange`s).
- Each React island has its own event path. An island that native code
  places without a container delegates from its top-level elements. React
  elements a native component places are a React root of their own: their
  handlers run, and their `onChange` fires, there, and the React component
  that handed them over sees the click as a DOM ancestor does, not its
  change. Portals delegate from their target container and follow their
  React ancestors: a native element around the island is not one, so it
  does not see a click inside the portal.
- Inside a React tag props follow React's rules; outside, What's, also in
  the same file. A `style` number is the case most often met:
  `style={{ height: 240 }}` on a host element inside a React tag is
  `240px`, and on a native element What adds no unit, so the browser drops
  the value without a word (a container that should give a React chart or
  diagram its size then has none). Write `'240px'` on native elements.
- An island stands between the two comment markers what-core gives a
  component that returns several nodes; a native component inside React
  adds two comment markers of its own. React components add none, and
  `null`, `false` and a portal leave no node, except at an island's top
  (outside every element it renders), where each is one comment so the
  island keeps a node (REACT-COMPAT.md, Known limitations).
- Hydration adopts what React renders in an island, a native component a
  React tree renders (with what-core's `_hydrateRange`), the React elements
  it places (its `children`, a slot prop) and the React elements native code
  places in a hole, not a What accessor or boundary placed in React
  elements: that part is built again in place of the server's nodes, and
  focus or typed text in it is lost (Server rendering).
- Where hydration differs from React's (Server rendering and
  REACT-COMPAT.md, Known limitations, have each): children that differ in
  structure are rendered again for their element, where React renders the
  nearest `<Suspense>` again; an attribute that differs takes the client's
  value, where React keeps the server's; an uncontrolled textarea keeps
  what was typed; a form
  submitted before hydration is lost where a Content Security Policy refuses
  the capture script (it carries the server renderer's `nonce` when one is
  given; a synchronous `renderToHydratableString` takes none), or when its form is
  rendered again because its structure differed; a click on an island before
  the page has hydrated is lost, as in React without a boundary to replay
  it; the server's HTML differs from React's in its text only (bare
  booleans, `&#39;`, two comments between texts, attribute order); a portal renders nothing on the server,
  where React throws.
- A client production build (`vite build` without `--ssr`) does not carry
  the island server renderer: what-react's plugin leaves it out of the
  bundle, so a React island cannot be rendered to a string in the browser
  (it renders empty, with a warning). The dev server and a server build
  carry it.
- In the dev server, a React package whose selected SSR entry is CommonJS
  stays external. An island that needs what-react hooks from that package
  may render in the browser. A production server build bundles the package.
  A dependency of a React package that
  Node and a bundler load differently (no `exports`, a CommonJS `main`, an
  ES `module` build: @emotion/hash 0.8 under antd) is bundled in the dev
  server too, so its default import is the module's, as in a production
  build.
- The dev server needs no list of React packages: every dependency is
  pre-bundled by Vite as in any app, and `react` inside the bundles is the
  page's one what-react. `reactCompat({ exclude: ['pkg'] })` keeps a package
  out of pre-bundling; its CommonJS dependencies then have to be in
  `optimizeDeps.include`, as Vite's documentation says for any excluded
  package.
- A renderer built on `react-reconciler` (react-three-fiber's `<Canvas>`,
  ink) renders React components into its own host, and a native What
  component has no place there: one inside the renderer's tree (a native
  file's component in a `<Canvas>`) is `ERR_RECONCILER_CHILD`. Place it
  beside the renderer's root. The renderer itself works in a React file of
  a mixed app as in full compat (REACT-COMPAT.md, "Custom renderers").

## How it works

`reactCompat()`'s mixed plugin runs before what-compiler. In a native file it
replaces each React tag, with its subtree, by
`<ReactIsland view={() => createElement(...)} />` (through an arrow the module
defines, which what-compiler calls as a plain function), a native component
from `what-react/mixed` that mounts a what-react root and renders `view` under a
signal tracker. The JSX in a React package's call becomes `createElement`
calls, and a native component named as a value in either becomes
`nativeValue(Name)`. In a React file it lowers all JSX to what-react's
`createElement` and wraps native tags with `nativeRef()`, which mounts the
native component once with a props object of getters. what-compiler skips
React files and compiles native files as usual. Tests:
`test/mixed-plugin.test.js` (which files and tags are React),
`test/mixed-library.test.js` (components made with a React package in a
native file, native components and JSX handed to React code),
`test/native-new-prop.test.js` (a prop a React parent passes later),
`test/island-svg.test.js` (the namespace a React tree takes from its place),
`test/native-placed-elements.test.js` (React elements native code places,
with what-core's vnode renderer in the program and while hydrating),
`test/mixed.test.js` (state, props, context and cleanup across the boundary),
`test/mixed-ssr.test.js` (server render, the stream, hydration, keyed rows),
`test/island-adopt.test.js` and `test/island-adopt-compiled.test.js` (an
island adopting the server's HTML, React's rules beside each, every kind of
mismatch), `test/island-adopt-faults.test.js` (an island that throws, ids
around Suspense, children that differ in structure, attributes only the
server has, a form submitted before hydration, refs and layout effects in
order), `test/island-server.test.js` (the server's markup against React's),
`test/island-hydration.test.js` (islands that native code swaps or removes
after hydration), `test/vite-plugin.test.js` (the dev server, a dev-server
render and a production server build of an installed app: one what-react in
each), `test/mixed-browser.mjs` (a Vite build, the dev server, and a server
render the browser hydrates, in Chromium, with Recharts, react-hook-form and
React context) and `test/matrix-browser.mjs` (40 package fixtures driven in
Chromium as React files inside a native app, 20 of them also written as
native files: Radix, MUI, Ant Design, Headless UI, Recharts, react-select,
framer-motion and others; as a production build, in the dev server, and
rendered by a production server build and hydrated; the table is in
REACT-COMPAT.md).
