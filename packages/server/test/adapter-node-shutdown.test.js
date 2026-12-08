// createServer({ shutdownTimeout }): on SIGTERM or SIGINT the server stops
// taking connections, lets the open requests finish, and closes the ones still
// open when the deadline passes, so the process exits. Without the option and
// without a scheduler it installs no signal handler, as before.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const adapter = pathToFileURL(resolve(import.meta.dirname, '../src/adapter/node.js')).href;

// Every server child is killed when the file ends, so a regression that keeps
// one running (a server that never closes) fails its test at the deadline
// below instead of holding the test run open.
const children = new Set();
after(() => { for (const child of children) child.kill('SIGKILL'); });

// How long a child gets to exit after a signal before its test fails.
const EXIT_DEADLINE = 5000;

// A child process running createServer with `options`; resolves with it and
// the port once it listens. `exit` resolves when it exits, or with
// { running: true } EXIT_DEADLINE ms after `exitAfterSignal()` is called.
function serve(options) {
  const code = `
    const { createServer } = await import(${JSON.stringify(adapter)});
    const server = createServer({ routes: [], ...${options} });
    server.listen(0, '127.0.0.1', () => console.log('PORT ' + server.address().port));
    server.on('close', () => console.log('CLOSED'));
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
  children.add(child);
  child.once('exit', () => children.delete(child));
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const port = new Promise((resolvePort, rejectPort) => {
    child.stdout.on('data', () => {
      const m = /PORT (\d+)/.exec(out);
      if (m) resolvePort(Number(m[1]));
    });
    child.once('exit', (code) => rejectPort(new Error(`exited ${code}: ${out}`)));
  });
  const exited = new Promise((resolveExit) => child.once('exit', (code, signal) => resolveExit({ code, signal, out })));
  const exit = () => Promise.race([exited, new Promise((r) => setTimeout(() => r({ running: true, out }), EXIT_DEADLINE).unref())]);
  return { child, port, exit };
}

// A request whose body never finishes: the server is still reading it.
function hangingRequest(port) {
  const socket = connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write('POST /x HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: text/plain\r\nContent-Length: 100\r\n\r\nabc');
  return new Promise((resolveClose) => socket.once('close', resolveClose));
}

test('with shutdownTimeout, SIGTERM closes a request still open at the deadline and the process exits', { timeout: 20_000 }, async () => {
  const { child, port, exit } = serve('{ shutdownTimeout: 300 }');
  const closed = hangingRequest(await port);
  await new Promise((r) => setTimeout(r, 200));
  const sent = Date.now();
  child.kill('SIGTERM');
  const result = await exit();
  assert.equal(result.running, undefined, `still running ${EXIT_DEADLINE} ms after SIGTERM: ${result.out}`);
  await closed;
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /CLOSED/);
  assert.ok(Date.now() - sent < 5000, `exited ${Date.now() - sent} ms after SIGTERM`);
});

test('with shutdownTimeout, SIGINT lets a request that finishes in time answer', { timeout: 20_000 }, async () => {
  const { child, port, exit } = serve('{ shutdownTimeout: 5000 }');
  const p = await port;
  const socket = connect(p, '127.0.0.1');
  socket.on('error', () => {});
  const socketClosed = new Promise((r) => socket.once('close', r));
  let response = '';
  socket.on('data', (d) => { response += d; });
  socket.write('POST /x HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: 6\r\n\r\nabc');
  await new Promise((r) => setTimeout(r, 200));
  child.kill('SIGINT');
  await new Promise((r) => setTimeout(r, 200));
  socket.write('def');
  await socketClosed;
  const result = await exit();
  assert.equal(result.running, undefined, `still running ${EXIT_DEADLINE} ms after SIGINT: ${result.out}`);
  assert.match(response, /^HTTP\/1\.1 404 /, 'the request in flight was answered');
  assert.equal(result.code, 0, result.out);
});

test('without shutdownTimeout or a scheduler, no signal handler is installed', async () => {
  const { createServer } = await import(adapter);
  const before = [process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')];
  const server = createServer({ routes: [] });
  assert.deepEqual([process.listenerCount('SIGTERM'), process.listenerCount('SIGINT')], before);
  server.close();
});

test('a shutdownTimeout that is not a number of milliseconds is refused', async () => {
  const { createServer } = await import(adapter);
  for (const bad of [-1, Number.NaN, '500', Infinity]) {
    assert.throws(() => createServer({ routes: [], shutdownTimeout: bad }), /shutdownTimeout/, String(bad));
  }
});

// 0 is a deadline: close what is still open at once. It is the smallest value
// the option takes, not a value it refuses.
test('shutdownTimeout: 0 is accepted, and SIGTERM then closes an open request at once', { timeout: 20_000 }, async () => {
  const { child, port, exit } = serve('{ shutdownTimeout: 0 }');
  const closed = hangingRequest(await port);
  await new Promise((r) => setTimeout(r, 200));
  const sent = Date.now();
  child.kill('SIGTERM');
  const result = await exit();
  assert.equal(result.running, undefined, `still running ${EXIT_DEADLINE} ms after SIGTERM: ${result.out}`);
  await closed;
  assert.equal(result.code, 0, result.out);
  assert.ok(Date.now() - sent < 2000, `exited ${Date.now() - sent} ms after SIGTERM`);
});
