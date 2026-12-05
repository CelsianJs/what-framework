import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import { createServer, preview } from 'vite';

const mode = process.argv[2];
const browserName = process.argv[3];
const browserType = { chromium, firefox, webkit }[browserName];
if (!['dev', 'preview'].includes(mode) || !browserType) {
  throw new Error('Usage: node sites/playground/scripts/test-preview.mjs <dev|preview> <chromium|firefox|webkit>');
}

process.chdir(resolve(import.meta.dirname, '..'));
const cacheDir = await mkdtemp(resolve(tmpdir(), 'what-playground-vite-'));
const listen = { host: '127.0.0.1', port: 0 };
let nativeRequests = 0;
function watchNativeFormRequests(server) {
  server.middlewares.use('/__preview-form-result', (_req, res) => {
    nativeRequests++;
    res.end('Form received');
  });
}

const config = {
  cacheDir,
  plugins: [{
    name: 'preview-test-form-endpoint',
    configureServer: watchNativeFormRequests,
    configurePreviewServer: watchNativeFormRequests,
  }],
};
let server;
const fixture = `import { mount, signal } from 'what-framework';
console.info('Local fixture', { ready: true });
const count = signal(0);
function App() {
  return <button onClick={() => count(count() + 1)}>Local clicks {count()}</button>;
}
mount(<App />, '#app');`;
const formFixture = (action) => `import { mount, signal } from 'what-framework';
const handled = signal(0);
const blocked = signal(0);
window.addEventListener('securitypolicyviolation', (event) => {
  if (event.effectiveDirective === 'form-action') blocked(blocked() + 1);
});
function Forms() {
  return <div>
    <form action=${JSON.stringify(action)} method="post" onSubmit={(event) => {
      event.preventDefault();
      handled(handled() + 1);
    }}>
      <label>Local name <input name="name" value="Example" /></label>
      <button type="submit">Handle locally</button>
    </form>
    <p>Handled {handled()}</p>
    <form action=${JSON.stringify(action)} method="post">
      <label>Native name <input name="name" value="Example" /></label>
      <button type="submit">Submit natively</button>
    </form>
    <p>Blocked {blocked()}</p>
  </div>;
}
mount(<Forms />, '#app');`;

