import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync, copyFileSync, mkdirSync, readFileSync, realpathSync, symlinkSync,
  unlinkSync, writeFileSync,
} from 'node:fs';
import { cpus, hostname } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const labels = ['reference', 'reference-aa', 'parent', 'head', 'head-aa'];
const lanes = { source: 'development', shipped: 'production' };
const cases = ['innerHTML', 'dangerouslySetInnerHTML', 'form-read', 'form-setup', 'form-write'];
const [action, ...args] = process.argv.slice(2);
const usage = 'qualify.mjs prepare <git-checkout> <new-output-dir> <reference> <parent> <head>\n'
  + 'qualify.mjs check|measure <output-dir>';
const harness = fileURLToPath(new URL('workload.mjs', import.meta.url));
const hash = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const readJSON = (path) => JSON.parse(readFileSync(path, 'utf8'));
const writeJSON = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, NODE_OPTIONS: '', NODE_ENV: 'development' },
    ...options,
  }).trim();
}

function prepare(checkout, output, reference, parent, head) {
  const deps = realpathSync(join(checkout, 'node_modules'));
  const jsdom = realpathSync(join(deps, 'jsdom'));
  const esbuild = realpathSync(join(deps, 'esbuild'));
  const refs = [reference, reference, parent, head, head];
  const provenance = {
    node: process.version,
    npm: run('npm', ['--version']),
    esbuild: { path: esbuild, version: readJSON(join(esbuild, 'package.json')).version },
    jsdom: { path: jsdom, version: readJSON(join(jsdom, 'package.json')).version },
    workerSha256: hash(harness),
    runnerSha256: hash(fileURLToPath(import.meta.url)),
    protocolSha256: hash(fileURLToPath(new URL('README.md', import.meta.url))),
    inputs: {},
  };

  mkdirSync(output);
  for (const [index, label] of labels.entries()) {
    const commit = run('git', ['-C', checkout, 'rev-parse', '--verify', refs[index] + '^{commit}']);
    const input = join(output, label);
    const tree = join(input, 'archive');
    const archive = join(input, 'tree.tar');
    mkdirSync(tree, { recursive: true });
    run('git', ['-C', checkout, 'archive', '--output=' + archive, commit]);
    run('tar', ['-xf', archive, '-C', tree]);
    unlinkSync(archive);
    const buildDeps = join(tree, 'node_modules');
    mkdirSync(buildDeps);
    symlinkSync(esbuild, join(buildDeps, 'esbuild'));
    const core = join(tree, 'packages/core');
    const dist = join(core, 'dist');
    mkdirSync(dist);
    run(process.execPath, ['--input-type=module', '-e', [
      'import { buildModules } from "./scripts/build.js";',
      'import { resolve } from "node:path";',
      'await buildModules(resolve("packages/core"), resolve("packages/core/dist"));',
    ].join('\n')], { cwd: tree });

    const tarballName = run('npm', [
      'pack', core, '--pack-destination', input, '--ignore-scripts', '--silent',
    ], { cwd: input });
    assert.equal(basename(tarballName), tarballName);
    const tarball = join(input, tarballName);

    for (const lane of Object.keys(lanes)) {
      const consumer = join(input, lane);
      const modules = join(consumer, 'node_modules');
      mkdirSync(modules, { recursive: true });
      if (lane === 'shipped') {
        writeJSON(join(consumer, 'package.json'), { private: true, dependencies: { 'what-core': 'file:' + tarball } });
        run('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false'], { cwd: consumer });
      } else {
        symlinkSync(core, join(modules, 'what-core'));
      }
      symlinkSync(jsdom, join(modules, 'jsdom'));
      copyFileSync(harness, join(consumer, 'workload.mjs'));
    }
    provenance.inputs[label] = { commit, tarball: tarballName, sha256: hash(tarball) };
    console.log(`Prepared ${label} ${commit} (${tarballName})`);
  }
  for (const [left, right] of [['reference', 'reference-aa'], ['head', 'head-aa']]) {
    assert.deepEqual(provenance.inputs[left], provenance.inputs[right], 'A/A artifacts');
  }
  writeJSON(join(output, 'provenance.json'), provenance);
}

function sample(output, provenance, lane, label, name, checkOnly) {
  const condition = lanes[lane];
  const consumer = join(output, label, lane);
  const worker = join(consumer, 'workload.mjs');
  const mode = checkOnly ? ['--check'] : [];
  const record = JSON.parse(run(process.execPath, ['--conditions=' + condition, worker, name, ...mode], {
    cwd: consumer,
    env: { ...process.env, NODE_OPTIONS: '', NODE_ENV: condition },
  }));
  const core = realpathSync(join(consumer, 'node_modules', 'what-core'));
  const form = name.startsWith('form-');
  const entry = lane === 'source'
    ? (form ? 'src/entries/form.js' : 'src/index.js')
    : (form ? 'dist/entries/form.min.js' : 'dist/index.min.js');
  assert.equal(record.entry, pathToFileURL(join(core, entry)).href, 'public entry path');
  if (!form) {
    assert.equal(record.jsdom, pathToFileURL(join(provenance.jsdom.path, 'package.json')).href, 'JSDOM resolution');
  }
  const expectedSamples = checkOnly ? 0 : form ? 40 : 2000;
  assert.equal(record.samples.length, expectedSamples);
  assert(record.samples.every((value) => Number.isFinite(value) && value > 0), 'sample times');
  return { ...record, lane, label };
}

