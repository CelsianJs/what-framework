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
import { inspectProject, runChecks } from './project.js';

const require = createRequire(import.meta.url);
const LINE_TERMINATOR = /[\r\n\u2028\u2029]/;
const MULTILINE_LITERAL = /[`\u2028\u2029]|\\[\r\n]/;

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

// --- Commands and their options ---
//
// Every option a command takes is declared here: the parser rejects any other
// (a typo must not be ignored), `what <command> --help` prints this table and
// exits without running the command, and `what help --json` hands it to an
// agent. Exit codes: 0 success, 1 failure or a usage error.

const PORT = { value: 'port', type: 'port' };
const COMMANDS = {
  dev: {
    summary: 'Start the buildless dev server with live reload',
    details: `Serves src/ and public/ as native ES modules, renders src/pages/, and
    reloads the page when a file under src/ changes. It does not compile JSX: a
    Vite app (create-what's SPA or islands template) runs with \`npm run dev\`,
    a full-stack app with \`npm run dev\` (node server.js).`,
    options: {
      '--port': { ...PORT, default: 3000, description: 'Port to listen on' },
      '--host': { value: 'host', default: 'localhost', description: 'Host to bind; 0.0.0.0 for the LAN' },
      '--allowed-hosts': { value: 'list', description: 'More Host names to answer, comma-separated (true for any)' },
      '--no-mcp': { hidden: true, description: 'Ignored. what dev starts no MCP server: your agent starts what-devtools-mcp from .mcp.json' },
      '--mcp-port': { value: 'port', hidden: true, description: 'Ignored, as --no-mcp' },
    },
  },
  build: {
    summary: 'Production build of src/ to dist/ (minified, content-hashed, gzipped)',
    details: `For the buildless apps \`what dev\` serves. A Vite app builds with
    \`npm run build\`. Set outDir and hash in what.config.js.`,
    options: {
      '--json': { description: 'Print a JSON summary (or error) on stdout; progress goes to stderr' },
    },
  },
  preview: {
    summary: 'Serve the production build (dist/) locally',
    options: {
      '--port': { ...PORT, default: 4000, description: 'Port to listen on' },
      '--host': { value: 'host', default: 'localhost', description: 'Host to bind' },
      '--allowed-hosts': { value: 'list', description: 'More Host names to answer, comma-separated (true for any)' },
    },
  },
  generate: {
    summary: 'Static site generation: build, then pre-render src/pages to HTML',
    options: {
      '--json': { description: 'Print a JSON summary (or error) on stdout; progress goes to stderr' },
    },
  },
  start: {
    summary: 'Run the full-stack server (server.js: Node adapter + ISR)',
    options: {},
  },
  init: {
    summary: 'Create a new project (same scaffold as npm create what@latest)',
    usage: 'what init [project-name] [create-what options]',
    details: `Every argument goes to create-what: --template=<spa|fullstack|islands>,
    --fullstack, --react, --css=<none|tailwind|stylex>, --yes. Without a
    terminal it never prompts. \`what init --help\` prints create-what's help.`,
    passthrough: true,
    options: {},
  },
  info: {
    summary: 'Project kind, its commands, What package versions, MCP and agent setup',
    options: {
      '--json': { description: 'Print the report as JSON' },
    },
  },
  doctor: {
    summary: 'Check the project setup; exit 1 when a check fails',
    details: `Checks Node.js, that every What package is installed and on one
    release, the Vite plugins, the MCP config and package, a stale MCP bridge,
    and the agent instruction files. Each problem comes with its fix.`,
    options: {
      '--json': { description: 'Print the checks as JSON' },
    },
  },
  help: {
    summary: 'Show help for a command',
    usage: 'what help [command]',
    positionals: 1,
    options: {
      '--json': { description: 'Print every command and option as JSON' },
    },
  },
};

const commandHandlers = { dev, build, preview, generate, start, init, info, doctor, help: helpCommand };

/**
 * The options and positionals of `argv` for `command`, or { error }.
 * @param {string} command
 * @param {string[]} argv
 * @returns {{ options?: Map<string, any>, positionals?: string[], error?: string }}
 */
function parseArgs(command, argv) {
  const spec = COMMANDS[command];
  const options = new Map();
  const positionals = [];
  if (spec.passthrough) return { options, positionals: argv };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      options.set('--help', true);
      continue;
    }
    if (!arg.startsWith('-') || arg === '-') {
      positionals.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    const option = Object.hasOwn(spec.options, name) ? spec.options[name] : null;
    if (!option) {
      const known = Object.keys(spec.options).filter((o) => !spec.options[o].hidden);
      return { error: `Unknown option ${name} for \`what ${command}\`.${known.length ? ` Options: ${known.join(', ')}.` : ' It takes no options.'}` };
    }
    if (!option.value) {
      if (eq !== -1) return { error: `${name} takes no value.` };
      options.set(name, true);
      continue;
    }
    let value = eq === -1 ? argv[i + 1] : arg.slice(eq + 1);
    if (eq === -1) {
      if (value === undefined || (value.startsWith('-') && value !== '-')) return { error: `${name} needs a value: ${name} <${option.value}>.` };
      i++;
    }
    if (option.type === 'port') {
      const port = /^\d+$/.test(value) ? Number(value) : NaN;
      if (!(port >= 1 && port <= 65535)) return { error: `${name} must be a port number from 1 to 65535, not "${value}".` };
      options.set(name, port);
      continue;
    }
    options.set(name, value);
  }
  const max = spec.positionals ?? 0;
  if (positionals.length > max) {
    return { error: `\`what ${command}\` takes ${max ? `at most ${max} argument` : 'no arguments'}; got "${positionals.slice(max).join(' ')}".` };
  }
  return { options, positionals };
}

