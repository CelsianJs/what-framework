// The CLI as an agent drives it: every command's --help answers without
// running the command, options are checked, failures say what to do and exit
// 1, and info, doctor, build and generate answer in JSON on request.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';

import { parseArgs, helpJson } from '../src/cli.js';
import { inspectProject, runChecks, releaseLine } from '../src/project.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const cli = resolve(repoRoot, 'packages/cli/src/cli.js');
const createWhat = resolve(repoRoot, 'packages/create-what/index.js');
const version = JSON.parse(readFileSync(resolve(repoRoot, 'packages/cli/package.json'), 'utf8')).version;

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function run(args, cwd, options = {}) {
  return spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 30_000, ...options });
}

function write(root, files) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true });
    writeFileSync(join(root, file), text);
  }
}

// A package as installed under node_modules, for version checks.
function installed(root, name, pkgVersion) {
  write(root, { [`node_modules/${name}/package.json`]: JSON.stringify({ name, version: pkgVersion }) });
}

// Starts `what <args>` and resolves once stdout or stderr matches `ready`, or
// once it exits. The caller kills it.
// Every command started here is killed when the file ends, so a test that
// fails before its own kill() cannot leave a server holding the run open.
const started = new Set();
after(() => { for (const child of started) child.kill(); });

function start(args, cwd, ready) {
  const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  started.add(child);
  child.once('exit', () => started.delete(child));
  let out = '';
  const done = new Promise((resolveDone, rejectDone) => {
    const timer = setTimeout(() => {
      child.kill();
      rejectDone(new Error(`timed out; output so far:\n${out}`));
    }, 20_000);
    const check = () => {
      if (ready.test(out)) {
        clearTimeout(timer);
        resolveDone({ out, exited: false });
      }
    };
    child.stdout.on('data', (d) => { out += d; check(); });
    child.stderr.on('data', (d) => { out += d; check(); });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolveDone({ out, exited: true, code });
    });
  });
  return { child, done };
}

function busyPort() {
  return new Promise((resolveListen) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => resolveListen({ server, port: server.address().port }));
  });
}

