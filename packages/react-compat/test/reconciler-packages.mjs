// Renderers built on react-reconciler, run on real React (the control: a
// check that fails there is a fixture bug) and on what-react:
//
//   node    ink through ink-testing-library, @react-pdf/renderer's
//           renderToBuffer, react-three-fiber through
//           @react-three/test-renderer (test/fixtures/reconciler/*.mjs, run
//           by run-one.mjs: packages resolve as a bundler resolves them)
//   browser a page with a react-three-fiber <Canvas> (real WebGL), driven
//           in headless Chromium (test/fixtures/reconciler/browser): a Vite
//           production build, and Vite's dev server, which pre-bundles
//           react-three-fiber (what-react: reactCompat())
//
//   node packages/react-compat/test/reconciler-packages.mjs [--only=ink,pdf,three,browser]
//
// The build is served on WHAT_RECON_PORT, the dev server on the port after
// it (default: any free port). Exit code
// 0 when every check passes on both. Dependencies: npm ci in
// test/fixtures/reconciler.
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const fixture = path.join(here, 'fixtures/reconciler');
const require = createRequire(path.join(repo, 'package.json'));
const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const only = onlyArg ? onlyArg.slice('--only='.length).split(',') : ['ink', 'pdf', 'three', 'browser'];

if (!fs.existsSync(path.join(fixture, 'node_modules', 'react-reconciler'))) {
  console.log(`Install the fixture first: npm ci --prefix ${path.relative(process.cwd(), fixture)}`);
  process.exit(2);
}

let failed = 0;
const report = (runtime, name, ok, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${runtime.padEnd(16)} ${name}${detail ? `\n${detail}` : ''}`);
};

// ---- Node ----

for (const spec of ['ink', 'pdf', 'three'].filter((s) => only.includes(s))) {
  for (const runtime of ['react', 'what-react']) {
    const args = ['run-one.mjs', ...(runtime === 'what-react' ? ['--what-react'] : []), `${spec}.mjs`];
    const run = spawnSync(process.execPath, args, { cwd: fixture, encoding: 'utf8', timeout: 120000 });
    const lines = `${run.stdout}`.split('\n').filter((l) => /^(ok|FAIL) /.test(l));
    if (lines.length === 0) report(runtime, spec, false, `${run.stdout}\n${run.stderr}`.trim().split('\n').slice(-15).join('\n'));
    for (const line of lines) {
      const ok = line.startsWith('ok');
      const name = line.replace(/^(ok|FAIL)\s+/, '');
      const detail = ok ? '' : run.stdout.slice(run.stdout.indexOf(line) + line.length).split('\n').filter((l) => l.startsWith('     ')).slice(0, 10).join('\n');
      report(runtime, name, ok, detail);
    }
  }
}

// ---- Chromium ----

if (only.includes('browser')) {
  const { build, createServer } = await import(require.resolve('vite'));
  const { reactCompat } = await import(path.join(repo, 'packages/react-compat/src/vite-plugin.js'));
  const playwright = require('playwright');
  const core = path.join(repo, 'packages/core/src');
  const out = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'what-react-reconciler-')));
  const port = Number(process.env.WHAT_RECON_PORT || 0);
  const browser = await playwright.chromium.launch();
  const config = (runtime) => ({
    configFile: false, root: path.join(fixture, 'browser'), base: './', logLevel: 'error',
    plugins: runtime === 'what-react' ? [reactCompat()] : [],
    resolve: runtime === 'what-react' ? {
      alias: [
        { find: /^what-(framework|core)\/render$/, replacement: path.join(core, 'render.js') },
        { find: /^what-core\/internal$/, replacement: path.join(core, 'entries/internal.js') },
        { find: /^what-(framework|core)$/, replacement: path.join(core, 'index.js') },
      ],
    } : {},
  });
  try {
    for (const runtime of ['react', 'what-react']) {
      const dist = path.join(out, runtime);
      await build({ ...config(runtime), mode: 'production', build: { outDir: dist, modulePreload: false, chunkSizeWarningLimit: 4000 } });
      const server = http.createServer((req, res) => {
        const file = path.join(dist, decodeURIComponent(new URL(req.url, 'http://x').pathname));
        const target = !file.startsWith(dist) || !fs.existsSync(file) || fs.statSync(file).isDirectory() ? path.join(dist, 'index.html') : file;
        res.setHeader('content-type', target.endsWith('.js') ? 'text/javascript' : 'text/html');
        res.end(fs.readFileSync(target));
      });
      await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
      try {
        await checkPage(browser, `http://127.0.0.1:${/** @type {any} */ (server.address()).port}/`, `${runtime} build`);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
      const dev = await createServer({ ...config(runtime), cacheDir: path.join(out, `vite-${runtime}`), server: { port: port === 0 ? 0 : port + 1, strictPort: port !== 0, host: '127.0.0.1', hmr: false } });
      await dev.listen();
      try {
        await checkPage(browser, `http://127.0.0.1:${/** @type {any} */ (dev.httpServer.address()).port}/`, `${runtime} dev`);
      } finally {
        await dev.close();
      }
    }
  } finally {
    await browser.close();
    fs.rmSync(out, { recursive: true, force: true });
  }
}

