#!/usr/bin/env node

// What Framework - CLI
// Commands: dev, build, preview, generate

import { existsSync, readFileSync, mkdirSync, writeFileSync, readdirSync, statSync, copyFileSync, realpathSync } from 'fs';
import { join, resolve, relative, extname, normalize, sep, posix } from 'path';
import { createServer } from 'http';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath, pathToFileURL } from 'url';
import { createHash } from 'crypto';
import { gzipSync } from 'zlib';
import { networkInterfaces } from 'os';

// Security: Prevent path traversal attacks. `userPath` is a URL pathname, so it
// starts with '/', so it must be joined onto the base as a RELATIVE path, otherwise
// resolve() would discard the base entirely.
function safePath(base, userPath) {
  try {
    let decoded;
    try {
      decoded = decodeURIComponent(userPath);
    } catch {
      return null;
    }
    if (decoded.includes('\0')) return null;

    // Reject paths that contain .. segments (path traversal attempt)
    const normalized = normalize(decoded);
    if (normalized.startsWith('..') || normalized.includes('/..') || normalized.includes('\\..')) {
      return null;
    }

    // Never serve dotfiles (.env, .git, ...)
    if (normalized.split(/[\\/]/).some((s) => s.length > 1 && s.startsWith('.'))) {
      return null;
    }

    // Get the real base path (resolve symlinks)
    const realBase = realpathSync(base);

    // Resolve the user path against the base, always relatively
    const rel = normalized.startsWith('/') || normalized.startsWith('\\') ? '.' + normalized : './' + normalized;
    const resolved = resolve(realBase, rel);
    if (!isInside(resolved, realBase)) return null;

    // readFileSync follows symlinks, so the RESOLVED target must be contained too:
    // `public/leak.txt -> ../../.env` passes the textual check but escapes the root.
    const real = realpathSync(resolved);
    if (!isInside(real, realBase)) return null;

    return real;
  } catch {
    return null;
  }
}

function isInside(target, base) {
  return target === base || target.startsWith(base + sep);
}

// The path of a request target, or null for one that is not a path (`*`, an
// absolute URL) or that the URL parser rejects. `//x` is the path `//x`:
// resolving the target against a base would read it as another host. A
// target holding a dot segment (literal or percent-encoded) or a backslash is
// refused too: the parser resolves it to a path other than the one sent, as
// what-server's requestUrl refuses it.
const DOT_SEGMENT = /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i;
function targetPath(target) {
  if (typeof target !== 'string' || !target.startsWith('/')) return null;
  const end = target.search(/[?#]/);
  const raw = end < 0 ? target : target.slice(0, end);
  if (raw.includes('\\') || DOT_SEGMENT.test(raw)) return null;
  try {
    return new URL(`http://localhost${target}`).pathname;
  } catch {
    return null;
  }
}

// The hosts `what dev` and `what preview` answer: a page on another site that
// rebinds its own domain to this machine (DNS rebinding) sends its own name as
// the Host, and would read the sources or the build. Allowed, as Vite allows
// them: localhost and *.localhost, an IP address, the --host the server
// listens on, and the config's `allowedHosts` (a list of names, or true for
// any) with --allowed-hosts (comma-separated). Any other Host is answered 403.
// The value is read as a host first (what-server's request-url.js grammar: a
// name or an IP literal, an optional port), so a name that is not one
// (`evil.test/.localhost`, `evil.test:1#.localhost`) is no host at all.
const HOST = /^(?:[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_.])?|\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?$/;

function hostAllowance(host, config, flag = getFlag('--allowed-hosts', '')) {
  if (config.allowedHosts === true || flag === 'true') return (header) => typeof header === 'string' && HOST.test(header);
  const names = new Set(['localhost', host, ...(Array.isArray(config.allowedHosts) ? config.allowedHosts : []), ...flag.split(',')]
    .map((name) => String(name).trim().toLowerCase()).filter(Boolean));
  return (header) => {
    if (typeof header !== 'string' || !HOST.test(header)) return false;
    const value = header.toLowerCase();
    const name = value.startsWith('[') ? value.slice(0, value.indexOf(']') + 1) : value.replace(/:\d*$/, '');
    return names.has(name) || name.endsWith('.localhost') || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(name) || name.startsWith('[');
  };
}

// WS handshakes are exempt from the same-origin policy, so any page the developer
// browses could otherwise subscribe to the HMR stream (a live feed of edited file
// paths), and the Origin is the only check. It is narrower than the Host's: an
// IP literal is a safe Host (no other site can rebind it), but any site can
// serve its page from an IP of its own. Allowed, at this server's port:
// loopback (localhost, *.localhost, 127.0.0.0/8, [::1]), the exact --host, and
// the config's `allowedHosts` names with --allowed-hosts (true: any origin).
// Bound to every interface (`--host 0.0.0.0` or `::`), the machine's own
// addresses are allowed too: a page can carry one of them as its Origin only if
// this machine served it, which is how a phone on the LAN opens the dev server.
// Non-browser clients send no Origin at all; browsers always do.
// The machine's addresses are read at each check, so an address it gave up is
// refused and one it gained is allowed.
function originAllowance(host, config, flag = getFlag('--allowed-hosts', ''), interfaces = networkInterfaces) {
  if (config.allowedHosts === true || flag === 'true') return () => true;
  const everywhere = host === '0.0.0.0' || host === '::' || host === '[::]';
  const names = new Set([host, ...(Array.isArray(config.allowedHosts) ? config.allowedHosts : []), ...flag.split(',')]
    .map((name) => String(name).trim().toLowerCase()).filter(Boolean));
  // Node 18.0-18.3 gave `family` as a number.
  const own = (hostname) => Object.values(interfaces()).flat().some((a) => a
    && (String(a.family) === 'IPv6' || String(a.family) === '6' ? `[${a.address}]` : a.address).toLowerCase() === hostname);
  return (hostname) => names.has(hostname) || hostname === 'localhost' || hostname.endsWith('.localhost')
    || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname) || (everywhere && own(hostname));
}

// Why a live-reload Origin is refused, or null when it is allowed: the
// server's own scheme, port and an allowed host. No Origin (a client that is
// not a browser) is allowed.
function originRefusal(origin, originAllowed, port) {
  if (!origin) return null;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return 'it is not an http(s) origin';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'it is not an http(s) origin';
  if (!originAllowed(url.hostname.toLowerCase())) return 'add its host to allowedHosts (or --allowed-hosts), or pass it as --host';
  const at = url.port || (url.protocol === 'https:' ? '443' : '80');
  return at === String(port) ? null : `its port ${at} is not this dev server's (${port})`;
}

function isAllowedOrigin(origin, originAllowed, port) {
  return originRefusal(origin, originAllowed, port) === null;
}

// A refused live-reload origin is named once, so a page that loads but never
// reloads says why. The Origin is client data: every character outside
// printable ASCII is written as \uXXXX, so none reaches the terminal as a
// control (a C1 byte such as CSI passes Node's header parser as latin-1). The
// first 32 are named; then one line says the rest are not.
const refusedOrigins = new Set();
const ORIGINS_NAMED = 32;
function warnRefusedOrigin(origin, reason) {
  if (!origin || refusedOrigins.has(origin) || refusedOrigins.size > ORIGINS_NAMED) return;
  refusedOrigins.add(origin);
  if (refusedOrigins.size > ORIGINS_NAMED) {
    console.warn(`[what dev] live reload refused for ${ORIGINS_NAMED} origins: further refused origins are not listed one by one`);
    return;
  }
  console.warn(`[what dev] live reload refused for the page at ${printable(String(origin).slice(0, 200))}: ${reason}`);
}

function printable(text) {
  return `"${text.replace(/[^\x20-\x7e]|["\\]/g, (c) => (c === '"' || c === '\\' ? `\\${c}` : `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`))}"`;
}

// Simple WebSocket implementation using native Node.js APIs (no external deps)
class SimpleWebSocketServer {
  constructor({ server, originAllowed, port }) {
    this.clients = new Set();
    server.on('upgrade', (req, socket, _head) => {
      if (req.headers.upgrade?.toLowerCase() !== 'websocket') return;

      const key = req.headers['sec-websocket-key'];
      const refusal = originRefusal(req.headers.origin, originAllowed, port);
      if (!key || refusal !== null) {
        if (refusal !== null) warnRefusedOrigin(req.headers.origin, refusal);
        socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const accept = createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');

      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '', ''
      ].join('\r\n'));

      const client = new SimpleWebSocket(socket);
      this.clients.add(client);
      client.onclose = () => this.clients.delete(client);
      this.onconnection?.(client);
    });
  }
  on(event, handler) {
    if (event === 'connection') this.onconnection = handler;
  }
}

