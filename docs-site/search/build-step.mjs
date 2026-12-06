// The docs search step at the end of build.mjs.
//
// 1. Builds the Headband records from the pages the build just wrote
//    (records.mjs), for the pages the site's own search index lists.
// 2. Writes dist/docs/search.js: the search box (../docs/search.js) with its
//    config inlined. The config holds the search key (only production builds
//    have one), the host, the index and each page's title and section.
// 3. On a Vercel production build with WHAT_DOCS_ADMIN_KEY, or when
//    DOCS_SEARCH_SYNC=1 asks for it, syncs the index on Headband (sync.mjs).
//    Every other build skips the sync with one line.
//
// Nothing here fails the build. Records that do not look whole leave the live
// index as it is, and a failed sync warns: the box then still searches the
// index it had, and the local search still works.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DOCS_SEARCH_DEFAULT_HOST, DOCS_SEARCH_INDEX } from './config.mjs';
import { buildDocsRecords, pageLabels } from './records.mjs';
import { recordsProblem, syncDocsIndex, syncPlan } from './sync.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Marks where the build inlines the config in ../docs/search.js. */
export const CONFIG_MARKER = '/*@what-docs-search-config*/null';
/** The whole sync, end to end. A build never waits longer than this for it. */
const OVERALL_TIMEOUT_MS = 120_000;

/**
 * This build's version: its commit's time, so builds of later commits are newer
 * whatever order they finish in. The commit is Vercel's VERCEL_GIT_COMMIT_SHA,
 * else HEAD. Null when git cannot say: then the build does not sync, because a
 * clock time would let the build that finishes last win.
 */
export function buildVersion(env = process.env, run = execFileSync) {
  const sha = env.VERCEL_GIT_COMMIT_SHA?.trim();
  const rev = sha && /^[0-9a-f]{7,40}$/i.test(sha) ? sha : 'HEAD';
  try {
    const t = Number(
      run('git', ['show', '-s', '--format=%ct', rev], {
        cwd: ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      })
    );
    if (Number.isInteger(t) && t > 0) return { version: t, from: rev === 'HEAD' ? 'HEAD' : `commit ${rev.slice(0, 12)}` };
  } catch {
    // No git, or not this commit, in this build.
  }
  return null;
}

/** The browser's search key, or "" when this build has none (local, previews, CI). */
export function searchKey(env) {
  const key = env.WHAT_DOCS_SEARCH_KEY?.trim() ?? '';
  return /^hb_src_\S+$/.test(key) ? key : '';
}

/** ../docs/search.js with its config inlined. */
export function renderSearchScript(config, src = readFileSync(join(ROOT, 'docs', 'search.js'), 'utf8')) {
  if (!src.includes(CONFIG_MARKER)) throw new Error('docs search: docs/search.js lost its config marker');
  // `<` as < so no title can close a <script>; U+2028/2029 are line breaks
  // inside a string literal on old engines.
  const json = JSON.stringify(config).replace(/[<\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  // A function, so a "$'" or "$&" in a docs title is text, not a replacement pattern.
  return src.replace(CONFIG_MARKER, () => json);
}

/**
 * @param {{ distDir: string, entries: { route: string, title: string, section: string }[],
 *           env?: Record<string, string | undefined>, fetch?: typeof fetch, git?: typeof execFileSync,
 *           log?: (msg: string) => void, warn?: (msg: string) => void }} opts
 */
export async function runDocsSearch(opts) {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((m) => console.log(`[docs-search] ${m}`));
  const warn = opts.warn ?? ((m) => console.warn(`[docs-search] warning: ${m}`));

  let records = [];
  let problem;
  try {
    records = buildDocsRecords(opts.entries, (route) =>
      readFileSync(join(opts.distDir, route.replace(/^\/+/, ''), 'index.html'), 'utf8')
    );
    problem = recordsProblem(records, opts.entries);
  } catch (err) {
    problem = err instanceof Error ? err.message : String(err);
  }
  const withBody = records.filter((r) => r.body.length > 0).length;
  log(`${records.length} records from ${opts.entries.length} pages, ${withBody} with body text`);

  const key = searchKey(env);
  writeFileSync(
    join(opts.distDir, 'docs', 'search.js'),
    renderSearchScript({
      key,
      host: env.WHAT_DOCS_SEARCH_URL?.trim() || DOCS_SEARCH_DEFAULT_HOST,
      index: DOCS_SEARCH_INDEX,
      pages: pageLabels(opts.entries),
    })
  );
  log(`docs/search.js written: ${key ? 'searches Headband, local index as fallback' : 'local index only (no search key)'}`);

  const plan = syncPlan(env);
  if (!plan.run) {
    if (problem) warn(`the built docs do not look whole: ${problem}`);
    log(`sync skipped: ${plan.reason}`);
    return { records, problem, synced: false };
  }
  if (problem) {
    warn(`the docs search index was not updated: the built docs do not look whole, so the index is left as it is: ${problem}`);
    return { records, problem, synced: false };
  }

  const found = buildVersion(env, opts.git);
  if (!found) {
    warn('the docs search index was not updated: git cannot say when this commit was made, so the build has no version');
    return { records, problem, synced: false };
  }
  const { version } = found;
  // Past the overall limit the sync is aborted, not just abandoned: no request
  // it has not sent yet goes out, so it cannot write or delete after the warning.
  const stop = new AbortController();
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      stop.abort();
      reject(new Error(`gave up after ${OVERALL_TIMEOUT_MS / 1000} s`));
    }, OVERALL_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([
      syncDocsIndex(
        { host: plan.host, adminKey: plan.adminKey, index: DOCS_SEARCH_INDEX, records, version, allowMassDelete: plan.allowMassDelete, signal: stop.signal },
        { fetch: opts.fetch ?? fetch }
      ),
      timeout,
    ]);
    if (result.skipped) {
      log(`index ${DOCS_SEARCH_INDEX} left as it is: ${result.skipped}`);
      return { records, problem, synced: false };
    }
    log(`index ${DOCS_SEARCH_INDEX} at version ${version} (${found.from}): ${result.written} written, ${result.deleted} stale removed`);
    return { records, problem, synced: true };
  } catch (err) {
    warn(`the docs search index was not updated: ${err instanceof Error ? err.message : String(err)}`);
    return { records, problem, synced: false };
  } finally {
    clearTimeout(timer);
  }
}
