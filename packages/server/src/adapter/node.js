// Node deploy adapter — wraps the framework-agnostic Web-Fetch handler from
// core.js in a Node http.Server / connect-style middleware. Dependency-free
// (Node 18+ ships global Request/Response/Headers).

import { createRequire } from 'node:module';
import * as zlib from 'node:zlib';
import { createRequestHandler } from './core.js';
import { bodyLimitOf, tooLargeResponse } from '../action-handler.js';
import { nodeRequestHost, requestScheme, requestUrl } from '../request-url.js';

// A Request object only exists after the body is read, so the cap the fetch
// path enforces would run too late here. Returned instead of a Request when the
// body is over the limit, so the caller answers 413 without buffering it all.
const TOO_LARGE = Symbol('what.bodyTooLarge');

// Returned instead of a Request for a request target that is not a path, or
// a Host header that is not a host (request-url.js).
const BAD_TARGET = Symbol('what.badTarget');

const BAD_TARGET_RESPONSE = () => new Response('Bad Request', { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' } });

// The Request's signal aborts when the client goes away before the response is
// finished, so the loader, the render and every server fetcher can stop.
function disconnectSignal(res) {
  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) controller.abort();
  });
  return controller.signal;
}

async function nodeToWebRequest(req, res, limit) {
  // A path only ('/x?y', '//x' included): an absolute-form or authority-form
  // target names a host of its own, which the request's Host header decides
  // here, and `*` names no resource. The scheme is the one a proxy in front
  // reports (X-Forwarded-Proto), else the one the socket was reached by: a TLS
  // server's requests are https (request-url.js requestScheme).
  const url = requestUrl(requestScheme(req.headers, req.socket && req.socket.encrypted ? 'https' : 'http'), nodeRequestHost(req.headers), req.url);
  if (url === null) return BAD_TARGET;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    // HTTP/2's pseudo-headers (`:path`, `:authority`) are not header fields.
    if (v != null && !k.startsWith(':')) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
  }
  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const declared = Number(req.headers['content-length']);
    let tooLarge = Number.isFinite(declared) && declared > limit;
    const chunks = [];
    let size = 0;
    // Once over the cap the remaining chunks are drained and discarded rather
    // than buffered: memory stays bounded, and the socket survives long enough
    // to carry the 413 back. Chunked transfer or a spoofed Content-Length
    // cannot get past the running total.
    for await (const chunk of req) {
      if (tooLarge) continue;
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        continue;
      }
      chunks.push(chunk);
    }
    if (tooLarge) return TOO_LARGE;
    if (chunks.length) body = Buffer.concat(chunks);
  }
  return new Request(url, { method: req.method, headers, body, signal: disconnectSignal(res) });
}

/** @returns {Promise<void>} */
function drained(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.on('drain', done);
    res.on('close', done);
  });
}

// Node's bundled fetch decodes supported content codings but exposes the
// origin headers. Constructed Responses (type "default") carry the bytes
// and headers their caller supplied. Fetch leaves unsupported coding chains
// intact.
const fetchDecoders = new Set(['gzip', 'x-gzip', 'deflate', 'br']);
// Undici added its fetch Zstandard decoder in 7.11. Node 22's bundled
// Undici 6 still passes those bytes through even when node:zlib has Zstd.
const [undiciMajor, undiciMinor] = (process.versions.undici ?? '').split('.').map(Number);
if (typeof zlib.createZstdDecompress === 'function' && (undiciMajor > 7 || (undiciMajor === 7 && undiciMinor >= 11))) {
  fetchDecoders.add('zstd');
}

function hasDecodableFetchCoding(response) {
  if (!(response instanceof Response)
    || (response.type !== 'basic' && response.type !== 'cors') || !/^https?:/.test(response.url)) return false;
  const encoding = response.headers.get('content-encoding');
  return encoding !== null && encoding.toLowerCase().split(',').every((coding) => fetchDecoders.has(coding.trim()));
}

// These fields describe the coded bytes or the origin's ability to serve
// ranges of those bytes. A decoded body cannot carry their original values.
const decodedBodyHeaders = new Set([
  'content-encoding', 'content-length', 'content-digest', 'repr-digest',
  'digest', 'content-md5', 'accept-ranges',
]);

