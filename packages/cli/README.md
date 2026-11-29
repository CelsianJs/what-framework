# what-framework-cli

CLI for [What Framework](https://whatfw.com). Provides a zero-config dev server with HMR, production builds with content hashing and gzip, preview server, and static site generation.

## Install

```bash
npm install what-framework-cli --save-dev
```

Or use directly:

```bash
npx what-framework-cli dev
```

## Commands

### `what dev`

Start a development server with hot module reloading via WebSocket.

```bash
what dev
what dev --port 8080
what dev --host 0.0.0.0
```

Features:
- WebSocket-based HMR with automatic reconnection. The socket accepts a browser page only from loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`), the exact `--host`, or a name in `allowedHosts` / `--allowed-hosts`, at the dev port (`allowedHosts: true` accepts any origin). An IP-literal page on another address is refused, though its IP is a Host the server answers. With `--host 0.0.0.0` (or `::`) the machine's own addresses are accepted too, so a phone on the LAN gets live reload from `http://<this machine's IP>:<port>`; otherwise pass the IP itself as `--host`. A refused page is named once in the terminal.
- Bare import transforms (`what-framework`, `what-framework/router`, `what-framework/server` -> `/@what/*.js`)
- File-based routing from `src/pages/`
- SPA fallback for client-side routing
- Server action endpoint

### `what build`

Create a production build: minified JavaScript, content hashing, and gzip compression.

```bash
what build
```

Output:
- Minified JS. The parser separates comments and whitespace from code, retains the line breaks JavaScript needs, and preserves the spelling of strings, templates and regular expressions. HTML keeps its authored formatting.
- Content-hashed filenames for cache busting (`main.js` becomes `main.3f2a9c1d.js`). A module whose path contains `index` keeps its name. Hashes follow module dependencies, so a change to `label.js` also renames the modules that reference it.
- The build rewrites HTML `src` and `href` attributes, static imports, re-exports, literal `import()` calls and `new URL("./worker.js", import.meta.url)` references to hashed app modules. Literal paths also accept template literals without substitutions. Copied assets retain their filenames.
- Only executable inline scripts are parsed as JavaScript. Invalid inline scripts report their location in the HTML file.
- Gzipped copies of all JS files
- `manifest.json` mapping original filenames to hashed versions when hashing is enabled
- The framework runtime under `dist/@what/` (unhashed, so app imports keep resolving)

An app module or executable inline script with a computed `import()` (for example, `` import(`./locale-${lang}.js`) ``) keeps all app filenames stable. The build names the file that prompted this and writes an empty hash manifest. Both literal and computed imports use the same files. To enable hashing, use a lookup of literal imports such as `{ en: () => import('./locale-en.js') }`.

Set `hash: false` in `what.config.js` to keep the source filenames explicitly.

The build fails with a non-zero exit code if there is no app to build, if the
framework runtime cannot be resolved (`npm install what-framework`), or if any
bare import specifier survives into the output.

### `what preview`

Preview a production build locally.

```bash
what preview
what preview --port 4000
```

### `what generate`

Static site generation. Runs a build, then pre-renders every page module in
`pagesDir` to `dist/<route>/index.html` (running each page's `loader` first and
collecting its `<Head>` tags). Dynamic routes (`[id].js`) are skipped.

```bash
what generate
```

### `what start`

Run the project's full-stack server (`server.js`, Node adapter + ISR). Scaffold
one with `npm create what@latest -- --fullstack`.

```bash
what start
```

### `what init`

Create a new project (prefer `npx create-what` for the full scaffolding experience).

```bash
what init my-app
```

## Configuration

Create a `what.config.js` in your project root:

```js
export default {
  mode: 'hybrid',          // 'static' | 'server' | 'client' | 'hybrid'
  pagesDir: 'src/pages',   // Pages directory for file-based routing
  outDir: 'dist',          // Build output directory
};
```

## Options

`what dev` and `what preview` answer only requests whose Host is localhost (or
`*.localhost`), an IP address, their `--host`, or a name in `allowedHosts`
(`what.config.js`, a list, or `true` for any) or `--allowed-hosts`; any other
Host, and a value that is not a host name or address at all, gets 403. A page
on another site that points its own domain at your machine (DNS rebinding)
cannot read your sources or your build through it. The HMR WebSocket answers a
page's Origin by the same list, at the dev server's port.

| Flag | Description | Default |
|---|---|---|
| `--port` | Server port | `3000` (dev), `4000` (preview) |
| `--host` | Server host | `localhost` |
| `--allowed-hosts` | `what dev` and `what preview`: more Host names to answer, comma-separated (`true` for any) | |
| `--version` | Print the CLI version | |

## Links

- [Documentation](https://whatfw.com)
- [GitHub](https://github.com/CelsianJs/what-framework)

## License

MIT
