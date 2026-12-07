// The bridge's default ports. They were 9229/9230: 9229 is the port of
// `node --inspect`, so a debugged process kept the bridge from starting.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBridge } from '../src/bridge.js';
import { createDiscoveryHandler } from '../src/vite-plugin.js';

test('the bridge and the dev server\'s discovery default to 9428 and 9429, off the inspector port', async () => {
  const root = mkdtempSync(join(tmpdir(), 'what-mcp-default-port-'));
  const bridge = createBridge({ projectRoot: root, onError: () => {} });
  try {
    assert.equal(bridge.port, 9428);
    assert.equal(bridge.controlPort, 9429);
  } finally {
    bridge.close();
  }

  // With no bridge file to read, the dev server pairs on the default control port.
  const asked = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => { asked.push(String(url)); throw new Error('no bridge'); };
  try {
    const res = { headers: {}, setHeader() {}, end(body) { this.body = body; } };
    await createDiscoveryHandler({ root, token: 'key' })({ headers: { host: 'localhost:5173' } }, res);
    assert.deepEqual(JSON.parse(res.body), { bridge: false });
  } finally {
    globalThis.fetch = realFetch;
    rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(asked, ['http://127.0.0.1:9429/__what_mcp_pair']);
});
