// The buildless tier (dist/buildless/, the `buildless` export condition): what
// a page with an import map and no bundler loads in production (what-server's
// clientPackages). Every entry re-exports from one shared core.js, so it must
// export exactly what its `production` file exports, and two entries must
// reach one copy of each module: a signal made through the root is tracked by
// a memo made through what-core/render, and a diagnostic reported through
// what-core/internal is in the root's buffer.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pkgDir = fileURLToPath(new URL('..', import.meta.url));
const { exports } = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
const BUILDLESS = Object.entries(exports).filter(([, conditions]) => conditions.buildless);
const NEEDS_DIST = existsSync(join(pkgDir, 'dist', 'buildless', 'core.js')) ? false : 'needs the built dist/ (npm run build)';
const load = (target) => import(pathToFileURL(join(pkgDir, target)).href);

describe('what-core buildless tier', { skip: NEEDS_DIST }, () => {
  // An export without a buildless file would map to its production file,
  // which imports the per-module build: a page that loaded it beside the tier
  // would run two copies of what-core (two reactive graphs).
  it('names a buildless file for every export', () => {
    assert.deepEqual(Object.keys(exports).filter((subpath) => !exports[subpath].buildless), []);
  });

  for (const [subpath, conditions] of BUILDLESS) {
    it(`${subpath}: exports the names its production file exports`, async () => {
      const [buildless, production] = await Promise.all([load(conditions.buildless), load(conditions.production)]);
      assert.deepEqual(Object.keys(buildless).sort(), Object.keys(production).sort());
    });
  }

  it('entries share one instance: one binding per name, one reactive graph, one diagnostics buffer', async () => {
    const entries = await Promise.all(BUILDLESS.map(async ([subpath, conditions]) => [subpath, await load(conditions.buildless)]));
    const seen = new Map();
    const split = [];
    for (const [subpath, namespace] of entries) {
      for (const [name, value] of Object.entries(namespace)) {
        if (!seen.has(name)) seen.set(name, [subpath, value]);
        else if (seen.get(name)[1] !== value) split.push(`${name}: ${seen.get(name)[0]} and ${subpath}`);
      }
    }
    assert.deepEqual(split, [], 'a name two entries export is one binding');

    const root = entries.find(([subpath]) => subpath === '.')[1];
    const render = entries.find(([subpath]) => subpath === './render')[1];
    const internal = entries.find(([subpath]) => subpath === './internal')[1];
    const count = root.signal(1);
    const doubled = render._$memo(() => count() * 2);
    assert.equal(doubled(), 2);
    count.set(5);
    assert.equal(doubled(), 10, 'a memo made through what-core/render tracks a signal made through what-core');

    const before = root.getDiagnostics().seq;
    internal.reportDiagnostic('ERR_UNKNOWN', { data: { errorCode: 'BUILDLESS_PROBE' } });
    assert.ok(root.getDiagnostics({ since: before }).events.length > 0, 'what-core/internal reports into the buffer what-core reads');
  });
});
