import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildVersion, CONFIG_MARKER, renderSearchScript, runDocsSearch, searchKey } from '../build-step.mjs';

const KEY = 'hb_src_live_test';
const ADMIN = 'hb_adm_live_test';

test('searchKey takes only a search key', () => {
  assert.equal(searchKey({}), '');
  assert.equal(searchKey({ WHAT_DOCS_SEARCH_KEY: ADMIN }), '');
  assert.equal(searchKey({ WHAT_DOCS_SEARCH_KEY: ` ${KEY}\n` }), KEY);
});

test('buildVersion is the commit time of Vercel\'s commit, else HEAD, else nothing', () => {
  const seen = [];
  const git = (cmd, args) => { seen.push(args.at(-1)); return '1795900000\n'; };
  assert.deepEqual(buildVersion({ VERCEL_GIT_COMMIT_SHA: 'abcdef1234567890' }, git), { version: 1795900000, from: 'commit abcdef123456' });
  assert.deepEqual(buildVersion({ VERCEL_GIT_COMMIT_SHA: '--evil' }, git), { version: 1795900000, from: 'HEAD' });
  assert.deepEqual(seen, ['abcdef1234567890', 'HEAD']);
  assert.equal(buildVersion({}, () => { throw new Error('no git'); }), null);
  assert.equal(buildVersion({}, () => ''), null);
  // This checkout has git.
  assert.ok(buildVersion({}).version > 1_700_000_000);
});

test('renderSearchScript inlines the config at the marker, as data', () => {
  const src = `var CONFIG = ${CONFIG_MARKER};`;
  const out = renderSearchScript({ key: KEY, pages: { '/a': ["$& </script> $'", 'S\u2028'] } }, src);
  assert.ok(!out.includes(CONFIG_MARKER));
  assert.ok(!out.includes('</script>'));
  assert.ok(!out.includes('\u2028'));
  const config = JSON.parse(out.slice('var CONFIG = '.length, -1));
  assert.deepEqual(config.pages['/a'], ["$& </script> $'", 'S\u2028']);
  assert.throws(() => renderSearchScript({}, 'var CONFIG = null;'), /lost its config marker/);
  // The real script carries the marker.
  assert.ok(renderSearchScript({ key: '' }).includes('var CONFIG = {"key":""}'));
});

/** A built site of two pages, as build.mjs leaves it. */
function site(pageHtml = '<main><p>Intro</p><h2 id="one">One</h2><p>Body</p></main>') {
  const dir = mkdtempSync(join(tmpdir(), 'what-docs-search-'));
  mkdirSync(join(dir, 'docs', 'a'), { recursive: true });
  mkdirSync(join(dir, 'docs', 'b'), { recursive: true });
  writeFileSync(join(dir, 'docs', 'a', 'index.html'), pageHtml);
  writeFileSync(join(dir, 'docs', 'b', 'index.html'), pageHtml);
  const entries = [
    { route: '/docs/a', title: 'A', section: 'Learn' },
    { route: '/docs/b', title: 'B', section: 'Reference' },
  ];
  return { dir, entries, script: () => readFileSync(join(dir, 'docs', 'search.js'), 'utf8') };
}

function quiet() {
  const lines = [];
  return { lines, log: (m) => lines.push(`log ${m}`), warn: (m) => lines.push(`warn ${m}`) };
}

test('a local build writes the script without a key and does not sync', async (t) => {
  const s = site();
  t.after(() => rmSync(s.dir, { recursive: true, force: true }));
  const out = quiet();
  let fetched = 0;
  const r = await runDocsSearch({ distDir: s.dir, entries: s.entries, env: {}, fetch: async () => { fetched++; }, ...out });
  assert.equal(r.synced, false);
  assert.equal(r.records.length, 4);
  assert.equal(fetched, 0);
  assert.ok(s.script().includes('"key":""'));
  assert.ok(s.script().includes('"/docs/b":["B","Reference"]'));
  assert.ok(out.lines.some((l) => /sync skipped: not a production build/.test(l)));
});