class SimpleWebSocket {
  constructor(socket) {
    this.socket = socket;
    /** @type {(() => void) | null} Assigned by the server that owns this client. */
    this.onclose = null;
    /** @type {((event: { data: string }) => void) | null} */
    this.onmessage = null;
    this.socket.on('close', () => this.onclose?.());
    this.socket.on('error', () => this.onclose?.());
    this.socket.on('data', (data) => this._handleData(data));
  }

  _handleData(buffer) {
    // Simple WebSocket frame parsing (text frames only)
    try {
      const firstByte = buffer[0];
      const opcode = firstByte & 0x0f;
      if (opcode === 0x08) { this.socket.end(); return; } // Close frame

      const secondByte = buffer[1];
      let payloadLength = secondByte & 0x7f;
      let offset = 2;

      if (payloadLength === 126) {
        payloadLength = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLength === 127) {
        payloadLength = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }

      const masked = (secondByte & 0x80) !== 0;
      let maskKey;
      if (masked) {
        maskKey = buffer.slice(offset, offset + 4);
        offset += 4;
      }

      let payload = buffer.slice(offset, offset + payloadLength);
      if (masked) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i % 4];
        }
      }

      if (opcode === 0x01) { // Text frame
        this.onmessage?.({ data: payload.toString('utf8') });
      }
    } catch {}
  }

  send(data) {
    try {
      const payload = Buffer.from(data, 'utf8');
      const length = payload.length;
      let header;

      if (length < 126) {
        header = Buffer.alloc(2);
        header[0] = 0x81; // FIN + text opcode
        header[1] = length;
      } else if (length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x81;
        header[1] = 126;
        header.writeUInt16BE(length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x81;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(length), 2);
      }

      this.socket.write(Buffer.concat([header, payload]));
    } catch {}
  }

  close() {
    try {
      const closeFrame = Buffer.from([0x88, 0x00]);
      this.socket.write(closeFrame);
      this.socket.end();
    } catch {}
  }
}

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const cwd = process.cwd();
const MAX_ACTION_BODY = 1024 * 1024;
const packageVersion = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

const args = process.argv.slice(2);
const command = args[0];

const commands = { dev, build, preview, generate, start, init };

const help = `
  what - The closest framework to vanilla JS

  Usage: what <command>

  Commands:
    dev       Start dev server with HMR
    build     Production build
    preview   Preview production build
    generate  Static site generation (pre-render src/pages to HTML)
    start     Run the full-stack server (Node adapter + ISR)
    init      Create a new project (same scaffold as npm create what@latest)

  Options:
    --port     Dev server port (default: 3000)
    --host     Dev server host (default: localhost)
    --version  Print the CLI version
  `;

function main() {
  if (command === '--version' || command === '-v') {
    console.log(packageVersion);
    return;
  }
  if (!command || command === '--help' || command === '-h') {
    console.log(help);
    return;
  }
  if (!commands[command]) {
    console.error(`\n  Unknown command: ${command}`);
    console.error(help);
    process.exit(1);
  }
  commands[command]();
}

// Guarded so the module can be imported (by tests) without running a command.
// argv[1] is the bin symlink under node_modules/.bin, hence the realpath compare.
function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) main();

export { safePath, isAllowedOrigin, originRefusal, warnRefusedOrigin, hostAllowance, originAllowance, targetPath, transformImports, fileToRoute, resolveFrameworkModule, guarded, minifyJS };

// --- Dev Server ---

// A request listener no request can end the process with: a throw or a
// rejection answers 500, or closes the connection once the response began.
function guarded(listener) {
  return (req, res) => {
    const fail = (error) => {
      console.error(`[what] ${req.method} ${String(req.url).slice(0, 200)} failed: ${error && error.message}`);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Internal Server Error');
    };
    try {
      Promise.resolve(listener(req, res)).catch(fail);
    } catch (error) {
      fail(error);
    }
  };
}

