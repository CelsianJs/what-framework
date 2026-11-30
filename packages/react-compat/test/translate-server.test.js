import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import what from 'what-compiler/vite';
import { h } from 'what-core';
import { renderToHydratableString, renderToString as renderNativeString } from 'what-server';
import { createElement } from '../src/index.js';
import { renderToString, renderToStaticMarkup, renderToReadableStream, renderToPipeableStream } from '../src/dom-server.js';
import { _$translatedServer } from '../src/translated.js';
import { reactCompat } from '../src/vite-plugin.js';

test('standalone SSR renders native translated leaves in Node', async () => {
  // The server-compiled marker supplies the What server renderers.
  const Field = _$translatedServer(({ initial }) => h('input', { value: initial }), renderNativeString, renderToHydratableString);
  const app = createElement('main', null, createElement(Field, { initial: 'a&b' }));
  assert.equal(typeof document, 'undefined');
  const html = renderToString(app);
  assert.match(html, /^<main><!--\[\]--><input\b[^>]*value="a&amp;b"[^>]*><!--\/\[\]--><\/main>$/);
  assert.equal(renderToStaticMarkup(app), '<main><input value="a&amp;b"></main>');
  const stream = await renderToReadableStream(app);
  assert.equal(await new Response(stream).text(), html);
  const piped = await new Promise((resolve, reject) => {
    let chunks = '';
    const destination = new Writable({
      write(chunk, encoding, callback) {
        chunks += chunk.toString();
        callback();
      },
    });
    destination.on('error', reject);
    destination.on('finish', () => resolve(chunks));
    renderToPipeableStream(app, { onError: reject }).pipe(destination);
  });
  assert.equal(piped, html);
});

test('Vite builds a standalone server entry that imports a translated form', async (t) => {
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'what-translate-server-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.symlink(path.join(repo, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  await fs.writeFile(path.join(root, 'App.jsx'), `
    import { useState } from 'react';
    export default function App() {
      const [value] = useState(42);
      return <input defaultValue={value} />;
    }
  `);
  await fs.writeFile(path.join(root, 'server.jsx'), `
    import { renderToString, renderToStaticMarkup } from 'react-dom/server';
    import App from './App.jsx';
    export const html = renderToString(<App />);
    export const staticHtml = renderToStaticMarkup(<App />);
  `);
  await build({
    root, configFile: false, logLevel: 'silent',
    plugins: [what(), reactCompat({ translate: true })],
    ssr: { noExternal: true },
    build: { ssr: 'server.jsx', rollupOptions: { output: { entryFileNames: 'server.mjs' } } },
  });
  const { html, staticHtml } = await import(pathToFileURL(path.join(root, 'dist/server.mjs')).href);
  assert.match(html, /^<!--\[\]--><input\b[^>]*value="42"[^>]*><!--\/\[\]-->$/);
  assert.equal(staticHtml, '<input value="42">');
});
