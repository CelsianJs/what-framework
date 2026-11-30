import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { checkLinks } from '../../../docs-site/scripts/check-links.mjs';

function site(t, pages) {
  const dist = mkdtempSync(join(tmpdir(), 'what-docs-links-'));
  t.after(() => rmSync(dist, { recursive: true, force: true }));
  for (const [file, text] of Object.entries({ 'search-index.json': '[]', ...pages })) {
    const path = join(dist, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return dist;
}

test('checks relative URLs with query and fragment against clean routes', (t) => {
  const dist = site(t, {
    'docs/intro/index.html': `<a href='../actions/?from=intro#form'>Actions</a>
      <script>const unused = '<a href="/missing">';</script>
      <!-- <a href="/missing"> --><a href="https://example.com/missing">External</a>`,
    'docs/actions/index.html': '<h2 id=form>Form</h2>',
    'llms.txt': '[Actions](https://whatfw.com/docs/actions#form)',
    'search-index.json': '[{"route":"/docs/actions"}]',
  });
  assert.deepEqual(checkLinks(dist), { checked: 3, pages: 2 });
});

test('fails on a nonexistent page, anchor, asset, and search route', (t) => {
  const dist = site(t, {
    'index.html': '<a href="/docs.html#form">Actions</a><a href="#missing">Section</a><script src="/app.js"></script>',
    'search-index.json': '[{"route":"/unpublished"}]',
  });
  assert.throws(() => checkLinks(dist), (error) => {
    assert.match(error.message, /4 broken internal links/);
    assert.match(error.message, /index\.html: \/docs\.html#form \(missing target\)/);
    assert.match(error.message, /index\.html: #missing \(missing anchor\)/);
    assert.match(error.message, /index\.html: \/app\.js \(missing target\)/);
    assert.match(error.message, /search-index\.json: \/unpublished \(missing target\)/);
    return true;
  });
});