async function dev() {
  const port = getFlag('--port', 3000);
  const host = getFlag('--host', 'localhost');
  const config = await loadConfigAsync();
  const runtimeDirs = requireRuntimeDirs('what dev');

  const hostAllowed = hostAllowance(host, config);
  const server = createServer(guarded(async (req, res) => {
    if (!hostAllowed(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end(`Host not allowed. Add it to allowedHosts in what.config.js, or pass --allowed-hosts.`);
      return;
    }
    let pathname = targetPath(req.url);
    if (pathname === null) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }

    // Handle server actions
    if (pathname === '/__what_action' && req.method === 'POST') {
      const actionId = req.headers['x-what-action'];
      let body = '';
      let size = 0;
      let tooLarge = false;
      req.on('data', chunk => {
        if (tooLarge) return;
        size += chunk.length;
        if (size > MAX_ACTION_BODY) {
          tooLarge = true;
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'Request body too large' }));
          req.destroy();
          return;
        }
        body += chunk;
      });
      req.on('end', async () => {
        if (tooLarge) return;
        try {
          // Parsed for validation only: a malformed body must reach the catch
          // below rather than be answered with the dev placeholder.
          JSON.parse(body);
          // In production, this would call the registered action
          // For dev, we'll return a placeholder response
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            _action: actionId,
            _dev: true,
            message: 'Server actions require production build with action registration',
          }));
        } catch (e) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: e.message }));
        }
      });
      return;
    }

    // Serve framework modules
    if (pathname.startsWith('/@what/')) {
      const mod = resolveFrameworkModule(pathname.slice(7), runtimeDirs);
      if (mod) {
        res.writeHead(200, { 'Content-Type': 'application/javascript' });
        res.end(mod);
        return;
      }
    }

    // Serve static files from public/
    const publicDir = join(cwd, 'public');
    const publicPath = existsSync(publicDir) ? safePath(publicDir, pathname) : null;
    if (publicPath && existsSync(publicPath) && statSync(publicPath).isFile()) {
      serveFile(res, publicPath);
      return;
    }

    // Serve source files (JS, CSS) with transforms
    const srcDir = join(cwd, 'src');
    const srcPath = existsSync(srcDir) ? safePath(srcDir, pathname) : null;
    if (srcPath && existsSync(srcPath) && statSync(srcPath).isFile()) {
      const ext = extname(srcPath);
      if (ext === '.js' || ext === '.mjs') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript',
          'Cache-Control': 'no-cache',
        });
        let code = readFileSync(srcPath, 'utf-8');
        // Transform bare imports to /@what/ paths
        code = transformImports(code);
        res.end(code);
        return;
      }
      serveFile(res, srcPath);
      return;
    }

    // Try pages directory for route matching
    const page = resolvePageFile(pathname, config);
    if (page) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(await renderDevPage(page, pathname, config));
      return;
    }

    // SPA fallback: serve index.html for all routes
    const indexPath = join(cwd, 'src', 'index.html');
    if (existsSync(indexPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      let html = readFileSync(indexPath, 'utf-8');
      html = injectDevClient(html);
      res.end(html);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  }));

  // WebSocket server for HMR (zero dependencies)
  const wsClients = new Set();

  // Auto-start MCP bridge if what-devtools-mcp is installed
  /** @type {import('node:child_process').ChildProcess | null} */
  let mcpProcess = null;
  const noMcp = args.includes('--no-mcp');
  if (!noMcp) {
    try {
      // Presence is checked by looking for the installed binary, not by
      // resolving the specifier.
      const mcpBin = join(cwd, 'node_modules', '.bin', 'what-devtools-mcp');
      const { existsSync: mcpExists } = await import('node:fs');
      if (mcpExists(mcpBin)) {
        const { spawn } = await import('node:child_process');
        const mcpPort = getFlag('--mcp-port', 9229);
        mcpProcess = spawn('node', [mcpBin], {
          env: { ...process.env, WHAT_MCP_PORT: String(mcpPort) },
          stdio: 'pipe',
        });
        mcpProcess.on('error', () => {}); // Silently ignore spawn errors
        mcpProcess.on('exit', () => { mcpProcess = null; });
        // Clean up on exit
        process.on('exit', () => mcpProcess?.kill());
        process.on('SIGINT', () => { mcpProcess?.kill(); process.exit(0); });
      }
    } catch {}
  }

  server.listen(port, host, () => {
    console.log(`\n  what dev server\n`);
    console.log(`  Local:   http://${host}:${port}`);
    console.log(`  Mode:    ${config.mode || 'hybrid'}`);
    console.log(`  Pages:   ${config.pagesDir || 'src/pages'}`);
    console.log(`  HMR:     WebSocket (instant reload)`);
    if (mcpProcess) {
      const mcpPort = getFlag('--mcp-port', 9229);
      console.log(`  MCP:     ws://localhost:${mcpPort} (AI debugging enabled)`);
    }
    console.log();
  });

  // Initialize WebSocket server
  const wss = new SimpleWebSocketServer({ server, originAllowed: originAllowance(host, config), port });
  wss.on('connection', (ws) => {
    wsClients.add(ws);
    ws.onclose = () => wsClients.delete(ws);
  });

  // Watch for file changes with instant WebSocket notification
  if (config.hmr !== false) {
    watchFiles(cwd, (changedFiles) => {
      const message = JSON.stringify({
        type: 'update',
        files: changedFiles,
        timestamp: Date.now(),
      });

      // Notify all connected clients instantly
      for (const client of wsClients) {
        try {
          client.send(message);
        } catch {
          wsClients.delete(client);
        }
      }
    });
  }
}

// --- Build ---

async function build() {
  const config = await loadConfigAsync();
  const outDir = join(cwd, config.outDir || 'dist');
  const useHash = config.hash !== false;

  console.log('\n  what build\n');
  if (useHash) console.log('  Hash:    Enabled (cache busting)\n');

  // Collect all source files
  const srcDir = join(cwd, 'src');
  const files = collectFiles(srcDir);

  if (files.length === 0) {
    console.error(`
  what build: no app found in ${cwd}

  Expected a src/ directory containing your entry point (src/main.js and/or
  src/index.html). Scaffold one with \`npm create what@latest\`, or run this
  from your project root.
`);
    process.exit(1);
    return;
  }

  const runtimeDirs = requireRuntimeDirs('what build');
  mkdirSync(outDir, { recursive: true });

  let totalSize = 0;
  let gzipSize = 0;

  // App modules by their path under src/, written with '/'.
  const modules = new Map();
  for (const file of files) {
    const ext = extname(file);
    if (ext === '.js' || ext === '.mjs') modules.set(srcPath(srcDir, file), minifyJS(transformImports(readFileSync(file, 'utf-8'))));
  }
  const hashed = useHash ? hashModules(modules) : new Map();

  for (const file of files) {
    const rel = relative(srcDir, file);
    const key = srcPath(srcDir, file);
    const outPath = join(outDir, rel);

    mkdirSync(join(outDir, relative(srcDir, join(file, '..'))), { recursive: true });

    if (modules.has(key)) {
      const code = modules.get(key);
      const modulePath = hashed.has(key) ? join(outDir, hashed.get(key)) : outPath;
      writeFileSync(modulePath, code);
      totalSize += code.length;

      const gzipped = gzipSync(code);
      writeFileSync(modulePath + '.gz', gzipped);
      gzipSize += gzipped.length;
    } else if (extname(file) === '.html') {
      // Written as authored: whitespace inside an attribute value, a <pre> or a
      // <textarea>, or between inline elements, is content. Only the references
      // to hashed modules change.
      const html = rewriteHtmlReferences(readFileSync(file, 'utf-8'), key, hashed);
      writeFileSync(outPath, html);
      totalSize += html.length;
    } else {
      copyFileSync(file, outPath);
      totalSize += statSync(file).size;
    }
  }

  // Copy public dir
  const publicDir = join(cwd, 'public');
  if (existsSync(publicDir)) {
    const pubFiles = collectFiles(publicDir);
    for (const file of pubFiles) {
      const rel = relative(publicDir, file);
      const outPath = join(outDir, rel);
      mkdirSync(join(outDir, relative(publicDir, join(file, '..'))), { recursive: true });
      copyFileSync(file, outPath);
    }
  }

  // Bundle the framework runtime
  bundleRuntime(outDir, runtimeDirs);

  // A bare specifier left in the output is a module no browser can load, so the
  // build must fail rather than hand back an artifact that 404s on first paint.
  const unresolved = findBareSpecifiers(outDir);
  if (unresolved.length > 0) {
    console.error(`\n  what build: the output contains imports no browser can resolve:\n`);
    for (const { file, spec } of unresolved.slice(0, 10)) {
      console.error(`    ${file}: '${spec}'`);
    }
    if (unresolved.length > 10) console.error(`    ...and ${unresolved.length - 10} more`);
    console.error(`
  Import the framework as 'what-framework' (or 'what-framework/router',
  'what-framework/server') so the build can rewrite it to /@what/*.js.
`);
    process.exit(1);
    return;
  }

  // Write manifest for production use
  if (hashed.size > 0) {
    writeFileSync(
      join(outDir, 'manifest.json'),
      JSON.stringify(Object.fromEntries(hashed), null, 2)
    );
  }

  console.log(`  Output:  ${relative(cwd, outDir)}/`);
  console.log(`  Size:    ${formatSize(totalSize)} (${formatSize(gzipSize)} gzip)`);
  console.log(`  Files:   ${files.length}`);
  if (useHash) {
    console.log(`  Hashed:  ${hashed.size} files`);
  }
  console.log();
}

