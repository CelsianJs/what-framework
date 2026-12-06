// The React compat site (sites/react-compat) lists React libraries with a
// status. This holds its "Verified" badge to the one thing that verifies a
// library on every pull request: a fixture in the package matrix
// (test/fixtures/matrix/src/libs/<fixture>/spec.mjs, driven by
// test/matrix-browser.mjs in the react-matrix CI jobs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const libsDir = join(here, 'fixtures/matrix/src/libs');
const { pkgs, npmPkg } = await import(pathToFileURL(join(here, '../../../sites/react-compat/src/data.js')).href);

// fixture id -> the npm packages its spec says it installs and drives.
const fixtures = new Map();
for (const id of readdirSync(libsDir)) {
  const spec = (await import(pathToFileURL(join(libsDir, id, 'spec.mjs')).href)).default;
  fixtures.set(id, spec.packages);
}

const fixturesOf = (pkg) => (pkg.f ? pkg.f.split(',') : []);

test('every Verified library names matrix fixtures that install it', () => {
  const wrong = [];
  for (const pkg of pkgs.filter((p) => p.s === 'pass')) {
    const ids = fixturesOf(pkg);
    if (ids.length === 0) { wrong.push(`${pkg.n}: no fixture named`); continue; }
    const missing = ids.filter((id) => !fixtures.has(id));
    if (missing.length) { wrong.push(`${pkg.n}: no such fixture ${missing.join(', ')}`); continue; }
    const installed = ids.flatMap((id) => fixtures.get(id));
    if (!installed.includes(npmPkg(pkg.n))) wrong.push(`${pkg.n}: ${ids.join(', ')} does not install ${npmPkg(pkg.n)}`);
  }
  assert.deepEqual(wrong, []);
});

test('only Verified libraries name a fixture', () => {
  assert.deepEqual(pkgs.filter((p) => p.s !== 'pass' && p.f).map((p) => p.n), []);
});

test('a library the matrix drives is not listed as untested', () => {
  const driven = new Set([...fixtures.values()].flat());
  assert.deepEqual(pkgs.filter((p) => p.s !== 'pass' && driven.has(npmPkg(p.n))).map((p) => p.n), []);
});
