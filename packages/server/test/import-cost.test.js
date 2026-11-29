// Importing what-server's root entry must not load Node's fetch implementation.
// Reading the global `Request` (as `class … extends Request` at module load
// did) loads undici and about 80 built-in modules, over 2 MB of heap, in every
// script that imports the server, including one that only renders to a string.
// The shared-render request class is now made on first use; the adapter
// tests (shareable renders, vary, clone) cover how it behaves.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = pathToFileURL(path.join(here, '..', 'src', 'index.js')).href;

// A fresh process: the test runner itself may already have loaded fetch.
const loaded = () => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
  const before = process.moduleLoadList.length;
  await import(${JSON.stringify(entry)});
  console.log(JSON.stringify(process.moduleLoadList.slice(before)));
`], { encoding: 'utf8' }));

describe('what-server import cost', () => {
  it('importing the root entry does not load undici', () => {
    const modules = loaded();
    assert.equal(modules.filter((m) => m.includes('undici')).length, 0, modules.join('\n'));
  });
});
