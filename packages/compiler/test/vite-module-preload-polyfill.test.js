// The plugin turns off Vite's modulepreload polyfill unless the app sets
// build.modulePreload (or its `polyfill` key) itself. Real `vite build`s of an
// HTML entry: the polyfill's code is in the entry chunk or it is not.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { build } from 'vite';
import what from '../src/vite-plugin.js';

const repo = path.resolve(import.meta.dirname, '../../..');

async function buildWith(t, modulePreload) {
  const root = await fs.mkdtemp(path.join(repo, '.tool-preload-polyfill-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'index.html'), '<main></main><script type="module" src="/entry.js"></script>');
  await fs.writeFile(path.join(root, 'entry.js'), "const lazy = () => import('./lazy.js');\nwindow.go = lazy;\n");
  await fs.writeFile(path.join(root, 'lazy.js'), 'export const x = 1;\n');
  let resolved;
  const result = await build({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [what({ prodBundles: false }), { name: 'capture', configResolved(config) { resolved = config.build.modulePreload; } }],
    build: { write: false, minify: false, ...(modulePreload === undefined ? {} : { modulePreload }) },
  });
  const output = (Array.isArray(result) ? result[0] : result).output;
  const entry = output.find((chunk) => chunk.type === 'chunk' && chunk.isEntry);
  // The polyfill watches for added <link>s; the preload helper does not.
  return { resolved, polyfill: /MutationObserver/.test(entry.code) };
}

test('modulepreload polyfill: off by default, kept when the app asks for it, false stays false', async (t) => {
  const unset = await buildWith(t, undefined);
  assert.equal(unset.polyfill, false, 'no polyfill in the entry chunk');
  assert.equal(unset.resolved.polyfill, false);

  const kept = await buildWith(t, { polyfill: true });
  assert.equal(kept.polyfill, true, 'an app that sets polyfill: true keeps it');

  const off = await buildWith(t, false);
  assert.equal(off.polyfill, false);
  assert.equal(off.resolved, false, 'modulePreload: false is not turned into an object');
});
