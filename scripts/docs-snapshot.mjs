#!/usr/bin/env node
// Release-versioned docs snapshot manager for docs-site (whatfw.com).
//
// Usage:
//   node scripts/docs-snapshot.mjs                      # sync versions.json with packages/what/package.json
//   node scripts/docs-snapshot.mjs --to 0.16.0 --dry    # preview minor bump freeze + manifest update
//   node scripts/docs-snapshot.mjs --archive-tag v0.14.0 # backfill an archived snapshot from a git tag
//
// Behavior on version bumps (also invoked by scripts/bump-version.mjs):
//   - Patch bump (same major.minor): updates latestExact, tag, release date,
//     vercel.json exact-tag redirects, and llms*.txt release headers in place.
//   - Minor/major bump (new major.minor): freezes the outgoing minor line from
//     docs-site/docs + llms*.txt into docs-site/versions/<prev-minor>/, marks
//     the previous entry archived, prepends the new latest entry in
//     docs-site/versions.json, updates vercel.json redirects, and updates
//     llms*.txt headers and versioned feed links.

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DOC_SECTIONS = ['learn', 'reference', 'tutorial'];

export function minorOf(version) {
  const match = String(version).trim().replace(/^v/, '').match(/^(\d+)\.(\d+)/);
  if (!match) throw new Error(`[docs-snapshot] invalid semver version "${version}"`);
  return `${match[1]}.${match[2]}`;
}

export function copyDocsSnapshot(docsSiteRoot, targetDir) {
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(join(targetDir, 'docs'), { recursive: true });

  const landing = join(docsSiteRoot, 'docs', 'index.html');
  if (existsSync(landing)) {
    copyFileSync(landing, join(targetDir, 'docs', 'index.html'));
  }

  for (const section of DOC_SECTIONS) {
    const srcDir = join(docsSiteRoot, 'docs', section);
    if (!existsSync(srcDir)) continue;
    const destDir = join(targetDir, 'docs', section);
    mkdirSync(destDir, { recursive: true });
    for (const file of readdirSync(srcDir)) {
      if (!file.endsWith('.html')) continue;
      copyFileSync(join(srcDir, file), join(destDir, file));
    }
  }

  for (const file of ['llms.txt', 'llms-full.txt']) {
    const src = join(docsSiteRoot, file);
    if (existsSync(src)) copyFileSync(src, join(targetDir, file));
  }
}

export function archiveGitTag({ repoRoot = DEFAULT_REPO_ROOT, tag, minor, dry = false }) {
  const cleanTag = String(tag).trim();
  const exact = cleanTag.replace(/^v/, '');
  const targetMinor = minor || minorOf(exact);
  const targetDir = join(repoRoot, 'docs-site', 'versions', targetMinor);

  const treeEntries = execFileSync(
    'git',
    ['ls-tree', '-r', '--name-only', cleanTag, '--', 'docs-site/docs', 'docs-site/llms.txt', 'docs-site/llms-full.txt'],
    { cwd: repoRoot, encoding: 'utf8' },
  )
    .split('\n')
    .map((line) => line.trim())
    .filter((file) => {
      if (!file) return false;
      if (file === 'docs-site/llms.txt' || file === 'docs-site/llms-full.txt') return true;
      return file.startsWith('docs-site/docs/') && file.endsWith('.html');
    });

  if (treeEntries.length === 0) {
    throw new Error(`[docs-snapshot] tag "${cleanTag}" has no docs-site HTML/llms files`);
  }

  if (!dry) {
    rmSync(targetDir, { recursive: true, force: true });
    for (const rel of treeEntries) {
      const destRel = rel.slice('docs-site/'.length);
      const destPath = join(targetDir, destRel);
      mkdirSync(dirname(destPath), { recursive: true });
      const buf = execFileSync('git', ['show', `${cleanTag}:${rel}`], { cwd: repoRoot, maxBuffer: 32 * 1024 * 1024 });
      writeFileSync(destPath, buf);
    }
  }

  return { tag: cleanTag, exact, minor: targetMinor, files: treeEntries.length, targetDir };
}

