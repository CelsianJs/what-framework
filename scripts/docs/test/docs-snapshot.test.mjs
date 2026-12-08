import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { minorOf, syncDocsVersions } from '../../docs-snapshot.mjs';

function createFixtureRepo() {
  const root = mkdtempSync(join(tmpdir(), 'what-docs-snapshot-'));
  mkdirSync(join(root, 'packages', 'what'), { recursive: true });
  mkdirSync(join(root, 'docs-site', 'docs', 'learn'), { recursive: true });
  mkdirSync(join(root, 'docs-site', 'docs', 'reference'), { recursive: true });
  mkdirSync(join(root, 'docs-site', 'docs', 'tutorial'), { recursive: true });

  writeFileSync(join(root, 'packages', 'what', 'package.json'), JSON.stringify({ name: 'what-framework', version: '0.15.1' }, null, 2) + '\n');
  writeFileSync(join(root, 'docs-site', 'docs', 'index.html'), '<html><body>landing</body></html>');
  writeFileSync(join(root, 'docs-site', 'docs', 'learn', 'signals.html'), '<html><body>signals</body></html>');
  writeFileSync(join(root, 'docs-site', 'docs', 'reference', 'signal.html'), '<html><body>signal ref</body></html>');
  writeFileSync(join(root, 'docs-site', 'docs', 'tutorial', 'index.html'), '<html><body>tutorial</body></html>');
  writeFileSync(join(root, 'docs-site', 'docs', 'search.js'), '// should not be copied into archived snapshot');

  writeFileSync(
    join(root, 'docs-site', 'versions.json'),
    JSON.stringify({
      latest: '0.15',
      latestExact: '0.15.1',
      versions: [
        { id: '0.15', exact: '0.15.1', tag: 'v0.15.1', status: 'latest', released: '2026-12-04' },
        { id: '0.14', exact: '0.14.0', tag: 'v0.14.0', status: 'archived', released: '2026-10-13' },
      ],
    }, null, 2) + '\n',
  );

  writeFileSync(
    join(root, 'docs-site', 'vercel.json'),
    JSON.stringify({
      buildCommand: 'npm run build',
      outputDirectory: 'dist',
      redirects: [
        { source: '/v/latest/:path*', destination: '/docs/:path*', permanent: false },
        { source: '/v/0.15.1/:path*', destination: '/docs/:path*', permanent: false },
        { source: '/v/0.14.0/:path*', destination: '/v/0.14/:path*', permanent: true },
      ],
    }, null, 2) + '\n',
  );

  writeFileSync(
    join(root, 'docs-site', 'llms.txt'),
    [
      '# What Framework',
      '',
      '> Release: v0.15.1 (minor line v0.15, released 2026-12-04).',
      '',
      '## Versioned documentation',
      '',
      '- [v0.15 (Latest, v0.15.1)](https://whatfw.com/llms.txt): Canonical newest release feed (also at [v0.15 alias](https://whatfw.com/v/0.15/llms.txt)).',
      '- [v0.14 (Archived, v0.14.0)](https://whatfw.com/v/0.14/llms.txt): Frozen snapshot for the prior minor line.',
      '',
      '## Optional',
      '',
      '- [llms-full.txt](https://whatfw.com/llms-full.txt)',
      '',
    ].join('\n'),
  );

  writeFileSync(
    join(root, 'docs-site', 'llms-full.txt'),
    [
      '# What Framework, full agent guide',
      '',
      '> Release: v0.15.1 (minor line v0.15, released 2026-12-04). Archived v0.14 feed: https://whatfw.com/v/0.14/llms.txt',
      '',
      '## More',
      '',
      '- Versioned feeds: [v0.15 (Latest)](https://whatfw.com/llms.txt), [v0.15 alias](https://whatfw.com/v/0.15/llms.txt), [v0.14 (Archived)](https://whatfw.com/v/0.14/llms.txt)',
      '',
    ].join('\n'),
  );

  return root;
}

test('minorOf extracts major.minor cleanly', () => {
  assert.equal(minorOf('0.15.1'), '0.15');
  assert.equal(minorOf('v1.2.3'), '1.2');
  assert.throws(() => minorOf('invalid'));
});

