// `what dev` reloads the page when a file under src/ is saved: the client it
// injects opens the HMR socket, receives the update and reloads, in Chromium.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { chromiumLaunches } from '../../../test-utils/chromium.js';

const cli = resolve(import.meta.dirname, '../src/cli.js');
const canRun = await chromiumLaunches(chromium);
const page = (text) => `<!doctype html><html><head><link rel="icon" href="data:,"></head><body><p id="v">${text}</p></body></html>\n`;

function freePort() {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

test('what dev reloads the page when a source file is saved', { skip: !canRun && 'Chromium does not launch here', timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'what-cli-reload-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/index.html'), page('one'));
  const port = await freePort();
  const child = spawn(process.execPath, [cli, 'dev', '--port', String(port), '--host', '127.0.0.1'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(() => {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise((resolveUp, rejectUp) => {
    let out = '';
    const read = (data) => {
      out += data;
      if (/Local:/.test(out)) resolveUp();
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    child.once('exit', () => rejectUp(new Error(`what dev exited:\n${out}`)));
  });

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const tab = await browser.newPage();
  const errors = [];
  tab.on('pageerror', (error) => errors.push(error.message));
  const connected = tab.waitForEvent('console', (message) => message.text().includes('HMR connected'));
  await tab.goto(`http://127.0.0.1:${port}/`);
  await connected;

  const reloaded = tab.waitForEvent('load');
  writeFileSync(join(dir, 'src/index.html'), page('two'));
  await reloaded;
  assert.equal(await tab.textContent('#v'), 'two');
  assert.deepEqual(errors, []);
});
