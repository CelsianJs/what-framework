import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { freePortPair } from './helpers/fake-page.js';
import { BRIDGE_FILE } from '../src/bridge.js';

const bin = fileURLToPath(new URL('../src/index.js', import.meta.url));
const tick = () => new Promise((resolve) => setTimeout(resolve, 25));

// A spawned bridge is ready when it prints its pairing URL, which it does
// after both ports listen and the discovery file is written. The wait ends on
// that line, on the process exiting, or at a deadline just under the test's
// own timeout, so a loaded machine slows the test down instead of failing it.
const TEST_TIMEOUT = 60_000;
const DEADLINE = TEST_TIMEOUT - 5_000;

async function available(port, launched) {
  const { child } = launched;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => done(new Error(`bridge did not listen within ${DEADLINE} ms; stderr: ${launched.stderr()}`)), DEADLINE);
    const onData = () => { if (launched.stderr().includes('Pairing on http://')) done(); };
    const onExit = (code, signal) => done(new Error(`bridge exited (${code ?? signal}) before listening; stderr: ${launched.stderr()}`));
    function done(error) {
      clearTimeout(timer);
      child.stderr.off('data', onData);
      child.off('exit', onExit);
      if (error) reject(error); else resolve();
    }
    child.stderr.on('data', onData);
    child.once('exit', onExit);
    onData();
  });
  const reply = await fetch(`http://127.0.0.1:${port + 1}/__what_mcp_probe`);
  assert.equal((await reply.json()).wsPort, port);
}

async function workspace(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'what-mcp-stdio-'));
  const port = await freePortPair();
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env = { ...process.env, WHAT_MCP_PORT: String(port) };
  function launch(args = [bin], extraEnv = {}) {
    const child = spawn(process.execPath, args, { cwd, env: { ...env, ...extraEnv }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (data) => { stderr += data; });
    t.after(() => child.kill());
    return { child, exited: once(child, 'exit'), stderr: () => stderr };
  }
  // The server as an agent's MCP client starts it: over stdio, with the SDK.
  async function connect(extraEnv = {}) {
    const transport = new StdioClientTransport({ command: process.execPath, args: [bin], cwd, env: { ...env, ...extraEnv }, stderr: 'pipe' });
    let stderr = '';
    transport.stderr?.on('data', (data) => { stderr += data; });
    const client = new Client({ name: 'lifecycle-test', version: '0.0.0' });
    await client.connect(transport);
    t.after(() => client.close());
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return { isError: Boolean(result.isError), body: JSON.parse(result.content[0].text) };
    };
    return { client, call, stderr: () => stderr };
  }
  return { launch, connect, port, file: join(cwd, BRIDGE_FILE) };
}

// The answer of what_connection_status once the bridge has started or failed.
async function settledStatus(call) {
  for (const end = Date.now() + DEADLINE; Date.now() < end; await tick()) {
    const { body } = await call('what_connection_status');
    if (body.bridge || /Open or refresh/.test(body.hint)) return body;
  }
  throw new Error('the bridge neither listened nor failed');
}

test('stdio EOF frees both bridge ports and removes its discovery file', { timeout: TEST_TIMEOUT }, async (t) => {
  const { launch, port, file } = await workspace(t);
  const first = launch();
  await available(port, first);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, first.child.pid);
  first.child.stdin.end();
  assert.deepEqual(await first.exited, [0, null]);
  assert.throws(() => readFileSync(file), { code: 'ENOENT' });
  const second = launch();
  await available(port, second);
  second.child.stdin.end();
  assert.deepEqual(await second.exited, [0, null]);
});

// Two agent sessions in one project both start what-devtools-mcp on the
// default port. The second used to exit, and its client saw only
// "Connection closed": no docs, no offline tools, no reason.
test('a port collision keeps the second server up, naming the session that holds the port', { timeout: TEST_TIMEOUT }, async (t) => {
  const { launch, connect, port, file } = await workspace(t);
  const first = launch();
  await available(port, first);
  const second = await connect();
  const status = await settledStatus(second.call);
  assert.equal(status.connected, false);
  assert.match(status.bridge.error, new RegExp(`port ${port} is in use`));
  assert.match(status.hint, new RegExp(`What MCP PID ${first.child.pid}`));
  assert.match(status.hint, /WHAT_MCP_PORT/);

  const live = await second.call('what_signals');
  assert.equal(live.isError, true);
  assert.match(live.body.error, /could not start: port \d+ is in use/);
  assert.match(live.body.hint, /what_fix/, 'names the tools that still answer');
  const offline = await second.call('what_fix', { error: 'ERR_INFINITE_EFFECT' });
  assert.equal(offline.isError, false);
  const docs = await second.client.readResource({ uri: 'what://docs/api-reference' });
  assert.ok(docs.contents[0].text.length > 1000);

  assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, first.child.pid, 'the first session keeps its discovery file');
  first.child.stdin.end();
  await first.exited;
});

test('a second bridge on its own port gives the discovery file back when it stops', { timeout: TEST_TIMEOUT }, async (t) => {
  const { launch, port, file } = await workspace(t);
  const first = launch();
  await available(port, first);
  const otherPort = await freePortPair();
  const second = launch([bin], { WHAT_MCP_PORT: String(otherPort) });
  await available(otherPort, second);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).pid, second.child.pid, 'the newest bridge serves the dev server');
  second.child.stdin.end();
  assert.deepEqual(await second.exited, [0, null]);
  const restored = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(restored.pid, first.child.pid, 'the running bridge is found again');
  assert.equal(restored.port, port);
  first.child.stdin.end();
  assert.deepEqual(await first.exited, [0, null]);
  assert.throws(() => readFileSync(file), { code: 'ENOENT' });
});

test('a WHAT_MCP_PORT that is not a port is reported by the tools, not a crash', { timeout: TEST_TIMEOUT }, async (t) => {
  const { connect } = await workspace(t);
  const server = await connect({ WHAT_MCP_PORT: 'abc' });
  const status = await settledStatus(server.call);
  assert.match(status.bridge.error, /not a port number from 1 to 65534/);
  assert.match(status.hint, /WHAT_MCP_PORT=9300/);
  assert.doesNotMatch(server.stderr(), /\n\s+at /, 'no stack trace');
  assert.equal((await server.call('what_scaffold', { type: 'component', name: 'Card' })).isError, false);
});

test('the bridge closes on parent loss even with stdin still open', { timeout: TEST_TIMEOUT }, async (t) => {
  const { launch, port, file } = await workspace(t);
  const parent = launch(['--input-type=module', '-e', `
    import { spawn } from 'node:child_process';
    spawn(process.execPath, [${JSON.stringify(bin)}], { stdio: [3, 'inherit', 'inherit'] }).unref();
    setInterval(() => {}, 1000);
  `]);
  await available(port, parent);
  const { pid } = JSON.parse(readFileSync(file, 'utf8'));
  t.after(() => { try { process.kill(pid, 'SIGTERM'); } catch { /* exited */ } });
  parent.child.kill('SIGTERM');
  assert.deepEqual(await parent.exited, [null, 'SIGTERM']);
  assert.equal(parent.child.stdio[3].destroyed, false);
  // The outer test still holds the write end while the bridge detects
  // reparenting, so stdin EOF cannot be the shutdown trigger.
  for (const end = Date.now() + DEADLINE - 5_000; Date.now() < end;) {
    try { readFileSync(file); } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    await tick();
  }
  assert.fail('orphaned bridge still owns its discovery file');
});
