// A devtools subscriber that throws (a panel bug, an MCP client mid-reconnect)
// is logged, and the other subscribers still get the event. Before, the error
// was swallowed: the panel stopped updating and nothing said why.
//
// Runs in its own file: installDevTools is a process-wide singleton.

import { test } from 'node:test';
import assert from 'node:assert/strict';

globalThis.__WHAT_DEV__ = true;
globalThis.window = {};
const core = await import('../../core/src/index.js');
const internal = await import('../../core/src/entries/internal.js');
const { installDevTools, subscribe } = await import('../src/index.js');
installDevTools(internal);

test('a subscriber that throws is logged and the next one still gets the event', () => {
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  const seen = [];
  const offBroken = subscribe(() => { throw new Error('panel bug'); });
  const offWorking = subscribe((event) => seen.push(event));
  try {
    core.createRoot(() => core.signal(0, 'watched'));
    core.flushSync();
  } finally {
    offBroken();
    offWorking();
    console.error = original;
  }
  assert.ok(seen.length > 0, 'the working subscriber got events');
  assert.ok(logged.length > 0, 'the error was logged');
  assert.match(String(logged[0][0]), /\[what-devtools\] a "\w[\w:-]*" listener threw/);
  assert.equal(logged[0][1].message, 'panel bug');
});
