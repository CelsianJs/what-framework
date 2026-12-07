// Every path that reads a request body under `bodyLimit` takes exactly
// `bodyLimit` bytes and refuses one byte more: the Content-Length check, the
// running total of a streamed or chunked body, and the buffered fallback, in
// the Fetch reader (edge adapters), the Node listener and the Node action
// middleware. An off-by-one in any of them lets a body one byte over through,
// or refuses one at the limit.

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFetchBodyCapped, nodeActionMiddleware } from '../src/action-handler.js';
import { toNodeListener } from '../src/adapter/node.js';

const LIMIT = 64;
const bytes = (n) => 'x'.repeat(n);

function stream(text) {
  return new ReadableStream({
    start(controller) {
      // Two chunks, so the limit is crossed by the running total.
      const data = new TextEncoder().encode(text);
      controller.enqueue(data.subarray(0, 10));
      controller.enqueue(data.subarray(10));
      controller.close();
    },
  });
}

describe('readFetchBodyCapped at the limit', () => {
  it('Content-Length: takes `limit`, refuses `limit + 1`', async () => {
    const at = await readFetchBodyCapped(new Request('http://x/', { method: 'POST', headers: { 'content-length': String(LIMIT) }, body: bytes(LIMIT) }), LIMIT);
    assert.equal(at.bytes?.byteLength, LIMIT);
    const over = await readFetchBodyCapped(new Request('http://x/', { method: 'POST', headers: { 'content-length': String(LIMIT + 1) }, body: bytes(LIMIT + 1) }), LIMIT);
    assert.equal(over.tooLarge, true);
    // A declared length over the limit is refused before the body is read,
    // however short the body turns out to be.
    const declared = await readFetchBodyCapped(new Request('http://x/', { method: 'POST', headers: { 'content-length': String(LIMIT + 1) }, body: 'small' }), LIMIT);
    assert.equal(declared.tooLarge, true);
  });

  it('streamed with no Content-Length: takes `limit`, refuses `limit + 1`', async () => {
    const at = await readFetchBodyCapped(new Request('http://x/', { method: 'POST', body: stream(bytes(LIMIT)), duplex: 'half' }), LIMIT);
    assert.equal(at.bytes?.byteLength, LIMIT);
    const over = await readFetchBodyCapped(new Request('http://x/', { method: 'POST', body: stream(bytes(LIMIT + 1)), duplex: 'half' }), LIMIT);
    assert.equal(over.tooLarge, true);
  });

  it('a request with no body stream (arrayBuffer only): takes `limit`, refuses `limit + 1`', async () => {
    const request = (n) => ({ headers: new Headers(), body: null, arrayBuffer: async () => new TextEncoder().encode(bytes(n)).buffer });
    assert.equal((await readFetchBodyCapped(request(LIMIT), LIMIT)).bytes?.byteLength, LIMIT);
    assert.equal((await readFetchBodyCapped(request(LIMIT + 1), LIMIT)).tooLarge, true);
  });
});

describe('Node listener and action middleware at the limit', () => {
  const servers = [];
  after(() => Promise.all(servers.map((s) => new Promise((r) => s.close(r)))));

  async function serve(listener) {
    const server = http.createServer(listener);
    servers.push(server);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return server.address().port;
  }

  // POST `n` bytes, with Content-Length or chunked; the response status.
  function post(port, path, n, chunked) {
    return new Promise((resolve, reject) => {
      const headers = { 'content-type': 'application/json', ...(chunked ? { 'transfer-encoding': 'chunked' } : { 'content-length': String(n) }) };
      const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      if (chunked) { req.write(bytes(10)); req.end(bytes(n - 10)); } else req.end(bytes(n));
    });
  }

  it('toNodeListener: takes `bodyLimit` bytes, answers 413 to one more, with and without Content-Length', async () => {
    const port = await serve(toNodeListener(async (request) => new Response(String((await request.arrayBuffer()).byteLength)), { bodyLimit: LIMIT }));
    for (const chunked of [false, true]) {
      assert.equal(await post(port, '/', LIMIT, chunked), 200, `${LIMIT} bytes, chunked ${chunked}`);
      assert.equal(await post(port, '/', LIMIT + 1, chunked), 413, `${LIMIT + 1} bytes, chunked ${chunked}`);
    }
  });

  it('nodeActionMiddleware: a body of `bodyLimit` bytes reaches the action handler, one more gets 413', async () => {
    const mw = nodeActionMiddleware({ skipCsrf: true, bodyLimit: LIMIT });
    const port = await serve((req, res) => mw(req, res, () => { res.writeHead(404); res.end(); }));
    for (const chunked of [false, true]) {
      const at = await post(port, '/__what_action', LIMIT, chunked);
      assert.notEqual(at, 413, `${LIMIT} bytes, chunked ${chunked}: ${at}`);
      assert.equal(await post(port, '/__what_action', LIMIT + 1, chunked), 413, `${LIMIT + 1} bytes, chunked ${chunked}`);
    }
  });
});