// --- Preview ---

async function preview() {
  const config = await loadConfigAsync();
  const outDir = join(cwd, config.outDir || 'dist');
  const port = getFlag('--port', 4000);

  if (!existsSync(outDir)) {
    console.error('  No build found. Run `what build` first.');
    process.exit(1);
  }

  const hostAllowed = hostAllowance(getFlag('--host', 'localhost'), config);
  const server = createServer(guarded((req, res) => {
    if (!hostAllowed(req.headers.host)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end(`Host not allowed. Add it to allowedHosts in what.config.js, or pass --allowed-hosts.`);
      return;
    }
    let pathname = targetPath(req.url);
    if (pathname === null) {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    if (pathname === '/') pathname = '/index.html';

    // Security: Prevent path traversal
    const filePath = safePath(outDir, pathname);
    if (filePath && existsSync(filePath) && statSync(filePath).isFile()) {
      serveFile(res, filePath);
    } else {
      // SPA fallback
      const indexPath = join(outDir, 'index.html');
      if (existsSync(indexPath)) {
        serveFile(res, indexPath);
      } else {
        res.writeHead(404);
        res.end('Not found');
      }
    }
  }));

  server.listen(port, () => {
    console.log(`\n  what preview\n`);
    console.log(`  Local: http://localhost:${port}\n`);
  });
}

// --- Static Generation ---

async function generate() {
  const config = await loadConfigAsync();
  const outDir = join(cwd, config.outDir || 'dist');

  console.log('\n  what generate (SSG)\n');

  // First do a normal build
  await build();

  const pagesDir = join(cwd, config.pagesDir || 'src/pages');
  if (!existsSync(pagesDir)) {
    console.error(`
  what generate: no pages directory at ${relative(cwd, pagesDir)}/

  Static generation pre-renders every page module in that directory (each one
  exporting a default component, optionally a loader). Create it, or use
  \`what build\` for a client-rendered app.
`);
    process.exit(1);
    return;
  }

  const { renderPage } = await import(pathToFileURL(join(requireRuntimeDirs('what generate').server, 'index.js')).href);
  const pages = collectFiles(pagesDir).filter(f => extname(f) === '.js');
  let count = 0;

  for (const page of pages) {
    const route = fileToRoute(relative(pagesDir, page));
    if (route.includes(':') || route.includes('*')) {
      console.log(`  Skipped:       ${route} (dynamic route, no params to pre-render)`);
      continue;
    }

    let html;
    try {
      const mod = await import(pathToFileURL(page).href);
      if (typeof (mod.default || mod) !== 'function') {
        // ERROR_CODES.PAGE_NO_DEFAULT_EXPORT
        throw Object.assign(new Error('no default-exported component'), {
          code: 'ERR_PAGE_NO_DEFAULT_EXPORT',
        });
      }
      const { body, head } = await renderPage(mod, { params: {}, query: {}, path: route });
      html = staticDocument(body, head);
    } catch (e) {
      console.error(`\n  what generate: failed to pre-render ${relative(cwd, page)}\n\n  ${e.message}\n`);
      process.exit(1);
      return;
    }

    const outPath = route === '/' ? join(outDir, 'index.html') : join(outDir, route.slice(1), 'index.html');
    mkdirSync(join(outPath, '..'), { recursive: true });
    writeFileSync(outPath, html);
    console.log(`  Pre-rendered:  ${route} -> ${relative(cwd, outPath)}`);
    count++;
  }

  if (count === 0) {
    console.error(`
  what generate: no static pages found in ${relative(cwd, pagesDir)}/

  Add a page module (e.g. src/pages/index.js exporting a default component).
`);
    process.exit(1);
    return;
  }

  console.log(`\n  Static generation complete (${count} page${count === 1 ? '' : 's'}).\n`);
}

function staticDocument(body, head) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
${head || '<title>What App</title>'}
</head>
<body>
<div id="app">${body}</div>
</body>
</html>
`;
}

// --- Start (full-stack server) ---

// Runs the project's full-stack server (Node adapter + origin-first ISR). The
// scaffold's `server.js` wires createServer({routes, cache, scheduler, …}) and
// self-starts when run as the main module, so we delegate to it — keeping the
// server's wiring in the app (where it's editable) rather than hidden in the CLI.
async function start() {
  const config = await loadConfigAsync();
  const adapter = config.adapter || 'node';
  const serverEntry = join(cwd, 'server.js');

  if (!existsSync(serverEntry)) {
    console.error(`
  what start: no server.js found in ${cwd}

  Full-stack apps run from a server.js (Node adapter + ISR engine). Scaffold one
  with \`npm create what@latest -- --fullstack\`, or create server.js wiring
  createServer({ routes, cache }) from 'what-framework/server'.
`);
    process.exit(1);
    return;
  }

  if (adapter !== 'node') {
    console.log(`  Note: what.config.js adapter is "${adapter}"; \`what start\` runs the Node server. Use \`what build\` for ${adapter} output.`);
  }

  console.log(`\n  what start → running server.js (${adapter} adapter)\n`);

  const child = spawn(process.execPath, [serverEntry], { cwd, stdio: 'inherit', env: process.env });
  // Forward termination signals so Ctrl-C / SIGTERM reach the server (scheduler
  // cleanup runs in its SIGTERM handler).
  const forward = (sig) => { try { child.kill(sig); } catch { /* already gone */ } };
  process.on('SIGINT', () => forward('SIGINT'));
  process.on('SIGTERM', () => forward('SIGTERM'));
  child.on('exit', (code, signal) => {
    if (signal) { process.kill(process.pid, signal); return; }
    process.exit(code == null ? 0 : code);
  });
}

