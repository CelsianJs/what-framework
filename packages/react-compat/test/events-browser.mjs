import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';
import { chromium, firefox, webkit } from 'playwright';

const fixture = fileURLToPath(new URL('./fixtures/matrix/', import.meta.url));
const compat = (name) => fileURLToPath(new URL('../src/' + name + '.js', import.meta.url));

// Use the real MUI Portal and ClickAwayListener from the matrix fixture, with
// the fixture's React build as a control in each browser.
const app = `
  import { createElement as h } from 'react';
  import { createRoot } from 'react-dom/client';
  import { flushSync } from 'react-dom';
  import ClickAwayListener from '@mui/material/ClickAwayListener';
  import Portal from '@mui/material/Portal';

  const seen = window.seen = [];
  const portal = document.getElementById('portal');
  function App() {
    return h(ClickAwayListener, { onClickAway: () => seen.push('away') },
      h('section', { onClickCapture: () => seen.push('capture'), onClick: () => seen.push('bubble') },
        h(Portal, { container: () => portal },
          h('div', null,
            h('button', { id: 'inside', onClick: () => seen.push('inside') }, 'Inside'),
            h('button', { id: 'stop', onClick: (e) => { seen.push('stop'); e.stopPropagation(); } }, 'Stop')))));
  }
  const root = createRoot(document.getElementById('root'));
  flushSync(() => root.render(h(App)));
`;

async function bundle(framework) {
  const result = await build({
    stdin: { contents: app, resolveDir: fixture },
    bundle: true,
    write: false,
    define: { 'process.env.NODE_ENV': '"production"' },
    plugins: framework === 'compat' ? [{
      name: 'what-react-entries',
      setup(builder) {
        builder.onResolve({ filter: /^(react|react-dom(?:\/client)?)$/ }, ({ path }) => ({
          path: compat(path === 'react' ? 'index' : 'dom'),
        }));
      },
    }] : [],
  });
  return result.outputFiles[0].text;
}

const apps = {};
for (const framework of ['react', 'compat']) apps[framework] = await bundle(framework);

for (const engine of [chromium, webkit, firefox]) {
  test(engine.name(), async () => {
    const browser = await engine.launch();
    try {
      for (const [framework, content] of Object.entries(apps)) {
        const page = await browser.newPage();
        const errors = [];
        page.on('pageerror', (error) => errors.push(error));
        try {
          await page.setContent('<div id="root"></div><div id="portal"></div><button id="outside">Outside</button>');
          await page.addScriptTag({ content });
          await page.locator('#inside').waitFor();
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          await page.locator('#portal').evaluate((el) => el.addEventListener('click', () => window.seen.push('portal container')));
          await page.locator('#inside').click();
          await page.locator('#outside').click();
          await page.locator('#stop').evaluate((el) => el.addEventListener('click', () => window.seen.push('native target')));
          await page.locator('#stop').click();
          assert.deepEqual(await page.evaluate(() => window.seen), [
            'capture', 'inside', 'bubble', 'portal container',
            'away',
            'capture', 'native target', 'stop', 'portal container',
          ], framework);
          assert.deepEqual(errors, [], framework);
        } finally {
          await page.close();
        }
      }
    } finally {
      await browser.close();
    }
  });
}