const globalHelp = () => `
  what ${packageVersion} - the What Framework CLI

  Usage: what <command> [options]

  Commands:
${Object.entries(COMMANDS).map(([name, spec]) => `    ${name.padEnd(9)} ${spec.summary}`).join('\n')}

  Options:
    -h, --help     Show help (\`what <command> --help\` for a command)
    -v, --version  Print the CLI version

  Scaffolded Vite and full-stack apps run with their npm scripts
  (npm run dev, npm run build); \`what info\` prints the right command for
  this project, \`what doctor\` checks its setup.
`;

function commandHelp(name) {
  const spec = COMMANDS[name];
  const shown = Object.entries(spec.options).filter(([, o]) => !o.hidden);
  const flag = ([option, o]) => (o.value ? `${option} <${o.value}>` : option);
  const width = Math.max(14, ...shown.map((entry) => flag(entry).length));
  const usage = spec.usage ?? `what ${name}${shown.length ? ' [options]' : ''}`;
  const lines = [``, `  ${usage}`, ``, `  ${spec.summary}.`];
  if (spec.details) lines.push('', ...spec.details.split('\n').map((l) => `  ${l.trim()}`));
  lines.push('', '  Options:');
  for (const entry of shown) {
    const [, o] = entry;
    lines.push(`    ${flag(entry).padEnd(width)}  ${o.description}${o.default !== undefined ? ` (default: ${o.default})` : ''}`);
  }
  lines.push(`    ${'-h, --help'.padEnd(width)}  Show this help`, '');
  return lines.join('\n');
}

function helpJson() {
  return {
    version: packageVersion,
    exitCodes: { 0: 'success', 1: 'failure or usage error' },
    commands: Object.fromEntries(Object.entries(COMMANDS).map(([name, spec]) => [name, {
      summary: spec.summary,
      usage: spec.usage ?? `what ${name}`,
      ...(spec.passthrough ? { passthrough: 'create-what' } : {}),
      options: Object.fromEntries(Object.entries(spec.options).filter(([, o]) => !o.hidden).map(([option, o]) => [option, {
        description: o.description,
        ...(o.value ? { value: o.value } : { boolean: true }),
        ...(o.default !== undefined ? { default: o.default } : {}),
      }])),
    }])),
  };
}

function helpCommand() {
  const [topic] = cliPositionals;
  if (getFlag('--json', false)) {
    console.log(JSON.stringify(helpJson(), null, 2));
    return;
  }
  if (topic === undefined) {
    console.log(globalHelp());
    return;
  }
  if (!Object.hasOwn(COMMANDS, topic)) usageError(`Unknown command: ${topic}`);
  console.log(commandHelp(topic));
}

// The parsed options of the running command (empty when the module is
// imported), and its positional arguments.
/** @type {Map<string, any>} */
let cliOptions = new Map();
/** @type {string[]} */
let cliPositionals = [];
/** @type {string | null} */
let cliCommand = null;

function usageError(message) {
  const more = cliCommand && cliCommand !== 'help' ? `what ${cliCommand} --help` : 'what --help';
  console.error(`\n  ${message}\n  Run \`${more}\` for usage.\n`);
  process.exit(1);
}

