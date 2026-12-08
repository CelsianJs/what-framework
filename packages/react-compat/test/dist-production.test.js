import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = resolve(here, '..');
const distDir = join(pkgDir, 'dist');

describe('what-react dist tiers (production and module)', () => {
  it('ships production (*.min.js) and bundler (*.js) tiers for public runtime entries', () => {
    for (const base of ['index', 'dom', 'mixed-entry', 'jsx-runtime', 'dom-server', 'reconciler']) {
      assert.ok(existsSync(join(distDir, `${base}.min.js`)), `missing dist/${base}.min.js`);
      assert.ok(existsSync(join(distDir, `${base}.js`)), `missing dist/${base}.js`);
    }
  });

  it('folds __DEV__ to false in production dist and strips StrictMode dev remount logic', () => {
    const runtimeMin = readFileSync(join(distDir, 'runtime.min.js'), 'utf8');
    const hooksMin = readFileSync(join(distDir, 'hooks.min.js'), 'utf8');
    const indexMin = readFileSync(join(distDir, 'index.min.js'), 'utf8');

    for (const [name, content] of [['runtime.min.js', runtimeMin], ['hooks.min.js', hooksMin], ['index.min.js', indexMin]]) {
      assert.ok(!content.includes('__DEV__'), `${name} should not retain __DEV__`);
    }
    assert.ok(!runtimeMin.includes('remountStrict'), 'production runtime strips remountStrict');
    assert.ok(!runtimeMin.includes('strictMounted'), 'production runtime strips strictMounted');
    assert.ok(!runtimeMin.includes('Possible infinite loop'), 'production runtime strips dev loop hints');
  });

  it('emits process.env.NODE_ENV checks in bundler tier (*.js) for bundler folding', () => {
    const runtimeBundler = readFileSync(join(distDir, 'runtime.js'), 'utf8');
    const hooksBundler = readFileSync(join(distDir, 'hooks.js'), 'utf8');
    assert.ok(runtimeBundler.includes('process.env.NODE_ENV !== "production"'), 'bundler runtime exposes foldable NODE_ENV test');
    assert.ok(hooksBundler.includes('process.env.NODE_ENV !== "production"'), 'bundler hooks exposes foldable NODE_ENV test');
  });
});
