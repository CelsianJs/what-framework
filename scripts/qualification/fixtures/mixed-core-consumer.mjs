import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { test } from 'node:test';

test('server renders, scans static imports and serves an asset', async () => {
  const { h } = await import('what-core');
  const { modulePreloads, renderToString, sendFile } = await import('what-server');

  assert.equal(renderToString(h('main', {}, 'Packed SSR')), '<main>Packed SSR</main>');

  writeFileSync('client.js', "// import './skipped.js'\nimport /* comment */ './included.js';\n");
  writeFileSync('included.js', 'export {};');
  writeFileSync('skipped.js', 'export {};');
  assert.deepEqual(modulePreloads('/client.js', {
    importMap: {},
    resolveFile: (url) => resolve('.' + url),
  }), ['/included.js']);

  const file = resolve('static.WEBMANIFEST');
  writeFileSync(file, '{"name":"Packed consumer"}');
  const server = createServer((req, res) => sendFile(req, res, file));
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/static.WEBMANIFEST`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
    assert.equal(await response.text(), readFileSync(file, 'utf8'));
  } finally {
    server.close();
  }
});

test('lint rule diagnoses a signal read once in JSX and in h()', async () => {
  const { Linter } = await import('eslint');
  const { default: plugin } = await import('eslint-plugin-what');

  const linter = new Linter();
  const config = {
    plugins: { what: plugin },
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    rules: { 'what/no-state-read-once': 'error' },
  };
  for (const render of ['<p>Busy</p>', "h('p', {}, 'Busy')"]) {
    const messages = linter.verify(`
      import { h, signal } from 'what-core';
      function View() {
        const busy = signal(true);
        if (busy()) return ${render};
        return null;
      }
    `, config);
    assert.deepEqual(messages.map(({ ruleId }) => ruleId), ['what/no-state-read-once'], render);
  }
});
