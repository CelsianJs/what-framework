// What Framework - Benchmark Suite
// Measures core operations in Node.js. No browser needed.

import { signal, computed, effect, batch, flushSync, __DEV__ } from '../packages/core/src/reactive.js';
import { h } from '../packages/core/src/h.js';
import { renderToString } from '../packages/server/src/index.js';
import { writeFileSync } from 'node:fs';

const results = [];
const args = process.argv.slice(2);
const jsonIndex = args.indexOf('--json');
const jsonPath = jsonIndex >= 0 ? args[jsonIndex + 1] : null;
// `--only <name>`: measure that operation alone, as the gate does, so the heap
// and the GC cycles the other operations leave are not in its measurement
// (benchmark/ab.mjs runInterleaved).
const onlyIndex = args.indexOf('--only');
const only = onlyIndex >= 0 ? args[onlyIndex + 1] : null;

function bench(name, fn, iterations = 10000) {
  if (only !== null && name !== only) return;
  // 100 calls left the batching case in a cold JIT tier: the same unchanged
  // code measured ~650k ops/s there and ~990k after 1,000 calls. Warm each
  // operation before measuring steady state; keep thresholds/baselines intact.
  const warmupIterations = 1000;
  for (let i = 0; i < warmupIterations; i++) fn();

  // Force GC if available
  if (global.gc) global.gc();

  const times = [];
  for (let i = 0; i < iterations; i++) {
    const start = performance.now();
    fn();
    times.push(performance.now() - start);
  }
  // A write outside a batch leaves its effects queued for a microtask, which
  // this synchronous run never reaches: run them now, unmeasured. Left queued,
  // the next operation's first flush ran every effect the earlier ones made
  // (26,000 before the batch benchmarks), inside its warm-up.
  flushSync();

  times.sort((a, b) => a - b);
  const p10 = Math.floor(times.length * 0.1);
  const p90 = Math.floor(times.length * 0.9);
  const trimmed = times.slice(p10, p90);
  const avg = trimmed.reduce((a, b) => a + b, 0) / trimmed.length;
  const min = times[0];
  const max = times[times.length - 1];
  const p50 = times[Math.floor(times.length * 0.5)];
  // The tail the trimmed mean leaves out: a change that slows one call in
  // twenty shows here and in the untrimmed mean, not in opsPerSec.
  const p95 = times[Math.floor(times.length * 0.95)];
  const p99 = times[Math.floor(times.length * 0.99)];
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  const opsPerSec = Math.round(1000 / avg);

  const result = { name, avg, mean, min, max, p50, p95, p99, opsPerSec, iterations, warmupIterations };
  results.push(result);

  const bar = '█'.repeat(Math.min(50, Math.round(opsPerSec / 5000)));
  console.log(
    `  ${name.padEnd(40)} ${String(opsPerSec).padStart(10)} ops/s  ` +
    `avg=${avg.toFixed(4)}ms  p50=${p50.toFixed(4)}ms  p99=${p99.toFixed(4)}ms  ${bar}`
  );
}

console.log('\n  What Framework Benchmarks\n');
console.log('  ' + '='.repeat(90));

// --- Signal benchmarks ---
console.log('\n  Signals\n');

bench('signal() create', () => {
  signal(0);
});

bench('signal() read', () => {
  const s = signal(42);
  for (let i = 0; i < 100; i++) s();
}, 5000);

bench('signal() write (no subscribers)', () => {
  const s = signal(0);
  for (let i = 0; i < 100; i++) s.set(i);
}, 5000);

bench('signal() write (1 subscriber)', () => {
  const s = signal(0);
  effect(() => s());
  for (let i = 0; i < 100; i++) s.set(i);
}, 5000);

bench('signal() write (10 subscribers)', () => {
  const s = signal(0);
  for (let i = 0; i < 10; i++) effect(() => s());
  for (let i = 0; i < 100; i++) s.set(i);
}, 1000);

bench('signal.peek()', () => {
  const s = signal(42);
  for (let i = 0; i < 100; i++) s.peek();
}, 5000);

// --- Computed benchmarks ---
console.log('\n  Computed\n');

bench('computed() create + read', () => {
  const a = signal(1);
  const c = computed(() => a() * 2);
  c();
});

bench('computed() chain (depth 5)', () => {
  const s = signal(1);
  const c1 = computed(() => s() * 2);
  const c2 = computed(() => c1() + 1);
  const c3 = computed(() => c2() * 3);
  const c4 = computed(() => c3() - 1);
  const c5 = computed(() => c4() + c1());
  c5();
  s.set(2);
  c5();
});

bench('computed() diamond dependency', () => {
  const s = signal(1);
  const left = computed(() => s() * 2);
  const right = computed(() => s() * 3);
  const join = computed(() => left() + right());
  join();
  s.set(2);
  join();
});

// --- Effect benchmarks ---
console.log('\n  Effects\n');

bench('effect() create + dispose', () => {
  const s = signal(0);
  const dispose = effect(() => s());
  dispose();
});

bench('effect() with 10 signal deps', () => {
  const signals = Array.from({ length: 10 }, () => signal(0));
  const dispose = effect(() => {
    let sum = 0;
    for (const s of signals) sum += s();
    // Escape the accumulator through a global. Nothing read `sum`, which left
    // the whole loop eligible for dead-code elimination and the measurement
    // meaningless. A global sink is opaque to the optimiser.
    globalThis.__benchSink = sum;
  });
  dispose();
});

