// Shard 2 of 4 of the reactivity oracle's generated cases: the same cases
// reactivity-oracle.test.js describes, in a file of their own so the test
// runner compiles them alongside the other shards (fixtures/reactivity-oracle-run.js).

import { describe, it } from 'node:test';
import { runShard, shardTitle } from './fixtures/reactivity-oracle-run.js';

describe('reactivity oracle', () => {
  it(shardTitle(1), () => runShard(1));
});