export function buildVersionRedirects(manifest) {
  const redirects = [
    { source: '/v/latest', destination: '/docs/', permanent: false },
    { source: '/v/latest/:path*', destination: '/docs/:path*', permanent: false },
  ];
  for (const v of manifest.versions) {
    const isLatest = v.status === 'latest';
    const destRoot = isLatest ? '/docs/' : `/v/${v.id}/`;
    const destWildcard = isLatest ? '/docs/:path*' : `/v/${v.id}/:path*`;
    redirects.push(
      { source: `/v/${v.exact}`, destination: destRoot, permanent: !isLatest },
      { source: `/v/${v.exact}/:path*`, destination: destWildcard, permanent: !isLatest },
    );
  }
  return redirects;
}

export function updateVercelConfig(docsSiteRoot, manifest, { dry = false } = {}) {
  const vercelPath = join(docsSiteRoot, 'vercel.json');
  if (!existsSync(vercelPath)) return false;
  const current = JSON.parse(readFileSync(vercelPath, 'utf8'));
  const preserved = Array.isArray(current.redirects)
    ? current.redirects.filter((r) => typeof r?.source === 'string' && !r.source.startsWith('/v/'))
    : [];
  const next = {
    ...current,
    redirects: [...buildVersionRedirects(manifest), ...preserved],
  };
  const rendered = JSON.stringify(next, null, 2) + '\n';
  if (rendered === readFileSync(vercelPath, 'utf8')) return false;
  if (!dry) writeFileSync(vercelPath, rendered);
  return true;
}

