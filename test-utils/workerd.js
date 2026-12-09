// Run a Vura Function bundle in workerd, the Cloudflare Workers runtime, set
// up the way Vura uploads it to Workers for Platforms
// (vura-platform apps/api/src/services/wfp-client.ts uploadUserWorker):
//   - index.js is the main module, and every sibling .js/.mjs/.json/.wasm
//     module beside it is uploaded with it (loadFunctionBundle);
//   - nodejs_compat is on, at the newest compatibility date the runtime
//     supports (the platform uses the upload day's date);
//   - each environment variable is a text binding (the platform uploads them
//     as secret_text, which a Worker reads the same way: on `env`, and on
//     process.env through nodejs_compat).
//
// Several services can run the same bundle with different env, each on its
// own port. workerd picks free ports and reports them on a control pipe, so
// nothing here races another test for a port.

import { spawn } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);

const MODULE_TYPES = { '.js': 'esModule', '.mjs': 'esModule', '.json': 'json', '.wasm': 'wasm' };

/** A Cap'n Proto text string: the values these tests pass are plain ASCII. */
function capnpString(value) {
  const text = String(value);
  if (!/^[\x20-\x7e]*$/.test(text) || /["\\]/.test(text)) {
    throw new Error(`workerd test helper: ${JSON.stringify(text)} is not a plain ASCII value`);
  }
  return `"${text}"`;
}

/**
 * @param {string} functionDir  a directory like dist/functions/_ holding index.js
 * @param {Record<string, { env?: Record<string, string> }>} services  service name -> its env
 * @returns {Promise<{ url: (service: string) => string, logs: () => string, stop: () => Promise<void> }>}
 */
export async function startWorkerd(functionDir, services) {
  const workerd = require('workerd');
  const binary = workerd.default;
  const compatibilityDate = workerd.compatibilityDate;

  const dir = resolve(functionDir);
  const files = (await readdir(dir)).filter((f) => Object.hasOwn(MODULE_TYPES, f.slice(f.lastIndexOf('.'))));
  if (!files.includes('index.js')) throw new Error(`workerd test helper: ${dir} has no index.js`);
  // The main module first, as the upload's main_module.
  files.sort((a, b) => (a === 'index.js' ? -1 : b === 'index.js' ? 1 : a.localeCompare(b)));
  // The uploaded files alone, copied beside the config: workerd embeds a
  // module by a path relative to the config file.
  const configDir = await mkdtemp(join(tmpdir(), 'what-workerd-'));
  await mkdir(join(configDir, 'bundle'));
  for (const f of files) await copyFile(join(dir, f), join(configDir, 'bundle', f));
  const modules = files
    .map((f) => `(name = ${capnpString(f)}, ${MODULE_TYPES[f.slice(f.lastIndexOf('.'))]} = embed ${capnpString(`bundle/${f}`)})`)
    .join(', ');

  const names = Object.keys(services);
  // Cap'n Proto constant names: camelCase, so the service name stays out of them.
  const worker = (i) => `worker${i}`;
  const config = [
    'using Workerd = import "/workerd/workerd.capnp";',
    'const config :Workerd.Config = (',
    `  services = [ ${names.map((n, i) => `(name = ${capnpString(n)}, worker = .${worker(i)})`).join(', ')} ],`,
    `  sockets = [ ${names.map((n) => `(name = ${capnpString(n)}, address = "127.0.0.1:0", http = (), service = ${capnpString(n)})`).join(', ')} ],`,
    ');',
    ...names.map((n, i) => [
      `const ${worker(i)} :Workerd.Worker = (`,
      `  modules = [ ${modules} ],`,
      `  compatibilityDate = ${capnpString(compatibilityDate)},`,
      '  compatibilityFlags = ["nodejs_compat"],',
      `  bindings = [ ${Object.entries(services[n].env || {}).map(([k, v]) => `(name = ${capnpString(k)}, text = ${capnpString(v)})`).join(', ')} ],`,
      ');',
    ].join('\n')),
    '',
  ].join('\n');

  const configFile = join(configDir, 'config.capnp');
  await writeFile(configFile, config);

  const child = spawn(binary, ['serve', configFile, '--control-fd=3', '--verbose'], {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const exited = new Promise((done) => child.once('exit', done));

  /** @type {Record<string, number>} */
  const ports = {};
  try {
    await new Promise((ready, failed) => {
      let pending = '';
      const control = /** @type {import('node:stream').Readable} */ (child.stdio[3]);
      control.on('data', (chunk) => {
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event.event === 'listen') ports[event.socket] = event.port;
        }
        if (names.every((n) => ports[n])) ready(undefined);
      });
      child.once('exit', (code) => failed(new Error(`workerd exited (${code}) before it listened:\n${log}`)));
      child.once('error', failed);
      setTimeout(() => failed(new Error(`workerd did not listen within 20s:\n${log}`)), 20_000).unref();
    });
  } catch (error) {
    child.kill();
    await rm(configDir, { recursive: true, force: true });
    throw error;
  }

  return {
    url: (service) => `http://127.0.0.1:${ports[service]}`,
    logs: () => log,
    async stop() {
      if (child.exitCode === null) child.kill();
      await exited;
      await rm(configDir, { recursive: true, force: true });
    },
  };
}
