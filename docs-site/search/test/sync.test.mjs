import assert from 'node:assert/strict';
import test from 'node:test';
import { DOCS_SEARCH_SETTINGS } from '../config.mjs';
import { byteBatches, DocsSyncError, recordsProblem, syncDocsIndex, syncPlan } from '../sync.mjs';

const ADMIN = 'hb_adm_live_test';

test('syncPlan runs only on a production build with an admin key, or when asked', () => {
  assert.equal(syncPlan({}).run, false);
  assert.match(syncPlan({ VERCEL_ENV: 'preview', WHAT_DOCS_ADMIN_KEY: ADMIN }).reason, /not a production build/);
  assert.match(syncPlan({ VERCEL_ENV: 'production' }).reason, /WHAT_DOCS_ADMIN_KEY is not set/);
  assert.match(syncPlan({ VERCEL_ENV: 'production', WHAT_DOCS_ADMIN_KEY: 'hb_src_live_x' }).reason, /not an admin key/);
  assert.deepEqual(syncPlan({ VERCEL_ENV: 'production', WHAT_DOCS_ADMIN_KEY: ` ${ADMIN}\n` }), {
    run: true,
    adminKey: ADMIN,
    host: 'https://api.headband.dev',
    allowMassDelete: false,
  });
  assert.equal(syncPlan({ VERCEL_ENV: 'production', WHAT_DOCS_ADMIN_KEY: ADMIN, DOCS_SEARCH_ALLOW_DELETE: '1' }).allowMassDelete, true);
  assert.equal(syncPlan({ DOCS_SEARCH_SYNC: '1', WHAT_DOCS_ADMIN_KEY: ADMIN, WHAT_DOCS_SEARCH_URL: 'http://localhost:9' }).host, 'http://localhost:9');
});

function rec(page, anchor, body = 'text') {
  return { id: anchor ? `${page}__${anchor}` : page, page, anchor, title: 't', body, code: '' };
}

test('recordsProblem refuses records that do not look whole', () => {
  const pages = [{ route: 'a' }, { route: 'b' }];
  assert.equal(recordsProblem([], []), 'the site search index has no pages');
  assert.match(recordsProblem([rec('a', '')], pages), /no record for 1 pages: b/);
  assert.match(recordsProblem([rec('a', '', ''), rec('b', '', '')], pages), /only 0 of 2 pages have any body text/);
  assert.match(recordsProblem([rec('a', ''), rec('b', ''), rec('a', 'x')], pages), /only 1 anchors across 2 pages/);
  assert.match(
    recordsProblem([rec('a', ''), rec('b', ''), rec('a', 'x', ''), rec('a', 'y', ''), rec('b', 'z')], pages),
    /only 1 of 3 anchors have any text/
  );
  assert.equal(recordsProblem([rec('a', ''), rec('b', ''), rec('a', 'x'), rec('b', 'y')], pages), null);
});

test('byteBatches cuts by JSON size and keeps order', () => {
  const records = Array.from({ length: 10 }, (_, i) => ({ id: String(i), body: 'x'.repeat(100) }));
  const batches = byteBatches(records, 350);
  assert.ok(batches.length > 1);
  assert.deepEqual(batches.flat(), records);
  for (const b of batches) assert.ok(b.length >= 1);
  assert.equal(byteBatches(records).length, 1);
});

/**
 * A fake Headband. `existing` is what the index holds, `tasks` maps a task uid
 * to its status. Every request is recorded in `calls`.
 */
function fakeHeadband({ existing = [], taskStatus = () => 'succeeded', writeAnswer, createStatus = 202 } = {}) {
  const calls = [];
  let nextTask = 1;
  const json = (status, body) => ({ status, json: async () => body });
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: u.pathname, search: u.search, body, auth: init.headers?.Authorization });
    if (init.method === 'POST' && u.pathname === '/v1/indexes') {
      return createStatus === 409 ? json(409, { code: 'index_already_exists' }) : json(createStatus, { taskUid: 0 });
    }
    if (init.method === 'PATCH') return json(202, { taskUid: 'settings' });
    if (init.method === 'GET' && u.pathname === '/v1/documents') {
      const offset = Number(u.searchParams.get('offset'));
      return json(200, { results: existing.slice(offset, offset + 1000) });
    }
    if (init.method === 'POST' && u.pathname === '/v1/documents') {
      if (writeAnswer) return writeAnswer();
      return json(202, { taskUid: nextTask++ });
    }
    if (init.method === 'GET' && u.pathname.startsWith('/v1/tasks/')) {
      const uid = u.pathname.split('/').pop();
      const status = taskStatus(uid);
      return json(200, { status, error: status === 'failed' ? { message: 'document too big' } : null });
    }
    if (init.method === 'DELETE') return json(202, { taskUid: 'delete' });
    return json(404, { code: 'not_found' });
  };
  return { fetch, calls };
}

