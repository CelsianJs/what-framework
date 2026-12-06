import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, loadConfigFromFile } from 'vite';

const readme = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8');
const section = (name) => readme.split(`\n## ${name}\n`)[1].split('\n## ')[0];
const blocks = (text, lang) => [...text.matchAll(new RegExp('```' + lang + '\\n([\\s\\S]+?)```', 'g'))].map(([, content]) => content);

function project(t) {
  const dir = mkdtempSync(join(tmpdir(), 'what-readme-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(fileURLToPath(new URL('../../../node_modules/', import.meta.url)), join(dir, 'node_modules'), 'junction');
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}\n');
  return dir;
}

test('README Manual Setup builds from its documented files', async (t) => {
  const dir = project(t);
  const manual = section('Manual Setup');
  for (const [lang, file] of [['js', 'vite.config.js'], ['html', 'index.html'], ['jsx', 'main.jsx']]) {
    const [content] = blocks(manual, lang);
    if (content) writeFileSync(join(dir, file), content);
  }
  await build({ root: dir, logLevel: 'silent' });
  assert.match(readFileSync(join(dir, 'dist/index.html'), 'utf8'), /id="app"/);
});

test('README MCP Setup loads an actual Vite config with the bridge plugin', async (t) => {
  const dir = project(t);
  const [content] = blocks(section('MCP Setup'), 'js');
  assert.ok(content, 'MCP Setup contains a Vite config example');
  const configPath = join(dir, 'vite.config.js');
  writeFileSync(configPath, content);
  const { config } = await loadConfigFromFile({ command: 'serve', mode: 'development' }, configPath);
  assert.ok(config.plugins.some(({ name }) => name.startsWith('what-devtools-mcp')));
});
