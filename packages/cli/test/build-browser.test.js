// `what build` with its default content hashing writes a page that runs: the
// built dist/ is served as a static host serves it (a missing file is a 404)
// and loaded in Chromium, WebKit and Firefox (where they launch). The app
// imports modules by relative paths from nested directories, two of its
// modules import each other, one is loaded with import(), and its code holds
// what the minifier must keep (a regular expression after an `if` head holding
// `//`, a template holding `//`).

import { describe, it, before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import { chromiumLaunches } from '../../../test-utils/chromium.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const cli = resolve(repoRoot, 'packages/cli/src/cli.js');

const APP = {
  'index.html': '<!doctype html>\n<html>\n<head><link rel="icon" href="data:,"><link rel="modulepreload" href="lib/format.js"></head>\n<body>\n<div id="app"></div>\n<script type="module" src="./main.js"></script>\n</body>\n</html>\n',
  'main.js': [
    "import { mount, h, signal } from 'what-framework';",
    "import { label } from './label.js';",
    "import { format } from './lib/format.js';",
    "import { ping } from './cycle/a.js';",
    'const count = signal(2);',
    'function App() {',
    "  return h('main', null,",
    "    h('p', { id: 'out' }, () => format(count())),",
    "    h('p', { id: 'label' }, label),",
    "    h('p', { id: 'cycle' }, ping(3)),",
    "    h('p', { id: 'lazy' }),",
    "    h('button', { id: 'inc', onClick: () => count.set(count() + 1) }, 'inc'));",
    '}',
    "mount(h(App), '#app');",
    "import('./lazy.js').then((m) => { document.getElementById('lazy').textContent = m.lazy; });",
    '',
  ].join('\n'),
  'label.js': "export const label = 'hello';\n",
  'lib/format.js': [
    "import { label } from '../label.js';",
    'export function format(n) {',
    "  let shown = 'count: ' + n + ' / ' + n * 2;",
    "  if (label) /^https?:\\/\\//.test('http://x') && (shown += ' // not a comment');",
    '  return shown;',
    '}',
    '',
  ].join('\n'),
  'cycle/a.js': "import { pong } from './b.js';\nexport function ping(n) { return n === 0 ? 'done' : pong(n - 1); }\n",
  'cycle/b.js': "import { ping } from './a.js';\nexport function pong(n) { return n === 0 ? 'done' : ping(n - 1); }\n",
  'lazy.js': 'export const lazy = `loaded // lazily`;\n',
};

function writeApp(dir, files) {
  for (const [file, code] of Object.entries(files)) {
    mkdirSync(join(dir, 'src', file, '..'), { recursive: true });
    writeFileSync(join(dir, 'src', file), code);
  }
}

function build(dir) {
  const result = spawnSync(process.execPath, [cli, 'build'], { cwd: dir, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return JSON.parse(readFileSync(join(dir, 'dist/manifest.json'), 'utf8'));
}

async function launches(type) {
  if (type === chromium) return chromiumLaunches(chromium);
  try {
    await (await type.launch()).close();
    return true;
  } catch {
    return false;
  }
}

describe('what build: the hashed page runs', () => {
  let dir;
  let server;
  let origin;
  let manifest;
  const missing = [];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'what-cli-hashed-'));
    writeApp(dir, APP);
    manifest = build(dir);
    const dist = join(dir, 'dist');
    server = createServer((req, res) => {
      let file = join(dist, decodeURIComponent(new URL(req.url, 'http://x').pathname));
      if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html');
      if (!file.startsWith(dist) || !existsSync(file)) {
        missing.push(req.url);
        res.writeHead(404).end();
        return;
      }
      const type = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript' }[extname(file)];
      res.writeHead(200, { 'content-type': type || 'application/octet-stream' }).end(readFileSync(file));
    });
    await new Promise((done) => server.listen(0, '127.0.0.1', done));
    origin = `http://127.0.0.1:${server.address().port}`;
  });

  after(() => {
    server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('hashes every module but index files and points the page at the hashed entry', () => {
    assert.deepEqual(Object.keys(manifest).sort(), ['cycle/a.js', 'cycle/b.js', 'label.js', 'lazy.js', 'lib/format.js', 'main.js']);
    for (const [file, hashed] of Object.entries(manifest)) {
      assert.match(hashed, new RegExp(`^${file.replace(/\.js$/, '')}\\.[0-9a-f]{8}\\.js$`));
      assert.ok(existsSync(join(dir, 'dist', hashed)), `${hashed} is written`);
      assert.ok(!existsSync(join(dir, 'dist', file)), `${file} is not written under its source name`);
    }
    const html = readFileSync(join(dir, 'dist/index.html'), 'utf8');
    assert.ok(html.includes(`src="./${manifest['main.js']}"`), html);
    assert.ok(html.includes(`href="${manifest['lib/format.js']}"`), html);
    const format = readFileSync(join(dir, 'dist', manifest['lib/format.js']), 'utf8');
    assert.ok(format.includes(`from '../${manifest['label.js']}'`), format);
    const files = readdirSync(join(dir, 'dist'), { recursive: true }).filter((f) => /\.js$/.test(f) && !f.startsWith('@what'));
    assert.deepEqual(files.sort(), Object.values(manifest).sort());
  });

  for (const type of [chromium, webkit, firefox]) {
    it(`renders and updates in ${type.name()}`, async (t) => {
      if (!(await launches(type))) {
        t.skip(`${type.name()} does not launch here`);
        return;
      }
      missing.length = 0;
      const browser = await type.launch();
      try {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', (e) => errors.push(String(e)));
        await page.goto(`${origin}/`);
        await page.waitForFunction(() => document.getElementById('lazy')?.textContent !== '');
        const read = () => page.evaluate(() => ['out', 'label', 'cycle', 'lazy'].map((id) => document.getElementById(id)?.textContent ?? null));
        assert.deepEqual(await read(), ['count: 2 / 4 // not a comment', 'hello', 'done', 'loaded // lazily']);
        await page.click('#inc');
        await page.waitForFunction(() => document.getElementById('out').textContent.startsWith('count: 3'));
        assert.equal((await read())[0], 'count: 3 / 6 // not a comment');
        assert.deepEqual(errors, []);
        assert.deepEqual(missing, []);
      } finally {
        await browser.close();
      }
    });
  }
});

test('what build renames a module when a module it imports changes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'what-cli-hash-order-'));
  try {
    const files = { 'main.js': "import { label } from './label.js';\nconsole.log(label);\n", 'label.js': "export const label = 'one';\n", 'other.js': 'export const other = 1;\n' };
    writeApp(dir, files);
    const first = build(dir);
    writeApp(dir, { ...files, 'label.js': "export const label = 'two';\n" });
    rmSync(join(dir, 'dist'), { recursive: true, force: true });
    const second = build(dir);
    assert.notEqual(second['label.js'], first['label.js']);
    assert.notEqual(second['main.js'], first['main.js'], 'main.js imports the renamed label.js, so its own name changes');
    assert.equal(second['other.js'], first['other.js']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