// --- Init ---

// Delegates to create-what (the canonical scaffolder) so `what init my-app`
// produces exactly the same app as `npm create what@latest` — real app files,
// working package.json scripts, every template. Every flag is forwarded
// (--fullstack, --template=<name>, --yes), and create-what prints next steps
// that work end-to-end (cd / npm install / npm run dev).
function init() {
  const initArgs = args.slice(1);
  // Non-interactive contexts (CI, piped stdin): scaffold with defaults rather
  // than streaming prompt text into logs.
  if (!process.stdin.isTTY && !initArgs.includes('--yes') && !initArgs.includes('-y')) {
    initArgs.push('--yes');
  }

  const entry = resolveCreateWhat();
  const child = entry
    ? spawn(process.execPath, [entry, ...initArgs], { cwd, stdio: 'inherit' })
    : // Not installed anywhere local — fetch the matching release via npm.
      spawn(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
        ['exec', '--yes', `create-what@^${packageVersion}`, '--', ...initArgs],
        { cwd, stdio: 'inherit' }
      );

  child.on('error', (err) => {
    console.error(`\n  what init could not launch the scaffolder: ${err.message}`);
    console.error('  Run it directly instead:  npm create what@latest\n');
    process.exit(1);
  });
  child.on('exit', (code) => process.exit(code == null ? 1 : code));
}

// Locate the create-what scaffolder without a network hit:
//   1) monorepo sibling (this repo's dev checkout)
//   2) an installed create-what package (next to the CLI, or in the project)
// Returns null when neither exists — init falls back to `npm exec create-what`.
function resolveCreateWhat() {
  const sibling = resolve(__dirname, '../../create-what/index.js');
  if (existsSync(sibling)) return sibling;
  try {
    return createRequire(import.meta.url).resolve('create-what');
  } catch { /* not installed next to the CLI */ }
  try {
    return createRequire(join(cwd, 'package.json')).resolve('create-what');
  } catch { /* not installed in the project */ }
  return null;
}

// --- Helpers ---

function getFlag(name, defaultValue) {
  const idx = args.indexOf(name);
  if (idx === -1) return defaultValue;
  const val = args[idx + 1];
  return typeof defaultValue === 'number' ? Number(val) : val;
}

// Async config loader — uses dynamic import() instead of unsafe new Function()
/** @type {{ mode?: string, pagesDir?: string, outDir?: string, hmr?: boolean, hash?: boolean, adapter?: string, [key: string]: any } | null} */
var _configCache = null;
/**
 * @returns {Promise<{ mode?: string, pagesDir?: string, outDir?: string, hmr?: boolean, hash?: boolean, adapter?: string, [key: string]: any }>}
 */
async function loadConfigAsync() {
  if (_configCache) return _configCache;
  const configPath = join(cwd, 'what.config.js');
  if (existsSync(configPath)) {
    try {
      // Use file:// URL for cross-platform ESM import compatibility
      const fileUrl = new URL(`file://${configPath}`);
      const mod = await import(fileUrl.href);
      const loaded = mod.default || mod;
      _configCache = loaded;
      return loaded;
    } catch { /* use defaults */ }
  }
  _configCache = { mode: 'hybrid', pagesDir: 'src/pages', outDir: 'dist' };
  return _configCache;
}

// A synchronous `loadConfig` lived here, commented as a backward-compatible
// wrapper. It was never exported and nothing called it; every call site uses
// loadConfigAsync(). Its JS-object-literal-to-JSON regex chain was also a
// second, divergent config parser that no test covered.

function collectFiles(dir) {
  const files = [];
  if (!existsSync(dir)) return files;
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith('.')) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      files.push(...collectFiles(full));
    } else {
      files.push(full);
    }
  }
  return files;
}

function resolvePageFile(pathname, config) {
  const pagesDir = join(cwd, config.pagesDir || 'src/pages');
  if (!existsSync(pagesDir)) return null;

  // Try exact match
  const exact = join(pagesDir, pathname + '.js');
  if (existsSync(exact)) return exact;

  // Try index
  const index = join(pagesDir, pathname, 'index.js');
  if (existsSync(index)) return index;

  return null;
}

function fileToRoute(filepath) {
  const route = '/' + filepath
    .split(sep).join('/')
    .replace(/\.js$/, '')
    .replace(/\[\.\.\.(\w+)\]/g, '*')
    .replace(/\[(\w+)\]/g, ':$1')
    .replace(/(^|\/)index$/, '');
  return route.length > 1 && route.endsWith('/') ? route.slice(0, -1) : route;
}

