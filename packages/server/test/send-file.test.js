// sendFile() over a real socket: the compressed bodies decompress to the
// file's bytes, encoding follows Accept-Encoding, the ETag validates (304)
// until the file changes, and HEAD, Vary and Cache-Control are right.

import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { chmod, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { sendFile } from '../src/node.js';

async function serve(t, options) {
  const dir = await mkdtemp(join(tmpdir(), 'what-send-file-'));
  const server = createServer((req, res) => sendFile(req, res, join(dir, req.url.slice(1)), options));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/`;
  // fetch() would decode the body itself; the raw bytes are the point here.
  const get = (path, headers = {}, method = 'GET') => new Promise((done, fail) => {
    import('node:http').then(({ request }) => {
      const req = request(base + path, { method, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => done({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      });
      req.on('error', fail);
      req.end();
    });
  });
  return { dir, get };
}

const SOURCE = `export const rows = ${JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ id: i, label: `row ${i}` })))};\n`;

test('sendFile: br and gzip decompress to the file, identity without Accept-Encoding', async (t) => {
  const { dir, get } = await serve(t, { production: true });
  await writeFile(join(dir, 'rows.js'), SOURCE);

  const br = await get('rows.js', { 'accept-encoding': 'gzip, deflate, br' });
  assert.equal(br.status, 200);
  assert.equal(br.headers['content-encoding'], 'br');
  assert.equal(br.headers['content-type'], 'text/javascript; charset=utf-8');
  assert.equal(br.headers.vary, 'Accept-Encoding');
  assert.equal(Number(br.headers['content-length']), br.body.length);
  assert.ok(br.body.length < SOURCE.length / 3, `${br.body.length} B compressed`);
  assert.equal(brotliDecompressSync(br.body).toString(), SOURCE);

  const gzip = await get('rows.js', { 'accept-encoding': 'gzip' });
  assert.equal(gzip.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(gzip.body).toString(), SOURCE);

  const refused = await get('rows.js', { 'accept-encoding': 'br;q=0, gzip;q=0' });
  assert.equal(refused.headers['content-encoding'], undefined);

  const plain = await get('rows.js');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.headers.vary, 'Accept-Encoding');
  assert.equal(plain.body.toString(), SOURCE);

  // Each representation has its own validator.
  assert.equal(new Set([br.headers.etag, gzip.headers.etag, plain.headers.etag]).size, 3);
});

test('sendFile: If-None-Match answers 304 until the file changes, then 200', async (t) => {
  const { dir, get } = await serve(t, { production: true });
  const file = join(dir, 'app.js');
  await writeFile(file, SOURCE);

  const first = await get('app.js', { 'accept-encoding': 'br' });
  assert.match(first.headers.etag, /^"[^"]+"$/, 'a strong ETag');
  assert.equal(first.headers['cache-control'], 'no-cache', 'production revalidates every time');

  const again = await get('app.js', { 'accept-encoding': 'br', 'if-none-match': first.headers.etag });
  assert.equal(again.status, 304);
  assert.equal(again.body.length, 0);
  assert.equal(again.headers.etag, first.headers.etag);
  assert.equal(again.headers.vary, 'Accept-Encoding');
  const weak = await get('app.js', { 'accept-encoding': 'br', 'if-none-match': `"other", W/${first.headers.etag}` });
  assert.equal(weak.status, 304, 'If-None-Match compares weakly and takes a list');
  const any = await get('app.js', { 'accept-encoding': 'br', 'if-none-match': '*' });
  assert.equal(any.status, 304, 'If-None-Match: * matches any current file');

  await writeFile(file, SOURCE.replace('row 7', 'row seven'));
  const changed = await get('app.js', { 'accept-encoding': 'br', 'if-none-match': first.headers.etag });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.etag, first.headers.etag);
  assert.match(brotliDecompressSync(changed.body).toString(), /row seven/);
});

test('sendFile: HEAD, small and binary files, development caching, other methods', async (t) => {
  const { dir, get } = await serve(t, { production: false });
  await writeFile(join(dir, 'app.js'), SOURCE);
  await writeFile(join(dir, 'tiny.css'), 'a{color:red}');
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, ...Array(4000).fill(7)]);
  await writeFile(join(dir, 'logo.png'), png);

  const head = await get('app.js', { 'accept-encoding': 'br' }, 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers['content-encoding'], 'br');
  assert.ok(Number(head.headers['content-length']) > 0);
  assert.equal(head.headers['cache-control'], 'no-store', 'development caches nothing');

  const tiny = await get('tiny.css', { 'accept-encoding': 'br' });
  assert.equal(tiny.headers['content-encoding'], undefined, 'too small to be worth compressing');
  assert.equal(tiny.headers['content-type'], 'text/css; charset=utf-8');
  assert.equal(tiny.body.toString(), 'a{color:red}');

  const image = await get('logo.png', { 'accept-encoding': 'br' });
  assert.equal(image.headers['content-encoding'], undefined, 'binary files are sent as they are');
  assert.equal(image.headers['content-type'], 'image/png');
  assert.deepEqual(image.body, png);
  const image304 = await get('logo.png', { 'if-none-match': image.headers.etag });
  assert.equal(image304.status, 304);

  assert.equal((await get('app.js', {}, 'POST')).status, 405);
  assert.equal((await get('missing.js')).status, 404);
});

test('sendFile: text of exactly 1 KB is compressed, one byte less is not', async (t) => {
  const { dir, get } = await serve(t, { production: true });
  const kb = 'a'.repeat(1024);
  await writeFile(join(dir, 'kb.txt'), kb);
  await writeFile(join(dir, 'under.txt'), kb.slice(1));

  const at = await get('kb.txt', { 'accept-encoding': 'gzip' });
  assert.equal(at.headers['content-encoding'], 'gzip');
  assert.equal(gunzipSync(at.body).toString(), kb);

  const under = await get('under.txt', { 'accept-encoding': 'gzip' });
  assert.equal(under.headers['content-encoding'], undefined);
  assert.equal(under.body.toString(), kb.slice(1));
});

test('sendFile: the compression cache is bounded by maxCacheBytes', async (t) => {
  // A file rewritten with the same size and mtime is only noticed when its
  // cache entry is gone. With a bound of 1 byte, serving another file evicts it.
  const { dir, get } = await serve(t, { production: true, maxCacheBytes: 1 });
  const a = join(dir, 'a.js');
  const mtime = new Date(1_700_000_000_000);
  await writeFile(a, SOURCE);
  await utimes(a, mtime, mtime);
  assert.equal(brotliDecompressSync((await get('a.js', { 'accept-encoding': 'br' })).body).toString(), SOURCE);
  await writeFile(join(dir, 'b.js'), SOURCE.replace('row 1', 'ROW 1'));
  await get('b.js', { 'accept-encoding': 'br' });

  const same = SOURCE.replace('row 2', 'ROW 2');
  await writeFile(a, same);
  await utimes(a, mtime, mtime);
  const again = await get('a.js', { 'accept-encoding': 'br' });
  assert.equal(brotliDecompressSync(again.body).toString(), same, 'a.js was evicted and read again');
});

// A file sendFile was allowed to serve but cannot read answers 500, is logged
// once, and the server keeps serving. chmod 000 blocks reads for a normal
// user only.
const cannotChmod = process.platform === 'win32' || process.getuid?.() === 0;

function captureErrors(t) {
  const logged = [];
  t.mock.method(console, 'error', (...args) => logged.push(args));
  return logged;
}

const UNREADABLE = {
  'text of 1 KB or more': ['large.css', 'a{color:red}\n'.repeat(400)],
  'small text': ['small.css', 'a{color:red}'],
  'binary': ['logo.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, ...Array(4000).fill(7)])],
};
for (const [kind, [name, bytes]] of Object.entries(UNREADABLE)) {
  test(`sendFile: unreadable ${kind} answers 500 and is logged once, and the next request is served`, { timeout: 10_000, skip: cannotChmod && 'chmod 000 does not block reads here' }, async (t) => {
    const { dir, get } = await serve(t, { production: true });
    const logged = captureErrors(t);
    await writeFile(join(dir, 'ok.js'), SOURCE);
    await writeFile(join(dir, name), bytes);
    await chmod(join(dir, name), 0o000);
    for (const method of ['GET', 'HEAD']) {
      const before = logged.length;
      const res = await get(name, { 'accept-encoding': 'br, gzip' }, method);
      assert.equal(res.status, 500, method);
      assert.equal(res.headers['cache-control'], 'no-store');
      assert.equal(res.headers.etag, undefined);
      assert.equal(logged.length, before + 1, `${method} is logged once`);
      assert.match(String(logged.at(-1)[0]), /^\[what-server\]/);
      assert.match(String(logged.at(-1)[1]), /EACCES/);
      const next = await get('ok.js', { 'accept-encoding': 'br' });
      assert.equal(next.status, 200, `the request after ${method}`);
      assert.equal(brotliDecompressSync(next.body).toString(), SOURCE);
    }
  });
}

test('sendFile: a file removed between stat and read answers 500, and the next request is served', { timeout: 10_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'what-send-file-'));
  // The handler removes the file as soon as sendFile has returned: after its
  // stat, before any read (a read stream opens on a later tick).
  const server = createServer((req, res) => {
    const file = join(dir, req.url.slice(1));
    sendFile(req, res, file, { production: true });
    if (req.url.startsWith('/gone')) rmSync(file);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });
  const logged = captureErrors(t);
  const base = `http://127.0.0.1:${server.address().port}/`;
  await writeFile(join(dir, 'ok.js'), SOURCE);
  for (const [name, bytes] of [['gone.js', SOURCE], ['gone-small.css', 'a{}'], ['gone.png', Buffer.alloc(3000, 7)]]) {
    await writeFile(join(dir, name), bytes);
    const res = await fetch(base + name, { headers: { 'accept-encoding': 'br' } });
    assert.equal(res.status, 500, name);
    await res.arrayBuffer();
    assert.match(String(logged.at(-1)[1]), /ENOENT/, `${name} is logged`);
    const next = await fetch(base + 'ok.js');
    assert.equal(next.status, 200);
    assert.equal(await next.text(), SOURCE);
  }
  assert.equal(logged.length, 3);
});

