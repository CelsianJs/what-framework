import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CLI, SITES, eachSite, pinnedPackages, selectSites, vuraConfig } from '../../deploy-sites.mjs';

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

test('every site keeps the headers it had, so the sandboxed preview can load the playground modules', () => {
  const [{ source, headers }] = vuraConfig({}).headers;
  assert.equal(source, '/(.*)');
  assert.equal(headers['Access-Control-Allow-Origin'], '*');
  assert.match(headers['Strict-Transport-Security'], /^max-age=\d+$/);
});

test('a site that fails does not hold back the others', async () => {
  const seen = [];
  const result = await eachSite(['a', 'b', 'c', 'd'], async (name) => {
    seen.push(name);
    if (name === 'b') throw new Error('broken');
    return name !== 'c';
  });
  assert.deepEqual(seen, ['a', 'b', 'c', 'd']);
  assert.deepEqual(result, { done: ['a', 'd'], failed: ['b'] });
});

const workflow = text('.github/workflows/deploy-sites.yml');
/** The text of one job. */
const job = (name) => workflow.split(/\n {2}(?=[a-z]+:\n {4})/).find((part) => part.startsWith(`${name}:`));

test('the deploy token is on a machine that runs no site code, and only for main', () => {
  assert.doesNotMatch(workflow, /pull_request/);
  assert.match(workflow, /permissions:\n {2}contents: read\n/);
  assert.match(workflow, /cancel-in-progress: false/);
  assert.equal(workflow.match(/secrets\.VURA_TOKEN/g).length, 1);
  assert.match(job('deploy'), /secrets\.VURA_TOKEN/);
  assert.match(job('deploy'), /environment: vura-sites/);
  assert.doesNotMatch(job('deploy'), /deploy-sites\.mjs build/);
  assert.doesNotMatch(job('others'), /secrets\.|environment:/);
  assert.match(job('docs'), /environment: docs-search\n/);
  // A build may only land in a dist folder. The CLI runs code it finds beside one.
  const downloads = [...job('deploy').matchAll(/download-artifact@[^\n]+\n {8}with:\n {10}artifact-ids: [^\n]+\n {10}path: ([^\n]+)/g)];
  assert.deepEqual(downloads.map(([, path]) => path), ['docs-site/dist', '${{ runner.temp }}/other-sites']);
  assert.equal(workflow.match(/download-artifact@/g).length, downloads.length);
  for (const name of ['docs', 'others']) assert.match(job(name), /github\.ref == 'refs\/heads\/main'/);
  for (const [, sha] of workflow.matchAll(/uses: [\w/-]+@([^\s]+)/g)) assert.match(sha, /^[a-f0-9]{40}$/);
});

test('the workflow builds every site, with the CLI the script uses', () => {
  const built = [...workflow.matchAll(/deploy-sites\.mjs build --sites (\S+)/g)].flatMap(([, sites]) => sites.split(','));
  assert.deepEqual(built.sort(), Object.keys(SITES).sort());
  const copied = job('deploy').match(/for site in (.+); do/)[1].split(' ').map((name) => `sites/${name}`);
  assert.deepEqual([...copied, 'docs-site'].sort(), Object.keys(SITES).sort());
  assert.ok(workflow.includes(`npx --yes ${CLI} `));
});

test('it follows the release workflow by its real name', () => {
  const [, name] = text('.github/workflows/release-and-deploy.yml').match(/^name: (.+)$/m);
  assert.ok(workflow.includes(`workflows: ['${name}']`), name);
});
