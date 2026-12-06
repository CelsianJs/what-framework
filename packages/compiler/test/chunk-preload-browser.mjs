// Run with WHAT_TOOL_CHUNK_PORT=15402 node --test packages/compiler/test/chunk-preload-browser.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, test } from 'node:test';
import { build } from 'vite';
import { chromium, webkit, firefox } from 'playwright';
import what from '../src/vite-plugin.js';

const repo = path.resolve(import.meta.dirname, '../../..');
const root = await fs.mkdtemp(path.join(repo, '.tool-preload-'));
after(() => fs.rm(root, { recursive: true, force: true }));
for (const [name, body] of Object.entries({
  'index.html': '<main></main><script type="module" src="/entry.js"></script>',
  'entry.js': `import { lazy, mount } from 'what-framework';
    const Page = lazy(() => import('./chapter.js'));
    window.load = async () => {
      const start = performance.now();
      await Page._load(false);
      try {
        const root = document.querySelector('main');
        mount(Page({}), root);
        return { value: root.textContent, ms: performance.now() - start };
      } catch (error) {
        return { value: null, ms: performance.now() - start, error: String(error) };
      }
    };`,
  'chapter.js': "import { text } from './leaf.js'; export default () => text;",
  'leaf.js': "export const text = 'chapter loaded';",
})) await fs.writeFile(path.join(root, name), body);

const configs = new Map([
  ['default', undefined],
  ['disabled', false],
  ['without-target', { resolveDependencies: (file, dependencies, { hostType }) => (
    hostType === 'js' ? dependencies.filter((dep) => dep !== file) : dependencies
  ) }],
]);

for (const [name, modulePreload] of configs) {
  await build({
    root, configFile: false, logLevel: 'silent', base: `/${name}/`,
    plugins: [what()],
    build: {
      outDir: path.join(root, name), modulePreload,
      rolldownOptions: { output: { codeSplitting: { groups: [{ name: 'leaf', test: /\/leaf\.js$/ }] } } },
    },
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (!/^\/(?:default|disabled|without-target)\/(?:assets\/[\w.-]+\.js)?$/.test(url.pathname)) {
    res.writeHead(404).end();
    return;
  }
  const filename = path.join(root, url.pathname, url.pathname.endsWith('/') ? 'index.html' : '');
  try {
    const content = await fs.readFile(filename);
    res.writeHead(200, {
      'Content-Type': filename.endsWith('.js') ? 'text/javascript' : 'text/html',
      'Cache-Control': 'no-store',
    }).end(content);
  } catch {
    res.writeHead(404).end();
  }
});
const port = Number(process.env.WHAT_TOOL_CHUNK_PORT ?? 15402);
await new Promise((resolve, reject) => server.listen(port, '127.0.0.1', resolve).once('error', reject));
after(() => new Promise((resolve) => server.close(resolve)));

const sampleCount = Number(process.env.WHAT_TOOL_CHUNK_SAMPLES ?? 3);
const delay = 100;
for (const engine of [chromium, webkit, firefox]) {
  test(engine.name(), async (t) => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    for (const config of configs.keys()) {
      await t.test(config, async () => {
        for (const failedChunk of [null, 'chapter', 'leaf']) {
          const durations = [];
          const requests = [];
          for (let sample = 0; sample < sampleCount; sample++) {
            const page = await browser.newPage();
            let failing = failedChunk !== null;
            const fetched = new Map();
            try {
              await page.route(/\/(?:chapter|leaf)-[\w-]+\.js$/, async (route) => {
                const name = /\/(chapter|leaf)-/.exec(route.request().url())[1];
                fetched.set(name, (fetched.get(name) ?? 0) + 1);
                if (failing && name === failedChunk) await route.abort();
                else {
                  await new Promise((resolve) => setTimeout(resolve, delay));
                  await route.continue();
                }
              });
              await page.goto(`http://127.0.0.1:${port}/${config}/`);
              await page.waitForFunction(() => window.load !== undefined);
              if (failing) {
                const first = await page.evaluate(() => window.load());
                assert.equal(first.value, null);
                failing = false;
                fetched.clear();
              }
              const result = await page.evaluate(() => window.load());
              durations.push(Math.round(result.ms));
              requests.push(failedChunk === null ? [...fetched.values()].join('+') : fetched.get(failedChunk) ?? 0);
              const blocked = engine === webkit && (
                (config === 'default' && failedChunk === 'chapter') || failedChunk === 'leaf'
              );
              assert.equal(result.value, blocked ? null : 'chapter loaded', `${failedChunk ?? 'healthy'}: ${JSON.stringify(result)}`);
            } finally {
              await page.close();
            }
          }
          console.log(`${engine.name()} ${config} ${failedChunk ?? 'healthy'}: ${durations.join(',')} ms, requests ${requests.join(',')}`);
        }
      });
    }
  });
}