test('sendFile: compression runs off the request path, once per file version', async (t) => {
  // Whether sendFile had already ended the response when it returned: a copy
  // compressed inside the handler would block every other request meanwhile.
  const endedOnReturn = [];
  const dir = await mkdtemp(join(tmpdir(), 'what-send-file-'));
  const server = createServer((req, res) => {
    sendFile(req, res, join(dir, req.url.slice(1)), { production: true });
    endedOnReturn.push(res.writableEnded);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/`;
  const raw = (path, headers) => fetch(base + path, { headers }).then(async (res) => ({ res, body: await res.arrayBuffer() }));
  await writeFile(join(dir, 'app.js'), SOURCE);

  await raw('app.js', { 'accept-encoding': 'identity' });
  endedOnReturn.length = 0;
  // Three requests for the br copy at once: one compression, the same bytes.
  // A request that arrives once the copy is made is sent from the handler.
  const first = await Promise.all([1, 2, 3].map(() => raw('app.js', { 'accept-encoding': 'br' })));
  assert.equal(endedOnReturn[0], false, 'the br copy is made after the handler returns');
  assert.equal(new Set(first.map(({ res }) => res.headers.get('etag'))).size, 1);
  for (const { res } of first) assert.equal(res.headers.get('content-encoding'), 'br');

  endedOnReturn.length = 0;
  const cached = await raw('app.js', { 'accept-encoding': 'br' });
  assert.deepEqual(endedOnReturn, [true], 'a cached copy is sent from the handler');
  assert.equal(cached.res.headers.get('etag'), first[0].res.headers.get('etag'));
  const revisit = await raw('app.js', { 'accept-encoding': 'br', 'if-none-match': cached.res.headers.get('etag') });
  assert.equal(revisit.res.status, 304);
});

test('sendFile: an error while sending a first read answers 500 instead of an unhandled rejection', async (t) => {
  // A Cache-Control value with a line break makes writeHead throw. On a first
  // read that throw happens after sendFile returned, where nothing would
  // catch it and Node would end the process.
  const { dir, get } = await serve(t, { production: true, cacheControl: 'max-age=60\nx' });
  const logged = captureErrors(t);
  await writeFile(join(dir, 'app.js'), SOURCE);
  const res = await get('app.js', { 'accept-encoding': 'identity' });
  assert.equal(res.status, 500);
  assert.match(String(logged.at(-1)?.[1]), /Invalid character/);
  // The file is read and cached now; its br copy is made after the handler.
  const br = await get('app.js', { 'accept-encoding': 'br' });
  assert.equal(br.status, 500);
  assert.equal(logged.length, 2);
});
