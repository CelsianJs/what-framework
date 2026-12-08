import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scanText, scanRepo } from '../../check-secrets.mjs';

describe('check-secrets', () => {
  it('flags high-confidence secret patterns', () => {
    const fakeAws = 'const k = "' + 'AKIA' + 'IOSFODNN7EXAMPLE";';
    const fakeGh = 'const g = "' + 'ghp_' + 'a'.repeat(36) + '";';
    const fakeNpm = 'const n = "' + 'npm_' + 'A'.repeat(36) + '";';
    const fakePem = '-----BEGIN ' + 'PRIVATE KEY-----\nabc';

    assert.equal(scanText(fakeAws, 'a.js').map((f) => f.rule).join(','), 'aws-access-key');
    assert.equal(scanText(fakeGh, 'b.js').map((f) => f.rule).join(','), 'github-token');
    assert.equal(scanText(fakeNpm, 'c.js').map((f) => f.rule).join(','), 'npm-token');
    assert.equal(scanText(fakePem, 'd.pem').map((f) => f.rule).join(','), 'private-key');
  });

  it('respects inline secret-scan-ignore annotations', () => {
    const line = 'const sample = "' + 'AKIA' + 'IOSFODNN7EXAMPLE"; // secret-scan-ignore';
    assert.deepEqual(scanText(line, 'fixture.js'), []);
  });

  it('passes cleanly on the tracked repository', () => {
    const { filesScanned, findings } = scanRepo();
    assert.ok(filesScanned > 100);
    assert.deepEqual(findings, []);
  });
});
