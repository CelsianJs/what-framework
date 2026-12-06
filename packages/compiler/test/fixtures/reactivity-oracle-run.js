// The run of the reactivity oracle (reactivity-oracle.js has the space),
// shared by reactivity-oracle.test.js and its shards. The cases are the same
// for any number of shards: one seeded generator makes them in order, each
// shard skips to its first case, and its range holds whole batches, so every
// module is compiled from the cases an unsharded run puts in it. Compiling
// them is most of the suite's longest file, so the cases run in three files
// the test runner runs in parallel.

import assert from 'node:assert/strict';
import { installDOM } from '../../../../test-utils/dom.js';
import { compileJSX } from '../../../../test-utils/compile.js';
import { makeRandom, generateCase, moduleSource, serialize, wrappedReads, SIGNALS } from './reactivity-oracle.js';

installDOM();
const { h, mount, flushSync } = await import('../../../core/src/index.js');

export const CASES = Number(process.env.WHAT_REACTIVITY_CASES) || 3000;
export const SEED = Number(process.env.WHAT_REACTIVITY_SEED) || 20261121;
export const SHARDS = 3;
const BATCH = 150;

export function load(code) {
  const resolved = code.replace(/(['"])(what-framework(?:\/[\w-]+)?)\1/g, (_m, _q, entry) => JSON.stringify(import.meta.resolve(entry)));
  return import('data:text/javascript;base64,' + Buffer.from(resolved).toString('base64'));
}

/** Cases [from, to) of shard `shard` (0-based) of SHARDS: whole batches. */
export function shardRange(shard) {
  const size = Math.ceil(CASES / SHARDS / BATCH) * BATCH;
  return [Math.min(CASES, shard * size), Math.min(CASES, (shard + 1) * size)];
}

/** The name of shard `shard`'s test. */
export function shardTitle(shard) {
  const [from, to] = shardRange(shard);
  return `the analysed build renders what the all-reactive reference does, over cases ${from} to ${to - 1} of ${CASES} (shard ${shard + 1} of ${SHARDS})`;
}

/**
 * Compiles, mounts and drives the cases of `shard`, analysed against
 * reference, and asserts no divergence. Logs the shard's counts.
 */
export async function runShard(shard) {
  const [from, to] = shardRange(shard);
  const g = makeRandom(SEED);
  for (let i = 0; i < from; i++) generateCase(g, i);
  const divergences = [];
  let reads = 0;
  let falsePositives = 0;
  let falsePositiveBytes = 0;
  let wrappedCount = 0;
  for (let start = from; start < to; start += BATCH) {
    const cases = Array.from({ length: Math.min(BATCH, to - start) }, (_, i) => generateCase(g, start + i));
    const analysedCode = compileJSX(moduleSource(cases, false));
    const [analysed, reference] = await Promise.all([load(analysedCode), load(compileJSX(moduleSource(cases, true)))]);
    const hosts = cases.map((c) => {
      const a = document.createElement('div');
      const r = document.createElement('div');
      const stops = [mount(h(analysed[`V${c.id}`]), a), mount(h(reference[`V${c.id}`]), r)];
      return { c, a, r, stops };
    });
    const compare = (step) => {
      for (const { c, a, r } of hosts) {
        if (divergences.some((d) => d.id === c.id)) continue;
        const got = serialize(a);
        const want = serialize(r);
        if (got !== want) divergences.push({ id: c.id, step, got, want, source: moduleSource([c], false) });
      }
    };
    compare('mount');
    for (let round = 1; round <= 2; round++) {
      for (let k = 0; k < SIGNALS; k++) {
        analysed[`s${k}`](`w${round}-${k}`);
        reference[`s${k}`](`w${round}-${k}`);
        flushSync();
        compare(`write s${k} (round ${round})`);
      }
    }
    for (const { stops } of hosts) for (const stop of stops) stop();
    // False positives: wrapped reads the reference never re-ran.
    const wrapped = wrappedReads(analysedCode);
    const count = cases.reduce((sum, c) => sum + c.reads.length, 0);
    reads += count;
    wrappedCount += wrapped.size;
    for (const i of wrapped) {
      if ((reference.runs[i] || 0) > 1) continue;
      falsePositives++;
      const at = analysedCode.indexOf(`/*@E${i}*/`);
      const line = analysedCode.slice(analysedCode.lastIndexOf('\n', at) + 1, at);
      falsePositiveBytes += line.includes('_$effect(() =>') ? '_$effect(() => )'.length : '() => '.length;
    }
  }
  console.log(`reactivity oracle: seed ${SEED}, cases ${from}-${to - 1} of ${CASES}, ${reads} reads, ${wrappedCount} wrapped, ` +
    `${divergences.length} divergences, ${falsePositives} false positives (${falsePositiveBytes} bytes of wrapper)`);
  assert.equal(divergences.length, 0, divergences.slice(0, 5).map((d) => `case ${d.id} at ${d.step}:\n  analysed  ${d.got}\n  reference ${d.want}\n${d.source}`).join('\n\n'));
}
