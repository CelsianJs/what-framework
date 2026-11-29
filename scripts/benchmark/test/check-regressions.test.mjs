import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const benchmark = new URL('../../../benchmark/', import.meta.url);
const gate = fileURLToPath(new URL('check-regressions.js', benchmark));
const scripts = { core: 'run.js', dx: 'dx-microbench.js', dom: 'dom-gate.mjs' };
const coreOp = 'signal() write (1 subscriber)';
const dxOp = 'event prop normalize (onClick)';

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'what-bench-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'benchmark', 'baseline'), { recursive: true });
  writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
  const baselinePath = (suite) => join(cwd, 'benchmark', 'baseline', `${suite}.json`);
  const baseline = Object.fromEntries(Object.keys(scripts).map((suite) => {
    const json = readFileSync(new URL(`baseline/${suite}.json`, benchmark), 'utf8');
    writeFileSync(baselinePath(suite), json);
    return [suite, JSON.parse(json)];
  }));

  function output(suite, ...reports) {
    writeFileSync(join(cwd, 'benchmark', scripts[suite]), `
      import { writeFileSync } from 'node:fs';
      const out = process.argv[3];
      const reports = ${JSON.stringify(reports.map((report) => (
        typeof report === 'string' ? report : JSON.stringify(report)
      )))};
      const index = Number(out.match(/\\.(\\d+)$/)?.[1] ?? 0);
      writeFileSync(out, reports[index] ?? reports[0]);
    `);
  }
  for (const suite of Object.keys(scripts)) output(suite, baseline[suite]);

  function run({ skipDom = false, record = false } = {}) {
    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('WHAT_BENCH_'))),
      WHAT_BENCH_SKIP_DOM: skipDom ? '1' : '0',
      WHAT_BENCH_CORE_RUNS: '2',
      WHAT_BENCH_DX_RUNS: '2',
    };
    const result = spawnSync(process.execPath, [gate, ...(record ? ['--record'] : [])], { cwd, env, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  }

  return { baseline, baselinePath, output, run };
}

test('empty core and DX baselines and reports cannot pass the gate', (t) => {
  const f = fixture(t);
  const empty = { results: [] };
  for (const suite of ['core', 'dx']) {
    f.output(suite, empty);
    writeFileSync(f.baselinePath(suite), JSON.stringify(empty));
    const result = f.run({ skipDom: true });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, new RegExp(`baseline/${suite}\\.json.*missing guarded benchmarks`));
    assert.doesNotMatch(result.stdout, /Running core benchmark/);
    writeFileSync(f.baselinePath(suite), JSON.stringify(f.baseline[suite]));
    f.output(suite, f.baseline[suite]);
  }
});

test('a malformed later sample fails before the estimator can discard it', (t) => {
  const f = fixture(t);
  for (const [edit, expected] of [
    [() => ({ results: {} }), /expected a results array/],
    [(report) => ({ results: report.results.filter(({ name }) => name !== coreOp) }), /missing guarded benchmarks.*signal/],
    [(report, row) => ({ results: [...report.results, row] }), /duplicate benchmark.*signal/],
    ...[undefined, null, '1000', 0, -1].map((opsPerSec) => [
      (report, row) => ({ results: report.results.map((entry) => entry === row ? { ...row, opsPerSec } : entry) }),
      /invalid opsPerSec/,
    ]),
    [(report, row) => JSON.stringify(report).replace(
      JSON.stringify(row), JSON.stringify({ ...row, opsPerSec: 'overflow' }).replace('"overflow"', '1e400'),
    ), /invalid opsPerSec/],
  ]) {
    const report = f.baseline.core;
    f.output('core', report, edit(report, report.results.find(({ name }) => name === coreOp)));
    const result = f.run({ skipDom: true });
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /core\.json\.1/);
    assert.match(result.stderr, expected);
  }
});

test('recording invalid DX output leaves both existing baselines intact', (t) => {
  const f = fixture(t);
  const before = ['core', 'dx'].map((suite) => readFileSync(f.baselinePath(suite), 'utf8'));
  const malformed = structuredClone(f.baseline.dx);
  malformed.results.find(({ name }) => name === dxOp).opsPerSec = null;
  f.output('dx', malformed, f.baseline.dx);

  const result = f.run({ record: true });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /dx\.json\.0.*invalid opsPerSec/);
  assert.deepEqual(['core', 'dx'].map((suite) => readFileSync(f.baselinePath(suite), 'utf8')), before);
});

test('enabled DOM checks validate the baseline and the run while accepting zero milliseconds', (t) => {
  const f = fixture(t);
  const dom = f.baseline.dom;
  dom.results[0].ms = 0;
  writeFileSync(f.baselinePath('dom'), JSON.stringify(dom));
  f.output('dom', dom);
  const valid = f.run();
  assert.equal(valid.status, 0, valid.stderr || valid.stdout);

  const malformed = structuredClone(dom);
  malformed.results[0].ms = -1;
  f.output('dom', malformed);
  const invalidRun = f.run();
  assert.equal(invalidRun.status, 1, invalidRun.stdout);
  assert.match(invalidRun.stderr, /dom\.json.*create1k.*invalid ms/);

  writeFileSync(f.baselinePath('dom'), JSON.stringify({ ...dom, results: [] }));
  const invalidBaseline = f.run();
  assert.equal(invalidBaseline.status, 1, invalidBaseline.stdout);
  assert.match(invalidBaseline.stderr, /baseline\/dom\.json.*missing guarded benchmarks/);
});

test('best-of-N and recording still retain non-guarded rows and their metadata', (t) => {
  const f = fixture(t);
  rmSync(f.baselinePath('dom'));
  const slow = structuredClone(f.baseline.core);
  slow.results.find(({ name }) => name === coreOp).opsPerSec = 1;
  slow.results.push({ name: 'informational', opsPerSec: null, metadata: 'first sample' });
  f.output('core', slow, f.baseline.core);
  const valid = f.run({ skipDom: true });
  assert.equal(valid.status, 0, valid.stderr || valid.stdout);
  assert.match(valid.stdout, /Skipping DOM benchmark/);
  assert.doesNotMatch(valid.stdout, /Re-running/);

  const recorded = f.run({ record: true });
  assert.equal(recorded.status, 0, recorded.stderr || recorded.stdout);
  const core = JSON.parse(readFileSync(f.baselinePath('core'), 'utf8'));
  assert.deepEqual(core.results.slice(0, -1), f.baseline.core.results);
  assert.deepEqual(core.results.at(-1), slow.results.at(-1));
  assert.deepEqual(core.recordedWith, { estimator: 'best-of-N', runs: 2 });
});