async function renderDevPage(pagePath, pathname, config) {
  const route = relative(join(cwd, config.pagesDir || 'src/pages'), pagePath);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>What App</title>
</head>
<body>
  <div id="app"></div>
  <script type="module">
    import { mount } from '/@what/core.js';
    const mod = await import('/pages/${route}');
    const Page = mod.default || mod;
    mount(Page(), '#app');
  </script>
</body>
</html>`;
}

function injectDevClient(html) {
  const devScript = `<script type="module">
  // What HMR client - WebSocket with polling fallback
  const wsUrl = 'ws://' + location.host;
  let ws = null;
  let reconnectTimer = null;
  let reconnectAttempts = 0;
  const maxReconnectAttempts = 10;

  function connect() {
    try {
      ws = new WebSocket(wsUrl);

      ws.onopen = () => {
        console.log('[what] HMR connected');
        reconnectAttempts = 0;
      };

      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data);
          if (data.type === 'update') {
            console.log('[what] Files changed:', data.files.join(', '));
            // Smart reload: check if we can hot-swap or need full reload
            const needsFullReload = data.files.some(f =>
              f.endsWith('.html') || f.includes('/pages/') || f.includes('index.')
            );
            if (needsFullReload) {
              location.reload();
            } else {
              // For CSS and some JS, we could do hot updates
              // For now, reload but this is where HMR logic would go
              location.reload();
            }
          }
        } catch (e) {}
      };

      ws.onclose = () => {
        ws = null;
        scheduleReconnect();
      };

      ws.onerror = () => {
        ws?.close();
      };
    } catch (e) {
      scheduleReconnect();
    }
  }

  function scheduleReconnect() {
    if (reconnectTimer || reconnectAttempts >= maxReconnectAttempts) return;
    reconnectAttempts++;
    const delay = Math.min(1000 * Math.pow(1.5, reconnectAttempts), 10000);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  // Initial connection
  connect();

  // Fallback: if no WebSocket update in 5s, poll
  let lastActivity = Date.now();
  setInterval(() => {
    if (ws?.readyState === WebSocket.OPEN) {
      lastActivity = Date.now();
    } else if (Date.now() - lastActivity > 5000) {
      // Polling fallback
      fetch('/__what_hmr?t=' + Date.now()).then(r => r.json()).then(data => {
        if (data.reload) location.reload();
      }).catch(() => {});
    }
  }, 2000);
</script>`;
  return html.replace('</body>', devScript + '\n</body>');
}

// The runtime lives in the installed packages, NOT at a path relative to this
// file: from node_modules/what-framework-cli/src, `../../what/src` points at a
// package name that was never published. Resolve by package name instead, from
// the CLI, from what-framework itself (pnpm-style trees), then from the project.
/** @type {{ core?: string, router?: string, server?: string, missing?: string[] } | null} */
var _runtimeDirs = null;
function resolveRuntimeDirs() {
  if (_runtimeDirs) return _runtimeDirs;

  const cliRequire = createRequire(import.meta.url);
  const requires = [cliRequire];
  try { requires.push(createRequire(cliRequire.resolve('what-framework'))); } catch { /* not resolvable here */ }
  try { requires.push(createRequire(join(cwd, 'package.json'))); } catch { /* no project package.json */ }

  const dirs = {};
  const missing = [];
  for (const [key, name] of [['core', 'what-core'], ['router', 'what-router'], ['server', 'what-server']]) {
    for (const req of requires) {
      try { dirs[key] = join(req.resolve(name), '..'); break; } catch { /* try the next root */ }
    }
    if (!dirs[key]) missing.push(name);
  }
  if (missing.length > 0) return { missing };

  _runtimeDirs = dirs;
  return dirs;
}

// Same resolution, but a missing runtime is fatal: every command that needs it
// produces a broken artifact or a 404ing dev server without it.
function requireRuntimeDirs(commandName) {
  const dirs = resolveRuntimeDirs();
  if (dirs.missing) {
    console.error(`
  ${commandName}: could not locate the What Framework runtime (${dirs.missing.join(', ')})

  Install the framework alongside the CLI:  npm install what-framework
`);
    process.exit(1);
  }
  return dirs;
}

// Entry modules served/emitted under /@what/. Each package's sources are copied
// into /@what/<pkg>/, so the entries are one-line re-export shims.
const RUNTIME_ENTRIES = {
  'core.js': "export * from './core/index.js';",
  'reactive.js': "export * from './core/reactive.js';",
  'router.js': "export * from './router/index.js';",
  'server.js': "export * from './server/index.js';\nexport * from './server/islands.js';",
  'islands.js': "export * from './server/islands.js';",
  'jsx-runtime.js': "export * from './core/jsx-runtime.js';",
  'jsx-dev-runtime.js': "export * from './core/jsx-dev-runtime.js';",
};

// what-core's subpath entries, which live in src/entries/ rather than src/:
// the domain kits apps import, and the internal entry what-server imports.
const KITS = ['a11y', 'ui', 'motion', 'dom', 'form', 'data'];
const CORE_ENTRIES = [...KITS, 'internal'];

// App-facing specifier -> served URL. 'what' is the pre-0.11 package name, kept
// so older apps keep building.
const IMPORT_MAP = {
  'what-framework': '/@what/core.js',
  'what-framework/router': '/@what/router.js',
  'what-framework/server': '/@what/server.js',
  'what-framework/jsx-runtime': '/@what/jsx-runtime.js',
  'what-framework/jsx-dev-runtime': '/@what/jsx-dev-runtime.js',
  ...Object.fromEntries(KITS.flatMap((kit) => [
    [`what-framework/${kit}`, `/@what/core/entries/${kit}.js`],
    [`what-core/${kit}`, `/@what/core/entries/${kit}.js`],
  ])),
  'what-core': '/@what/core.js',
  'what-router': '/@what/router.js',
  'what-server': '/@what/server.js',
  'what-server/islands': '/@what/islands.js',
  'what': '/@what/core.js',
  'what/router': '/@what/router.js',
  'what/server': '/@what/server.js',
};

const SPECIFIER_RE = /(from\s*|import\s*\(\s*|import\s*)(['"])([^'"]+)\2/g;

// Own entries only: a name from the URL (`/@what/__proto__`) must not reach
// what an object inherits.
function resolveFrameworkModule(name, runtimeDirs) {
  if (Object.hasOwn(RUNTIME_ENTRIES, name)) return RUNTIME_ENTRIES[name];

  const slash = name.indexOf('/');
  if (slash === -1) return null;
  const pkg = name.slice(0, slash);
  const dir = Object.hasOwn(runtimeDirs, pkg) ? runtimeDirs[pkg] : null;
  if (!dir) return null;
  const file = safePath(dir, '/' + name.slice(slash + 1));
  if (!file || !existsSync(file) || extname(file) !== '.js') return null;

  return rewriteRuntimeImports(readFileSync(file, 'utf-8'), name.split('/').length - 1);
}

function transformImports(code) {
  return code.replace(SPECIFIER_RE, (match, prefix, quote, spec) => {
    const mapped = IMPORT_MAP[spec];
    return mapped ? `${prefix}${quote}${mapped}${quote}` : match;
  });
}

// Rewrites the runtime's own cross-package imports ('what-core',
// 'what-server/islands', ...) to relative paths inside /@what/. `depth` is how
// many directories below /@what/ the importing file sits.
function rewriteRuntimeImports(code, depth) {
  const prefix = depth > 0 ? '../'.repeat(depth) : './';
  return code.replace(SPECIFIER_RE, (match, p, quote, spec) => {
    const target = runtimeTarget(spec);
    return target ? `${p}${quote}${prefix}${target}${quote}` : match;
  });
}

function coreTarget(sub) {
  return CORE_ENTRIES.includes(sub) ? `core/entries/${sub}.js` : `core/${sub}.js`;
}

function runtimeTarget(spec) {
  // what-core's own import of its development flag (package.json `imports`):
  // the default target, which a buildless page switches with __WHAT_DEV__.
  if (spec === '#env') return 'core/env.js';
  if (spec === 'what-framework') return 'core/index.js';
  if (spec.startsWith('what-framework/')) {
    const sub = spec.slice('what-framework/'.length);
    if (sub === 'router' || sub === 'server') return `${sub}/index.js`;
    return coreTarget(sub);
  }
  const m = /^what-(core|router|server)(?:\/(.+))?$/.exec(spec);
  if (!m) return null;
  return m[1] === 'core' && m[2] ? coreTarget(m[2]) : `${m[1]}/${m[2] || 'index'}.js`;
}

function findBareSpecifiers(dir) {
  const found = [];
  for (const file of collectFiles(dir)) {
    if (extname(file) !== '.js') continue;
    const code = minifyJS(readFileSync(file, 'utf-8'), false);
    const re = /(?:^|[;{}\n])\s*(?:import|export)\b[^;'"\n]*from\s*(['"])([^'"]+)\1/g;
    let m;
    while ((m = re.exec(code)) !== null) {
      const spec = m[2];
      if (/^[./]/.test(spec) || /^(https?:|node:|data:)/.test(spec)) continue;
      found.push({ file: relative(dir, file), spec });
    }
  }
  return found;
}

// Lightweight minification: drop comments, each line's leading and trailing
// whitespace and empty lines, outside strings, template literals and regular
// expressions, whose text is kept as written (a `/*` in a string, a template's
// indentation). One pass, linear in the size of the code.
// With `templateText` false, a template literal keeps only its delimiters and
// `${…}` code, so a scan for import statements does not read the code examples
// the error catalogue keeps in templates.
function minifyJS(code, templateText = true) {
  // A `/` starts a regular expression after one of these characters or words,
  // and is a division after anything else (a name, a number, `)`, `]`).
  const REGEX_AFTER = '(,=:[!&|?{};+-*%<>~^';
  const REGEX_AFTER_WORD = ['return', 'typeof', 'case', 'do', 'else', 'in', 'of', 'new', 'delete', 'void', 'throw', 'instanceof', 'yield', 'await'];
  // The `)` closing one of these statements' heads ends no expression, so a `/`
  // after it starts a regular expression: `if (ok) /re/.test(s)`.
  const HEAD_WORDS = ['if', 'while', 'for', 'with'];
  const WORD_CHAR = /[\w$]/;
  // Code holding no character the scan stops at, copied as one run.
  const PLAIN_RUN = /[^\n/'"`(){}]+/y;
  const SPACE = /[ \t\r]/;
  let out = '';
  // Whitespace after the last token: written only when another token follows
  // on its line, so a line's trailing whitespace never reaches `out`.
  let space = '';
  let lastOut = '';
  let prev = '';
  let word = '';
  // Whether `word` can be a keyword: it is no property name (`obj.return`).
  let keyword = false;
  let headClosed = false;
  let gap = false;
  let lineStart = true;
  // One entry per open `${`: the depth of braces opened inside it.
  const templates = [];
  // One entry per open `(`: whether it opens a statement head.
  const parens = [];
  const n = code.length;
  let i = 0;

  const write = (text) => {
    if (space !== '') {
      out += space;
      space = '';
    }
    out += text;
    lastOut = text[text.length - 1];
  };
  const newline = () => {
    space = '';
    if (out !== '' && lastOut !== '\n') write('\n');
    lineStart = true;
  };
  // Writes a token or a run of code, and notes the name or keyword it ends with.
  const emit = (text) => {
    write(text);
    let start = text.length;
    while (start > 0 && WORD_CHAR.test(text[start - 1])) start--;
    if (start === text.length) {
      word = '';
    } else if (start > 0 || gap || !WORD_CHAR.test(prev)) {
      let before = start;
      while (before > 0 && SPACE.test(text[before - 1])) before--;
      keyword = (before > 0 ? text[before - 1] : prev) !== '.';
      word = start > 0 ? text.slice(start) : text;
    } else {
      word += text;
    }
    prev = text[text.length - 1];
    gap = false;
    lineStart = false;
    headClosed = false;
  };
  // Copies a template literal from `i` (just after a backtick or a `}` closing
  // `${`) to its end or its next `${`.
  const template = () => {
    let j = i;
    while (j < n && code[j] !== '`' && !(code[j] === '$' && code[j + 1] === '{')) j += code[j] === '\\' ? 2 : 1;
    if (code[j] === '`') {
      emit(templateText ? code.slice(i, j + 1) : '`');
      i = j + 1;
    } else {
      emit(templateText ? code.slice(i, j + 2) : '${');
      templates.push(0);
      i = j + 2;
    }
  };

  while (i < n) {
    const c = code[i];
    if (lineStart && (c === ' ' || c === '\t' || c === '\r' || c === '\n')) { i++; continue; }
    if (c === '\n') {
      newline();
      gap = true;
      i++;
      continue;
    }
    if (c === '/' && code[i + 1] === '/') {
      while (i < n && code[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && code[i + 1] === '*') {
      const close = code.indexOf('*/', i + 2);
      const end = close === -1 ? n : close + 2;
      const next = code[end] ?? '';
      if (code.slice(i, end).includes('\n')) {
        newline();
      } else if ((WORD_CHAR.test(prev) && WORD_CHAR.test(next)) || (prev === next && (prev === '+' || prev === '-'))) {
        // `a/**/b` is two names and `a/**/-/**/-b` two minuses: kept apart.
        space += ' ';
      }
      i = end;
      continue;
    }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && code[j] !== c && code[j] !== '\n') j += code[j] === '\\' ? 2 : 1;
      emit(code.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    if (c === '`') {
      i++;
      write('`');
      template();
      continue;
    }
    if (c === '/' && (prev === '' || REGEX_AFTER.includes(prev) || headClosed || (keyword && REGEX_AFTER_WORD.includes(word)))) {
      let j = i + 1;
      let inClass = false;
      while (j < n && code[j] !== '\n' && (inClass || code[j] !== '/')) {
        if (code[j] === '\\') j++;
        else if (code[j] === '[') inClass = true;
        else if (code[j] === ']') inClass = false;
        j++;
      }
      if (code[j] === '/') {
        emit(code.slice(i, j + 1));
        i = j + 1;
        continue;
      }
    }
    if (templates.length > 0 && (c === '{' || c === '}')) {
      const top = templates.length - 1;
      if (c === '}' && templates[top] === 0) {
        templates.pop();
        i++;
        write('}');
        template();
        continue;
      }
      templates[top] += c === '{' ? 1 : -1;
    }
    if (c === '(' || c === ')' || c === '{' || c === '}' || c === '/') {
      if (c === '(') parens.push(keyword && HEAD_WORDS.includes(word));
      emit(c);
      if (c === ')') headClosed = parens.pop() === true;
      i++;
      continue;
    }
    PLAIN_RUN.lastIndex = i;
    PLAIN_RUN.test(code);
    let end = PLAIN_RUN.lastIndex;
    while (end > i && SPACE.test(code[end - 1])) end--;
    if (end > i) emit(code.slice(i, end));
    if (end < PLAIN_RUN.lastIndex) {
      space += code.slice(end, PLAIN_RUN.lastIndex);
      gap = true;
    }
    i = PLAIN_RUN.lastIndex;
  }
  return out.trim();
}