function main(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  if (command === '--version' || command === '-v') {
    console.log(packageVersion);
    return;
  }
  if (!command || command === '--help' || command === '-h') {
    console.log(globalHelp());
    return;
  }
  if (!Object.hasOwn(COMMANDS, command)) {
    console.error(`\n  Unknown command: ${command}`);
    console.error(globalHelp());
    process.exit(1);
  }
  cliCommand = command;
  const parsed = parseArgs(command, rest);
  if (parsed.error || !parsed.options || !parsed.positionals) return usageError(parsed.error ?? 'Invalid arguments');
  cliOptions = parsed.options;
  cliPositionals = parsed.positionals;
  if (cliOptions.get('--help')) {
    console.log(commandHelp(command));
    return;
  }
  for (const ignored of ['--mcp-port']) {
    if (cliOptions.has(ignored)) console.warn(`  ${ignored} is ignored: what dev starts no MCP server. Your agent's MCP client starts what-devtools-mcp (see .mcp.json).`);
  }
  commandHandlers[command]();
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

export { safePath, isAllowedOrigin, originRefusal, warnRefusedOrigin, hostAllowance, originAllowance, targetPath, transformImports, fileToRoute, resolveFrameworkModule, guarded, minifyJS, parseArgs, helpJson };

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
  refuseOtherToolchain('dev');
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
        const code = transformImports(readFileSync(srcPath, 'utf-8'));
        res.writeHead(200, {
          'Content-Type': 'application/javascript',
          'Cache-Control': 'no-cache',
        });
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

  // No MCP server starts here. The agent's MCP client starts what-devtools-mcp
  // itself (from .mcp.json), and its bridge needs ports 9229/9230: a second
  // copy started by this command held them, so the agent's server exited with
  // "port in use" (and this server injects no devtools client to talk to it).

  listen(server, port, host, 'what dev', () => {
    console.log(`\n  what dev server\n`);
    console.log(`  Local:   ${serverUrl(host, port)}`);
    console.log(`  Mode:    ${config.mode || 'hybrid'}`);
    console.log(`  Pages:   ${config.pagesDir || 'src/pages'}`);
    console.log(`  HMR:     WebSocket (instant reload)`);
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
  const summary = await runBuild();
  if (jsonOutput()) console.log(JSON.stringify({ ok: true, command: 'build', ...summary }, null, 2));
}

// The build `what build` and `what generate` run. Progress goes to stdout, or
// to stderr with --json; a failure exits 1 through fail().
async function runBuild() {
  const config = await loadConfigAsync();
  refuseOtherToolchain('build');
  const outDir = join(cwd, config.outDir || 'dist');
  const useHash = config.hash !== false;

  log('\n  what build\n');
  if (useHash) log('  Hash:    Enabled (cache busting)\n');

  // Collect all source files
  const srcDir = join(cwd, 'src');
  const files = collectFiles(srcDir);

  if (files.length === 0) {
    fail(`
  what build: no app found in ${cwd}

  Expected a src/ directory containing your entry point (src/main.js and/or
  src/index.html). Scaffold one with \`npm create what@latest\`, or run this
  from your project root.
`);
  }

  const runtimeDirs = requireRuntimeDirs('what build');
  mkdirSync(outDir, { recursive: true });

  let totalSize = 0;
  let gzipSize = 0;

  // App modules and executable inline scripts by their path under src/.
  const modules = new Map();
  const pages = new Map();
  let parseHtml;
  for (const file of files) {
    const key = srcPath(srcDir, file);
    const ext = extname(file);
    if (ext === '.js' || ext === '.mjs') {
      try {
        const code = minifyJS(transformImports(readFileSync(file, 'utf-8')));
        modules.set(key, { code, references: useHash ? moduleReferences(code, { assetUrls: true }) : [] });
      } catch (error) {
        if (error.code !== 'BABEL_PARSER_SYNTAX_ERROR') throw error;
        fail(`\n  what build: ${relative(cwd, file)}:${error.loc.line}:${error.loc.column + 1}: ${error.message.replace(/ \(\d+:\d+\)$/, '')}\n`);
      }
    } else if (ext === '.html') {
      parseHtml ??= (await import('parse5')).parse;
      const page = readHtml(readFileSync(file, 'utf-8'), relative(cwd, file), parseHtml);
      if (useHash) pages.set(key, page);
    }
  }
  // A computed import can name any app file at runtime. Keep the whole app
  // under its original names so literal and computed loads share one instance.
  const computedImporter = useHash && [...modules, ...pages].find(([, { computed, references }]) =>
    computed || references?.some(({ value }) => value === null));
  const hashed = useHash && !computedImporter ? hashModules(modules) : new Map();
  if (computedImporter) {
    log(`  Hash:    Skipped for app modules (computed import() in ${computedImporter[0]})`);
  }

  for (const file of files) {
    const rel = relative(srcDir, file);
    const key = srcPath(srcDir, file);
    const outPath = join(outDir, rel);

    mkdirSync(join(outDir, relative(srcDir, join(file, '..'))), { recursive: true });

    if (modules.has(key)) {
      const { code } = modules.get(key);
      const modulePath = hashed.has(key) ? join(outDir, hashed.get(key)) : outPath;
      writeFileSync(modulePath, code);
      totalSize += code.length;

      const gzipped = gzipSync(code);
      writeFileSync(modulePath + '.gz', gzipped);
      gzipSize += gzipped.length;
    } else if (pages.has(key)) {
      // Written as authored: whitespace inside an attribute value, a <pre> or a
      // <textarea>, or between inline elements, is content. Only the references
      // to hashed modules change.
      const html = rewriteHtmlReferences(pages.get(key), key, hashed);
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
    fail([
      `\n  what build: the output contains imports no browser can resolve:\n`,
      ...unresolved.slice(0, 10).map(({ file, spec }) => `    ${file}: '${spec}'`),
      ...(unresolved.length > 10 ? [`    ...and ${unresolved.length - 10} more`] : []),
      `
  Import the framework as 'what-framework' (or 'what-framework/router',
  'what-framework/server') so the build can rewrite it to /@what/*.js.
`].join('\n'));
  }

  // Write manifest for production use
  if (hashed.size > 0 || computedImporter) {
    writeFileSync(
      join(outDir, 'manifest.json'),
      JSON.stringify(Object.fromEntries(hashed), null, 2)
    );
  }

  log(`  Output:  ${relative(cwd, outDir)}/`);
  log(`  Size:    ${formatSize(totalSize)} (${formatSize(gzipSize)} gzip)`);
  log(`  Files:   ${files.length}`);
  if (useHash) {
    log(`  Hashed:  ${hashed.size} files`);
  }
  log();
  return {
    outDir: relative(cwd, outDir).split(sep).join('/'),
    files: files.length,
    bytes: totalSize,
    gzipBytes: gzipSize,
    hashed: hashed.size,
    hashSkipped: !useHash ? 'hash: false in what.config.js' : computedImporter ? `computed import() in ${computedImporter[0]}` : null,
    manifest: hashed.size > 0 || computedImporter ? `${relative(cwd, outDir).split(sep).join('/')}/manifest.json` : null,
  };
}

// --- Preview ---

async function preview() {
  const config = await loadConfigAsync();
  refuseOtherToolchain('preview');
  const outDir = join(cwd, config.outDir || 'dist');
  const port = getFlag('--port', 4000);
  const host = getFlag('--host', 'localhost');

  if (!existsSync(outDir)) {
    fail(`\n  what preview: no build found at ${relative(cwd, outDir) || '.'}/. Run \`what build\` (or \`what generate\`) first.\n`);
  }

  const hostAllowed = hostAllowance(host, config);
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
    // As a static host serves the build: the file, else the directory's
    // index.html (a page `what generate` wrote), else the single-page
    // fallback for a navigation. A missing file (`/nope.js`) gets 404, so a
    // broken import fails as one instead of loading the home page as code.
    const filePath = safePath(outDir, pathname);
    const stat = filePath === null ? undefined : statSync(filePath, { throwIfNoEntry: false });
    if (filePath !== null && stat?.isFile()) return serveFile(res, filePath);
    if (filePath !== null && stat?.isDirectory() && isFile(join(filePath, 'index.html'))) {
      if (pathname.endsWith('/')) return serveFile(res, join(filePath, 'index.html'));
      // The page's relative links resolve against the directory URL.
      const query = req.url.indexOf('?');
      res.writeHead(302, { Location: `${pathname}/${query === -1 ? '' : req.url.slice(query)}` });
      res.end();
      return;
    }
    const indexPath = join(outDir, 'index.html');
    const lastSegment = pathname.slice(pathname.lastIndexOf('/') + 1);
    const navigation = !lastSegment.includes('.') || String(req.headers.accept).includes('text/html');
    if (navigation && isFile(indexPath)) return serveFile(res, indexPath);
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found');
  }));

  listen(server, port, host, 'what preview', () => {
    console.log(`\n  what preview\n`);
    console.log(`  Local: ${serverUrl(host, port)}\n`);
  });
}