async function frameConfigured(page) {
  const frame = page.locator('#preview-container iframe');
  await frame.waitFor({ state: 'attached' });
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts allow-forms');
  assert.equal(await frame.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(await frame.evaluate((element) => element.contentDocument === null), true);
}

let browser;
try {
  server = mode === 'dev'
    ? await createServer({ ...config, server: listen })
    : await preview({ ...config, preview: listen });
  if (mode === 'dev') await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  const fixtureLink = `${origin}/#${Buffer.from(fixture).toString('base64')}`;
  const hostRoot = await fetch(origin, { headers: { Origin: 'null' } });
  assert.notEqual(hostRoot.headers.get('access-control-allow-origin'), '*');
  const vendorDir = mode === 'dev' ? 'public/vendor' : 'dist/vendor';
  const vendorFiles = await readdir(vendorDir);
  assert.ok(vendorFiles.includes('what-framework.js') && vendorFiles.includes('what-framework-render.js'));
  assert.ok(vendorFiles.some((file) => file.startsWith('chunk-')));
  for (const file of vendorFiles) {
    const response = await fetch(`${origin}/vendor/${file}`, { headers: { Origin: 'null' } });
    assert.equal(response.status, 200, file);
    assert.equal(response.headers.get('access-control-allow-origin'), '*', file);
    assert.equal(response.headers.get('access-control-allow-credentials'), null, file);
  }
  const vercel = JSON.parse(await readFile('vercel.json', 'utf8'));
  assert.ok(vercel.headers.every((rule) => rule.source.startsWith('/vendor/')));
  assert.ok(vercel.headers.some((rule) => rule.headers.some((header) =>
    header.key === 'Access-Control-Allow-Origin' && header.value === '*')));

  browser = await browserType.launch();
  const page = await browser.newPage();
  if (process.env.PREVIEW_DIAGNOSTICS) {
    page.on('console', (msg) => console.log('browser:', msg.type(), msg.text()));
    page.on('pageerror', (err) => console.log('browser error:', err.message));
  }
  page.setDefaultTimeout(12000);
  // Intercept network URLs only. WebKit also routes in-frame blob modules.
  await page.route(/^https?:\/\//, (route) => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  const previewFrame = page.frameLocator('#preview-container iframe');
  const editor = page.locator('.cm-content');
  let workerCount = 0;
  page.on('worker', () => workerCount++);
  await page.goto(fixtureLink);
  await page.getByText('Native form submissions disabled', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Run shared code' }).waitFor();
  assert.match(await editor.textContent(), /Local fixture/);
  assert.equal(await page.locator('#btn-run').isDisabled(), true);
  await editor.press('Control+s');
  await editor.press('Meta+s');
  await editor.fill(fixture.replace('Local clicks', 'Edited clicks'));
  await page.locator('#btn-compiled').click();
  assert.match(await page.locator('#compiled-container code').textContent(), /Run shared code/);
  await new Promise((resolve) => setTimeout(resolve, 650));
  assert.equal(await page.locator('#preview-container iframe').count(), 0);
  assert.equal(workerCount, 0);

  await page.getByRole('button', { name: 'Run shared code' }).click();
  await previewFrame.getByRole('button', { name: 'Edited clicks 0' }).click();
  await previewFrame.getByRole('button', { name: 'Edited clicks 1' }).waitFor();
  await page.locator('.console-info').getByText(/Local fixture/).waitFor();
  assert.match(await page.locator('#compiled-container code').textContent(), /what-framework\/render/);
  await page.locator('#btn-compiled').click();

  await editor.fill(fixture.replace('Local clicks', 'Auto clicks'));
  await previewFrame.getByRole('button', { name: 'Auto clicks 0' }).waitFor();
  await editor.fill(formFixture(`${origin}/__preview-form-result`));
  await previewFrame.getByRole('textbox', { name: 'Local name' }).press('Enter');
  await previewFrame.getByText('Handled 1', { exact: true }).waitFor();
  await previewFrame.getByRole('button', { name: 'Handle locally' }).click();
  await previewFrame.getByText('Handled 2', { exact: true }).waitFor();
  await previewFrame.getByText('Blocked 0', { exact: true }).waitFor();
  assert.equal(nativeRequests, 0);

  await previewFrame.getByRole('textbox', { name: 'Native name' }).press('Enter');
  await previewFrame.getByText('Blocked 1', { exact: true }).waitFor();
  await previewFrame.getByRole('button', { name: 'Submit natively' }).click();
  await previewFrame.getByText('Blocked 2', { exact: true }).waitFor();
  assert.equal(nativeRequests, 0);
  await frameConfigured(page);
  console.log(`${mode} ${browserName}: Enter and button invoked local handlers and CSP blocked native form requests`);

  await editor.fill('const example = <div>');
  await previewFrame.getByText(/Compile Error/).waitFor();
  await page.locator('.console-error').getByText(/Compile error/).waitFor();
  await frameConfigured(page);

  await editor.fill("throw new Error('Plain example diagnostic');");
  await previewFrame.getByText('Plain example diagnostic', { exact: false }).waitFor();
  await page.locator('.console-error').getByText(/Plain example diagnostic/).waitFor();
  await editor.fill("Promise.reject(new Error('Plain promise diagnostic'));");
  await previewFrame.getByText('Plain promise diagnostic', { exact: true }).waitFor();
  await page.locator('.console-error').getByText(/Plain promise diagnostic/).waitFor();
  await editor.fill("import 'missing-preview-fixture-module';");
  const importDiagnostic = /Failed to load module|missing-preview-fixture-module/;
  await previewFrame.locator('.playground-error').getByText(importDiagnostic).waitFor();
  await page.locator('.console-error').getByText(importDiagnostic).waitFor();

  await page.goto(origin + '/?default-example');
  await previewFrame.getByRole('heading', { name: 'Hello, World!' }).waitFor();
  await frameConfigured(page);
  await page.evaluate((hash) => { location.hash = hash; }, new URL(fixtureLink).hash);
  await page.getByRole('button', { name: 'Run shared code' }).waitFor();
  assert.equal(await page.locator('#preview-container iframe').count(), 0);
  await page.locator('#btn-reset').click();
  await previewFrame.getByRole('heading', { name: 'Hello, World!' }).waitFor();
  await page.goto(fixtureLink);
  await page.getByRole('button', { name: 'Run shared code' }).waitFor();
  await page.locator('#example-selector').selectOption('counter');
  await previewFrame.getByRole('heading', { name: 'Counter' }).waitFor();
  const selector = page.locator('#example-selector');
  const examples = await selector.locator('option').evaluateAll((options) => options.map((option) => option.value));
  for (const id of examples.filter((id) => id !== 'counter')) {
    const previous = await page.locator('#preview-container iframe').elementHandle();
    await selector.selectOption(id);
    await page.waitForFunction((frame) => !frame.isConnected, previous);
    await previewFrame.locator('#app > *').first().waitFor({ state: 'attached' });
    assert.equal(await previewFrame.locator('.playground-error').count(), 0, id);
    await previous.dispose();
  }
  console.log(`${mode} ${browserName}: all ${examples.length} built-in examples rendered`);
  console.log(`${mode} ${browserName}: asset headers, isolated frame, consent, edits, console, diagnostics, and built-in recovery passed`);
} finally {
  await browser?.close();
  if (server && mode === 'dev') await server.close();
  else if (server) await new Promise((resolve) => server.httpServer.close(resolve));
  await rm(cacheDir, { recursive: true, force: true });
}
