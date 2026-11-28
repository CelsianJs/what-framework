// npm install --prefix packages/react-compat/test/fixtures/tool-bundlers
// node --test packages/react-compat/test/tool-bundlers.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { chromium, firefox, webkit } from 'playwright';

const requireFixture = createRequire(new URL('./fixtures/tool-bundlers/package.json', import.meta.url));
const { rollup } = requireFixture('rollup');
const { nodeResolve } = requireFixture('@rollup/plugin-node-resolve');
const webpack = requireFixture('webpack');

const repo = path.resolve(import.meta.dirname, '../../..');
const packages = process.env.WHAT_TOOL_PACKAGES ?? path.join(repo, 'packages');
const work = await fs.mkdtemp(path.join(repo, '.tool-island-'));
after(() => fs.rm(work, { recursive: true, force: true }));
const modules = path.join(work, 'node_modules');
await fs.mkdir(modules);
for (const [name, dir] of Object.entries({
  'what-framework': 'what', 'what-core': 'core', 'what-react': 'react-compat',
  'what-server': 'server', 'what-router': 'router',
})) {
  const source = await fs.realpath(path.join(packages, dir));
  await fs.symlink(source, path.join(modules, name), 'dir');
}

await fs.writeFile(path.join(work, 'page.mjs'), `
import { h } from 'what-framework';
import { useState } from 'what-react';
import { ReactIsland, createElement } from 'what-react/mixed';

function Field() {
  const [text, setText] = useState('initial');
  return createElement('input', { defaultValue: text, onChange: (e) => setText(e.target.value) });
}

export function Page() {
  return h('main', {}, h(ReactIsland, { view: () => createElement(Field) }));
}
`);
const html = execFileSync(process.execPath, ['--input-type=module', '-e', `
import { h } from 'what-framework';
import { renderToHydratableString } from 'what-framework/server';
import { Page } from './page.mjs';
process.stdout.write(renderToHydratableString(h(Page)));
`], { cwd: work, encoding: 'utf8' });
assert.match(html, /<!--\[\]--><input value="initial"><!--\/\[\]-->/);

const entry = path.join(work, 'client.mjs');
await fs.writeFile(entry, `
import { h, hydrate } from 'what-framework';
import { Page } from './page.mjs';

const input = document.querySelector('input');
input.focus();
input.value = 'typed before hydration';
hydrate(h(Page), document.querySelector('#app'));
queueMicrotask(() => {
  window.result = {
    same: input === document.querySelector('input'),
    focused: input === document.activeElement,
    value: document.querySelector('input').value,
  };
});
`);

const bundles = path.join(work, 'dist');
await fs.mkdir(bundles);
await build({
  entryPoints: [entry], bundle: true, minify: true, format: 'esm',
  conditions: ['production'], outfile: path.join(bundles, 'esbuild.js'),
});
const rollupBundle = await rollup({
  input: entry, plugins: [nodeResolve({ browser: true, exportConditions: ['production'] })],
});
await rollupBundle.write({ format: 'es', file: path.join(bundles, 'rollup.js') });
await rollupBundle.close();
const compiler = webpack({
  mode: 'production', context: work, entry,
  output: { path: bundles, filename: 'webpack.js' },
});
await new Promise((resolve, reject) => {
  compiler.run((error, stats) => {
    const failure = error || (stats.hasErrors() && new Error(stats.toString({ all: false, errors: true })));
    compiler.close((closeError) => failure || closeError ? reject(failure || closeError) : resolve());
  });
});

const server = http.createServer(async (req, res) => {
  const name = /^\/(esbuild|rollup|webpack)(\.js)?$/.exec(req.url);
  if (name === null) { res.writeHead(404).end(); return; }
  if (name[2]) {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    res.end(await fs.readFile(path.join(bundles, name[1] + '.js')));
  } else {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(`<!doctype html><div id="app">${html}</div><script type="module" src="/${name[1]}.js"></script>`);
  }
});
const port = Number(process.env.WHAT_TOOL_ISLAND_PORT ?? 15401);
await new Promise((resolve, reject) => server.listen(port, '127.0.0.1', resolve).once('error', reject));
after(() => new Promise((resolve) => server.close(resolve)));

for (const engine of [chromium, webkit, firefox]) {
  test(engine.name(), async (t) => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    for (const bundle of ['esbuild', 'rollup', 'webpack']) {
      await t.test(bundle, async () => {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        try {
          await page.goto(`http://127.0.0.1:${port}/${bundle}`);
          await page.waitForFunction(() => window.result !== undefined, null, { timeout: 10000 });
          assert.deepEqual(await page.evaluate(() => window.result), {
            same: true, focused: true, value: 'typed before hydration',
          });
          assert.deepEqual(errors, []);
        } finally {
          await page.close();
        }
      });
    }
  });
}