// --- Static Generation ---

async function generate() {
  const config = await loadConfigAsync();
  const outDir = join(cwd, config.outDir || 'dist');

  log('\n  what generate (SSG)\n');

  // First do a normal build
  const built = await runBuild();

  const pagesDir = join(cwd, config.pagesDir || 'src/pages');
  if (!existsSync(pagesDir)) {
    fail(`
  what generate: no pages directory at ${relative(cwd, pagesDir)}/

  Static generation pre-renders every page module in that directory (each one
  exporting a default component, optionally a loader). Create it, or use
  \`what build\` for a client-rendered app.
`);
  }

  const { renderPage } = await import(pathToFileURL(join(requireRuntimeDirs('what generate').server, 'index.js')).href);
  const pages = collectFiles(pagesDir).filter(f => extname(f) === '.js');
  const rendered = [];
  const skipped = [];

  for (const page of pages) {
    const route = fileToRoute(relative(pagesDir, page));
    if (route.includes(':') || route.includes('*')) {
      log(`  Skipped:       ${route} (dynamic route, no params to pre-render)`);
      skipped.push({ route, reason: 'dynamic route' });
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
      fail(`\n  what generate: failed to pre-render ${relative(cwd, page)}\n\n  ${e.message}\n`);
    }

    const outPath = route === '/' ? join(outDir, 'index.html') : join(outDir, route.slice(1), 'index.html');
    mkdirSync(join(outPath, '..'), { recursive: true });
    writeFileSync(outPath, html);
    log(`  Pre-rendered:  ${route} -> ${relative(cwd, outPath)}`);
    rendered.push({ route, file: relative(cwd, outPath).split(sep).join('/') });
  }

  if (rendered.length === 0) {
    fail(`
  what generate: no static pages found in ${relative(cwd, pagesDir)}/

  Add a page module (e.g. src/pages/index.js exporting a default component).
`);
  }

  log(`\n  Static generation complete (${rendered.length} page${rendered.length === 1 ? '' : 's'}).\n`);
  if (jsonOutput()) console.log(JSON.stringify({ ok: true, command: 'generate', ...built, pages: rendered, skipped }, null, 2));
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
    fail(`
  what start: no server.js found in ${cwd}

  Full-stack apps run from a server.js (Node adapter + ISR engine). Scaffold one
  with \`npm create what@latest -- --fullstack\`, or create server.js wiring
  createServer({ routes, cache }) from 'what-framework/server'.
`);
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
  const initArgs = [...cliPositionals];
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

// --- Info and doctor ---

// The config as the other commands would load it, or the reason it does not
// load: doctor reports a broken config instead of exiting on it.
async function configProblem() {
  const configPath = join(cwd, 'what.config.js');
  if (!existsSync(configPath)) return null;
  try {
    const mod = await import(pathToFileURL(configPath).href);
    const loaded = mod.default || mod;
    return loaded && typeof loaded === 'object' ? null : `it must export an object, not ${loaded === null ? 'null' : typeof loaded}`;
  } catch (error) {
    return error.message;
  }
}

async function info() {
  const report = inspectProject(cwd, { cliVersion: packageVersion });
  if (jsonOutput()) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const commands = Object.entries(report.commands).filter(([, c]) => c);
  const width = Math.max(...report.packages.map((p) => p.name.length), 10);
  const lines = [
    '',
    '  what info',
    '',
    `  Project:   ${report.name ?? '(no package.json)'}  ${report.root}`,
    `  Kind:      ${report.description}`,
    ...(commands.length ? [`  Commands:  ${commands.map(([step, c]) => `${step}: ${c}`).join('  |  ')}`] : []),
    `  Node.js:   ${report.node.version}${report.node.required ? ` (the app requires ${report.node.required})` : ''}  ${report.platform}`,
    ...(report.packageManager ? [`  Manager:   ${report.packageManager}`] : []),
    '  Packages:',
    ...report.packages.map((p) => `    ${p.name.padEnd(width)}  ${p.installed ?? 'not installed'}${p.declared ? `  (${p.field}: ${p.declared})` : p.running ? '  (this CLI)' : ''}`),
    `  MCP:       ${report.agents.mcpServers.length ? report.agents.mcpServers.map((s) => s.error ? `${s.file}: ${s.error}` : `${s.file} starts ${s.package}`).join('; ') : 'no MCP client config starts what-devtools-mcp'}`,
    `  Bridge:    ${report.agents.bridge ? `${report.agents.bridge.running ? 'running' : 'stale (not running)'}, PID ${report.agents.bridge.pid}, ws port ${report.agents.bridge.port}` : 'not running'}`,
    `  Agents:    ${report.agents.instructions.length ? report.agents.instructions.join(', ') : 'no AGENTS.md or CLAUDE.md'}`,
    '',
    '  `what doctor` checks this setup. `what info --json` prints this report as JSON.',
    '',
  ];
  console.log(lines.join('\n'));
}

async function doctor() {
  const report = inspectProject(cwd, { cliVersion: packageVersion });
  const checks = runChecks(report);
  const problem = await configProblem();
  if (problem !== null) {
    checks.push({ id: 'config', status: 'fail', message: `what.config.js does not load: ${problem}`, fix: 'Fix the file, or delete it to use the defaults.' });
  }
  const summary = { pass: 0, warn: 0, fail: 0 };
  for (const c of checks) summary[c.status]++;
  const ok = summary.fail === 0;
  if (jsonOutput()) {
    console.log(JSON.stringify({ ok, root: cwd, kind: report.kind, summary, checks }, null, 2));
  } else {
    const mark = { pass: '[ok]  ', warn: '[warn]', fail: '[FAIL]' };
    console.log('\n  what doctor\n');
    for (const c of checks) {
      console.log(`  ${mark[c.status]} ${c.message}`);
      if (c.fix && c.status !== 'pass') console.log(`         fix: ${c.fix}`);
    }
    console.log(`\n  ${summary.pass} ok, ${summary.warn} warning${summary.warn === 1 ? '' : 's'}, ${summary.fail} failed\n`);
  }
  if (!ok) process.exitCode = 1;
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

// The value of a parsed option (see parseArgs), or `defaultValue`.
function getFlag(name, defaultValue) {
  return cliOptions.has(name) ? cliOptions.get(name) : defaultValue;
}

function jsonOutput() {
  return getFlag('--json', false) === true;
}

// Progress lines: stdout, or stderr when stdout carries --json output.
function log(...lines) {
  (jsonOutput() ? console.error : console.log)(...lines);
}

// Ends the command with exit code 1. `text` is the message for a person (on
// stderr); with --json, stdout also gets { ok: false, command, error }.
function fail(text) {
  console.error(text);
  if (jsonOutput()) console.log(JSON.stringify({ ok: false, command: cliCommand, error: text.trim().replace(/\s+/g, ' ') }, null, 2));
  process.exit(1);
}

// The URL to print for a server on host:port.
function serverUrl(host, port) {
  const name = host === '0.0.0.0' || host === '::' || host === '[::]' ? 'localhost' : host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${name}:${port}`;
}

// server.listen() that ends the command with a message saying what to do when
// the port is taken or not allowed, rather than an unhandled 'error' event.
function listen(server, port, host, name, onListening) {
  server.once('error', (error) => {
    const fixes = {
      EADDRINUSE: `port ${port} is already in use. Stop the process using it, or pass another port: ${name} --port ${port + 1}`,
      EACCES: `no permission to listen on port ${port}. Use a port above 1023: ${name} --port ${port >= 1024 ? port + 1 : 3000}`,
      EADDRNOTAVAIL: `${host} is not an address of this machine. Pass --host localhost, or --host 0.0.0.0 for every interface`,
      ENOTFOUND: `the host name ${host} does not resolve. Pass --host localhost, or --host 0.0.0.0 for every interface`,
    };
    fail(`\n  ${name}: ${fixes[error.code] ?? `could not listen on ${host}:${port}: ${error.message}`}\n`);
  });
  server.listen(port, host, onListening);
}

// `what dev`, `what build` and `what preview` serve and build buildless apps.
// A Vite app (create-what's SPA or islands template) needs its JSX compiled
// and a full-stack app builds with its own build.js: run with this CLI, they
// served raw JSX or built a dist/ with no page, and exited 0. Such a project
// is refused with the command that does the job. A buildless app keeps its
// entry in src/index.html, so a project that has one is never refused.
function refuseOtherToolchain(name) {
  if (existsSync(join(cwd, 'src', 'index.html'))) return;
  const info = inspectProject(cwd, { cliVersion: packageVersion });
  if (info.kind !== 'spa' && info.kind !== 'islands' && info.kind !== 'fullstack') return;
  const script = name === 'dev' ? 'dev' : name === 'preview' ? (info.kind === 'fullstack' ? 'start' : 'preview') : 'build';
  const run = info.commands[script] ?? `npm run ${script}`;
  fail(`
  what ${name} does not run this project. It is a ${info.description}.

  Run \`${run}\` instead (\`what info\` lists this project's commands).
`);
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
    let loaded;
    try {
      // pathToFileURL: a Windows path (C:\\app\\what.config.js) is no URL path.
      const mod = await import(pathToFileURL(configPath).href);
      loaded = mod.default || mod;
    } catch (error) {
      // A config that does not load must not be replaced by the defaults
      // without a word: the build would write to another outDir, the server
      // answer other hosts.
      fail(`\n  what: what.config.js failed to load: ${error.message}\n\n  Fix the file, or delete it to use the defaults.\n`);
    }
    if (!loaded || typeof loaded !== 'object') {
      fail(`\n  what: what.config.js must export an object (export default { outDir: 'dist' }), not ${loaded === null ? 'null' : typeof loaded}.\n`);
    }
    _configCache = loaded;
    return loaded;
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

function parseJavaScript(code, options) {
  const { parse } = require('@babel/parser');
  return parse(code, {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    createImportExpressions: true,
    attachComment: false,
    ...options,
  });
}

function walkJavaScript(root, visit) {
  const pending = [root];
  while (pending.length > 0) {
    const node = pending.pop();
    visit(node);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) pending.push(item);
      } else if (child?.type) {
        pending.push(child);
      }
    }
  }
}

