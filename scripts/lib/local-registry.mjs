// A throwaway npm registry on 127.0.0.1 for install checks.
//
// It serves the packages it is given (a packed tarball each, with the
// manifest read from the tarball) and passes every other request through to
// the public registry, so a package manager resolves a fresh install exactly
// as it would after a publish: by version range, through the packument, with
// peer dependencies and all. Pointing dependencies at `file:` tarballs with
// `overrides` (scripts/smoke-scaffold.mjs) does not exercise that path.
//
// Nothing is published and nothing is written outside the directory the
// caller packs into.

import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { basename } from 'node:path';
import { gunzipSync } from 'node:zlib';

/** The package.json inside an npm tarball (`package/package.json`). */
export function manifestOfTarball(file) {
  const tar = gunzipSync(readFileSync(file));
  for (let at = 0; at + 512 <= tar.length;) {
    const name = tar.toString('utf8', at, at + 100).replace(/\0.*$/, '');
    if (name === '') break;
    const size = parseInt(tar.toString('utf8', at + 124, at + 136).replace(/\0.*$/, '').trim(), 8) || 0;
    if (name === 'package/package.json') return JSON.parse(tar.toString('utf8', at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error(`${file} holds no package/package.json`);
}

/**
 * Start the registry.
 *
 * @param {object} options
 * @param {string[]} options.tarballs Packed tarballs to serve.
 * @param {(manifest: object) => object} [options.patch] Rewrites a served
 *   manifest in the packument (the tarball stays as packed): for trying a
 *   manifest change without repacking.
 * @param {string} [options.upstream] Where every other package comes from.
 * @returns {Promise<{ url: string, names: string[], integrity: Record<string, string>, requests: string[], close: () => Promise<void> }>}
 */
export async function startLocalRegistry({ tarballs, patch = (m) => m, upstream = 'https://registry.npmjs.org' }) {
  const local = new Map();
  for (const file of tarballs) {
    const bytes = readFileSync(file);
    const manifest = patch(manifestOfTarball(file));
    local.set(manifest.name, {
      file,
      manifest,
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      shasum: createHash('sha1').update(bytes).digest('hex'),
    });
  }
  const up = new URL(upstream);
  const requests = [];
  let origin = '';

  const server = createServer((req, res) => {
    const path = decodeURIComponent((req.url || '/').split('?')[0]);
    const name = path.slice(1).split('/-/')[0];
    const pkg = local.get(name);
    requests.push(`${req.method} ${path}`);
    if (pkg && (req.method === 'GET' || req.method === 'HEAD')) {
      const { manifest } = pkg;
      if (path.includes('/-/')) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        if (req.method === 'HEAD') res.end();
        else createReadStream(pkg.file).pipe(res);
        return;
      }
      const version = {
        ...manifest,
        dist: { tarball: `${origin}/${name}/-/${basename(pkg.file)}`, integrity: pkg.integrity, shasum: pkg.shasum },
      };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        name,
        'dist-tags': { latest: manifest.version },
        versions: { [manifest.version]: version },
        time: { [manifest.version]: new Date(0).toISOString() },
      }));
      return;
    }
    // Everything else is the public registry's, passed through unchanged.
    const headers = { ...req.headers, host: up.host };
    delete headers.authorization;
    const send = up.protocol === 'https:' ? httpsRequest : httpRequest;
    const proxied = send({ protocol: up.protocol, host: up.hostname, port: up.port || undefined, method: req.method, path: req.url, headers }, (from) => {
      res.writeHead(from.statusCode || 502, from.headers);
      from.pipe(res);
    });
    proxied.on('error', (error) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`upstream registry: ${error.message}`);
    });
    req.pipe(proxied);
  });

  // Port 0: the system picks a free one.
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  origin = `http://127.0.0.1:${port}`;
  return {
    url: `${origin}/`,
    names: [...local.keys()],
    // name -> the sha512 a lockfile records for the tarball served here.
    integrity: Object.fromEntries([...local].map(([name, pkg]) => [name, pkg.integrity])),
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
