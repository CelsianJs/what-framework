import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { installDOM } from '../../../test-utils/dom.js';

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(here, '..');
const require = createRequire(join(pkgDir, 'package.json'));

describe('what-devtools/panel compiled dist export', () => {
  it('resolves to pre-compiled JS without raw JSX syntax', () => {
    const resolved = require.resolve('what-devtools/panel');
    assert.ok(resolved.endsWith(join('dist', 'DevPanel.js')), `expected dist/DevPanel.js, got ${resolved}`);
    assert.ok(existsSync(resolved), 'dist/DevPanel.js must exist after build');
    const prod = join(pkgDir, 'dist', 'DevPanel.min.js');
    assert.ok(existsSync(prod), 'dist/DevPanel.min.js must exist after build');

    const code = readFileSync(resolved, 'utf8');
    assert.match(code, /_\$template\(/, 'compiled output uses What template runtime');
    assert.doesNotMatch(code, /from ["']what-framework\/render["']/, 'targets what-core/render peer, not what-framework');
    assert.match(code, /from ["']what-core\/render["']/, 'imports compiled runtime from what-core/render');
  });

  it('imports and mounts cleanly without a JSX transform', async () => {
    const { document, cleanup } = installDOM();
    try {
      const mod = await import(pathToFileURL(join(pkgDir, 'dist', 'DevPanel.js')).href);
      assert.equal(typeof mod.DevPanel, 'function');
      assert.equal(mod.default, mod.DevPanel);
      const { mount, h } = await import('what-core');
      const container = document.createElement('div');
      document.body.appendChild(container);
      const unmount = mount(h(mod.DevPanel, {}), container);
      assert.ok(container.querySelector('button'), 'DevPanel toggle button renders from compiled dist');
      unmount();
    } finally {
      cleanup();
    }
  });
});
