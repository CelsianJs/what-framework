// sendFile(): answer a GET or HEAD with one static file. The caller has
// already decided the file may be served (its allowlist, its path checks);
// this only decides how: content type, br or gzip for text, a strong ETag with
// 304 on a match, and a Cache-Control safe for URLs that carry no content hash.

import { createReadStream, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { pipeline } from 'node:stream';
import { brotliCompress, constants as zlib, gzip } from 'node:zlib';

const TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

const COMPRESSIBLE = /^(?:text\/|application\/(?:json|manifest\+json|xml)|image\/svg\+xml)/;
// Below this a compressed body saves less than its headers cost.
const MIN_COMPRESS_BYTES = 1024;
// Above this a file is streamed as it is: never read whole into memory.
const MAX_COMPRESS_BYTES = 4 * 1024 * 1024;

// Compressed once per file version, on its first request, so the quality is
// the one dynamic compression uses (nginx's brotli default): brotli 11 costs
// 30 times the CPU for about 7% fewer bytes, and a first visitor would wait
// for it. Compression runs on libuv's thread pool: the requests that need
// this copy wait for it, every other request is served meanwhile.
const BROTLI_QUALITY = 6;
const GZIP_LEVEL = 6;

// path -> { size, mtimeMs, raw, tag, etags, br?, gzip?, compressing, bytes },
// least recently used first.
const cache = new Map();
let cachedBytes = 0;
// path -> { size, mtimeMs, promise }: a first read in flight, shared by the
// requests that arrive while it runs.
const reading = new Map();

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} file an absolute path the caller has resolved and allowed
 * @param {{ production?: boolean, cacheControl?: string, contentType?: string, maxCacheBytes?: number }} [options]
 */
export function sendFile(req, res, file, options = {}) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
    res.end('Method Not Allowed');
    return;
  }
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat || !stat.isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
    return;
  }

  const production = options.production ?? process.env.NODE_ENV === 'production';
  const type = options.contentType || TYPES[extname(file).toLowerCase()] || 'application/octet-stream';
  const headers = {
    'content-type': type,
    'cache-control': options.cacheControl || (production ? 'no-cache' : 'no-store'),
  };

  const compressible = COMPRESSIBLE.test(type) && stat.size >= MIN_COMPRESS_BYTES && stat.size <= MAX_COMPRESS_BYTES;
  if (!compressible) return streamFile(req, res, file, stat, headers);

  const maxCacheBytes = options.maxCacheBytes ?? 64 * 1024 * 1024;
  const hit = cachedEntry(file, stat);
  if (hit) return sendEntry(req, res, file, hit, headers, maxCacheBytes);
  readEntry(file, stat)
    .then((entry) => sendEntry(req, res, file, entry, headers, maxCacheBytes))
    .catch((err) => fail(res, err));
}

// The status line goes out only once the file is open, so a file that cannot
// be read gets a 500 instead of a 200 cut short.
function streamFile(req, res, file, stat, headers) {
  headers.etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
  if (notModified(req, headers.etag)) return sendNotModified(res, headers);
  headers['content-length'] = stat.size;
  const stream = createReadStream(file);
  stream.once('error', (err) => {
    if (!res.headersSent) fail(res, err);
  });
  stream.once('ready', () => {
    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      stream.destroy();
      res.end();
      return;
    }
    // A read error after the status line can only cut the connection. A
    // client that goes away closes the file.
    pipeline(stream, res, (err) => {
      if (err && stream.errored === err) fail(res, err);
    });
  });
}

// The entry for this version of the file, moved to the newest end, or null.
function cachedEntry(file, stat) {
  const hit = cache.get(file);
  if (!hit) return null;
  forget(file, hit);
  if (hit.size !== stat.size || hit.mtimeMs !== stat.mtimeMs) return null;
  cache.set(file, hit);
  cachedBytes += hit.bytes;
  return hit;
}