export function updateLlmsFiles(docsSiteRoot, manifest, { dry = false } = {}) {
  const latest = manifest.versions.find((v) => v.status === 'latest');
  if (!latest) return [];
  const archived = manifest.versions.filter((v) => v.status === 'archived');
  const changed = [];

  const llmsPath = join(docsSiteRoot, 'llms.txt');
  if (existsSync(llmsPath)) {
    const src = readFileSync(llmsPath, 'utf8');
    let out = src.replace(
      /^> Release: v[^\n]+$/m,
      `> Release: v${latest.exact} (minor line v${latest.id}, released ${latest.released}).`,
    );
    const lines = [
      '## Versioned documentation',
      '',
      `- [v${latest.id} (Latest, v${latest.exact})](https://whatfw.com/llms.txt): Canonical newest release feed (also at [v${latest.id} alias](https://whatfw.com/v/${latest.id}/llms.txt)).`,
      ...archived.map((v) => `- [v${v.id} (Archived, v${v.exact})](https://whatfw.com/v/${v.id}/llms.txt): Frozen snapshot for the prior minor line.`),
    ].join('\n');
    out = out.replace(/## Versioned documentation[\s\S]*?(?=\n## )/, `${lines}\n`);
    if (out !== src) {
      if (!dry) writeFileSync(llmsPath, out);
      changed.push('docs-site/llms.txt');
    }
  }

  const fullPath = join(docsSiteRoot, 'llms-full.txt');
  if (existsSync(fullPath)) {
    const src = readFileSync(fullPath, 'utf8');
    const firstArchived = archived[0];
    const archivedNote = firstArchived
      ? ` Archived v${firstArchived.id} feed: https://whatfw.com/v/${firstArchived.id}/llms.txt`
      : '';
    let out = src.replace(
      /^> Release: v[^\n]+$/m,
      `> Release: v${latest.exact} (minor line v${latest.id}, released ${latest.released}).${archivedNote}`,
    );
    const feedLinks = [
      `[v${latest.id} (Latest)](https://whatfw.com/llms.txt)`,
      `[v${latest.id} alias](https://whatfw.com/v/${latest.id}/llms.txt)`,
      ...archived.map((v) => `[v${v.id} (Archived)](https://whatfw.com/v/${v.id}/llms.txt)`),
    ].join(', ');
    out = out.replace(/^- Versioned feeds: [^\n]+$/m, `- Versioned feeds: ${feedLinks}`);
    if (out !== src) {
      if (!dry) writeFileSync(fullPath, out);
      changed.push('docs-site/llms-full.txt');
    }
  }

  return changed;
}

export function syncDocsVersions({
  repoRoot = DEFAULT_REPO_ROOT,
  prevVersion,
  nextVersion,
  date = new Date().toISOString().slice(0, 10),
  dry = false,
} = {}) {
  const docsSiteRoot = join(repoRoot, 'docs-site');
  const manifestPath = join(docsSiteRoot, 'versions.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));

  const resolvedNext = nextVersion || JSON.parse(readFileSync(join(repoRoot, 'packages', 'what', 'package.json'), 'utf8')).version;
  const resolvedPrev = prevVersion || manifest.latestExact;
  const prevMinor = minorOf(resolvedPrev);
  const nextMinor = minorOf(resolvedNext);

  let action = 'noop';
  let archivedMinor = null;

  if (prevMinor !== nextMinor) {
    action = 'minor';
    archivedMinor = prevMinor;
    const outgoing = manifest.versions.find((v) => v.id === prevMinor);
    if (outgoing) {
      outgoing.status = 'archived';
    } else {
      manifest.versions.unshift({
        id: prevMinor,
        exact: resolvedPrev,
        tag: `v${resolvedPrev}`,
        status: 'archived',
        released: date,
      });
    }
    const existingNext = manifest.versions.find((v) => v.id === nextMinor);
    if (existingNext) {
      existingNext.exact = resolvedNext;
      existingNext.tag = `v${resolvedNext}`;
      existingNext.status = 'latest';
      existingNext.released = date;
    } else {
      manifest.versions.unshift({
        id: nextMinor,
        exact: resolvedNext,
        tag: `v${resolvedNext}`,
        status: 'latest',
        released: date,
      });
    }
    manifest.latest = nextMinor;
    manifest.latestExact = resolvedNext;

    if (!dry) {
      const prevTag = `v${resolvedPrev}`;
      let tagExists;
      try {
        execFileSync('git', ['rev-parse', '--verify', '--quiet', `${prevTag}^{tree}`], {
          cwd: repoRoot,
          stdio: 'ignore',
        });
        tagExists = true;
      } catch {
        tagExists = false;
      }
      if (tagExists) {
        archiveGitTag({ repoRoot, tag: prevTag, minor: prevMinor, dry: false });
      } else {
        console.warn(
          `[docs-snapshot] WARNING: git tag "${prevTag}" not found; falling back to copying current working-tree docs into versions/${prevMinor}/`,
        );
        copyDocsSnapshot(docsSiteRoot, join(docsSiteRoot, 'versions', prevMinor));
      }
    }
  } else if (manifest.latestExact !== resolvedNext) {
    action = 'patch';
    const latest = manifest.versions.find((v) => v.id === nextMinor && v.status === 'latest');
    if (!latest) {
      throw new Error(`[docs-snapshot] versions.json has no latest entry for minor "${nextMinor}"`);
    }
    latest.exact = resolvedNext;
    latest.tag = `v${resolvedNext}`;
    latest.released = date;
    manifest.latest = nextMinor;
    manifest.latestExact = resolvedNext;
  }

  const nextManifestText = JSON.stringify(manifest, null, 2) + '\n';
  const manifestChanged = nextManifestText !== readFileSync(manifestPath, 'utf8');
  if (manifestChanged && !dry) {
    writeFileSync(manifestPath, nextManifestText);
  }
  const vercelChanged = updateVercelConfig(docsSiteRoot, manifest, { dry });
  const llmsChanged = updateLlmsFiles(docsSiteRoot, manifest, { dry });

  return {
    action,
    latest: manifest.latest,
    latestExact: manifest.latestExact,
    archivedMinor,
    manifestChanged,
    vercelChanged,
    llmsChanged,
  };
}

function parseArg(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1) return null;
  return args[idx + 1] ?? null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const dry = args.includes('--dry');
  const archiveTag = parseArg(args, '--archive-tag');

  if (archiveTag) {
    const minor = parseArg(args, '--minor');
    const res = archiveGitTag({ tag: archiveTag, minor, dry });
    console.log(`[docs-snapshot] ${dry ? 'would archive' : 'archived'} ${res.tag} (${res.files} files) -> docs-site/versions/${res.minor}/`);
    process.exit(0);
  }

  const toVersion = parseArg(args, '--to');
  const fromVersion = parseArg(args, '--from');
  const date = parseArg(args, '--date') || new Date().toISOString().slice(0, 10);
  const result = syncDocsVersions({
    prevVersion: fromVersion || undefined,
    nextVersion: toVersion || undefined,
    date,
    dry,
  });

  if (result.action === 'minor') {
    console.log(`[docs-snapshot] ${dry ? '[dry] ' : ''}frozen v${result.archivedMinor} -> docs-site/versions/${result.archivedMinor}/; latest is now v${result.latest} (v${result.latestExact})`);
  } else if (result.action === 'patch') {
    console.log(`[docs-snapshot] ${dry ? '[dry] ' : ''}updated v${result.latest} latestExact -> v${result.latestExact}`);
  } else {
    console.log(`[docs-snapshot] OK: docs-site/versions.json already in sync with v${result.latestExact}`);
  }
}