test('a production build inlines the search key, never the admin key, and syncs', async (t) => {
  const s = site();
  t.after(() => rmSync(s.dir, { recursive: true, force: true }));
  const out = quiet();
  const paths = [];
  const fetch = async (url, init) => {
    const u = new URL(url);
    paths.push(`${init.method} ${u.pathname}`);
    const body = u.pathname === '/v1/documents' && init.method === 'POST' ? { taskUid: 7 }
      : u.pathname.startsWith('/v1/tasks/') ? { status: 'succeeded' }
      : u.pathname === '/v1/documents' ? { results: [] } : {};
    return { status: init.method === 'GET' ? 200 : 202, json: async () => body };
  };
  const env = { VERCEL_ENV: 'production', WHAT_DOCS_SEARCH_KEY: KEY, WHAT_DOCS_ADMIN_KEY: ADMIN };
  const r = await runDocsSearch({ distDir: s.dir, entries: s.entries, env, fetch, git: () => '1795900000', ...out });
  assert.equal(r.synced, true);
  assert.ok(s.script().includes(`"key":"${KEY}"`));
  assert.ok(!s.script().includes(ADMIN));
  assert.ok(paths.includes('GET /v1/tasks/7'));
  assert.ok(out.lines.some((l) => /index what-docs at version 1795900000 \(HEAD\): 4 written, 0 stale removed/.test(l)));
});

test('a build whose commit time git cannot tell does not sync', async (t) => {
  const s = site();
  t.after(() => rmSync(s.dir, { recursive: true, force: true }));
  const out = quiet();
  let fetched = 0;
  const env = { VERCEL_ENV: 'production', WHAT_DOCS_ADMIN_KEY: ADMIN };
  const r = await runDocsSearch({ distDir: s.dir, entries: s.entries, env, fetch: async () => { fetched++; }, git: () => { throw new Error('no git'); }, ...out });
  assert.equal(r.synced, false);
  assert.equal(fetched, 0);
  assert.ok(out.lines.some((l) => /git cannot say when this commit was made/.test(l)));
});

test('records that do not look whole leave the index alone, even on production', async (t) => {
  const s = site('<main><p>no headings at all</p></main>');
  t.after(() => rmSync(s.dir, { recursive: true, force: true }));
  const out = quiet();
  let fetched = 0;
  const env = { VERCEL_ENV: 'production', WHAT_DOCS_SEARCH_KEY: KEY, WHAT_DOCS_ADMIN_KEY: ADMIN };
  const r = await runDocsSearch({ distDir: s.dir, entries: s.entries, env, fetch: async () => { fetched++; }, ...out });
  assert.equal(r.synced, false);
  assert.match(r.problem, /anchors/);
  assert.equal(fetched, 0);
  assert.ok(out.lines.some((l) => /^warn the docs search index was not updated/.test(l)));
  // The box still works from the local index.
  assert.ok(s.script().includes(`"key":"${KEY}"`));
});

test('a missing built page is a problem, not a crash', async (t) => {
  const s = site();
  t.after(() => rmSync(s.dir, { recursive: true, force: true }));
  const out = quiet();
  const r = await runDocsSearch({ distDir: s.dir, entries: [...s.entries, { route: '/docs/missing', title: 'M', section: 'S' }], env: {}, ...out });
  assert.match(r.problem, /ENOENT/);
});

test('a failed sync warns and resolves', async (t) => {
  const s = site();
  t.after(() => rmSync(s.dir, { recursive: true, force: true }));
  const out = quiet();
  const env = { VERCEL_ENV: 'production', WHAT_DOCS_ADMIN_KEY: ADMIN };
  const r = await runDocsSearch({ distDir: s.dir, entries: s.entries, env, fetch: async () => { throw new Error('offline'); }, git: () => '1795900000', ...out });
  assert.equal(r.synced, false);
  assert.ok(out.lines.some((l) => /^warn the docs search index was not updated: POST \/v1\/indexes: offline/.test(l)));
});
