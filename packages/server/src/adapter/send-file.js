// sendFile(): answer a GET or HEAD with one static file. The caller has
// already decided the file may be served (its allowlist, its path checks);
// this only decides how: content type, br or gzip for text, a strong ETag with
// 304 on a match, and a Cache-Control safe for URLs that carry no content hash.

import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { brotliCompressSync, constants as zlib, gzipSync } from 'node:zlib';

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
// for it.
const BROTLI_QUALITY = 6;
const GZIP_LEVEL = 6;

// path -> { size, mtimeMs, raw, tag, br?, gzip?, bytes }, least recently used first.
const cache = new Map();
let cachedBytes = 0;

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
  let stat;
  try {
    stat = statSync(file);
  } catch {
    stat = null;
  }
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
  if (!compressible) {
    headers.etag = `"${stat.size.toString(36)}-${Math.floor(stat.mtimeMs).toString(36)}"`;
    if (notModified(req, headers.etag)) return sendNotModified(res, headers);
    headers['content-length'] = stat.size;
    res.writeHead(200, headers);
    if (req.method === 'HEAD') return void res.end();
    const stream = createReadStream(file);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return;
  }

  const maxCacheBytes = options.maxCacheBytes ?? 64 * 1024 * 1024;
  const entry = cachedEntry(file, stat);
  evict(maxCacheBytes, file);
  const encoding = negotiate(req.headers['accept-encoding']);
  headers.vary = 'Accept-Encoding';
  headers.etag = encoding ? `"${entry.tag}-${encoding === 'br' ? 'br' : 'gz'}"` : `"${entry.tag}"`;
  if (notModified(req, headers.etag)) return sendNotModified(res, headers);

  let body = entry.raw;
  if (encoding) {
    body = encodedBody(entry, encoding);
    headers['content-encoding'] = encoding;
    evict(maxCacheBytes, file);
  }
  headers['content-length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

// The entry for this version of the file, moved to the newest end.
function cachedEntry(file, stat) {
  const hit = cache.get(file);
  if (hit) forget(file, hit);
  if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) {
    cache.set(file, hit);
    cachedBytes += hit.bytes;
    return hit;
  }
  const raw = readFileSync(file);
  const entry = {
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    raw,
    tag: createHash('sha256').update(raw).digest('base64url').slice(0, 27),
    bytes: raw.length,
  };
  cache.set(file, entry);
  cachedBytes += entry.bytes;
  return entry;
}

function encodedBody(entry, encoding) {
  if (!entry[encoding]) {
    entry[encoding] = encoding === 'br'
      ? brotliCompressSync(entry.raw, {
        params: {
          [zlib.BROTLI_PARAM_MODE]: zlib.BROTLI_MODE_TEXT,
          [zlib.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY,
          [zlib.BROTLI_PARAM_SIZE_HINT]: entry.raw.length,
        },
      })
      : gzipSync(entry.raw, { level: GZIP_LEVEL });
    entry.bytes += entry[encoding].length;
    cachedBytes += entry[encoding].length;
  }
  return entry[encoding];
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