function literalValue(node) {
  return node.type === 'StringLiteral' ? node.value
    : node.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked
    : null;
}

// The first argument of new URL(literal, import.meta.url) uses URL resolution,
// including bare relative paths. Other URL constructors do not reference this module.
function moduleUrlSource(node) {
  if (node?.type !== 'NewExpression' || node.callee.type !== 'Identifier' ||
      node.callee.name !== 'URL' || node.arguments.length !== 2) return null;
  const [source, base] = node.arguments;
  if (base.type !== 'MemberExpression' || base.computed || base.property.name !== 'url' ||
      base.object.type !== 'MetaProperty' || base.object.meta.name !== 'import' ||
      base.object.property.name !== 'meta') return null;
  return literalValue(source) === null ? null : source;
}

function moduleReferences(code, { sourceType = 'unambiguous', assetUrls = false } = {}) {
  const { program } = parseJavaScript(code, { sourceType, allowReturnOutsideFunction: sourceType === 'unambiguous' });
  const references = [];
  walkJavaScript(program, (node) => {
    const url = assetUrls && node.type === 'NewExpression' && moduleUrlSource(node);
    if (url) {
      references.push({ start: url.start, end: url.end, value: literalValue(url), url: true });
    } else if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' ||
        node.type === 'ExportAllDeclaration' || node.type === 'ImportExpression') {
      const source = node.source;
      // A direct import(new URL(...)) is already handled at its URL node.
      if (!source || (assetUrls && moduleUrlSource(source))) return;
      references.push({ start: source.start, end: source.end, value: literalValue(source), url: false });
    }
  });
  return references.sort((a, b) => a.start - b.start);
}