function readEntry(file, stat) {
  const pending = reading.get(file);
  if (pending && pending.size === stat.size && pending.mtimeMs === stat.mtimeMs) return pending.promise;
  const promise = readWhole(file).then((raw) => {
    if (reading.get(file)?.promise === promise) reading.delete(file);
    const tag = createHash('sha256').update(raw).digest('base64url').slice(0, 27);
    const entry = {
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      raw,
      tag,
      etags: { identity: `"${tag}"`, br: `"${tag}-br"`, gzip: `"${tag}-gz"` },
      compressing: {},
      bytes: raw.length,
    };
    const old = cache.get(file);
    if (old) forget(file, old);
    cache.set(file, entry);
    cachedBytes += entry.bytes;
    return entry;
  }, (err) => {
    if (reading.get(file)?.promise === promise) reading.delete(file);
    throw err;
  });
  reading.set(file, { size: stat.size, mtimeMs: stat.mtimeMs, promise });
  return promise;
}

function readWhole(file) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    createReadStream(file)
      .on('data', (chunk) => chunks.push(chunk))
      .once('error', reject)
      .once('end', () => resolve(Buffer.concat(chunks)));
  });
}

function sendEntry(req, res, file, entry, headers, maxCacheBytes) {
  evict(maxCacheBytes, file);
  const encoding = negotiate(req.headers['accept-encoding']);
  headers.vary = 'Accept-Encoding';
  headers.etag = entry.etags[encoding || 'identity'];
  if (notModified(req, headers.etag)) return sendNotModified(res, headers);
  if (!encoding) return sendBody(req, res, headers, entry.raw);
  headers['content-encoding'] = encoding;
  const body = entry[encoding];
  if (body) return sendBody(req, res, headers, body);
  compressed(file, entry, encoding, maxCacheBytes)
    .then((encoded) => sendBody(req, res, headers, encoded))
    .catch((err) => fail(res, err));
}

function sendBody(req, res, headers, body) {
  headers['content-length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function compressed(file, entry, encoding, maxCacheBytes) {
  entry.compressing[encoding] ??= new Promise((resolve, reject) => {
    const done = (err, encoded) => {
      delete entry.compressing[encoding];
      if (err) return reject(err);
      entry[encoding] = encoded;
      // An entry evicted or replaced meanwhile is no longer counted.
      if (cache.get(file) === entry) {
        entry.bytes += encoded.length;
        cachedBytes += encoded.length;
        evict(maxCacheBytes, file);
      }
      resolve(encoded);
    };
    if (encoding === 'br') {
      brotliCompress(entry.raw, {
        params: {
          [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT,
          [zlib.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
          [zlib.BROTLI_PARAM_SIZE_HINT]: entry.raw.length,
        },
      }, done);
    } else {
      gzip(entry.raw, { level: GZIP_LEVEL }, done);
    }
  });
  return entry.compressing[encoding];
}

function forget(file, entry) {
  cache.delete(file);
  cachedBytes -= entry.bytes;
}

// Drop the least recently used entries until the cache fits, never the one
// just used.
function evict(maxCacheBytes, keep) {
  for (const [file, entry] of cache) {
    if (cachedBytes <= maxCacheBytes) return;
    if (file !== keep) forget(file, entry);
  }
}

// A file the caller allowed but that cannot be read (its permissions, removed
// after the stat, a disk error): logged once, and a 500 while the status line
// is not out yet. Nothing is thrown, so the server goes on serving.
function fail(res, err) {
  console.error('[what-server] sendFile error:', err);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const body = 'Internal Server Error';
  res.writeHead(500, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

// br, then gzip, when the client accepts it (q > 0, or a `*` with q > 0).
function negotiate(header) {
  if (typeof header !== 'string' || header === '') return null;
  const accepted = new Map();
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    if (!name) continue;
    const q = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    accepted.set(name, q ? Number(q.slice(2)) : 1);
  }
  const ok = (name) => {
    const q = accepted.has(name) ? accepted.get(name) : accepted.get('*');
    return typeof q === 'number' && q > 0;
  };
  if (ok('br')) return 'br';
  if (ok('gzip')) return 'gzip';
  return null;
}

// If-None-Match uses the weak comparison (RFC 9110 13.1.2).
function notModified(req, etag) {
  const header = req.headers['if-none-match'];
  if (typeof header !== 'string') return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((candidate) => candidate.trim().replace(/^W\//, '') === etag);
}

function sendNotModified(res, headers) {
  const { 'content-type': _type, ...rest } = headers;
  res.writeHead(304, rest);
  res.end();
}
