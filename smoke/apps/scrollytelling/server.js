// Scrollytelling smoke app: one server-rendered page. `npm run dev` (auto-restart)
// or `node server.js`, then open http://localhost:3000.
//
// There is one route and no data layer, so there is no adapter and no ISR
// engine here: renderDocument() is the whole server. Buildless, like the
// storefront: the browser loads /src/entry-client.js as a native ES module and
// the import map below resolves its bare specifiers.

import http from 'node:http';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clientPackages, importMapFor, modulePreloads, modulePreloadTags, renderDocument, sendFile } from 'what-framework/server';

import StoryPage from './src/page.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));

const isProd = process.env.NODE_ENV === 'production';

// Every subpath what-framework, what-core, what-router and what-server export
// (src/page.js takes _$Island from what-framework/render): their sources in
// development, their production builds (dist/*.min.js) with
// NODE_ENV=production.
const importMap = importMapFor(clientPackages({ root: ROOT, production: isProd }));

// A buildless page has no bundler to pick the framework's development build,
// so outside production the page sets its development flag before the
// framework loads, as create-what's full-stack template does: the
// development diagnostics (hydration mismatches among them) reach the
// browser console. NODE_ENV=production serves the production tier.
const devFlagScript = isProd ? '' : '<script>globalThis.__WHAT_DEV__=true</script>';

// The modulepreload hints for the entry's static import graph go after the
// import map (a preload before it makes the browser ignore the map) and after
// the stylesheet (on HTTP/1.1 the render-blocking CSS would otherwise queue
// behind them). Computed once in production, per render in development.
let preloads = null;
export const documentOptions = {
  clientEntry: '/src/entry-client.js',
  get head() {
    if (preloads === null || !isProd) preloads = modulePreloadTags(modulePreloads('/src/entry-client.js', { importMap, resolveFile: resolveStaticFile }));
    return `<script type="importmap">${JSON.stringify(importMap)}</script>${devFlagScript}`
      + '<link rel="stylesheet" href="/src/styles.css">'
      + '<link rel="icon" type="image/svg+xml" href="/favicon.svg">'
      + preloads;
  },
};

export function renderStory() {
  return renderDocument({ default: StoryPage }, {}, documentOptions);
}

// --- Static files -----------------------------------------------------------

// Deny by default: only the client half of the app and the framework sources
// are reachable over HTTP. server.js itself is never served.
const SERVED_PREFIXES = [
  '/src/',
  '/node_modules/what-framework/',
  '/node_modules/what-core/',
];

function resolveStaticFile(pathname) {
  if (pathname.includes('..') || pathname.includes(' ')) return null;
  const allowed = SERVED_PREFIXES.some((p) => pathname.startsWith(p));
  const file = allowed ? resolve(join(ROOT, pathname)) : resolve(join(ROOT, 'public', pathname));
  if (!file.startsWith(resolve(ROOT))) return null;
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  return file;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);

    if (req.method === 'GET' || req.method === 'HEAD') {
      const file = resolveStaticFile(pathname);
      if (file) return sendFile(req, res, file, { production: isProd });
      if (pathname === '/') {
        const html = await renderStory();
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        return res.end(html);
      }
    }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  const port = Number(process.env.PORT) || 3000;
  server.listen(port, () => console.log(`Northline 01 ready at http://localhost:${port}`));
}
