import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

test('a site refresh preserves both artifacts on measurement failure and replays from the saved report', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'what-site-refresh-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const repo = new URL('../../../', import.meta.url);
  function put(file, contents) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), contents);
  }
  const json = 'sites/benchmarks/results.json';
  const html = 'sites/benchmarks/index.html';
  const raw = JSON.parse(readFileSync(new URL(json, repo)));
  const fixture = { generatedAt: '2026-01-01T00:01:00Z', node: 'v24', platform: 'linux', runtimeTier: 'development', results: raw.results };
  put('benchmark/fixture.json', JSON.stringify(fixture));
  put('benchmark/run.js', "require('fs').copyFileSync('benchmark/fixture.json', process.argv.at(-1))");
  put('scripts/check-size.mjs', `console.log('  ✓ core-counter: min 2.00 KB, gzip 1.00 KB (1024 B)');
    if (!process.env.MISSING_SIZE) console.log('  ✗ compiled-counter: min 3.00 KB, gzip 2.00 KB (2048 B)');
    process.exitCode = 1;`);
  for (const dir of ['packages/core', 'packages/compiler', 'node_modules/vite', 'node_modules/esbuild']) {
    put(dir + '/package.json', '{"version":"1.2.3"}');
  }
  copyFileSync(new URL('scripts/update-benchmarks.mjs', repo), join(cwd, 'scripts/update-benchmarks.mjs'));
  put(json, 'previous report');
  put(html, 'previous page');
  execFileSync('git', ['init', '--quiet'], { cwd });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgSign=false',
    'commit', '--quiet', '--allow-empty', '-m', 'fixture'], { cwd });

  const command = ['scripts/update-benchmarks.mjs'];
  const failed = spawnSync(process.execPath, command, { cwd, encoding: 'utf8', env: { ...process.env, MISSING_SIZE: '1' } });
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /Missing compiled-counter/);
  assert.equal(readFileSync(join(cwd, json), 'utf8'), 'previous report');
  assert.equal(readFileSync(join(cwd, html), 'utf8'), 'previous page');

  execFileSync(process.execPath, command, { cwd });
  const report = readFileSync(join(cwd, json), 'utf8');
  const page = readFileSync(join(cwd, html), 'utf8');
  assert.deepEqual(JSON.parse(report).bundleSizes, { gzipLevel: 9, coreCounterBytes: 1024, compiledCounterBytes: 2048 });
  assert.match(page, /January 1, 2026/);
  assert.match(page, /Create a VNode with a component tag/);
  assert.match(page, /2\.00 KiB/);
  rmSync(join(cwd, 'benchmark'), { recursive: true });
  rmSync(join(cwd, 'packages'), { recursive: true });
  rmSync(join(cwd, 'node_modules'), { recursive: true });
  rmSync(join(cwd, html));
  execFileSync(process.execPath, [...command, '--render'], { cwd, env: { ...process.env, TZ: 'America/Los_Angeles' } });
  assert.equal(readFileSync(join(cwd, html), 'utf8'), page);
  assert.equal(readFileSync(join(cwd, json), 'utf8'), report);
});