function applyWebHeaders(res, webRes, normalized) {
  res.statusCode = webRes.status;
  if (normalized) {
    for (const name of decodedBodyHeaders) res.removeHeader(name);
    res.removeHeader('etag');
  }
  webRes.headers.forEach((value, key) => {
    if (key === 'set-cookie' || (normalized && decodedBodyHeaders.has(key))) return;
    // A weak ETag can identify equivalent content across codings. A strong
    // one identifies the original encoded bytes, including for If-Range.
    if (normalized && key === 'etag' && !value.startsWith('W/')) return;
    res.setHeader(key, value);
  });
  // Preserve every response cookie and any that earlier middleware set.
  const cookies = webRes.headers.getSetCookie();
  if (cookies.length) {
    const staged = res.getHeader('set-cookie');
    // appendHeader mutates an existing array, which middleware may reuse.
    res.setHeader('set-cookie', staged === undefined ? cookies : [].concat(staged, cookies));
  }
}

// Streams the body as it is produced. Wait for a first chunk (or a successful
// end) before applying the headers, so a failed stream starts a clean error.
async function sendWebResponse(res, webRes, method) {
  const { body, status } = webRes;
  if (res.destroyed) {
    body?.cancel().catch(() => {});
    return;
  }
  // HEAD and 304 metadata from Fetch describes the same coded representation
  // as a GET from that origin. Outbound GET would send the decoded bytes.
  const headWithRepresentation = method === 'HEAD' && status >= 200 && status !== 204 && status !== 205;
  const normalized = (body !== null || status === 304 || headWithRepresentation) && hasDecodableFetchCoding(webRes);
  if (normalized && status === 206) {
    // Content-Range is measured in coded bytes. Fetch no longer exposes those
    // bytes, so neither their range offsets nor a full response can be sent.
    body?.cancel().catch(() => {});
    sendErrorResponse(res, 502, '');
    return;
  }
  if (method === 'HEAD' || body === null) {
    body?.cancel().catch(() => {});
    applyWebHeaders(res, webRes, normalized);
    res.end();
    return;
  }
  const reader = body.getReader();
  // A client that goes away cancels the body, which ends a pending read and
  // lets a streaming renderer stop.
  const onClose = () => {
    if (!res.writableFinished) reader.cancel().catch(() => {});
  };
  res.on('close', onClose);
  try {
    let chunk = await reader.read();
    while (!chunk.done && chunk.value.byteLength === 0 && !res.destroyed) chunk = await reader.read();
    if (res.destroyed) return;
    applyWebHeaders(res, webRes, normalized);
    while (!chunk.done) {
      if (!res.write(chunk.value)) await drained(res);
      if (res.destroyed) return;
      chunk = await reader.read();
      if (res.destroyed) return;
    }
    res.end();
  } finally {
    res.off('close', onClose);
    reader.releaseLock();
  }
}

function isAbort(err) {
  return !!err && (err.name === 'AbortError' || err.name === 'TimeoutError');
}

// Whether the request failed because the client went away: the work stopped
// on purpose (an abort), or the body stopped arriving (a cancelled upload, a
// closed tab: Node's `aborted` error, ECONNRESET), with nobody left to answer.
function clientGone(res, err) {
  return res.destroyed && (isAbort(err) || (!!err && (err.code === 'ECONNRESET' || err.code === 'ERR_STREAM_PREMATURE_CLOSE')));
}

// The handler's response for one Node request: 413 and 400 come from reading
// the request, before the handler, with `limit` (its `bodyLimit`).
async function respond(handler, req, res, limit) {
  const webReq = await nodeToWebRequest(req, res, limit);
  if (webReq === TOO_LARGE) return tooLargeResponse(req.headers, limit);
  if (webReq === BAD_TARGET) return BAD_TARGET_RESPONSE();
  return handler(webReq);
}