describe('what <command> --help', () => {
  test('prints the command usage and exits 0 without running the command', () => {
    const cwd = tempDir('what-cli-help-');
    try {
      // A build would write dist/, start would run server.js: neither may happen.
      write(cwd, {
        'src/main.js': 'export const a = 1;\n',
        'server.js': `require('node:fs').writeFileSync('started', '1');\n`,
        'package.json': '{"type":"commonjs"}',
      });
      for (const command of Object.keys(helpJson().commands).filter((c) => c !== 'init')) {
        const result = run([command, '--help'], cwd, { timeout: 10_000 });
        assert.equal(result.status, 0, `${command}: ${result.stderr}`);
        assert.match(result.stdout, new RegExp(`what ${command}`), command);
        assert.match(result.stdout, /-h, --help/, command);
      }
      assert.equal(existsSync(join(cwd, 'dist')), false, 'what build --help built');
      assert.equal(existsSync(join(cwd, 'started')), false, 'what start --help ran server.js');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('what help <command> and what help --json describe every command', () => {
    const help = run(['help', 'preview'], tmpdir());
    assert.equal(help.status, 0);
    assert.match(help.stdout, /--port <port>.*default: 4000/);

    const json = JSON.parse(run(['help', '--json'], tmpdir()).stdout);
    assert.equal(json.version, version);
    assert.deepEqual(Object.keys(json.commands).sort(), ['build', 'dev', 'doctor', 'generate', 'help', 'info', 'init', 'preview', 'start']);
    assert.equal(json.commands.dev.options['--port'].default, 3000);
    assert.equal(json.commands.dev.options['--no-mcp'], undefined, 'ignored options are not advertised');
  });
});

describe('options', () => {
  test('parseArgs takes --name value and --name=value, and checks ports', () => {
    assert.equal(parseArgs('dev', ['--port', '4100']).options.get('--port'), 4100);
    assert.equal(parseArgs('dev', ['--port=4100', '--host=0.0.0.0']).options.get('--host'), '0.0.0.0');
    assert.match(parseArgs('dev', ['--port']).error, /--port needs a value/);
    assert.match(parseArgs('dev', ['--port', '--host', 'x']).error, /--port needs a value/);
    assert.match(parseArgs('dev', ['--port', 'abc']).error, /port number from 1 to 65535/);
    assert.match(parseArgs('dev', ['--port', '70000']).error, /port number/);
    // Both ends of the range are ports; one past either end is not.
    assert.equal(parseArgs('dev', ['--port', '65535']).options.get('--port'), 65535);
    assert.equal(parseArgs('preview', ['--port=1']).options.get('--port'), 1);
    assert.match(parseArgs('dev', ['--port', '65536']).error, /port number from 1 to 65535/);
    assert.match(parseArgs('dev', ['--port', '0']).error, /port number from 1 to 65535/);
    assert.match(parseArgs('build', ['--json=yes']).error, /takes no value/);
    assert.match(parseArgs('dev', ['src']).error, /takes no arguments/);
    // Ignored for compatibility: what dev used to start an MCP server.
    assert.equal(parseArgs('dev', ['--no-mcp', '--mcp-port', '9300']).error, undefined);
    // init hands everything to create-what.
    assert.deepEqual(parseArgs('init', ['app', '--template=islands', '--weird']).positionals, ['app', '--template=islands', '--weird']);
  });

  test('an unknown option fails with exit 1 and names the options the command takes', () => {
    const result = run(['build', '--outdir', 'x'], tmpdir());
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown option --outdir for `what build`\. Options: --json\./);
    assert.match(result.stderr, /what build --help/);
  });
});

describe('failures say what to do', () => {
  test('a syntax error in a module names its file, line and column, with no stack trace', () => {
    const cwd = tempDir('what-cli-syntax-');
    try {
      write(cwd, { 'src/main.js': 'import "./util.js";\n', 'src/util.js': 'export const a = 1;\nexport const b = ;\n' });
      const result = run(['build'], cwd);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /what build: src[\\/]util\.js:2:18: Unexpected token/);
      assert.doesNotMatch(result.stderr, /\n\s+at /, 'no stack trace');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('a what.config.js that does not load stops the command instead of falling back to defaults', () => {
    const cwd = tempDir('what-cli-config-');
    try {
      write(cwd, { 'src/main.js': 'export const a = 1;\n', 'what.config.js': 'export default { outDir: "public-out", \n' });
      const result = run(['build'], cwd);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /what\.config\.js failed to load/);
      assert.equal(existsSync(join(cwd, 'dist')), false, 'built to the default outDir');

      write(cwd, { 'what.config.js': 'export default 42;\n' });
      const notObject = run(['build'], cwd);
      assert.equal(notObject.status, 1);
      assert.match(notObject.stderr, /must export an object/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('dev, build and preview refuse a Vite or full-stack app and name its own command', () => {
    const cwd = tempDir('what-cli-kind-');
    try {
      for (const [name, flags] of [['spa', []], ['islands', ['--template=islands']], ['full', ['--template=fullstack']]]) {
        const made = spawnSync(process.execPath, [createWhat, name, '--yes', ...flags], { cwd, encoding: 'utf8' });
        assert.equal(made.status, 0, made.stderr);
      }
      const expect = {
        spa: { dev: 'npm run dev', build: 'npm run build', preview: 'npm run preview' },
        islands: { dev: 'npm run dev', build: 'npm run build', preview: 'npm run preview' },
        full: { dev: 'npm run dev', build: 'npm run build', preview: 'npm start' },
      };
      for (const [app, commands] of Object.entries(expect)) {
        for (const [command, script] of Object.entries(commands)) {
          const result = run([command], join(cwd, app), { timeout: 10_000 });
          assert.equal(result.status, 1, `${app} ${command}: ${result.stdout}`);
          assert.ok(result.stderr.includes(`Run \`${script}\` instead`), `${app} ${command}: ${result.stderr}`);
        }
        assert.equal(existsSync(join(cwd, app, 'dist')), false, `${app}: what build wrote dist/`);
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('a busy port ends what dev and what preview with the port and a --port to try', async () => {
    const cwd = tempDir('what-cli-port-');
    const { server, port } = await busyPort();
    try {
      write(cwd, { 'src/index.html': '<!doctype html><title>x</title>\n', 'dist/index.html': '<!doctype html>\n' });
      for (const command of ['dev', 'preview']) {
        // A server that kept running is killed by the timeout: status null.
        const result = await new Promise((resolveRun) => {
          const child = spawn(process.execPath, [cli, command, '--port', String(port), '--host', '127.0.0.1'], { cwd });
          let out = '';
          child.stdout.on('data', (d) => { out += d; });
          child.stderr.on('data', (d) => { out += d; });
          const timer = setTimeout(() => child.kill(), 10_000);
          child.on('close', (code) => { clearTimeout(timer); resolveRun({ code, out }); });
        });
        assert.equal(result.code, 1, `${command}: ${result.out}`);
        assert.match(result.out, new RegExp(`port ${port} is already in use.*--port ${port + 1}`));
        assert.doesNotMatch(result.out, /\n\s+at /, 'no stack trace');
      }
    } finally {
      server.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('what preview listens on --host and prints the address it listens on', async () => {
    const cwd = tempDir('what-cli-preview-');
    try {
      write(cwd, { 'dist/index.html': '<!doctype html><p>built</p>\n' });
      const { child, done } = start(['preview', '--port', '0', '--host', '127.0.0.1'], cwd, /Local:|must be/);
      const result = await done;
      child.kill();
      // Port 0 is not a port the CLI accepts: it says so.
      assert.match(result.out, /--port must be a port number/);

      const free = await busyPort();
      free.server.close();
      await new Promise((r) => free.server.once('close', r));
      const second = start(['preview', '--port', String(free.port), '--host', '127.0.0.1'], cwd, /Local:/);
      const listening = await second.done;
      try {
        assert.match(listening.out, new RegExp(`Local: http://127\\.0\\.0\\.1:${free.port}`));
        const response = await fetch(`http://127.0.0.1:${free.port}/`);
        assert.match(await response.text(), /built/);
      } finally {
        second.child.kill();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

// `localhost` resolves to ::1 and 127.0.0.1, and a client may dial either:
// Node's fetch, curl and browsers do not all try both. Both answer, for the
// default host and an explicit --host localhost, in what dev and what preview.
test('what dev and what preview on localhost answer on 127.0.0.1 and on ::1', async () => {
  const cwd = tempDir('what-cli-loopback-');
  const hasIpv6Loopback = await new Promise((done) => {
    const probe = createServer().once('error', () => done(false)).listen(0, '::1', () => probe.close(() => done(true)));
  });
  try {
    write(cwd, { 'src/index.html': '<!doctype html><p>dev</p>\n', 'dist/index.html': '<!doctype html><p>built</p>\n' });
    for (const args of [['preview'], ['preview', '--host', 'localhost'], ['dev']]) {
      const free = await busyPort();
      free.server.close();
      await new Promise((r) => free.server.once('close', r));
      const { child, done } = start([...args, '--port', String(free.port)], cwd, /Local:/);
      const listening = await done;
      try {
        assert.match(listening.out, new RegExp(`Local: +http://localhost:${free.port}`), args.join(' '));
        const v4 = await fetch(`http://127.0.0.1:${free.port}/`);
        assert.equal(v4.status, 200, `${args.join(' ')}: 127.0.0.1`);
        if (hasIpv6Loopback) {
          const v6 = await fetch(`http://[::1]:${free.port}/`);
          assert.equal(v6.status, 200, `${args.join(' ')}: ::1`);
        }
      } finally {
        child.kill();
      }
    }
    if (hasIpv6Loopback) {
      // Another process on ::1 at that port would answer clients that dial
      // localhost, so the command stops instead of sharing the name.
      const other = await new Promise((done) => { const held = createServer().listen(0, '::1', () => done(held)); });
      const port = other.address().port;
      const preview = start(['preview', '--port', String(port)], cwd, /Local:/);
      try {
        const result = await preview.done;
        assert.equal(result.exited, true, result.out);
        assert.equal(result.code, 1, result.out);
        assert.match(result.out, new RegExp(`port ${port} is already in use`));
      } finally {
        preview.child.kill();
        other.close();
      }
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what preview serves the pages what build and what generate wrote, and 404 for a missing file', async () => {
  const cwd = tempDir('what-cli-preview-pages-');
  try {
    write(cwd, {
      'dist/index.html': '<!doctype html><p>home</p>\n',
      'dist/about/index.html': '<!doctype html><p>about</p>\n',
      'dist/app.js': 'export const app = 1;\n',
    });
    const free = await busyPort();
    free.server.close();
    await new Promise((r) => free.server.once('close', r));
    const { child, done } = start(['preview', '--port', String(free.port), '--host', '127.0.0.1'], cwd, /Local:/);
    await done;
    try {
      const base = `http://127.0.0.1:${free.port}`;
      const get = async (path, headers = {}) => {
        const res = await fetch(base + path, { headers, redirect: 'manual' });
        return { status: res.status, location: res.headers.get('location'), body: await res.text() };
      };
      const about = await get('/about/');
      assert.equal(about.status, 200);
      assert.match(about.body, /about/, 'the pre-rendered page, not the home page');
      assert.deepEqual(await get('/about?tab=2'), { status: 302, location: '/about/?tab=2', body: '' }, 'the directory URL, as a static host answers');

      const missing = await get('/nope.js');
      assert.equal(missing.status, 404, 'a missing file is not answered with the home page');
      assert.equal((await get('/app.js')).body, 'export const app = 1;\n');

      // Navigations that match no file get the single-page fallback.
      for (const [path, headers] of [['/dashboard/settings', {}], ['/users/ada.lovelace', { accept: 'text/html,*/*;q=0.8' }]]) {
        const page = await get(path, headers);
        assert.equal(page.status, 200, path);
        assert.match(page.body, /home/, path);
      }
    } finally {
      child.kill();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what dev starts no MCP server of its own, even with what-devtools-mcp installed', async () => {
  // The agent's MCP client starts what-devtools-mcp; a second copy started by
  // the dev server took its ports and the agent's server exited.
  const cwd = tempDir('what-cli-nomcp-');
  try {
    write(cwd, {
      'src/index.html': '<!doctype html><title>x</title>\n',
      'node_modules/.bin/what-devtools-mcp': `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(join(cwd, 'mcp-started'))}, '1');\nsetTimeout(() => {}, 60000);\n`,
    });
    chmodSync(join(cwd, 'node_modules/.bin/what-devtools-mcp'), 0o755);
    const free = await busyPort();
    free.server.close();
    await new Promise((r) => free.server.once('close', r));
    const { child, done } = start(['dev', '--port', String(free.port), '--host', '127.0.0.1'], cwd, /Local:/);
    try {
      const result = await done;
      assert.equal(result.exited, false, result.out);
      await new Promise((r) => setTimeout(r, 500));
      assert.equal(existsSync(join(cwd, 'mcp-started')), false, 'what dev started what-devtools-mcp');
      assert.doesNotMatch(result.out, /MCP:/);
    } finally {
      child.kill();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what dev pushes a saved file to the HMR socket, and a close frame ends the socket', async () => {
  const cwd = tempDir('what-cli-hmr-');
  try {
    write(cwd, { 'src/index.html': '<!doctype html><title>x</title>\n', 'src/app.js': 'export const a = 1;\n' });
    const free = await busyPort();
    free.server.close();
    await new Promise((r) => free.server.once('close', r));
    const { child, done } = start(['dev', '--port', String(free.port), '--host', '127.0.0.1'], cwd, /Local:/);
    try {
      assert.equal((await done).exited, false);
      const { request } = await import('node:http');
      const socket = await new Promise((resolveSocket, rejectSocket) => {
        const req = request({
          host: '127.0.0.1', port: free.port, path: '/',
          headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==' },
        });
        req.on('upgrade', (_res, upgraded) => resolveSocket(upgraded));
        req.on('error', rejectSocket);
        req.end();
      });
      const frame = new Promise((resolveFrame) => socket.once('data', resolveFrame));
      await new Promise((r) => setTimeout(r, 300));
      writeFileSync(join(cwd, 'src/app.js'), 'export const a = 2;\n');
      const data = await frame;
      assert.equal(data[0], 0x81, 'one unmasked text frame');
      const message = JSON.parse(data.subarray(2, 2 + (data[1] & 0x7f)).toString('utf8'));
      assert.equal(message.type, 'update');
      assert.deepEqual(message.files, [join('src', 'app.js')]);

      const ended = new Promise((resolveEnd) => socket.once('close', resolveEnd));
      socket.write(Buffer.from([0x88, 0x80, 1, 2, 3, 4]));
      await ended;
    } finally {
      child.kill();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

describe('--json', () => {
  test('what build --json prints one JSON summary on stdout and progress on stderr', () => {
    const cwd = tempDir('what-cli-json-');
    try {
      write(cwd, { 'src/main.js': 'import "./util.js";\n', 'src/util.js': 'export const a = 1;\n', 'src/index.html': '<script type="module" src="./main.js"></script>\n' });
      const result = run(['build', '--json'], cwd);
      assert.equal(result.status, 0, result.stderr);
      const summary = JSON.parse(result.stdout);
      assert.equal(summary.ok, true);
      assert.equal(summary.outDir, 'dist');
      assert.equal(summary.files, 3);
      assert.equal(summary.hashed, 2);
      assert.equal(summary.manifest, 'dist/manifest.json');
      assert.ok(summary.gzipBytes > 0);
      assert.match(result.stderr, /what build/);

      write(cwd, { 'src/util.js': 'export const = 1;\n' });
      const failed = run(['build', '--json'], cwd);
      assert.equal(failed.status, 1);
      const error = JSON.parse(failed.stdout);
      assert.equal(error.ok, false);
      assert.equal(error.command, 'build');
      assert.match(error.error, /src[\\/]util\.js:1:14/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('what generate --json lists the pages it rendered and the ones it skipped', () => {
    const cwd = tempDir('what-cli-generate-json-');
    try {
      mkdirSync(join(cwd, 'node_modules'));
      symlinkSync(resolve(repoRoot, 'packages/what'), join(cwd, 'node_modules/what-framework'), 'dir');
      write(cwd, {
        'src/pages/index.js': "import { h } from 'what-framework';\nexport default () => h('h1', null, 'Home');\n",
        'src/pages/blog/[id].js': "import { h } from 'what-framework';\nexport default () => h('p', null, 'Post');\n",
      });
      const result = run(['generate', '--json'], cwd);
      assert.equal(result.status, 0, result.stderr);
      const summary = JSON.parse(result.stdout);
      assert.deepEqual(summary.pages, [{ route: '/', file: 'dist/index.html' }]);
      assert.deepEqual(summary.skipped, [{ route: '/blog/:id', reason: 'dynamic route' }]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe('what info and what doctor', () => {
  test('info --json names the kind of app and the commands that run it', () => {
    const cwd = tempDir('what-cli-info-');
    try {
      for (const [name, flags] of [['spa', []], ['islands', ['--template=islands']], ['full', ['--template=fullstack']]]) {
        assert.equal(spawnSync(process.execPath, [createWhat, name, '--yes', ...flags], { cwd }).status, 0);
      }
      write(cwd, { 'plain/src/index.html': '<!doctype html>\n', 'plain/package.json': '{"name":"plain"}' });
      const kinds = { spa: ['spa', 'npm run dev'], islands: ['islands', 'npm run dev'], full: ['fullstack', 'npm run dev'], plain: ['buildless', 'what dev'] };
      for (const [dir, [kind, devCommand]] of Object.entries(kinds)) {
        const result = run(['info', '--json'], join(cwd, dir));
        assert.equal(result.status, 0, result.stderr);
        const report = JSON.parse(result.stdout);
        assert.equal(report.kind, kind, dir);
        assert.equal(report.commands.dev, devCommand, dir);
      }
      const spa = JSON.parse(run(['info', '--json'], join(cwd, 'spa')).stdout);
      assert.deepEqual(spa.agents.instructions, ['AGENTS.md', 'CLAUDE.md']);
      assert.deepEqual(spa.agents.mcpServers.map((s) => [s.file, s.package]), [['.mcp.json', 'what-devtools-mcp'], [join('.cursor', 'mcp.json'), 'what-devtools-mcp']]);
      assert.equal(spa.viteConfig.devtoolsPlugin, true);
      assert.equal(spa.packages.find((p) => p.name === 'what-framework').declared, `^${version}`);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('doctor passes a fresh scaffold with its packages installed', () => {
    const cwd = tempDir('what-cli-doctor-ok-');
    try {
      assert.equal(spawnSync(process.execPath, [createWhat, 'app', '--yes'], { cwd }).status, 0);
      const app = join(cwd, 'app');
      for (const name of ['what-framework', 'what-compiler', 'what-devtools', 'what-devtools-mcp', 'eslint-plugin-what']) installed(app, name, version);
      const result = run(['doctor', '--json'], app);
      const report = JSON.parse(result.stdout);
      assert.deepEqual(report.checks.filter((c) => c.status !== 'pass'), []);
      assert.equal(report.ok, true);
      assert.equal(result.status, 0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('doctor fails packages from two releases with the one install that fixes it', () => {
    const cwd = tempDir('what-cli-doctor-mixed-');
    try {
      write(cwd, {
        'package.json': JSON.stringify({ name: 'mixed', dependencies: { 'what-framework': '^0.15.1' }, devDependencies: { 'what-compiler': '^0.14.0' } }),
        'vite.config.js': "import what from 'what-compiler/vite';\nexport default { plugins: [what()] };\n",
      });
      installed(cwd, 'what-framework', '0.15.1');
      installed(cwd, 'what-compiler', '0.14.2');
      const result = run(['doctor', '--json'], cwd);
      assert.equal(result.status, 1);
      const release = JSON.parse(result.stdout).checks.find((c) => c.id === 'release');
      assert.equal(release.status, 'fail');
      assert.match(release.message, /0\.14\.x: what-compiler@0\.14\.2/);
      assert.match(release.fix, /npm install what-framework@0\.15\.1 what-compiler@0\.15\.1/);

      const text = run(['doctor'], cwd);
      assert.equal(text.status, 1);
      assert.match(text.stdout, /\[FAIL\] What packages from different releases/);
      assert.match(text.stdout, /fix: Upgrade them together/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('doctor warns of the deprecated what-mcp, a missing MCP plugin and a stale bridge file', () => {
    const cwd = tempDir('what-cli-doctor-mcp-');
    try {
      write(cwd, {
        'package.json': JSON.stringify({ name: 'mcp', dependencies: { 'what-framework': '^0.15.1' }, devDependencies: { 'what-compiler': '^0.15.1', 'what-devtools-mcp': '^0.15.1', 'what-devtools': '^0.15.1' } }),
        'vite.config.js': "import what from 'what-compiler/vite';\nexport default { plugins: [what()] };\n",
        '.mcp.json': JSON.stringify({ mcpServers: { docs: { command: 'npx', args: ['what-mcp'] } } }),
        // A PID that cannot be running: the bridge that wrote it is gone.
        'node_modules/.cache/what-devtools-mcp/bridge.json': JSON.stringify({ port: 9229, controlPort: 9230, pid: 2 ** 31 - 2 }),
      });
      for (const name of ['what-framework', 'what-compiler', 'what-devtools-mcp', 'what-devtools']) installed(cwd, name, '0.15.1');
      const checks = JSON.parse(run(['doctor', '--json'], cwd).stdout).checks;
      const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
      assert.equal(byId['mcp-deprecated'].status, 'warn');
      assert.match(byId['mcp-deprecated'].fix, /what-devtools-mcp/);
      assert.equal(byId['mcp-plugin'].status, 'warn');
      assert.match(byId['mcp-plugin'].fix, /what-devtools-mcp\/vite-plugin/);
      assert.equal(byId['mcp-bridge'].status, 'warn');
      assert.match(byId['mcp-bridge'].fix, /bridge\.json/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  test('runChecks compares release lines, not patch versions', () => {
    assert.equal(releaseLine('0.15.1'), '0.15');
    assert.equal(releaseLine('1.2.3'), '1');
    const info = inspectProject(tmpdir(), { cliVersion: version });
    const base = { ...info, packageJson: true, kind: 'buildless', packages: [
      { name: 'what-framework', declared: '^0.15.0', field: 'dependencies', installed: '0.15.0' },
      { name: 'what-router', declared: '^0.15.1', field: 'dependencies', installed: '0.15.1' },
    ] };
    assert.equal(runChecks(base).find((c) => c.id === 'release').status, 'pass');
    base.packages[1].installed = '0.16.0';
    assert.equal(runChecks(base).find((c) => c.id === 'release').status, 'fail');
  });
});