test('patch bump updates latestExact, vercel redirects, and llms metadata in place', (t) => {
  const root = createFixtureRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const res = syncDocsVersions({ repoRoot: root, prevVersion: '0.15.1', nextVersion: '0.15.2', date: '2026-12-10' });
  assert.equal(res.action, 'patch');
  assert.equal(res.archivedMinor, null);
  assert.equal(existsSync(join(root, 'docs-site', 'versions', '0.15')), false);

  const manifest = JSON.parse(readFileSync(join(root, 'docs-site', 'versions.json'), 'utf8'));
  assert.equal(manifest.latest, '0.15');
  assert.equal(manifest.latestExact, '0.15.2');
  assert.equal(manifest.versions[0].exact, '0.15.2');
  assert.equal(manifest.versions[0].tag, 'v0.15.2');

  const vercel = JSON.parse(readFileSync(join(root, 'docs-site', 'vercel.json'), 'utf8'));
  assert.equal(vercel.redirects.find((r) => r.source === '/v/0.15.2/:path*')?.destination, '/docs/:path*');
  assert.equal(vercel.redirects.find((r) => r.source === '/v/0.14.0/:path*')?.destination, '/v/0.14/:path*');

  const llms = readFileSync(join(root, 'docs-site', 'llms.txt'), 'utf8');
  assert.match(llms, /> Release: v0\.15\.2 \(minor line v0\.15, released 2026-12-10\)\./);
});

test('minor bump freezes outgoing minor snapshot and updates manifest, redirects, and llms feeds', (t) => {
  const root = createFixtureRepo();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dryRes = syncDocsVersions({ repoRoot: root, prevVersion: '0.15.1', nextVersion: '0.16.0', date: '2027-01-15', dry: true });
  assert.equal(dryRes.action, 'minor');
  assert.equal(existsSync(join(root, 'docs-site', 'versions', '0.15')), false, 'dry run must not write snapshot');

  const res = syncDocsVersions({ repoRoot: root, prevVersion: '0.15.1', nextVersion: '0.16.0', date: '2027-01-15' });
  assert.equal(res.action, 'minor');
  assert.equal(res.archivedMinor, '0.15');

  const snap = join(root, 'docs-site', 'versions', '0.15');
  assert.equal(existsSync(join(snap, 'docs', 'index.html')), true);
  assert.equal(existsSync(join(snap, 'docs', 'learn', 'signals.html')), true);
  assert.equal(existsSync(join(snap, 'llms.txt')), true);
  assert.equal(existsSync(join(snap, 'llms-full.txt')), true);
  assert.equal(existsSync(join(snap, 'docs', 'search.js')), false, 'snapshot must exclude shared scripts');

  const manifest = JSON.parse(readFileSync(join(root, 'docs-site', 'versions.json'), 'utf8'));
  assert.equal(manifest.latest, '0.16');
  assert.equal(manifest.latestExact, '0.16.0');
  assert.equal(manifest.versions.length, 3);
  assert.equal(manifest.versions[0].id, '0.16');
  assert.equal(manifest.versions[0].status, 'latest');
  assert.equal(manifest.versions[1].id, '0.15');
  assert.equal(manifest.versions[1].status, 'archived');

  const vercel = JSON.parse(readFileSync(join(root, 'docs-site', 'vercel.json'), 'utf8'));
  assert.equal(vercel.redirects.find((r) => r.source === '/v/0.16.0/:path*')?.destination, '/docs/:path*');
  assert.equal(vercel.redirects.find((r) => r.source === '/v/0.15.1/:path*')?.destination, '/v/0.15/:path*');
  assert.equal(vercel.redirects.find((r) => r.source === '/v/0.15.1/:path*')?.permanent, true);

  const llms = readFileSync(join(root, 'docs-site', 'llms.txt'), 'utf8');
  assert.match(llms, /\[v0\.16 \(Latest, v0\.16\.0\)\]/);
  assert.match(llms, /\[v0\.15 \(Archived, v0\.15\.1\)\]\(https:\/\/whatfw\.com\/v\/0\.15\/llms\.txt\)/);
});
