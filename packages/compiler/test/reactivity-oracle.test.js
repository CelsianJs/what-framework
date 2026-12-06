// The compiler's static reactivity analysis, by differential oracle
// (fixtures/reactivity-oracle.js has the space). Each generated module is
// compiled as written and as its reference, with every JSX expression a
// function; both are mounted, every signal is written, and the two DOMs must
// match after mount and after every write. A divergence is a read the
// analysis took for static that reads a signal; the report names the case,
// and its module source is the reproduction. Reads the analysis wrapped that
// never re-ran in the reference are false positives, counted and measured in
// bytes of emitted wrapper.
//
// The committed run is a fixed seed; a wider one is an environment variable
// away, and reproducible from its seed alone. The cases are split over this
// file and three more (fixtures/reactivity-oracle-run.js), so run all four:
//   WHAT_REACTIVITY_CASES=50000 WHAT_REACTIVITY_SEED=7 node --test packages/compiler/test/reactivity-oracle*.test.js

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compileJSX } from '../../../test-utils/compile.js';
import { makeRandom, pathological, helperChain } from './fixtures/reactivity-oracle.js';
// Installs the DOM before what-core loads; the other shards of the generated
// cases are reactivity-oracle-2.test.js to reactivity-oracle-4.test.js.
import { SEED, load, runShard, shardTitle } from './fixtures/reactivity-oracle-run.js';

const { h, mount, flushSync } = await import('../../core/src/index.js');

describe('reactivity oracle', () => {
  it(shardTitle(0), () => runShard(0));

  it('never throws on deep and pathological shapes, and keeps them reactive', async () => {
    const g = makeRandom(SEED);
    for (const size of [50, 400, 2500]) {
      for (const [i, source] of pathological(g, size).entries()) {
        let code;
        assert.doesNotThrow(() => { code = compileJSX(source); }, `shape ${i} at size ${size}`);
        const { View, s0 } = await load(code);
        const host = document.createElement('div');
        const stop = mount(h(View), host);
        const before = host.textContent;
        s0('changed');
        flushSync();
        assert.notEqual(host.textContent, before, `shape ${i} at size ${size} stays reactive`);
        stop();
      }
    }
  });

  // Deeper than a JavaScript stack runs, so the program cannot be mounted: the
  // analysis must still follow the graph without recursing, to the read.
  it('follows a call graph 10,000 helpers deep without recursing on the stack', () => {
    let code;
    assert.doesNotThrow(() => { code = compileJSX(helperChain(10000)); });
    assert.match(code, /_\$insert\(_el\$0, \(\) => h10000\('a'\)\)/);
  });
});
