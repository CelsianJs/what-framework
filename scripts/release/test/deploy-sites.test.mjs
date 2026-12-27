import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { SITES, pinnedPackages, selectSites, vuraConfig } from '../../deploy-sites.mjs';

const root = new URL('../../../', import.meta.url);
const text = (path) => readFileSync(new URL(path, root), 'utf8');
const json = (path) => JSON.parse(text(path));

test('site names are checked, and no name means every site', () => {
  assert.deepEqual(selectSites(undefined), Object.keys(SITES));
  assert.deepEqual(selectSites('docs-site, sites/playground'), ['docs-site', 'sites/playground']);
  assert.throws(() => selectSites('docs-site,nope'), /Unknown site: nope/);
  assert.throws(() => selectSites('constructor'), /Unknown site/);
});

test('every site has a domain and a project of its own', () => {
  const sites = Object.values(SITES);
  assert.equal(new Set(sites.map((site) => site.domain)).size, sites.length);
  assert.equal(new Set(sites.map((site) => site.project)).size, sites.length);
});

test('exact what-* pins are found, ranges and other packages are not', () => {
  assert.deepEqual(
    pinnedPackages({
      dependencies: { 'what-framework': '0.17.0', codemirror: '6.0.1', 'what-core': '^0.17.0' },
      devDependencies: { 'what-compiler': '0.17.0' },
    }),
    ['what-framework@0.17.0', 'what-compiler@0.17.0'],
  );
  for (const [name, { files }] of Object.entries(SITES)) {
    if (!files) assert.ok(pinnedPackages(json(`${name}/package.json`)).length > 0, `${name} pins no what-* version`);
  }
});

test('the docs redirects fit what Vura accepts', () => {
  const { redirects } = vuraConfig(json('docs-site/vercel.json'));
  assert.ok(redirects.length > 0 && redirects.length <= 50, `${redirects.length} redirects`);
  for (const { source, destination, permanent } of redirects) {
    assert.equal(typeof permanent, 'boolean', `${source} must say if it is permanent`);
    assert.match(source, /^\/[^():?*]*(?::path\*)?$/, source);
    assert.match(destination, /^\//, destination);
  }
});

test('the playground modules stay readable from its sandboxed preview', () => {
  const { headers } = json('sites/playground/vura.json');
  assert.deepEqual(headers, [{ source: '/vendor/(.*)', headers: { 'Access-Control-Allow-Origin': '*' } }]);
});

test('only the upload step holds the deploy token, and only main can use it', () => {
  const workflow = text('.github/workflows/deploy-sites.yml');
  assert.doesNotMatch(workflow, /pull_request/);
  assert.match(workflow, /permissions:\n {2}contents: read\n/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /environment: vura-sites/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.equal(workflow.match(/secrets\.VURA_TOKEN/g).length, 1);
  assert.ok(workflow.indexOf('secrets.VURA_TOKEN') > workflow.indexOf('- name: Deploy\n'));
  for (const [, sha] of workflow.matchAll(/uses: [\w/-]+@([^\s]+)/g)) assert.match(sha, /^[a-f0-9]{40}$/);
});
