import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findPackageCycles, scanAllPackages } from '../../check-cycles.mjs';

describe('check-cycles circular import gate', () => {
  it('reports zero cycles across an acyclic package', () => {
    const dir = mkdtempSync(join(tmpdir(), 'what-cycles-acyclic-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src/leaf.js'), 'export const x = 1;\n');
      writeFileSync(join(dir, 'src/mid.js'), 'import { x } from "./leaf.js";\nexport const y = x + 1;\n');
      writeFileSync(join(dir, 'src/index.js'), 'export { y } from "./mid.js";\n');
      assert.deepEqual(findPackageCycles(dir), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects direct and indirect static import/re-export cycles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'what-cycles-cyclic-'));
    try {
      mkdirSync(join(dir, 'src'), { recursive: true });
      writeFileSync(join(dir, 'src/a.js'), 'import { b } from "./b.js";\nexport const a = b;\n');
      writeFileSync(join(dir, 'src/b.js'), 'export { c as b } from "./c.js";\n');
      writeFileSync(join(dir, 'src/c.js'), 'import { a } from "./a.js";\nexport const c = a;\n');
      assert.deepEqual(findPackageCycles(dir), [['a.js', 'b.js', 'c.js']]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scans the entire monorepo with zero circular imports', () => {
    const { packagesScanned, results } = scanAllPackages();
    assert.ok(packagesScanned >= 14, `expected at least 14 packages scanned, got ${packagesScanned}`);
    assert.deepEqual(results, []);
  });
});
