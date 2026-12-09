// Cloudflare Workers adapter — exposes a `fetch(request, env, ctx)` worker
// entry over the same Web-Fetch core handler. ISR runs via the origin cache
// engine; pass a what-isr redis/KV-backed store for cross-isolate caching.
// `ctx.waitUntil` keeps a stale page's background regeneration alive after the
// response is sent: the core handler hands it to the cache engine.

import { createRequestHandler } from './core.js';

/**
 * The Workers module shape over a Web-Fetch handler. `env` and `ctx` reach the
 * app as `request.__env` and `request.__ctx` (adapter-private fields), and the
 * core handler gives the cache engine `ctx.waitUntil` from there. The Vura
 * adapter builds its Function on this too, with `toRequest` rebuilding the
 * public URL first.
 *
 * @param {(request: Request) => Response | Promise<Response>} handle
 * @param {(request: Request) => Request} [toRequest]
 */
export function workerEntry(handle, toRequest) {
  return {
    /**
     * @param {Request} request
     * @param {unknown} [env]
     * @param {unknown} [ctx]
     */
    async fetch(request, env, ctx) {
      const req = /** @type {Request & { __env?: unknown, __ctx?: unknown }} */ (toRequest ? toRequest(request) : request);
      if (env) req.__env = env;
      if (ctx) req.__ctx = ctx;
      return handle(req);
    },
  };
}

export function createCloudflareHandler(options = {}) {
  return workerEntry(createRequestHandler(options));
}
