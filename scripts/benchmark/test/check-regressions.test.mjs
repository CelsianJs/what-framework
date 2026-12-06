import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const benchmark = new URL('../../../benchmark/', import.meta.url);
const gate = fileURLToPath(new URL('check-regressions.js', benchmark));
const scripts = { core: 'run.js', dx: 'dx-microbench.js', dom: 'dom-gate.mjs' };

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'what-bench-gate-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = (name) => join(cwd, 'benchmark', name);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  mkdirSync(path('baseline'), { recursive: true });
  mkdirSync(join(cwd, 'packages'));
  mkdirSync(join(cwd, 'node_modules'));
  writeFileSync(join(cwd, 'packages', 'fixture'), '');
  git('init', '-q');
  git('add', 'packages');
  const commit = () => git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture', '--allow-empty');
  commit();
  writeFileSync(path('reference.json'), JSON.stringify({ commit: git('rev-parse', 'HEAD') }));
  commit();

  const baseline = Object.fromEntries(Object.keys(scripts).map((suite) => {
    const name = `baseline/${suite}.json`;
    const json = readFileSync(new URL(name, benchmark), 'utf8');
    writeFileSync(path(name), json);
    return [suite, JSON.parse(json)];
  }));
  function output(suite, report, invalidIsolatedOp) {
    writeFileSync(path(scripts[suite]), `
      import { writeFileSync } from 'node:fs';
      const report = ${JSON.stringify(report)};
      const only = process.argv.indexOf('--only');
      const op = only === -1 ? null : process.argv[only + 1];
      if (op) {
        report.results = report.results.filter((row) => row.name === op);
        if (op === ${JSON.stringify(invalidIsolatedOp)}) report.results[0].p99 = report.results[0].p50 / 2;
      }
      writeFileSync(process.argv[3], JSON.stringify(report));
    `);
  }
  for (const suite of Object.keys(scripts)) output(suite, baseline[suite]);
  function run({ skipDom = false, record = false } = {}) {
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('WHAT_BENCH_'))),
      WHAT_BENCH_SKIP_DOM: skipDom ? '1' : '0',
      WHAT_BENCH_PAIRS: '3',
      WHAT_BENCH_CORE_RUNS: '1',
      WHAT_BENCH_DX_RUNS: '1',
    };
    const result = spawnSync(process.execPath, [gate, ...(record ? ['--record'] : [])], { cwd, env, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  }
  return { baseline, output, path, run };
}

test('an invalid isolated DX sample leaves both snapshots and the reference intact', (t) => {
  const f = fixture(t);
  const files = ['baseline/core.json', 'baseline/dx.json', 'reference.json'];
  const before = files.map((file) => readFileSync(f.path(file), 'utf8'));
  f.output('dx', f.baseline.dx, 'event prop normalize (onClick)');
  const result = f.run({ record: true });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /dx\.json\.only.*p50 <= p95 <= p99/);
  assert.deepEqual(files.map((file) => readFileSync(f.path(file), 'utf8')), before);
});

test('an empty recording suite cannot replace its snapshot', (t) => {
  const f = fixture(t);
  f.output('core', { results: [] });
  const result = f.run({ record: true });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /core\.json\.0.*missing guarded benchmarks/);
});

test('the DOM baseline rejects duplicate rows even when both measurements are valid', (t) => {
  const f = fixture(t);
  const { dom } = f.baseline;
  dom.results.push(dom.results[0]);
  writeFileSync(f.path('baseline/dom.json'), JSON.stringify(dom));
  const result = f.run();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /baseline\/dom\.json.*duplicate benchmark.*create1k/);
  assert.doesNotMatch(result.stdout, /Reference build:/);
});

test('the gate accepts rounded zero DOM time and fails on a negative current measurement', (t) => {
  const f = fixture(t);
  const { dom } = f.baseline;
  dom.results[0].ms = 0;
  writeFileSync(f.path('baseline/dom.json'), JSON.stringify(dom));
  f.output('dom', dom);
  const valid = f.run();
  assert.equal(valid.status, 0, valid.stderr || valid.stdout);
  assert.match(valid.stdout, /Benchmark regression check passed/);

  dom.results[0].ms = -1;
  f.output('dom', dom);
  const malformed = f.run();
  assert.equal(malformed.status, 1, malformed.stdout);
  assert.match(malformed.stderr, /dom\.json.*create1k.*invalid ms/);
  assert.doesNotMatch(malformed.stdout, /Re-running/);
});

test('a persistent DOM regression from zero reports the increase in milliseconds', (t) => {
  const f = fixture(t);
  const { dom } = f.baseline;
  const row = dom.results.find((row) => row.name === 'create1k');
  row.ms = 0;
  writeFileSync(f.path('baseline/dom.json'), JSON.stringify(dom));
  row.ms = 100;
  f.output('dom', dom);

  const result = f.run();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /failed both attempts/);
  assert.match(result.stderr, /dom: create1k regressed \+100 ms from 0 ms/);
  assert.doesNotMatch(result.stderr, /Infinity|NaN/);
});

test('skip-DOM mode works without any absolute baselines', (t) => {
  const f = fixture(t);
  rmSync(f.path('baseline'), { recursive: true });
  const result = f.run({ skipDom: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /Skipping DOM benchmark/);
});

test('valid recording keeps informational rows and updates the reference', (t) => {
  const f = fixture(t);
  const before = readFileSync(f.path('reference.json'), 'utf8');
  const info = { name: 'informational', opsPerSec: null, note: 'unmeasured' };
  f.baseline.core.results.push(info);
  f.output('core', f.baseline.core);
  rmSync(f.path('baseline/dom.json'));

  const result = f.run({ record: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const core = JSON.parse(readFileSync(f.path('baseline/core.json'), 'utf8'));
  assert.deepEqual(core.results.at(-1), info);
  assert.equal(core.recordedWith.guardedAlone, true);
  assert.notEqual(JSON.parse(readFileSync(f.path('reference.json'), 'utf8')).commit, JSON.parse(before).commit);
});
