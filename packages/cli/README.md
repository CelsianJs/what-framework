# what-framework-cli

CLI for [What Framework](https://whatfw.com). Provides a zero-config dev server with live reload, production builds with content hashing and gzip, a preview server and static site generation for buildless apps, plus `what info` and `what doctor` for any What project.

The dev server and build serve buildless apps: an `src/index.html` entry and `src/pages/`, written with `h()` or plain modules. They do not compile JSX. An app made with `npm create what@latest` (the Vite SPA and islands templates, and the full-stack template) runs with its own npm scripts: `npm run dev`, `npm run build`. Run in such an app, `what dev`, `what build` and `what preview` stop and name the script to run instead.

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

Start the buildless development server. It reloads the page through a WebSocket when a file under `src/` changes.

```bash
what dev
what dev --port 8080
what dev --host 0.0.0.0
```

Features:
- WebSocket live reload with automatic reconnection. The socket accepts a browser page only from loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `[::1]`), the exact `--host`, or a name in `allowedHosts` / `--allowed-hosts`, at the dev port (`allowedHosts: true` accepts any origin). An IP-literal page on another address is refused, though its IP is a Host the server answers. With `--host 0.0.0.0` (or `::`) the machine's own addresses are accepted too, so a phone on the LAN gets live reload from `http://<this machine's IP>:<port>`; otherwise pass the IP itself as `--host`. A refused page is named once in the terminal.
- Bare import transforms (`what-framework`, `what-framework/router`, `what-framework/server` -> `/@what/*.js`)
- File-based routing from `src/pages/`
- SPA fallback for client-side routing
- Server action endpoint

### `what build`

Create a production build: minified JavaScript, content hashing, and gzip compression.

```bash
what build
what build --json   # { ok, outDir, files, bytes, gzipBytes, hashed, hashSkipped, manifest }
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
what preview --port 4000 --host 0.0.0.0
```

It serves `dist/` the way a static host does: a file as it is, a directory URL
(`/about/`) from its `index.html` (the pages `what generate` writes), and a
directory without its trailing slash (`/about`) with a 302 to the slash. A
navigation that matches no file gets `dist/index.html`, the single-page
fallback. A navigation is a path whose last segment has no extension
(`/dashboard`), or any request that accepts `text/html`, so a route such as
`/users/ada.lovelace` still opens in the browser. Any other missing path
(`/nope.js`) gets 404.

### `what generate`

Static site generation. Runs a build, then pre-renders every page module in
`pagesDir` to `dist/<route>/index.html` (running each page's `loader` first and
collecting its `<Head>` tags). Dynamic routes (`[id].js`) are skipped.

```bash
what generate
what generate --json   # the build summary plus pages: [{ route, file }], skipped: [{ route, reason }]
```

### `what start`

Run the project's full-stack server (`server.js`, Node adapter + ISR). Scaffold
one with `npm create what@latest -- --fullstack`.

```bash
what start
```

### `what init`

Create a new project. Every argument goes to create-what, so `what init my-app --template=islands --yes` is `npm create what@latest my-app -- --template=islands --yes`. Without a terminal it never prompts.

```bash
what init my-app
```

### `what info`

What this project is and how to run it: its kind (Vite SPA, islands, full-stack, buildless), the command for each step (`npm run dev` or `what dev`), the Node.js version, every What package with its declared range and installed version, the MCP client configs that start `what-devtools-mcp`, whether its bridge is running, and the agent instruction files.

```bash
what info
what info --json
```

### `what doctor`

Checks the setup and prints a fix for each problem: Node.js, every declared What package installed, all of them on one release (compiled output runs only on its own release's runtime), `what-compiler/vite` in a Vite SPA's config, the deprecated `what-mcp`, the MCP config and the `what-devtools-mcp` Vite plugin, a stale MCP bridge file, a `what.config.js` that does not load, and `AGENTS.md` or `CLAUDE.md`. It exits 1 when a check fails; a warning alone exits 0.

```bash
what doctor
what doctor --json
```

### `what help`

`what <command> --help` (or `what help <command>`) prints a command's options and exits without running it. `what help --json` prints every command and option as JSON.

## Exit codes and output

- `0` on success, `1` on any failure, including an unknown command or option and a value that is not valid (`--port abc`).
- An option the command does not take is an error, not ignored. Options take `--name value` or `--name=value`.
- `--json` (`build`, `generate`, `info`, `doctor`, `help`) prints one JSON document on stdout. For `build` and `generate` progress goes to stderr, and a failure prints `{ "ok": false, "command", "error" }`.
- A port that is in use, a syntax error in a module (with its `file:line:column`) and a `what.config.js` that does not load each end the command with a message saying what to do, not a stack trace.

`what dev` no longer starts `what-devtools-mcp`. Your agent's MCP client starts it from `.mcp.json`; a second copy started by the dev server held its ports, so the agent's server exited. `--no-mcp` and `--mcp-port` are still accepted and do nothing.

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

| Flag | Commands | Description | Default |
|---|---|---|---|
| `--port` | `dev`, `preview` | Server port | `3000` (dev), `4000` (preview) |
| `--host` | `dev`, `preview` | Host to bind (`0.0.0.0` for every interface) | `localhost` |
| `--allowed-hosts` | `dev`, `preview` | More Host names to answer, comma-separated (`true` for any) | |
| `--json` | `build`, `generate`, `info`, `doctor`, `help` | JSON on stdout | |
| `--help`, `-h` | every command | The command's options, without running it | |
| `--version`, `-v` | | Print the CLI version | |

## Links

- [Documentation](https://whatfw.com)
- [GitHub](https://github.com/CelsianJs/what-framework)

## License

MIT