const RECORDS = [
  { id: 'a', page: '/a', anchor: '', body: 'x'.repeat(200) },
  { id: 'a__h', page: '/a', anchor: 'h', body: 'y'.repeat(200) },
  { id: 'b', page: '/b', anchor: '', body: 'z'.repeat(200) },
];
const OPTS = { host: 'https://api.headband.dev/', adminKey: ADMIN, index: 'what-docs', records: RECORDS, version: 100 };
const noSleep = async () => {};

test('syncDocsIndex creates, applies settings, writes, waits, then deletes only stale ids it may', async () => {
  const hb = fakeHeadband({
    existing: [
      { id: 'a', version: 90 },
      { id: 'gone', version: 90 },
      { id: 'kept-by-equal', version: 100 },
    ],
    createStatus: 409,
  });
  const result = await syncDocsIndex(OPTS, { fetch: hb.fetch, sleep: noSleep });
  assert.deepEqual(result, { written: 3, deleted: 2 });
  const steps = hb.calls.map((c) => `${c.method} ${c.path}`);
  assert.deepEqual(steps, [
    'POST /v1/indexes',
    'GET /v1/documents',
    'PATCH /v1/indexes/what-docs/settings',
    'GET /v1/tasks/settings',
    'POST /v1/documents',
    'GET /v1/tasks/1',
    'DELETE /v1/documents',
    'GET /v1/tasks/delete',
  ]);
  assert.ok(hb.calls.every((c) => c.auth === `Bearer ${ADMIN}`));
  assert.deepEqual(hb.calls[2].body, DOCS_SEARCH_SETTINGS);
  assert.ok(DOCS_SEARCH_SETTINGS.displayedAttributes.includes('version'));
  assert.ok(hb.calls[4].body.every((d) => d.version === 100));
  assert.deepEqual(hb.calls[6].body, { ids: ['gone', 'kept-by-equal'] });
});

test('syncDocsIndex waits for the task of every write batch', async () => {
  const hb = fakeHeadband();
  const result = await syncDocsIndex({ ...OPTS, batchBytes: 300 }, { fetch: hb.fetch, sleep: noSleep });
  assert.equal(result.written, 3);
  const writes = hb.calls.filter((c) => c.method === 'POST' && c.path === '/v1/documents');
  const waits = hb.calls.filter((c) => c.path.startsWith('/v1/tasks/')).map((c) => c.path);
  assert.equal(writes.length, 3);
  assert.deepEqual(waits, ['/v1/tasks/settings', '/v1/tasks/1', '/v1/tasks/2', '/v1/tasks/3']);
});

test('a failed task in an earlier batch fails the sync, and nothing is deleted', async () => {
  const hb = fakeHeadband({ existing: [{ id: 'gone', version: 1 }], taskStatus: (uid) => (uid === '1' ? 'failed' : 'succeeded') });
  await assert.rejects(
    syncDocsIndex({ ...OPTS, batchBytes: 300 }, { fetch: hb.fetch, sleep: noSleep }),
    (err) => err instanceof DocsSyncError && /task 1 failed: document too big/.test(err.message)
  );
  assert.ok(!hb.calls.some((c) => c.method === 'DELETE'));
});

test('a write that answers no task fails the sync', async () => {
  const hb = fakeHeadband({ writeAnswer: () => ({ status: 202, json: async () => ({}) }) });
  await assert.rejects(syncDocsIndex(OPTS, { fetch: hb.fetch, sleep: noSleep }), /answered no task/);
});

test('a write the API refuses fails the sync with its status', async () => {
  const hb = fakeHeadband({ writeAnswer: () => ({ status: 413, json: async () => ({ code: 'payload_too_large' }) }) });
  await assert.rejects(syncDocsIndex(OPTS, { fetch: hb.fetch, sleep: noSleep }), /write documents: 413 payload_too_large/);
});

