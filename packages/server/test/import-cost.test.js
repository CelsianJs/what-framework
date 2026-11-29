// Start with a fresh process for each public entry and export condition:
// the test runner itself may already have loaded HTTP or fetch.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

describe('what-server import cost', () => {
  for (const entry of ['what-framework/server', 'what-server']) {
    for (const tier of ['development', 'production']) {
      it(`${entry} (${tier}) loads HTTP only when creating a server`, () => {
        const { imported, created } = JSON.parse(execFileSync(process.execPath, [
          `--conditions=${tier}`, '--input-type=module', '-e', `
            const before = process.moduleLoadList.length;
            const { createServer } = await import(${JSON.stringify(entry)});
            const imported = process.moduleLoadList.slice(before);
            const server = createServer();
            if (typeof server.listen !== 'function') throw new Error('Expected a synchronous HTTP server');
            const created = process.moduleLoadList.slice(before + imported.length);
            console.log(JSON.stringify({ imported, created }));
          `,
        ], { cwd: new URL('../../../', import.meta.url), encoding: 'utf8' }));
        assert.ok(!imported.some((m) => m === 'NativeModule http' || m.includes('undici')), imported.join('\n'));
        assert.ok(created.includes('NativeModule http'), created.join('\n'));
      });
    }
  }
});