async function checkPage(browser, url, runtime) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  // The center pixel of the scene's WebGL canvas.
  const scenePixel = () => page.evaluate(async () => {
    const canvas = document.querySelector('#scene canvas');
    const image = new Image();
    image.src = canvas.toDataURL();
    await image.decode();
    const copy = document.createElement('canvas');
    copy.width = canvas.width;
    copy.height = canvas.height;
    const ctx = copy.getContext('2d');
    ctx.drawImage(image, 0, 0);
    return [...ctx.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data.slice(0, 3)].join(',');
  });
  const step = async (name, fn) => {
    try {
      await fn();
      report(runtime, name, true);
    } catch (error) {
      report(runtime, name, false, `     ${String(error.message || error).split('\n').slice(0, 6).join('\n     ')}${errors.length ? `\n     page errors: ${errors.slice(0, 3).join(' | ')}` : ''}`);
    }
  };
  try {
    await page.goto(url);
    await step('react-three-fiber <Canvas> renders with WebGL, useFrame runs, the ref is the three.js mesh', async () => {
      await page.waitForFunction(() => window.frames > 3 && document.querySelector('#scene canvas') !== null, null, { timeout: 15000 });
      await page.waitForFunction(() => window.meshIsObject === true, null, { timeout: 5000 });
      const pixel = await scenePixel();
      if (pixel !== '255,0,0') throw new Error(`scene center ${pixel}, expected the red the context gives`);
    });
    await step('a DOM context change crosses into the renderer\'s root (its-fine)', async () => {
      await page.click('#green');
      let scene = '';
      for (let i = 0; i < 50 && scene !== '0,255,0'; i++) {
        await page.waitForTimeout(50);
        scene = await scenePixel();
      }
      if (scene !== '0,255,0') throw new Error(`scene ${scene}, expected green`);
    });
    await step('a click on the mesh reaches its onClick (react-three-fiber events) and sets state in the scene', async () => {
      const box = await page.locator('#scene canvas').boundingBox();
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      let scene = '';
      for (let i = 0; i < 50 && scene !== '255,255,255'; i++) {
        await page.waitForTimeout(50);
        scene = await scenePixel();
      }
      if (scene !== '255,255,255') throw new Error(`scene ${scene}, expected white`);
    });
    await step('no page errors', async () => {
      if (errors.length > 0) throw new Error(errors.slice(0, 5).join('\n'));
    });
  } finally {
    await page.close();
  }
}

console.log(failed === 0 ? '\nreconciler packages: every check passes on React and on what-react' : `\nreconciler packages: ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
