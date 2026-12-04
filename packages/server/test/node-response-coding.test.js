import { createServer } from 'node:http';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import * as zlib from 'node:zlib';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toNodeListener } from '../src/adapter/node.js';

async function listen(t, listener) {
  const server = createServer(listener);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('Node listener writes headers for the bytes it forwards', async (t) => {
  const text = 'A document with repeated words. '.repeat(16);
  const gzip = zlib.gzipSync(text);
  const stacked = zlib.brotliCompressSync(gzip);
  const zstd = zlib.zstdCompressSync?.(Buffer.from(text));
  const cookies = ['one=1; Path=/', 'two=2; Path=/'];
  const upstream = await listen(t, (req, res) => {
    const encoding = req.url === '/stacked' ? 'gzip, br' : req.url === '/unknown' ? 'custom, gzip'
      : req.url === '/zstd' ? 'zstd' : 'gzip';
    const bytes = req.url === '/stacked' ? stacked : req.url === '/zstd' ? zstd : gzip;
    res.writeHead(req.url === '/unchanged' ? 304 : 200, {
      'content-type': 'text/plain',
      'content-encoding': encoding,
      'content-length': bytes.length,
      'set-cookie': cookies,
    });
    res.end(req.method === 'HEAD' || res.statusCode === 304 ? undefined : bytes);
  });
  const served = await listen(t, toNodeListener((req) => {
    const { pathname } = new URL(req.url);
    if (pathname === '/encoded') return new Response(gzip, {
      headers: { 'content-encoding': 'gzip', 'content-length': String(gzip.length) },
    });
    return fetch(upstream + pathname, { method: req.method, signal: req.signal });
  }));

  for (const path of ['/gzip', '/stacked']) {
    const response = await fetch(served + path);
    assert.equal(response.headers.get('content-encoding'), null);
    assert.equal(response.headers.get('content-length'), null);
    assert.deepEqual(response.headers.getSetCookie(), cookies);
    assert.equal(await response.text(), text);
  }

  const encoded = await fetch(served + '/encoded');
  assert.equal(encoded.headers.get('content-encoding'), 'gzip');
  assert.equal(encoded.headers.get('content-length'), String(gzip.length));
  assert.equal(await encoded.text(), text);

  const unknown = await fetch(served + '/unknown');
  assert.equal(unknown.headers.get('content-encoding'), 'custom, gzip');
  assert.equal(unknown.headers.get('content-length'), String(gzip.length));
  assert.deepEqual(Buffer.from(await unknown.arrayBuffer()), gzip);

  if (zstd) {
    const original = await fetch(upstream + '/zstd');
    const decodedByFetch = Buffer.from(await original.arrayBuffer()).equals(Buffer.from(text));
    const response = await fetch(served + '/zstd');
    assert.equal(response.headers.get('content-encoding'), decodedByFetch ? null : 'zstd');
    assert.equal(response.headers.get('content-length'), decodedByFetch ? null : String(zstd.length));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), decodedByFetch ? Buffer.from(text) : zstd);
  }

  for (const response of [await fetch(served + '/gzip', { method: 'HEAD' }), await fetch(served + '/unchanged')]) {
    assert.equal(response.body, null);
    assert.equal(response.headers.get('content-encoding'), 'gzip');
    assert.equal(response.headers.get('content-length'), String(gzip.length));
    assert.deepEqual(response.headers.getSetCookie(), cookies);
  }
});

test('decoded metadata describes the bytes sent and valid ranges pass through', async (t) => {
  const bytes = Buffer.from('A response with its representation metadata. '.repeat(12));
  const gzip = zlib.gzipSync(bytes);
  const digest = `sha-256=:${createHash('sha256').update(gzip).digest('base64')}:`;
  const range = `bytes 0-${gzip.length - 1}/${gzip.length}`;
  const codedMetadata = {
    'content-encoding': 'gzip',
    'content-digest': digest,
    'repr-digest': digest,
    etag: '"coded"',
    'accept-ranges': 'bytes',
  };
  const upstream = await listen(t, (req, res) => {
    if (req.url === '/uncoded-range') {
      res.writeHead(206, { 'content-range': 'bytes 0-4/10', 'content-length': '5', etag: '"raw"' });
      res.end('hello');
      return;
    }
    const status = req.url === '/coded-range' ? 206 : req.url === '/unchanged' ? 304 : 200;
    const headers = { ...codedMetadata, 'content-length': gzip.length };
    if (req.url === '/weak') headers.etag = 'W/"equivalent"';
    if (status === 206) headers['content-range'] = range;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' || status === 304 ? undefined : gzip);
  });
  const served = await listen(t, toNodeListener((req) => {
    const { pathname } = new URL(req.url);
    if (pathname === '/authored-range') return new Response(gzip, {
      status: 206,
      headers: { ...codedMetadata, 'content-range': range, 'content-length': String(gzip.length) },
    });
    return fetch(upstream + pathname, { method: req.method, signal: req.signal });
  }));

  const full = await fetch(served + '/full');
  for (const name of [...Object.keys(codedMetadata), 'content-length']) assert.equal(full.headers.get(name), null, name);
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
  const weak = await fetch(served + '/weak');
  assert.equal(weak.headers.get('etag'), 'W/"equivalent"');
  assert.deepEqual(Buffer.from(await weak.arrayBuffer()), bytes);

  const rejected = await fetch(served + '/coded-range');
  assert.equal(rejected.status, 502);
  assert.equal(rejected.headers.get('content-range'), null);
  assert.equal(await rejected.text(), '');

  const raw = await fetch(served + '/uncoded-range');
  assert.equal(raw.status, 206);
  assert.equal(raw.headers.get('content-range'), 'bytes 0-4/10');
  assert.equal(raw.headers.get('etag'), '"raw"');
  assert.equal(await raw.text(), 'hello');

  const authored = await fetch(served + '/authored-range');
  assert.equal(authored.status, 206);
  assert.equal(authored.headers.get('content-range'), range);
  assert.equal(authored.headers.get('content-length'), String(gzip.length));
  for (const [name, value] of Object.entries(codedMetadata)) assert.equal(authored.headers.get(name), value, name);
  assert.deepEqual(Buffer.from(await authored.arrayBuffer()), bytes);

  const head = await fetch(served + '/full', { method: 'HEAD' });
  const unchanged = await fetch(served + '/unchanged');
  assert.equal(head.status, 200);
  assert.equal(unchanged.status, 304);
  for (const response of [head, unchanged]) {
    assert.equal(response.body, null);
    assert.equal(response.headers.get('content-length'), String(gzip.length));
    for (const [name, value] of Object.entries(codedMetadata)) assert.equal(response.headers.get(name), value, name);
  }
});