function replaceSpecifiers(code, references, resolveSpecifier, inline = false) {
  let out = '';
  let offset = 0;
  for (const { start, end, value, url } of references) {
    if (value === null) continue;
    const mapped = resolveSpecifier(value, url);
    if (mapped == null || mapped === value) continue;
    const quote = code[start];
    const json = JSON.stringify(mapped).slice(1, -1);
    const escaped = inline ? json.replaceAll('<', '\\u003c') : json;
    const literal = quote === '"' ? escaped
      : quote === "'" ? escaped.replaceAll("'", "\\'")
      : escaped.replaceAll('`', '\\`').replaceAll('${', '\\${');
    out += code.slice(offset, start) + quote + literal + quote;
    offset = end;
  }
  return out + code.slice(offset);
}

function transformImports(code) {
  return replaceSpecifiers(code, moduleReferences(code), (spec) => Object.hasOwn(IMPORT_MAP, spec) ? IMPORT_MAP[spec] : null);
}

// Rewrites the runtime's own cross-package imports ('what-core',
// 'what-server/islands', ...) to relative paths inside /@what/. `depth` is how
// many directories below /@what/ the importing file sits.
function rewriteRuntimeImports(code, depth) {
  const prefix = depth > 0 ? '../'.repeat(depth) : './';
  return replaceSpecifiers(code, moduleReferences(code), (spec) => {
    const target = runtimeTarget(spec);
    return target === null ? null : prefix + target;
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
    if (!/\.m?js$/.test(file)) continue;
    for (const { value: spec } of moduleReferences(readFileSync(file, 'utf-8'))) {
      if (spec === null || !isBareSpecifier(spec)) continue;
      found.push({ file: relative(dir, file), spec });
    }
  }
  return found;
}

function isBareSpecifier(spec) {
  return !/^\.{1,2}\//.test(spec) && !spec.startsWith('/') && !/^[a-z][a-z\d+.-]*:/i.test(spec);
}

// Use the parser's comment and literal ranges. Whitespace runs outside a
// literal keep one line terminator when they contain any (including for ASI).
function minifyJS(code, templateText = true) {
  const { program, comments } = parseJavaScript(code, { errorRecovery: true });
  /** @type {{ type: string, start?: number, end?: number, value?: string }[]} */
  const ranges = comments ?? [];
  if (MULTILINE_LITERAL.test(code)) {
    walkJavaScript(program, (node) => {
      if (node.type === 'TemplateElement' || node.type === 'StringLiteral' ||
          node.type === 'DirectiveLiteral' || node.type === 'InterpreterDirective') ranges.push(node);
    });
    ranges.sort((a, b) => (a.start ?? 0) - (b.start ?? 0));
  }

  const trimLines = (text) => text.replace(/\s+/g, (space) => LINE_TERMINATOR.test(space) ? '\n' : space);
  let out = '';
  let section = '';
  let end = 0;
  for (const range of ranges) {
    if (range.start === undefined || range.end === undefined) continue;
    section += code.slice(end, range.start);
    end = range.end;
    if (range.type === 'CommentBlock' || range.type === 'CommentLine') {
      if (LINE_TERMINATOR.test(range.value ?? '')) section += '\n';
      else if (/\S/.test(code.charAt(range.start - 1)) && /\S/.test(code.charAt(end))) section += ' ';
      continue;
    }
    out += trimLines(section);
    if (templateText || range.type !== 'TemplateElement') out += code.slice(range.start, end);
    section = '';
  }
  return (out + trimLines(section + code.slice(end))).trim();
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
  for (const [file, { references }] of modules) {
    const targets = new Set();
    for (const { value, url } of references) {
      const target = referencedFile(file, value, url);
      if (target !== null && modules.has(target)) targets.add(target);
    }
    imports.set(file, [...targets]);
  }
  const rewrite = (file) => {
    const { code, references } = modules.get(file);
    return replaceSpecifiers(code, references, (spec, url) => hashedSpecifier(file, spec, hashed, url));
  };
  for (const group of importOrder(imports)) {
    const cycle = group.length > 1 || imports.get(group[0]).includes(group[0]);
    const rewritten = group.map(rewrite);
    const shared = cycle ? group.map((file, i) => `${file}\0${rewritten[i]}`).join('\0') : '';
    for (const [i, file] of group.entries()) {
      if (file.includes('index')) continue;
      hashed.set(file, addHash(file, contentHash(cycle ? `${file}\0${shared}` : rewritten[i])));
    }
    for (const [i, file] of group.entries()) modules.get(file).code = cycle ? rewrite(file) : rewritten[i];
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
function referencedFile(from, ref, bareIsPath = false) {
  if (!ref || /^[?#]/.test(ref) || ref.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(ref)) return null;
  if (!bareIsPath && !/^(?:\.\.?\/|\/)/.test(ref)) return null;
  const base = 'https://what.invalid/' + from.split('/').map(encodeURIComponent).join('/');
  try {
    const path = new URL(ref, base);
    if (path.origin !== 'https://what.invalid') return null;
    return decodeURIComponent(path.pathname.slice(1));
  } catch {
    return null;
  }
}

// `ref` with its file name replaced by the hashed one; its directory part,
// query and fragment are kept as written.
function hashedReference(ref, hashedFile) {
  const cut = ref.search(/[?#]/);
  const path = cut === -1 ? ref : ref.slice(0, cut);
  return path.slice(0, path.lastIndexOf('/') + 1) + encodeURIComponent(posix.basename(hashedFile)) + ref.slice(path.length);
}

function hashedSpecifier(from, spec, hashed, bareIsPath = false) {
  const target = referencedFile(from, spec, bareIsPath);
  return target !== null && hashed.has(target) ? hashedReference(spec, hashed.get(target)) : null;
}

// The JavaScript MIME type essences HTML recognizes for classic scripts.
const SCRIPT_TYPES = new Set([
  'application/ecmascript', 'application/javascript', 'application/x-ecmascript', 'application/x-javascript',
  'text/ecmascript', 'text/javascript', 'text/javascript1.0', 'text/javascript1.1', 'text/javascript1.2',
  'text/javascript1.3', 'text/javascript1.4', 'text/javascript1.5', 'text/jscript', 'text/livescript',
  'text/x-ecmascript', 'text/x-javascript',
]);

function scriptType(attributes, svg) {
  const attr = attributes.get('type');
  const language = svg ? '' : attributes.get('language');
  const type = (attr ?? (language ? `text/${language}` : '')).toLowerCase();
  if (type === 'module') return 'module';
  const essence = type.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  if ((!type || SCRIPT_TYPES.has(essence)) && (svg || !attributes.has('nomodule'))) return 'script';
  return null;
}

function readHtml(html, file, parseHtml) {
  const document = parseHtml(html, { sourceCodeLocationInfo: true, scriptingEnabled: true });
  const pending = [{ node: document, inert: false }];
  const parts = new Map();
  let computed = false;
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { node, inert } = entry;
    const location = node.sourceCodeLocation;
    for (const child of node.childNodes ?? []) pending.push({ node: child, inert });
    if (node.content) pending.push({ node: node.content, inert: true });
    if (!location?.startTag) continue;

    const svg = node.namespaceURI === 'http://www.w3.org/2000/svg';
    const script = node.tagName === 'script' && (svg || node.namespaceURI === 'http://www.w3.org/1999/xhtml');
    const attributes = new Map(node.attrs.map(({ name, prefix, value }) => [prefix ? `${prefix}:${name}` : name, value]));
    const type = script && !inert ? scriptType(attributes, svg) : null;
    if (script && type === null) continue;

    for (const name of script ? (svg ? ['href', 'xlink:href'] : ['src']) : ['src', 'href']) {
      const attr = location.attrs?.[name];
      if (attr && attributes.has(name)) {
        parts.set(attr.startOffset, { start: attr.startOffset, end: attr.endOffset, value: attributes.get(name) });
      }
    }

    if (!type || (svg ? attributes.has('href') || attributes.has('xlink:href') : attributes.has('src'))) continue;
    const startTag = location.startTag;
    const start = startTag.endOffset;
    const end = location.endTag?.startOffset ?? location.endOffset;
    const raw = html.slice(start, end);
    // Foreign SVG content can contain CDATA and character references. Its
    // script receives the parsed text, unlike an HTML script's raw text.
    const body = svg ? node.childNodes.filter((child) => child.nodeName === '#text').map((child) => child.value).join('') : raw;
    let references;
    try {
      references = moduleReferences(body, { sourceType: type, assetUrls: true });
    } catch (error) {
      if (error.code !== 'BABEL_PARSER_SYNTAX_ERROR') throw error;
      const line = startTag.endLine + error.loc.line - 1;
      const column = error.loc.column + (error.loc.line === 1 ? startTag.endCol : 1);
      const message = error.message.replace(/ \(\d+:\d+\)$/, '');
      fail(`\n  what build: ${file}:${line}:${column}: invalid inline script. ${message}\n`);
    }
    computed ||= references.some(({ value }) => value === null);
    if (references.length) parts.set(start, { start, end, body, svg, references });
  }
  return { html, parts: [...parts.values()].sort((a, b) => a.start - b.start), computed };
}

function rewriteHtmlReferences({ html, parts }, from, hashed) {
  if (hashed.size === 0) return html;
  let output = '';
  let offset = 0;
  for (const { start, end, value, body, svg, references } of parts) {
    const text = html.slice(start, end);
    output += html.slice(offset, start);
    if (references) {
      const code = replaceSpecifiers(body, references, (spec, url) => hashedSpecifier(from, spec, hashed, url), !svg);
      output += code === body ? text : svg ? code.replaceAll('&', '&amp;').replaceAll('<', '&lt;') : code;
    } else {
      const mapped = hashedSpecifier(from, value, hashed, true);
      output += mapped === null ? text : text.replace(/(=[\t\n\f\r ]*)(["']?)[\s\S]*/, (_, equals, quote) => {
        const escaped = mapped.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
          .replaceAll('"', '&quot;').replaceAll("'", '&#39;').replaceAll('>', '&gt;');
        const delimiter = quote || (/[\t\n\f\r `=]/.test(escaped) ? '"' : '');
        return equals + delimiter + escaped + delimiter;
      });
    }
    offset = end;
  }
  return output + html.slice(offset);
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

function isFile(path) {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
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

// Last, so every declaration above is initialized before a command runs.
if (isMainModule()) main();