// What a failed request gets, unless the client went away and the work
// stopped on purpose (nobody to answer). Once the status line and part of the
// page are out, a second document cannot be appended to the first. Cutting
// the connection is the only honest signal left: the client (and any cache)
// sees a truncated response, not a complete-looking page with a 500 glued to
// its end.
function failed(res, err) {
  if (clientGone(res, err)) return;
  console.error('[what-server] request error:', err);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  sendErrorResponse(res, 500, '<!DOCTYPE html><html><body><h1>500 — Server Error</h1></body></html>');
}

function sendErrorResponse(res, status, html) {
  // Keep unrelated middleware headers and its cookies, while replacing any
  // metadata it set for a different body.
  for (const name of decodedBodyHeaders) res.removeHeader(name);
  for (const name of ['content-range', 'etag', 'last-modified', 'trailer', 'transfer-encoding']) res.removeHeader(name);
  res.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
  });
  res.end(html);
}

/**
 * Convert a Web-Fetch handler into a Node (req, res) listener. It reads each
 * request body before the handler, up to `options.bodyLimit`, else the
 * handler's own (`createRequestHandler` sets it on the function it returns),
 * else 1 MB: a handler wrapped in a function of yours (logging, headers) has
 * none, so pass its limit here.
 *
 * A native HTTP Fetch response may already expose decoded bytes. The
 * listener normalizes the origin metadata when forwarding that response.
 * When a handler constructs a new Response around a fetched body, it owns
 * the headers of the new response and must make them match its body.
 */
export function toNodeListener(handler, options = {}) {
  const limit = bodyLimitOf(options.bodyLimit !== undefined ? options : { bodyLimit: handler.bodyLimit });
  return async function listener(req, res) {
    try {
      await sendWebResponse(res, await respond(handler, req, res, limit), req.method);
    } catch (err) {
      failed(res, err);
    }
  };
}

/**
 * connect/express middleware: handles app routes, calls next() on a 404. It
 * never rejects (connect and Express 4 drop the promise a middleware returns,
 * and Node ends the process on a rejection nobody handles): an error the
 * handler throws goes to next(err).
 */
export function whatMiddleware(options = {}) {
  const handler = createRequestHandler(options);
  return async function middleware(req, res, next) {
    let webRes;
    try {
      webRes = await respond(handler, req, res, handler.bodyLimit);
    } catch (err) {
      if (clientGone(res, err)) return;
      if (typeof next === 'function') return next(err);
      failed(res, err);
      return;
    }
    if (webRes.status === 404 && typeof next === 'function') return next();
    try {
      await sendWebResponse(res, webRes, req.method);
    } catch (err) {
      failed(res, err);
    }
  };
}

/**
 * Create a ready-to-listen Node server. Starts the poll scheduler (if provided)
 * and stops it on SIGTERM/SIGINT.
 *   const server = createServer({ routes, cache, scheduler });
 *   server.listen(3000);
 *
 * With `shutdownTimeout` (ms), SIGTERM and SIGINT also shut the server down
 * when no scheduler is given: it stops accepting connections, closes the idle
 * ones, lets the requests in flight finish, and closes those still open when
 * the deadline passes, so the process can exit.
 */
export function createServer(options = {}) {
  const handler = createRequestHandler(options);
  // Use Node's synchronous loader so importing the renderers does not load
  // HTTP or change the return type of this factory.
  const server = createRequire(import.meta.url)('node:http').createServer(toNodeListener(handler));

  const { scheduler, shutdownTimeout } = options;
  if (shutdownTimeout !== undefined && !(Number.isFinite(shutdownTimeout) && shutdownTimeout >= 0)) {
    throw new TypeError(`[what-server] \`shutdownTimeout\` is ${JSON.stringify(shutdownTimeout)}: give the milliseconds open requests get after SIGTERM or SIGINT, 0 or more.`);
  }
  if (scheduler) scheduler.start();
  if (scheduler || shutdownTimeout !== undefined) {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      process.off('SIGTERM', stop);
      process.off('SIGINT', stop);
      if (scheduler) {
        try {
          scheduler.stop();
        } catch (err) {
          console.error('[what-server] scheduler.stop() failed during shutdown:', err);
        }
      }
      server.close();
      if (shutdownTimeout !== undefined) {
        server.closeIdleConnections();
        setTimeout(() => server.closeAllConnections(), shutdownTimeout).unref();
      }
    };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  }

  return server;
}
