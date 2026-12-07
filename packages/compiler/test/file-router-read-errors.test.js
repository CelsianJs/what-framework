// generateRoutesModule and generateServerRoutesModule read each page for its
// `export const page` config and its loader/preload/middleware exports. A page
// they cannot read was taken for a client page with no exports, silently: its
// loader never ran and static generation skipped it. Now a read error names the
// file; a page removed since the scan still reads as empty, for the bundler to
// report.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateRoutesModule, generateServerRoutesModule } from '../src/file-router.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'what-file-router-read-'));
const pages = path.join(root, 'src', 'pages');
const locked = path.join(pages, 'locked.jsx');
const canLock = process.getuid?.() !== 0 && process.platform !== 'win32';

describe('file router: a page it cannot read', () => {
  before(() => {
    fs.mkdirSync(pages, { recursive: true });
    fs.writeFileSync(path.join(pages, 'index.jsx'), 'export default () => null;\n');
    fs.writeFileSync(locked, 'export async function loader() { return 1; }\nexport default () => null;\n');
    fs.chmodSync(locked, 0o000);
  });
  after(() => {
    fs.chmodSync(locked, 0o644);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('throws an error naming the file, from both route modules', { skip: !canLock && 'root reads any file' }, () => {
    for (const generate of [generateRoutesModule, generateServerRoutesModule]) {
      assert.throws(() => generate(pages, root), (err) => err.code === 'EACCES' && err.message.includes(locked), generate.name);
    }
  });

  it('reads a readable page\'s exports as before', () => {
    fs.chmodSync(locked, 0o644);
    try {
      assert.match(generateServerRoutesModule(pages, root), /loader/);
    } finally {
      fs.chmodSync(locked, 0o000);
    }
  });
});