function contentHash(content) {
  return createHash('md5').update(content).digest('hex').slice(0, 8);
}

function addHash(filename, hash) {
  const ext = extname(filename);
  const base = filename.slice(0, -ext.length);
  return `${base}.${hash}${ext}`;
}

function srcPath(srcDir, file) {
  return relative(srcDir, file).split(sep).join('/');
}

// Gives each app module its content-hashed name, in dependency order: a
// module's imports of other app modules are rewritten to their hashed names
// before its own hash is taken, so a changed module renames every module that
// imports it and a page never loads a stale copy. Modules that import each
// other share one hash over all their code. `modules` maps a module's src/
// path to its code and receives the rewritten code; the result maps each
// hashed module's src/ path to its hashed one. A module whose path holds
// "index" keeps its name.
function hashModules(modules) {
  const hashed = new Map();
  const imports = new Map();
  for (const [file, code] of modules) {
    const targets = new Set();
    for (const [, , , spec] of code.matchAll(SPECIFIER_RE)) {
      const target = referencedFile(file, spec, false);
      if (target !== null && modules.has(target)) targets.add(target);
    }
    imports.set(file, [...targets]);
  }
  const rename = (file) => modules.set(file, rewriteModuleReferences(modules.get(file), file, hashed));
  for (const group of importOrder(imports)) {
    group.forEach(rename);
    const cycle = group.length > 1 || imports.get(group[0]).includes(group[0]);
    const shared = cycle ? group.map((file) => `${file}\0${modules.get(file)}`).join('\0') : '';
    for (const file of group) {
      if (file.includes('index')) continue;
      hashed.set(file, addHash(file, contentHash(cycle ? `${file}\0${shared}` : modules.get(file))));
    }
    if (cycle) group.forEach(rename);
  }
  return hashed;
}

