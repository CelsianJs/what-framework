import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { build, createServer } from 'vite';
import what from '../src/vite-plugin.js';

const repo = path.resolve(import.meta.dirname, '../../..');

async function fixture(t, setup) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'what-dependency-jsx-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'package.json'), '{"name":"fixture","type":"module"}');
  await fs.writeFile(path.join(root, 'index.html'), '<script type="module" src="/entry.js"></script>');
  await fs.writeFile(path.join(root, 'entry.js'), "import Element from 'widget'; window.widget = Element;");
  const installed = path.join(root, 'node_modules', 'widget');
  const dependency = setup.linked ? path.join(root, 'linked') : installed;
  const file = `index.${setup.extension ?? 'jsx'}`;
  await fs.mkdir(dependency, { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules'), { recursive: true });
  await fs.symlink(path.join(repo, 'packages', 'what'), path.join(root, 'node_modules', 'what-framework'), 'dir');
  await fs.symlink(path.join(repo, 'packages', 'core'), path.join(root, 'node_modules', 'what-core'), 'dir');
  await fs.writeFile(path.join(dependency, 'package.json'), JSON.stringify({
    name: 'widget', type: 'module', exports: './' + file, ...setup.manifest,
  }));
  await fs.writeFile(path.join(dependency, file), setup.source ?? 'export default function Widget() { return <b>widget</b>; }');
  if (setup.linked) {
    await fs.symlink(dependency, installed, 'dir');
  }
  return {
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [what({ prodBundles: false, compileDependencies: setup.optIn })],
    resolve: { preserveSymlinks: setup.linked },
    build: { write: false, minify: false, rollupOptions: { input: path.join(root, 'entry.js') } },
  };
}

test('Vite compiles a linked dependency that declares What with preserveSymlinks enabled', async (t) => {
  const config = await fixture(t, {
    linked: true, extension: 'tsx', manifest: { peerDependencies: { 'what-core': '^0.15.0' } },
    source: 'export default function Widget(): unknown { return <b>widget</b>; }',
  });
  const { output } = await build(config);
  assert.match(output[0].code, /"<b>widget"/);
  assert.doesNotMatch(output[0].code, /: unknown/);
  const server = await createServer({ ...config, server: { middlewareMode: true, ws: false } });
  t.after(() => server.close());
  const compiled = await server.transformRequest('/node_modules/widget/index.tsx');
  assert.match(compiled.code, /"<b>widget"/);
});

test('Vite compiles JSX inside a .js dependency file that declares what-framework', async (t) => {
  const config = await fixture(t, { extension: 'js', manifest: { dependencies: { 'what-framework': '^0.15.0' } } });
  const { output } = await build(config);
  assert.match(output[0].code, /"<b>widget"/);
  const server = await createServer({ ...config, server: { middlewareMode: true, ws: false } });
  t.after(() => server.close());
  const entry = await server.transformRequest('/entry.js');
  const widget = /from "([^"]+)"/.exec(entry.code)?.[1];
  assert.ok(widget);
  const compiled = await server.transformRequest(widget);
  assert.match(compiled.code, /"<b>widget"/);
});

test('Vite names compileDependencies when a dependency publishes JSX without declaring What', async (t) => {
  const config = await fixture(t, {});
  await assert.rejects(build(config), (error) => /ERR_DEPENDENCY_JSX/.test(error.message) && /compileDependencies/.test(error.message));
});

test('Vite retains compileDependencies for packages that omit their runtime', async (t) => {
  const config = await fixture(t, { optIn: /\/widget\// });
  const { output } = await build(config);
  assert.match(output[0].code, /"<b>widget"/);
});

test('Vite ignores angle brackets in strings in a dependency without JSX', async (t) => {
  const config = await fixture(t, { source: 'export default "<b>widget</b>";' });
  const { output } = await build(config);
  assert.match(output[0].code, /<b>widget<\/b>/);
});