// --- Batch benchmarks ---
console.log('\n  Batch\n');

bench('batch() 100 writes, 1 effect', () => {
  const s = signal(0);
  effect(() => s());
  batch(() => {
    for (let i = 0; i < 100; i++) s.set(i);
  });
}, 2000);

bench('batch() 10 signals, 10 writes each', () => {
  const signals = Array.from({ length: 10 }, () => signal(0));
  effect(() => { for (const s of signals) s(); });
  batch(() => {
    for (const s of signals) {
      for (let i = 0; i < 10; i++) s.set(i);
    }
  });
}, 2000);

// --- VNode benchmarks ---
console.log('\n  VNode / h()\n');

bench('h() element', () => {
  h('div', { class: 'foo', id: 'bar' }, 'text');
});

bench('h() nested (3 levels)', () => {
  h('div', { class: 'outer' },
    h('div', { class: 'middle' },
      h('span', null, 'inner'),
    ),
  );
});

bench('h() list of 100 items', () => {
  h('ul', null,
    ...Array.from({ length: 100 }, (_, i) =>
      h('li', { key: i }, `Item ${i}`)
    ),
  );
}, 2000);

bench('h() component call', () => {
  function Comp({ name }) {
    return h('span', null, name);
  }
  h(Comp, { name: 'test' });
});

// --- SSR benchmarks ---
console.log('\n  SSR (renderToString)\n');

bench('renderToString() simple', () => {
  renderToString(h('div', { class: 'test' }, 'Hello'));
}, 5000);

bench('renderToString() nested', () => {
  renderToString(
    h('div', null,
      h('header', null, h('h1', null, 'Title')),
      h('main', null,
        h('p', null, 'Paragraph 1'),
        h('p', null, 'Paragraph 2'),
      ),
      h('footer', null, 'Footer'),
    )
  );
}, 2000);

bench('renderToString() list of 100', () => {
  renderToString(
    h('ul', null,
      ...Array.from({ length: 100 }, (_, i) =>
        h('li', { class: 'item', 'data-index': String(i) }, `Item ${i}`)
      ),
    )
  );
}, 500);

bench('renderToString() component tree', () => {
  function Item({ text }) {
    return h('li', null, text);
  }
  function List({ items }) {
    return h('ul', null, ...items.map(t => h(Item, { text: t })));
  }
  renderToString(
    h(List, { items: Array.from({ length: 50 }, (_, i) => `Item ${i}`) })
  );
}, 500);

// --- computed() against the engine's computed ---
// docs/ASYNC.md quotes this pair. Each run of a computed made by computed()
// (the root entry) checks what its function returned; the engine's computed,
// which useMemo and stores use, does not. Each graph is built once and read by
// one effect, and an iteration is one write flushed through it. The first
// computed() installs the async core, so both sides run with it, as in an app
// that calls computed(); it comes last so that nothing above runs with it.
console.log('\n  computed() against the engine computed\n');
const { computed: rootComputed } = await import('../packages/core/src/async.js');
rootComputed(() => 0)();

function wideGraph(make) {
  const s = signal(0);
  const nodes = Array.from({ length: 1000 }, (_, i) => make(() => s() + i));
  effect(() => {
    let sum = 0;
    for (const c of nodes) sum += c();
    globalThis.__benchSink = sum;
  });
  let n = 0;
  return () => { s.set(++n); flushSync(); };
}

function chain(make) {
  const s = signal(0);
  let last = make(() => s());
  for (let i = 1; i < 1000; i++) {
    const prev = last;
    last = make(() => prev() + 1);
  }
  effect(() => { globalThis.__benchSink = last(); });
  let n = 0;
  return () => { s.set(++n); flushSync(); };
}

for (const [shape, build] of [['wide graph of 1000', wideGraph], ['chain of 1000', chain]]) {
  bench(`engine computed, ${shape}`, build(computed), 2000);
  bench(`computed(), ${shape}`, build(rootComputed), 2000);
  const [engine, root] = results.slice(-2);
  if (only === null) console.log(`  ${''.padEnd(40)} computed() takes ${(root.avg / engine.avg).toFixed(2)}x the engine computed's time`);
}

// --- Summary ---
console.log('\n  ' + '='.repeat(90));
console.log('\n  Summary\n');

const total = results.reduce((sum, r) => sum + r.avg * r.iterations, 0);
console.log(`  Total benchmark time: ${(total / 1000).toFixed(2)}s`);
console.log(`  Tests: ${results.length}`);

// `--only` with a name no operation has measures nothing: the report has no
// row for it, which the gate reports as a missing benchmark.
if (results.length > 0) {
  const fastest = results.reduce((best, r) => r.opsPerSec > best.opsPerSec ? r : best);
  const slowest = results.reduce((worst, r) => r.opsPerSec < worst.opsPerSec ? r : worst);

  console.log(`  Fastest: ${fastest.name} (${fastest.opsPerSec.toLocaleString()} ops/s)`);
  console.log(`  Slowest: ${slowest.name} (${slowest.opsPerSec.toLocaleString()} ops/s)`);
}
console.log('');

if (jsonPath) {
  writeFileSync(
    jsonPath,
    JSON.stringify({
      generatedAt: new Date().toISOString(),
      node: process.version,
      platform: process.platform,
      runtimeTier: __DEV__ ? 'development' : 'production',
      results,
    }, null, 2) + '\n'
  );
  console.log(`  Wrote JSON report: ${jsonPath}\n`);
}