// The modules' strongly connected components (Tarjan), each sorted, every
// component after the components it imports.
function importOrder(imports) {
  const order = [];
  const index = new Map();
  const low = new Map();
  const stack = [];
  const onStack = new Set();
  const visit = (file) => {
    index.set(file, index.size);
    low.set(file, index.get(file));
    stack.push(file);
    onStack.add(file);
    for (const target of imports.get(file)) {
      if (!index.has(target)) {
        visit(target);
        low.set(file, Math.min(low.get(file), low.get(target)));
      } else if (onStack.has(target)) {
        low.set(file, Math.min(low.get(file), index.get(target)));
      }
    }
    if (low.get(file) !== index.get(file)) return;
    const group = [];
    let member;
    do {
      member = stack.pop();
      onStack.delete(member);
      group.push(member);
    } while (member !== file);
    order.push(group.sort());
  };
  for (const file of [...imports.keys()].sort()) if (!index.has(file)) visit(file);
  return order;
}

// The app file a reference from `from` names, as its src/ path, or null. A
// module specifier names a file when it starts with './', '../' or '/'; an
// HTML URL also does as a bare path ('main.js').
function referencedFile(from, ref, bareIsPath) {
  const path = ref.replace(/[?#][\s\S]*$/, '');
  if (path.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(path)) return null;
  if (path.startsWith('/')) return posix.normalize(path.slice(1));
  if (!bareIsPath && !/^\.\.?\//.test(path)) return null;
  const file = posix.join(posix.dirname(from), path);
  return file.startsWith('../') ? null : file;
}

// `ref` with its file name replaced by the hashed one; its directory part,
// query and fragment are kept as written.
function hashedReference(ref, hashedFile) {
  const cut = ref.search(/[?#]/);
  const path = cut === -1 ? ref : ref.slice(0, cut);
  return path.slice(0, path.lastIndexOf('/') + 1) + posix.basename(hashedFile) + ref.slice(path.length);
}

function rewriteModuleReferences(code, from, hashed) {
  return code.replace(SPECIFIER_RE, (match, prefix, quote, spec) => {
    const target = referencedFile(from, spec, false);
    return target !== null && hashed.has(target) ? `${prefix}${quote}${hashedReference(spec, hashed.get(target))}${quote}` : match;
  });
}

// Points a page's src and href attributes, and its inline scripts' imports,
// at the hashed modules.
function rewriteHtmlReferences(html, from, hashed) {
  if (hashed.size === 0) return html;
  return html
    .replace(/(<script\b[^>]*>)([\s\S]*?)(<\/script>)/gi, (match, open, body, close) => open + rewriteModuleReferences(body, from, hashed) + close)
    .replace(/(\s(?:src|href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi, (match, attr, double, single, bare) => {
      const ref = double ?? single ?? bare;
      const quote = double !== undefined ? '"' : single !== undefined ? "'" : '';
      const target = referencedFile(from, ref, true);
      return target !== null && hashed.has(target) ? `${attr}${quote}${hashedReference(ref, hashed.get(target))}${quote}` : match;
    });
}

// Copies the framework runtime into the output. Runtime files are NOT
// content-hashed: app code imports them by their stable /@what/*.js URL, so a
// hashed name would leave that import pointing at a file that does not exist.
function bundleRuntime(outDir, runtimeDirs) {
  const runtimeDir = join(outDir, '@what');
  mkdirSync(runtimeDir, { recursive: true });

  for (const [pkg, srcDir] of Object.entries(runtimeDirs)) {
    for (const src of collectFiles(srcDir)) {
      if (extname(src) !== '.js') continue;
      const rel = relative(srcDir, src);
      const outPath = join(runtimeDir, pkg, rel);
      mkdirSync(join(outPath, '..'), { recursive: true });

      const depth = rel.split(sep).length;
      const code = minifyJS(rewriteRuntimeImports(readFileSync(src, 'utf-8'), depth));
      writeFileSync(outPath, code);
      writeFileSync(outPath + '.gz', gzipSync(code));
    }
  }

  for (const [name, code] of Object.entries(RUNTIME_ENTRIES)) {
    writeFileSync(join(runtimeDir, name), code + '\n');
    writeFileSync(join(runtimeDir, name + '.gz'), gzipSync(code + '\n'));
  }
}

function serveFile(res, filepath) {
  const ext = extname(filepath);
  const types = {
    '.html': 'text/html',
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff',
  };
  res.writeHead(200, {
    'Content-Type': types[ext] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
  });
  res.end(readFileSync(filepath));
}

function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' kB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

function watchFiles(dir, onChange) {
  // Simple polling watcher with change tracking — no native deps
  const files = new Map();
  let initialized = false;

  function scan() {
    const current = collectFiles(join(dir, 'src'));
    const changedFiles = [];

    for (const f of current) {
      try {
        const mtime = statSync(f).mtimeMs;
        if (files.get(f) !== mtime) {
          if (initialized) {
            changedFiles.push(relative(dir, f));
          }
          files.set(f, mtime);
        }
      } catch {
        // File was deleted during scan
      }
    }

    // Detect deleted files
    for (const [f] of files) {
      if (!current.includes(f)) {
        files.delete(f);
        if (initialized) {
          changedFiles.push(relative(dir, f) + ' (deleted)');
        }
      }
    }

    if (changedFiles.length > 0) {
      onChange(changedFiles);
    }

    initialized = true;
  }

  scan();
  // Poll every 100ms for more responsive HMR
  setInterval(scan, 100);
}