test('a task still pending past the wait fails the sync', async () => {
  const hb = fakeHeadband({ taskStatus: (uid) => (uid === 'settings' ? 'succeeded' : 'processing') });
  await assert.rejects(syncDocsIndex({ ...OPTS, taskWaitMs: 0 }, { fetch: hb.fetch, sleep: noSleep }), /task 1 still processing/);
});

test('an older build writes nothing when a newer one already synced', async () => {
  const hb = fakeHeadband({ existing: [{ id: 'a', version: 200 }] });
  const result = await syncDocsIndex(OPTS, { fetch: hb.fetch, sleep: noSleep });
  assert.equal(result.written, 0);
  assert.match(result.skipped, /newer build \(version 200\)/);
  assert.ok(!hb.calls.some((c) => c.method === 'POST' && c.path === '/v1/documents'));
  assert.ok(!hb.calls.some((c) => c.method === 'PATCH'), 'an older build does not roll back the settings');
});

test('an index whose documents come back without versions stops the sync', async () => {
  const hb = fakeHeadband({ existing: [{ id: 'a' }, { id: 'gone' }] });
  await assert.rejects(syncDocsIndex(OPTS, { fetch: hb.fetch, sleep: noSleep }), /none of 2 documents came back with a version/);
  assert.ok(!hb.calls.some((c) => c.method === 'POST' && c.path === '/v1/documents'));
});

test('a failed settings or delete task fails the sync', async () => {
  let hb = fakeHeadband({ taskStatus: (uid) => (uid === 'settings' ? 'failed' : 'succeeded') });
  await assert.rejects(syncDocsIndex(OPTS, { fetch: hb.fetch, sleep: noSleep }), /apply settings: task settings failed/);
  assert.ok(!hb.calls.some((c) => c.method === 'POST' && c.path === '/v1/documents'));
  hb = fakeHeadband({ existing: [{ id: 'gone', version: 1 }], taskStatus: (uid) => (uid === 'delete' ? 'failed' : 'succeeded') });
  await assert.rejects(syncDocsIndex(OPTS, { fetch: hb.fetch, sleep: noSleep }), /delete stale documents: task delete failed/);
});

test('deleting more than a quarter of a large index takes DOCS_SEARCH_ALLOW_DELETE', async () => {
  const existing = Array.from({ length: 100 }, (_, i) => ({ id: `old-${i}`, version: 50 }));
  let hb = fakeHeadband({ existing });
  await assert.rejects(syncDocsIndex(OPTS, { fetch: hb.fetch, sleep: noSleep }), /refused to delete 100 of 100 documents \(more than 25\)/);
  assert.ok(hb.calls.some((c) => c.method === 'POST' && c.path === '/v1/documents'), 'the new records are still written');
  assert.ok(!hb.calls.some((c) => c.method === 'DELETE'));
  hb = fakeHeadband({ existing });
  const result = await syncDocsIndex({ ...OPTS, allowMassDelete: true }, { fetch: hb.fetch, sleep: noSleep });
  assert.equal(result.deleted, 100);
  // A small index may lose up to 20 ids at once.
  hb = fakeHeadband({ existing: existing.slice(0, 20) });
  assert.equal((await syncDocsIndex(OPTS, { fetch: hb.fetch, sleep: noSleep })).deleted, 20);
});

test('a create that fails for another reason, or a network error, fails the sync', async () => {
  const hb = fakeHeadband({ createStatus: 500 });
  await assert.rejects(syncDocsIndex(OPTS, { fetch: hb.fetch, sleep: noSleep }), /create index: 500/);
  await assert.rejects(
    syncDocsIndex(OPTS, { fetch: async () => { throw new Error('ECONNRESET'); }, sleep: noSleep }),
    /POST \/v1\/indexes: ECONNRESET/
  );
});

test('a stopped sync sends nothing more', async () => {
  const hb = fakeHeadband();
  const stop = new AbortController();
  stop.abort();
  await assert.rejects(syncDocsIndex({ ...OPTS, signal: stop.signal }, { fetch: hb.fetch, sleep: noSleep }), /the sync was stopped/);
  assert.equal(hb.calls.length, 0);
});
