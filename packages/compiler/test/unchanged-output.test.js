// A program that uses none of the React shapes the compiler lowers for React
// habits compiles byte for byte as it did before those lowerings existed
// (fixtures/unchanged-corpus.js has the programs, and why). The snapshot holds
// each output's SHA-256 and length, as the compiler of 4c10ba18 emitted it in
// each mode. A deliberate change to the output of these programs regenerates
// it:
//
//   UPDATE_SNAPSHOTS=1 node --test packages/compiler/test/unchanged-output.test.js
//
// A failing entry writes its output to the system's temp directory, to diff.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compileJSX } from '../../../test-utils/compile.js';
import { corpus, MODES } from './fixtures/unchanged-corpus.js';

const SNAPSHOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '__snapshots__', 'unchanged-output.json');
const UPDATE = process.env.UPDATE_SNAPSHOTS === '1';
const expected = JSON.parse(readFileSync(SNAPSHOT, 'utf8'));

function compileQuietly(source, options) {
  const warn = console.warn;
  console.warn = () => {};
  try {
    return compileJSX(source, options);
  } finally {
    console.warn = warn;
  }
}

describe('programs without the React-habit shapes compile as before', () => {
  const found = {};
  for (const program of corpus()) {
    for (const [mode, options] of Object.entries(MODES)) {
      const key = `${program.name} [${mode}]`;
      it(key, () => {
        const code = compileQuietly(program.source, { filename: program.filename, ...options });
        const entry = { sha256: createHash('sha256').update(code).digest('hex'), bytes: Buffer.byteLength(code) };
        found[key] = entry;
        if (UPDATE) return;
        if (expected[key]?.sha256 !== entry.sha256) {
          const out = path.join(tmpdir(), `unchanged-${key.replace(/[^\w.-]+/g, '_')}.js`);
          writeFileSync(out, code);
          assert.fail(`${key} compiles differently (${entry.bytes} bytes, ${expected[key]?.bytes ?? 'no'} expected); its output is in ${out}`);
        }
      });
    }
  }
  it('the snapshot lists exactly the corpus', () => {
    if (UPDATE) {
      writeFileSync(SNAPSHOT, JSON.stringify(found, null, 2) + '\n');
      return;
    }
    assert.deepEqual(Object.keys(found).sort(), Object.keys(expected).sort());
  });
});
