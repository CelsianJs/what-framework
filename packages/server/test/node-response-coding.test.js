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
    assert.equal(response.headers.get('content-encoding'), null);
    assert.equal(response.headers.get('content-length'), null);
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
    if (pathname === '/authored-conditional') return new Response(null, {
      status: req.method === 'HEAD' ? 200 : 304,
      headers: { ...codedMetadata, 'content-length': String(gzip.length) },
    });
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
    for (const name of [...Object.keys(codedMetadata), 'content-length']) assert.equal(response.headers.get(name), null, name);
  }
  const authoredHead = await fetch(served + '/authored-conditional', { method: 'HEAD' });
  const authoredUnchanged = await fetch(served + '/authored-conditional');
  for (const response of [authoredHead, authoredUnchanged]) {
    assert.equal(response.body, null);
    assert.equal(response.headers.get('content-length'), String(gzip.length));
    for (const [name, value] of Object.entries(codedMetadata)) assert.equal(response.headers.get(name), value, name);
  }
});

test('a failed first read commits a clean error and an empty stream keeps its headers', async (t) => {
  const listener = toNodeListener((req) => {
    if (new URL(req.url).pathname === '/empty') {
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new Uint8Array(0));
        controller.close();
      } }), {
        headers: { 'content-length': '0', 'set-cookie': 'empty=1' },
      });
    }
    return new Response(new ReadableStream({
      pull() { throw new Error('ordinary upstream read failed'); },
    }), {
      headers: {
        'content-length': '100',
        'content-encoding': 'gzip',
        'cache-control': 'public, max-age=600',
        etag: '"success"',
        'set-cookie': 'upstream=1',
      },
    });
  });
  const served = await listen(t, (req, res) => {
    res.setHeader('x-middleware', 'kept');
    res.setHeader('set-cookie', 'middleware=1');
    listener(req, res);
  });

  const error = await fetch(served + '/error');
  assert.equal(error.status, 500);
  assert.equal(error.headers.get('content-encoding'), null);
  assert.equal(error.headers.get('etag'), null);
  assert.equal(error.headers.get('cache-control'), 'no-store');
  assert.equal(error.headers.get('x-middleware'), 'kept');
  assert.deepEqual(error.headers.getSetCookie(), ['middleware=1']);
  const html = await error.text();
  assert.match(html, /500/);
  assert.equal(error.headers.get('content-length'), String(Buffer.byteLength(html)));

  const empty = await fetch(served + '/empty');
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('content-length'), '0');
  assert.equal(empty.headers.get('x-middleware'), 'kept');
  assert.deepEqual(empty.headers.getSetCookie(), ['middleware=1', 'empty=1']);
  assert.equal(await empty.text(), '');
});

test('HEAD cancels a handler body without waiting for a first chunk', { timeout: 5000 }, async (t) => {
  let cancelled = false;
  const served = await listen(t, toNodeListener(() => new Response(new ReadableStream({
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }), { headers: { 'content-length': '50' } })));
  const res = await fetch(served, { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-length'), '50');
  assert.equal(res.body, null);
  assert.equal(cancelled, true);
});

test('normalized Fetch successes clear staged coding and match HEAD metadata to GET', async (t) => {
  const text = 'An ordinary HTTP response';
  const gzip = zlib.gzipSync(text);
  const upstream = await listen(t, (req, res) => {
    const status = req.url === '/missing' ? 404 : req.url === '/range' ? 206 : 200;
    const headers = { 'content-encoding': 'gzip', 'content-length': String(gzip.length) };
    if (status === 206) headers['content-range'] = `bytes 0-${gzip.length - 1}/${gzip.length}`;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : gzip);
  });
  const listener = toNodeListener((req) => fetch(upstream + new URL(req.url).pathname, {
    method: req.method,
    signal: req.signal,
  }));
  const served = await listen(t, (req, res) => {
    res.setHeader('content-encoding', 'br');
    res.setHeader('content-length', '100');
    res.setHeader('content-digest', 'sha-256=:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=:');
    res.setHeader('etag', '"staged"');
    res.setHeader('x-middleware', 'kept');
    listener(req, res);
  });

  for (const [path, status] of [['/ok', 200], ['/missing', 404], ['/range', 502]]) {
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(served + path, { method });
      assert.equal(response.status, status);
      assert.equal(response.headers.get('content-encoding'), null);
      assert.equal(response.headers.get('content-digest'), null);
      assert.equal(response.headers.get('etag'), null);
      assert.equal(response.headers.get('content-range'), null);
      assert.equal(response.headers.get('content-length'), status === 502 ? '0' : null);
      assert.equal(response.headers.get('x-middleware'), 'kept');
      assert.equal(await response.text(), method === 'GET' && status !== 502 ? text : '');
    }
  }
});

test('forwarding cookies keeps field order without modifying middleware headers', async (t) => {
  const cases = [
    [undefined, []],
    ['defaults=1', ['defaults=1']],
    [['defaults=1', 'policy=2'], ['defaults=1', 'policy=2']],
    [Object.freeze(['defaults=1', 'policy=2']), ['defaults=1', 'policy=2']],
  ];
  const listener = toNodeListener((req) => {
    const name = new URL(req.url).pathname.split('/').at(-1);
    return new Response('ok', {
      headers: [['set-cookie', `${name}=1`], ['set-cookie', `${name}-extra=2`]],
    });
  });
  const served = await listen(t, (req, res) => {
    const i = Number(req.url.split('/')[1]);
    const [staged] = cases[i];
    if (staged !== undefined) res.setHeader('set-cookie', staged);
    listener(req, res);
  });
  for (const [i, [staged, expected]] of cases.entries()) {
    for (const name of ['first', 'second']) {
      const response = await fetch(`${served}/${i}/${name}`);
      assert.equal(response.status, 200);
      assert.deepEqual(response.headers.getSetCookie(), [...expected, `${name}=1`, `${name}-extra=2`]);
      assert.equal(await response.text(), 'ok');
      if (Array.isArray(staged)) assert.deepEqual(staged, expected);
    }
  }
});