const sorted = (values) => [...values].sort((a, b) => a - b);
function median(values) {
  const ordered = sorted(values);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2 ? ordered[middle] : (ordered[middle - 1] + ordered[middle]) / 2;
}

function describe(values) {
  return { median: median(values), min: Math.min(...values), max: Math.max(...values) };
}

function compare(candidate, baseline) {
  const ratios = candidate.map((elapsed, round) => elapsed / baseline[round]);
  const ordered = sorted(ratios);
  return { ...describe(ratios), interval: [ordered[1], ordered[8]], ratios };
}

function within(low, high, factor) {
  return low >= 1 / factor && high <= factor;
}

function calibrated(control) {
  return within(control.median, control.median, 1.05) && within(...control.interval, 1.10);
}

function classify(result, controlsPass) {
  if (!controlsPass) return 'noisy A/A';
  const [lower, upper] = result.interval;
  if (within(lower, upper, 1.05)) return 'within 5%';
  if (lower > 1.05) return 'higher time';
  if (upper < 1 / 1.05) return 'lower time';
  return 'inconclusive';
}

function qualify(output, checkOnly) {
  const provenance = readJSON(join(output, 'provenance.json'));
  assert.equal(provenance.node, process.version, 'Node version changed after preparation');
  for (const lane of Object.keys(lanes)) {
    for (const label of labels) {
      assert.equal(hash(join(output, label, lane, 'workload.mjs')), provenance.workerSha256, 'worker changed');
    }
  }

  const raw = join(output, checkOnly ? 'checks.jsonl' : 'samples.jsonl');
  writeFileSync(raw, '', { flag: 'wx' });
  const summary = {
    hostname: hostname(), cpu: cpus()[0]?.model, startedAt: new Date().toISOString(), provenance, results: [],
  };
  // Balanced Latin square for five treatments. Include each row's reverse
  // to balance directed adjacency as well as position.
  const rows = labels.flatMap((_, shift) => {
    const row = [0, 1, 4, 2, 3].map((position) => labels[(position + shift) % labels.length]);
    return [row, [...row].reverse()];
  });
  const orders = checkOnly ? [labels] : rows;
  for (const lane of Object.keys(lanes)) {
    for (const name of cases) {
      const processes = Object.fromEntries(labels.map((label) => [label, []]));
      let fixture;
      for (const [round, order] of orders.entries()) {
        for (const label of order) {
          const record = sample(output, provenance, lane, label, name, checkOnly);
          fixture ??= record.fixture;
          assert.deepEqual(record.fixture, fixture, 'equivalent fixture across inputs');
          appendFileSync(raw, JSON.stringify({ round: round + 1, ...record }) + '\n');
          if (!checkOnly) processes[label].push(median(record.samples));
        }
      }
      if (checkOnly) {
        console.log(`${lane} ${name}: all five inputs passed checks`);
        continue;
      }
      const times = Object.fromEntries(labels.map((label) => [label, describe(processes[label])]));
      const controls = {
        reference: compare(processes['reference-aa'], processes.reference),
        head: compare(processes['head-aa'], processes.head),
      };
      const controlsPass = Object.values(controls).every(calibrated);
      const comparisons = {
        parentToReference: compare(processes.parent, processes.reference),
        headToReference: compare(processes.head, processes.reference),
        headToParent: compare(processes.head, processes.parent),
      };
      for (const result of Object.values(comparisons)) result.verdict = classify(result, controlsPass);
      summary.results.push({ lane, name, times, processes, controls, controlsPass, comparisons });
      const ratio = (result) => `${result.median.toFixed(3)} [${result.min.toFixed(3)}, ${result.max.toFixed(3)}]`;
      console.log(`${lane} ${name}: A/A ${ratio(controls.reference)}, ${ratio(controls.head)}; `
        + `head/reference ${ratio(comparisons.headToReference)} (${comparisons.headToReference.verdict}); `
        + `head/parent ${ratio(comparisons.headToParent)} (${comparisons.headToParent.verdict})`);
    }
  }
  if (!checkOnly) writeJSON(join(output, 'summary.json'), { ...summary, endedAt: new Date().toISOString() });
}

if (action === 'prepare' && args.length === 5) {
  const [checkout, output, ...refs] = args;
  prepare(resolve(checkout), resolve(output), ...refs);
} else if ((action === 'check' || action === 'measure') && args.length === 1) {
  qualify(resolve(args[0]), action === 'check');
} else {
  throw new Error(usage);
}
