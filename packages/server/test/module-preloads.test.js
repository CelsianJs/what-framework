// modulePreloads(): the static import closure of a client entry, resolved the
// way the browser resolves it (relative paths, the import map's scopes and
// keys), never a dynamic import, never a URL the app's file check refuses.

import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { modulePreloads, modulePreloadTags } from '../src/node.js';

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), 'what-preloads-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [path, source] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), source);
  }
  return root;
}

test('modulePreloads: cycle, re-export, bare specifier through the map, no dynamic import', async (t) => {
  const root = await fixture(t, {
    'src/entry.js': [
      "import { h } from 'lib';",
      "import './pages/a.js';",
      "export * from './reexport.js';",
      "const lazy = () => import('./pages/lazy.js');",
      '// import { nope } from "./commented.js";',
      "const doc = `import { x } from './in-template.js';`;",
    ].join('\n'),
    'src/pages/a.js': "import { b } from './b.js';\nexport const a = 1;",
    'src/pages/b.js': "import { a } from './a.js';\nexport { scoped } from 'scoped-only';\nexport const b = 2;",
    'src/pages/lazy.js': "import './only-lazy.js';",
    'src/pages/only-lazy.js': '',
    'src/reexport.js': "export { thing } from '../node_modules/pkg/dist/thing.min.js';",
    'src/commented.js': '',
    'src/in-template.js': '',
    'node_modules/pkg/dist/index.min.js': 'import{t as o}from"./thing.min.js";import"#env";export{o as h};',
    'node_modules/pkg/dist/thing.min.js': 'export const t=1;',
    'node_modules/pkg/dist/env.min.js': 'export const env=1;',
    'node_modules/pkg/dist/scoped.min.js': '',
  });
  const importMap = {
    imports: { lib: '/node_modules/pkg/dist/index.min.js' },
    scopes: {
      '/node_modules/pkg/': { '#env': '/node_modules/pkg/dist/env.min.js' },
      '/src/pages/': { 'scoped-only': '/node_modules/pkg/dist/scoped.min.js' },
    },
  };
  const resolveFile = (url) => {
    const file = join(root, url);
    return existsSync(file) ? file : null;
  };

  const urls = modulePreloads('/src/entry.js', { importMap, resolveFile });
  assert.deepEqual([...urls].sort(), [
    '/node_modules/pkg/dist/env.min.js',
    '/node_modules/pkg/dist/index.min.js',
    '/node_modules/pkg/dist/scoped.min.js',
    '/node_modules/pkg/dist/thing.min.js',
    '/src/pages/a.js',
    '/src/pages/b.js',
    '/src/reexport.js',
  ]);
  assert.equal(new Set(urls).size, urls.length, 'each module once, through the cycle');

  // The app's own check decides: a refused URL is neither listed nor followed.
  const strict = modulePreloads('/src/entry.js', {
    importMap,
    resolveFile: (url) => (url.startsWith('/node_modules/') ? null : resolveFile(url)),
  });
  assert.deepEqual([...strict].sort(), ['/src/pages/a.js', '/src/pages/b.js', '/src/reexport.js']);
});

test('modulePreloads: a URL the app allows whose file is missing is skipped', async (t) => {
  const root = await fixture(t, {
    'src/entry.js': "import './gone.js';\nimport './dir';\nimport './here.js';",
    'src/here.js': '',
    'src/dir/index.js': '',
  });
  // An app check that maps the URL to a path without looking at the disk.
  const urls = modulePreloads('/src/entry.js', { importMap: {}, resolveFile: (url) => join(root, url) });
  assert.deepEqual(urls, ['/src/here.js']);
  assert.deepEqual(modulePreloads('/src/absent-entry.js', { importMap: {}, resolveFile: (url) => join(root, url) }), []);
});

test('modulePreloadTags: one escaped modulepreload link per URL', () => {
  assert.equal(
    modulePreloadTags(['/a.js', '/b"<&.js']),
    '<link rel="modulepreload" href="/a.js"><link rel="modulepreload" href="/b&quot;&lt;&amp;.js">',
  );
  assert.equal(modulePreloadTags([]), '');
});
