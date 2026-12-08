// whatfw.com static build, rendered through What Framework (what-server's
// renderToString). Chrome (head/nav/sidebar) is authored as What; page content
// is preserved verbatim via dangerouslySetInnerHTML so visuals never drift.
// Output: dist/<clean-route>/index.html  (no .html in URLs).
//
// Versioning model (versions.json):
//   - Latest minor line renders at canonical unprefixed URLs (/docs/...)
//     with <link rel="canonical" href="https://whatfw.com/..."> and also as a
//     current-minor alias under /v/<latest>/... whose canonical points to the
//     unprefixed latest URL.
//   - Archived minor snapshots live under docs-site/versions/<minor>/ and emit
//     at /v/<minor>/... with <meta name="robots" content="noindex, follow">,
//     an outdated-version banner linking to the matching latest page (or /docs),
//     prefixed internal links, and per-version search-index.json + llms*.txt.
import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, copyFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToString } from 'what-framework/server';
import { h } from 'what-framework';
import * as esbuild from 'esbuild';
import { checkLinks } from './scripts/check-links.mjs';
import { catalogLlms, publicCatalog, publishedTemplates, validateCatalog } from './templates/catalog.mjs';
import { learningFor, validateLearning } from './templates/learning.mjs';
import { renderAgentGuide, renderGallery, renderStatusOverview, renderStatusReference } from './templates/render.mjs';
import { publicStatus, statusLlms, statusPath, validateStatus } from './templates/status.mjs';
import { runDocsSearch } from './search/build-step.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const DIST = join(ROOT, 'dist');
const SITE_ORIGIN = 'https://whatfw.com';

const STARTERS = validateCatalog(JSON.parse(readFileSync(join(ROOT, 'templates/catalog.json'), 'utf8')), {
  assetExists: source => existsSync(join(ROOT, source.slice(1))),
});
const STARTER_STATUS = validateStatus(JSON.parse(readFileSync(join(ROOT, 'templates/status.json'), 'utf8')), STARTERS);
validateLearning(STARTERS);

// ---------------------------------------------------------------------------
// Version and release manifest (versions.json)
// ---------------------------------------------------------------------------
function readVersion() {
  const candidates = [
    join(ROOT, '..', 'packages', 'what', 'package.json'), // monorepo source of truth
    join(ROOT, '..', 'package.json'),                     // repo root fallback
    join(ROOT, 'node_modules', 'what-framework', 'package.json'), // standalone fallback
  ];
  for (const p of candidates) {
    try {
      const { version } = JSON.parse(readFileSync(p, 'utf8'));
      if (version) return version;
    } catch { /* try next */ }
  }
  throw new Error('docs-site build: could not resolve what-framework version');
}
const VERSION = readVersion();

function readVersionsManifest() {
  const manifestPath = join(ROOT, 'versions.json');
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.versions) || !raw.versions.length) {
    throw new Error('docs-site build: versions.json must define a non-empty versions array');
  }
  const latestEntry = raw.versions.find((v) => v.status === 'latest' && v.id === raw.latest);
  if (!latestEntry) {
    throw new Error(`docs-site build: versions.json has no latest entry matching "${raw.latest}"`);
  }
  return { ...raw, latestEntry };
}

const VERSIONS_MANIFEST = readVersionsManifest();
const LATEST_VERSION = VERSIONS_MANIFEST.latestEntry;
const ARCHIVED_VERSIONS = VERSIONS_MANIFEST.versions.filter((v) => v.status === 'archived');

const SECTION_DEFS = [
  { dirName: 'learn', navSection: 'learn' },
  { dirName: 'reference', navSection: 'reference' },
  { dirName: 'tutorial', navSection: 'tutorial' },
];

function sourceRootForVersion(versionInfo) {
  return versionInfo.status === 'latest'
    ? ROOT
    : join(ROOT, 'versions', versionInfo.id);
}

// Discover every relative docs slug per version up front so the version
// switcher links to the matching slug when present or falls back cleanly to
// the target version's docs root.
function discoverVersionSlugs(versionInfo) {
  const srcRoot = sourceRootForVersion(versionInfo);
  const slugs = new Set();
  if (existsSync(join(srcRoot, 'docs', 'index.html'))) slugs.add('');
  for (const { dirName } of SECTION_DEFS) {
    const dir = join(srcRoot, 'docs', dirName);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.html')) continue;
      const src = readFileSync(join(dir, file), 'utf8');
      if (!src.includes('<div class="layout">')) continue;
      const slug = file === 'index.html' ? '' : file.replace(/\.html$/, '');
      slugs.add(slug ? `${dirName}/${slug}` : dirName);
    }
  }
  return slugs;
}

const SLUGS_BY_VERSION = new Map(
  VERSIONS_MANIFEST.versions.map((v) => [v.id, discoverVersionSlugs(v)]),
);

function targetRouteForVersion(targetVersion, relSlug, { isHome = false } = {}) {
  const slugs = SLUGS_BY_VERSION.get(targetVersion.id);
  if (targetVersion.status === 'latest') {
    if (isHome) return '/';
    if (relSlug === '') return '/docs';
    if (relSlug && slugs?.has(relSlug)) return `/docs/${relSlug}`;
    return '/docs';
  }
  if (relSlug && slugs?.has(relSlug)) return `/v/${targetVersion.id}/${relSlug}`;
  return `/v/${targetVersion.id}`;
}

function canonicalLatestPath(relSlug, { isHome = false } = {}) {
  return targetRouteForVersion(LATEST_VERSION, relSlug, { isHome });
}

function escHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Shared chrome
// ---------------------------------------------------------------------------
// Stamp any hardcoded version badge / footer version in preserved page content
// with the target version being built. Targeted (badge + footer only) so prose
// like "React Router v6" is never touched.
function stampVersion(html, exactVersion = VERSION) {
  const badge = `v${exactVersion}`;
  return html
    .replace(/(<span class="logo-badge">)v[^<]+(<\/span>)/g, `$1${badge}$2`)
    .replace(/(<div class="footer-meta">)v[^\s<&]+/g, `$1${badge}`);
}

const SEARCH_BOX = `<button class="search-placeholder" type="button" aria-label="Search docs" aria-haspopup="dialog">
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        <span class="search-label">Search docs...</span>
        <span class="search-shortcut">/</span>
      </button>`;

const THEME_TOGGLE = `<button class="theme-toggle" aria-label="Toggle theme">
        <svg class="icon-sun" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="5"/><line x1="12" y1="1" x2="12" y2="3"/><line x1="12" y1="21" x2="12" y2="23"/><line x1="4.22" y1="4.22" x2="5.64" y2="5.64"/><line x1="18.36" y1="18.36" x2="19.78" y2="19.78"/><line x1="1" y1="12" x2="3" y2="12"/><line x1="21" y1="12" x2="23" y2="12"/><line x1="4.22" y1="19.78" x2="5.64" y2="18.36"/><line x1="18.36" y1="5.64" x2="19.78" y2="4.22"/></svg>
        <svg class="icon-moon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>
      </button>`;

function versionSwitcher(currentVersion, relSlug, { isHome = false } = {}) {
  const isArchived = currentVersion.status === 'archived';
  const summaryLabel = currentVersion.status === 'latest'
    ? `Documentation version: v${currentVersion.id} (Latest)`
    : `Documentation version: v${currentVersion.id} (Archived)`;
  const items = VERSIONS_MANIFEST.versions.map((v) => {
    const href = targetRouteForVersion(v, relSlug, { isHome });
    const label = v.status === 'latest' ? `v${v.id} (Latest)` : `v${v.id}`;
    const currentAttr = v.id === currentVersion.id ? ' aria-current="true"' : '';
    const tagClass = v.status === 'archived' ? 'version-switcher-tag archived' : 'version-switcher-tag';
    return `<li><a href="${escHtml(href)}"${currentAttr} data-version-target="${escHtml(v.id)}"><span>${escHtml(label)}</span><span class="${tagClass}">v${escHtml(v.exact)}</span></a></li>`;
  }).join('');

  return `<details class="version-switcher${isArchived ? ' is-archived' : ''}" data-version-switcher data-current-version="${escHtml(currentVersion.id)}">` +
    `<summary aria-label="${escHtml(summaryLabel)}">` +
    `<span>v${escHtml(currentVersion.id)}</span>` +
    `<svg class="version-switcher-caret" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><path d="M3 4.5 6 7.5 9 4.5"/></svg>` +
    `</summary>` +
    `<ul class="version-switcher-menu" role="list">${items}</ul>` +
    `</details>`;
}

function versionBanner(versionInfo, relSlug) {
  if (versionInfo.status !== 'archived') return '';
  const latestHref = canonicalLatestPath(relSlug);
  return `<div class="version-banner" role="region" aria-label="Documentation version notice" data-version-banner="${escHtml(versionInfo.id)}">` +
    `<span>You are viewing docs for <strong>v${escHtml(versionInfo.id)}</strong>.</span>` +
    `<a href="${escHtml(latestHref)}">View the latest release (v${escHtml(LATEST_VERSION.exact)}) &rarr;</a>` +
    `</div>`;
}

function navItemsFor(docsPrefix) {
  return [
    ['learn', `${docsPrefix}/learn`, 'Learn'],
    ['reference', `${docsPrefix}/reference`, 'Reference'],
    ['tutorial', `${docsPrefix}/tutorial`, 'Tutorial'],
    ['templates', '/templates', 'Templates'],
  ];
}

function mobileNav(links, sidebar = '') {
  return `<details class="docs-menu">
        <summary>Docs menu</summary>
        <div class="docs-menu-panel">
          <div class="docs-menu-links">${links}</div>
          ${sidebar}
        </div>
      </details>`;
}

function navInner(activeSection, layoutInner, { docsPrefix = '/docs', versionInfo = LATEST_VERSION, relSlug = '' } = {}) {
  const links = navItemsFor(docsPrefix).map(([key, href, label]) =>
    `        <a href="${href}"${key === activeSection ? ' class="active"' : ''}>${label}</a>`
  ).join('\n');
  const brandHref = docsPrefix;
  return `
    <div class="nav-left">
      <div class="nav-brand">
        <a href="${brandHref}" class="logo" aria-label="What Framework">What</a>
        ${versionSwitcher(versionInfo, relSlug)}
      </div>
      <div class="nav-links">
${links}
      </div>
    </div>
    <div class="nav-right">
      ${mobileNav(links, layoutInner.match(/<aside class="sidebar">([\s\S]*?)<\/aside>/)?.[1] || '')}
      ${SEARCH_BOX}
      ${THEME_TOGGLE}
    </div>
  `;
}

// ---------------------------------------------------------------------------
// Content preservation: preserve the entire <div class="layout"> inner (sidebar
// + main) verbatim + the trailing scripts/demos. Only nav + head are
// regenerated through What. Guarantees zero visual/content loss in every
// section regardless of its sidebar shape.
// ---------------------------------------------------------------------------
function extract(srcHtml) {
  const title = (srcHtml.match(/<title>(.*?)<\/title>/s)?.[1] || 'What Framework')
    // Strip the suffix the page already carries, so HEAD() does not add a second
    // one. Both separators are matched so legacy pages never end up with a double suffix.
    .replace(/\s*[·\u2014]\s*What Framework\s*$/, '').trim();
  const layoutOpen = '<div class="layout">';
  const ls = srcHtml.indexOf(layoutOpen);
  const me = srcHtml.indexOf('</main>', ls);
  // the .layout closing </div> is the first </div> after </main>
  const layoutClose = srcHtml.indexOf('</div>', me);
  const layoutInner = srcHtml.slice(ls + layoutOpen.length, layoutClose);
  const bodyEnd = srcHtml.indexOf('</body>');
  const trailing = srcHtml.slice(layoutClose + '</div>'.length, bodyEnd).trim();
  return { title, layoutInner, trailing };
}

// Replace the old fake inline `window.What = {...}` mock with a classic <script>
// that loads the REAL What global (built to /what.global.js).
function useRealWhat(html) {
  return html.replace(
    /<script>(?:(?!<\/script>)[\s\S])*?window\.What\s*=(?:(?!<\/script>)[\s\S])*?<\/script>/g,
    '<script src="/what.global.js"></script>'
  );
}

// section base e.g. "/docs/learn" or "/v/0.14/learn"; rewrites links within that
// section, cross-section, and (when docsPrefix !== '/docs') explicit /docs links.
function rewriteLinks(html, base, docsPrefix = '/docs') {
  let out = html
    .replace(/href="\.\/([\w-]+)\.html([?#][^"]*)?"/g, (_, p, suffix = '') => `href="${base}/${p}${suffix}"`)
    .replace(/href="\.\/"/g, `href="${base}"`)
    .replace(/href="\.\.\/([a-z]+)\/([\w-]+)\.html([?#][^"]*)?"/g, (_, sec, p, suffix = '') => `href="${docsPrefix}/${sec}/${p}${suffix}"`)
    .replace(/href="\.\.\/([a-z]+)\/"/g, (_, sec) => `href="${docsPrefix}/${sec}"`)
    .replace(/href="\.\.\/"/g, `href="${docsPrefix}"`);
  if (docsPrefix !== '/docs') {
    out = out
      .replace(/href="\/docs(\/(?:learn|reference|tutorial)(?:\/[^"]*)?)"/g, (_, rest) => `href="${docsPrefix}${rest}"`)
      .replace(/href="\/docs\/?"/g, `href="${docsPrefix}"`)
      .replace(/href="\/(llms(?:-full)?\.txt)"/g, (_, file) => `href="${docsPrefix}/${file}"`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Search index helpers
// ---------------------------------------------------------------------------
function decodeEntities(s) {
  return s
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&middot;/g, '·')
    .replace(/&rarr;/g, '→').replace(/&amp;/g, '&');
}

function textify(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/\s+/g, ' ').trim();
}

function indexPage(targetIndex, { route, title, section, layoutInner }) {
  const ms = layoutInner.indexOf('<main');
  const me = layoutInner.indexOf('</main>');
  let main = ms >= 0 && me > ms
    ? layoutInner.slice(layoutInner.indexOf('>', ms) + 1, me)
    : layoutInner;
  main = main.replace(/<aside class="toc">[\s\S]*?<\/aside>/, ' '); // skip the TOC
  const headings = [...main.matchAll(/<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/g)].map((m) => textify(m[2]));
  // The title is raw <title> text ("&lt;For&gt;"); the index holds plain text.
  targetIndex.push({ route, title: decodeEntities(title), section, headings, text: textify(main).slice(0, 6000) });
}

function versionMetaTags({ canonicalUrl, versionInfo, searchIndexUrl, noindex = false }) {
  const tags = [];
  if (noindex) tags.push('  <meta name="robots" content="noindex, follow">');
  if (canonicalUrl) tags.push(`  <link rel="canonical" href="${escHtml(canonicalUrl)}">`);
  tags.push(`  <meta name="what-docs-version" content="${escHtml(versionInfo.id)}">`);
  tags.push(`  <meta name="what-docs-status" content="${escHtml(versionInfo.status)}">`);
  tags.push(`  <meta name="what-search-index" content="${escHtml(searchIndexUrl)}">`);
  return tags.join('\n');
}

function HEAD(title, meta) {
  return `<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} · What Framework</title>
${versionMetaTags(meta)}
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800;900&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/docs/styles.css">
  <script src="/theme.js"></script>
  <script src="/docs/copy-code.js"></script>
  <script src="/docs/search.js" defer></script>
</head>`;
}

// ---------------------------------------------------------------------------
// Page render, chrome through What's renderToString, content preserved.
// ---------------------------------------------------------------------------
const TOC_SPY = `<script>
  (function () {
    var links = document.querySelectorAll('.toc-links a');
    if (!links.length) return;
    var observer = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        links.forEach(function (a) {
          a.classList.toggle('active', a.getAttribute('href') === '#' + entry.target.id);
        });
      });
    }, { rootMargin: '-100px 0px -66%' });
    document.querySelectorAll('h2[id], h3[id]').forEach(function (el) { observer.observe(el); });
  })();
</script>`;

function stripTocSpy(html) {
  return html.replace(
    /<script>(?:(?!<\/script>)[\s\S])*?IntersectionObserver(?:(?!<\/script>)[\s\S])*?toc-links(?:(?!<\/script>)[\s\S])*?<\/script>/g,
    ''
  ).replace(
    /<script>(?:(?!<\/script>)[\s\S])*?toc-links(?:(?!<\/script>)[\s\S])*?IntersectionObserver(?:(?!<\/script>)[\s\S])*?<\/script>/g,
    ''
  );
}

function renderPage({
  title,
  navSection,
  layoutInner,
  trailing,
  docsPrefix = '/docs',
  versionInfo = LATEST_VERSION,
  relSlug = '',
  canonicalUrl,
  searchIndexUrl = '/search-index.json',
}) {
  const isArchived = versionInfo.status === 'archived';
  const nav = renderToString(h('nav', {
    'aria-label': 'Documentation',
    dangerouslySetInnerHTML: { __html: navInner(navSection, layoutInner, { docsPrefix, versionInfo, relSlug }) },
  }));
  const banner = versionBanner(versionInfo, relSlug);
  const layout = renderToString(h('div', { class: 'layout', dangerouslySetInnerHTML: { __html: layoutInner } }));
  const tocSpy = layoutInner.includes('toc-links') ? '\n\n  ' + TOC_SPY : '';
  const bodyClass = isArchived ? ' class="has-version-banner"' : '';
  const body = `  ${nav}${banner ? '\n\n  ' + banner : ''}\n\n  ${layout}${trailing ? '\n\n  ' + trailing : ''}${tocSpy}`;
  return `<!DOCTYPE html>
<html lang="en">
${HEAD(title, { canonicalUrl, versionInfo, searchIndexUrl, noindex: isArchived })}
<body${bodyClass}>
${body}
</body>
</html>
`;
}

// Little Friend analytics (littlefriend.io): journey mode with masked session
// replay and scroll depth. The site key is public. The tag loads only on the
// production host, so previews and local builds send nothing. Page scripts call
// `window.lf && lf('track', ...)`, which is a no-op wherever the tag is absent.
const LITTLE_FRIEND_SITE_KEY = 'lf_AriHtjTSXeTvT2xAcnCYwWL1';
const LITTLE_FRIEND = `<script>
  (function (d, host) {
    if (host !== 'whatfw.com' && host !== 'www.whatfw.com') return;
    window.lf = window.lf || function () { (lf.q = lf.q || []).push(arguments); };
    ['lf.js', 'lf-replay.js'].forEach(function (file) {
      var s = d.createElement('script');
      s.src = 'https://cdn.littlefriend.io/' + file;
      s.async = false;
      s.setAttribute('data-site', '${LITTLE_FRIEND_SITE_KEY}');
      if (file === 'lf.js') {
        s.setAttribute('data-mode', 'journey');
        s.setAttribute('data-scroll', '');
      }
      d.head.appendChild(s);
    });
  })(document, location.hostname);
</script>`;

// Every emitted page gets the tag exactly once, whichever template built its head.
function withLittleFriend(html) {
  if (html.includes(LITTLE_FRIEND_SITE_KEY)) throw new Error('docs-site build: Little Friend tag already present');
  if (!html.includes('</head>')) throw new Error('docs-site build: page has no </head> for the Little Friend tag');
  return html.replace('</head>', `${LITTLE_FRIEND}\n</head>`);
}

function write(routePath, html, exactVersion = VERSION) {
  const dir = join(DIST, routePath.replace(/^\//, ''));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), withLittleFriend(stampVersion(html, exactVersion)));
}

function copyAsset(rel) {
  const src = join(ROOT, rel);
  const dest = join(DIST, rel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

// ---------------------------------------------------------------------------
// Versioned docs & llms builders
// ---------------------------------------------------------------------------
function buildSection({ srcRoot, dirName, docsPrefix, navSection, versionInfo, searchIndex, searchIndexUrl }) {
  const dir = join(srcRoot, 'docs', dirName);
  if (!existsSync(dir)) return 0;
  const base = `${docsPrefix}/${dirName}`;
  let count = 0;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.html')) continue;
    const slug = file === 'index.html' ? '' : file.replace('.html', '');
    const relSlug = slug ? `${dirName}/${slug}` : dirName;
    const route = slug ? `${base}/${slug}` : base;
    const src = readFileSync(join(dir, file), 'utf8');
    if (!src.includes('<div class="layout">')) {
      console.warn(`  ! skip ${dirName}/${file} (no .layout block)`);
      continue;
    }
    const { title, layoutInner, trailing } = extract(src);
    const rewritten = useRealWhat(rewriteLinks(layoutInner, base, docsPrefix));
    indexPage(searchIndex, { route, title, section: navSection[0].toUpperCase() + navSection.slice(1), layoutInner: rewritten });
    const canonicalUrl = `${SITE_ORIGIN}${canonicalLatestPath(relSlug)}`;
    const html = renderPage({
      title,
      navSection,
      layoutInner: rewritten,
      trailing: stripTocSpy(useRealWhat(rewriteLinks(trailing, base, docsPrefix))),
      docsPrefix,
      versionInfo,
      relSlug,
      canonicalUrl,
      searchIndexUrl,
    });
    write(route, html, versionInfo.exact);
    count++;
  }
  return count;
}

function buildStandalone({
  srcPath,
  route,
  headReplaces = [],
  headInject = '',
  bodyReplaces = [],
  bodyClass = '',
  exactVersion = VERSION,
}) {
  const src = readFileSync(srcPath, 'utf8');
  let head = src.slice(src.indexOf('<head>') + 6, src.indexOf('</head>'));
  let body = src.slice(src.indexOf('<body>') + 6, src.indexOf('</body>'));
  for (const [re, to] of headReplaces) head = head.replace(re, to);
  if (headInject) head = `${head.trimEnd()}\n${headInject}\n`;
  // strip .html from internal hrefs, then page-specific relative->absolute
  body = body.replace(/href="((?:\.{1,2}\/|\/)[^"]*?)\.html(#[^"]*)?"/g, (_, p, hash) => `href="${p}${hash || ''}"`);
  for (const [re, to] of bodyReplaces) body = body.replace(re, to);
  const rendered = renderToString(h('div', { style: 'display:contents', dangerouslySetInnerHTML: { __html: body } }));
  const bodyAttr = bodyClass ? ` class="${bodyClass}"` : '';
  const html = `<!DOCTYPE html>
<html lang="en">
<head>${head}</head>
<body${bodyAttr}>
${rendered}
</body>
</html>
`;
  write(route, html, exactVersion);
}

function buildDocsLanding({ srcRoot, docsPrefix, versionInfo, searchIndexUrl }) {
  const isArchived = versionInfo.status === 'archived';
  const banner = versionBanner(versionInfo, '');
  const brandHtml = `<div class="nav-brand"><a href="/" class="logo" aria-label="What Framework">What</a>${versionSwitcher(versionInfo, '')}</div>`;
  const canonicalUrl = `${SITE_ORIGIN}/docs`;
  const bodyReplaces = [
    [/href="\.\/(learn|reference|tutorial)\//g, `href="${docsPrefix}/$1/`],
    [/href="\.\.\/"/g, 'href="/"'],
    [/<a href="\/" class="logo">What <span class="logo-badge">[^<]+<\/span><\/a>/, brandHtml],
    [/<div class="nav-links">([\s\S]*?)<\/div>(\s*<\/div>\s*<div class="nav-right">)/,
      (_, links, right) => `<div class="nav-links">${links}</div>${right}${mobileNav(links)}`],
  ];
  if (docsPrefix !== '/docs') {
    bodyReplaces.push(
      [/href="\/docs(\/(?:learn|reference|tutorial)(?:\/[^"]*)?)"/g, (_, rest) => `href="${docsPrefix}${rest}"`],
      [/href="\/docs\/?"/g, `href="${docsPrefix}"`],
      [/href="\/(llms(?:-full)?\.txt)"/g, (_, file) => `href="${docsPrefix}/${file}"`],
    );
  }
  if (isArchived) {
    bodyReplaces.push(
      [/<\/nav>/, `</nav>\n\n  ${banner}`],
      [/style="margin-top:\s*64px;?"/, 'style="margin-top: calc(var(--header-height, 64px) + var(--banner-height, 0px));"'],
    );
  }
  buildStandalone({
    srcPath: join(srcRoot, 'docs', 'index.html'),
    route: docsPrefix,
    headReplaces: [
      [/href="\.\/styles\.css"/g, 'href="/docs/styles.css"'],
      [/src="\.\.\/theme\.js"/g, 'src="/theme.js"'],
      [/src="\.\/copy-code\.js"/g, 'src="/docs/copy-code.js"'],
      [/src="\.\/search\.js"/g, 'src="/docs/search.js"'],
      [/href="\.\.\/favicon\.svg"/g, 'href="/favicon.svg"'],
    ],
    headInject: versionMetaTags({ canonicalUrl, versionInfo, searchIndexUrl, noindex: isArchived }),
    bodyReplaces,
    bodyClass: isArchived ? 'has-version-banner' : '',
    exactVersion: versionInfo.exact,
  });
}

function rewriteVersionedLlms(text, versionInfo, docsPrefix) {
  let out = text
    .replace(/https:\/\/whatfw\.com\/docs(\/[^\s)"']*)/g, (_, rest) => `${SITE_ORIGIN}${docsPrefix}${rest}`)
    .replace(/https:\/\/whatfw\.com\/docs(?=[\s)"']|$)/g, `${SITE_ORIGIN}${docsPrefix}`)
    .replace(/https:\/\/whatfw\.com\/llms-full\.txt/g, `${SITE_ORIGIN}${docsPrefix}/llms-full.txt`);
  if (versionInfo.status === 'archived') {
    const notice = `> Archived documentation for What Framework v${versionInfo.id} (v${versionInfo.exact}, released ${versionInfo.released}). View the latest release (v${LATEST_VERSION.exact}) at ${SITE_ORIGIN}/llms.txt`;
    out = out.replace(/^(# [^\n]+\n)/, `$1\n${notice}\n`);
  }
  return out;
}

function writeVersionedLlms(srcRoot, versionInfo, docsPrefix) {
  const outDir = join(DIST, docsPrefix.replace(/^\//, ''));
  mkdirSync(outDir, { recursive: true });
  for (const file of ['llms.txt', 'llms-full.txt']) {
    const src = readFileSync(join(srcRoot, file), 'utf8');
    writeFileSync(join(outDir, file), rewriteVersionedLlms(src, versionInfo, docsPrefix));
  }
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------
// reset dist, copy shared assets
rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });
for (const a of ['design-system.css', 'theme.js', 'favicon.svg', 'docs/styles.css', 'docs/copy-code.js', 'docs/search.js', 'llms.txt', 'llms-full.txt']) copyAsset(a);
for (const a of ['templates/gallery.css', 'templates/gallery.js']) copyAsset(a);
for (const template of publishedTemplates(STARTERS)) copyAsset(template.preview.src.slice(1));

// Bundle the REAL What framework as a browser global for the live demos.
await esbuild.build({
  entryPoints: [join(ROOT, 'what-global-entry.js')],
  outfile: join(DIST, 'what.global.js'),
  bundle: true, minify: true, format: 'iife', conditions: ['browser', 'import'],
  legalComments: 'none',
});
console.log('✓ what.global.js (real What for demos)');

// 1. Canonical latest docs (/docs/...)
const SEARCH_INDEX = [];
let total = 0;
for (const s of SECTION_DEFS) {
  const n = buildSection({
    srcRoot: ROOT,
    dirName: s.dirName,
    docsPrefix: '/docs',
    navSection: s.navSection,
    versionInfo: LATEST_VERSION,
    searchIndex: SEARCH_INDEX,
    searchIndexUrl: '/search-index.json',
  });
  total += n;
  console.log(`✓ ${s.navSection} (v${LATEST_VERSION.id} latest): ${n} pages`);
}

// Homepage (/) with accessible version switcher and canonical tag
buildStandalone({
  srcPath: join(ROOT, 'index.html'),
  route: '/',
  headReplaces: [[/(href|src)="\.\/([^"]+)"/g, '$1="/$2"']],
  headInject: `  <link rel="canonical" href="${SITE_ORIGIN}/">`,
  bodyReplaces: [
    [
      /<a href="\/" class="logo">What <span class="logo-badge">[^<]+<\/span><\/a>/,
      `<div class="nav-brand"><a href="/" class="logo" aria-label="What Framework">What</a>${versionSwitcher(LATEST_VERSION, null, { isHome: true })}</div>`,
    ],
  ],
  exactVersion: LATEST_VERSION.exact,
});
total++;
console.log('✓ home: 1 page');

// Canonical latest docs landing (/docs)
buildDocsLanding({
  srcRoot: ROOT,
  docsPrefix: '/docs',
  versionInfo: LATEST_VERSION,
  searchIndexUrl: '/search-index.json',
});
total++;
console.log('✓ docs landing: 1 page');

// 2. Current-minor alias (/v/<latest>/...) with canonical pointing to /docs/...
const latestAliasPrefix = `/v/${LATEST_VERSION.id}`;
const latestAliasSearchIndexUrl = `${latestAliasPrefix}/search-index.json`;
const latestAliasSearchIndex = [];
let latestAliasCount = 0;
for (const s of SECTION_DEFS) {
  latestAliasCount += buildSection({
    srcRoot: ROOT,
    dirName: s.dirName,
    docsPrefix: latestAliasPrefix,
    navSection: s.navSection,
    versionInfo: LATEST_VERSION,
    searchIndex: latestAliasSearchIndex,
    searchIndexUrl: latestAliasSearchIndexUrl,
  });
}
buildDocsLanding({
  srcRoot: ROOT,
  docsPrefix: latestAliasPrefix,
  versionInfo: LATEST_VERSION,
  searchIndexUrl: latestAliasSearchIndexUrl,
});
latestAliasCount++;
writeFileSync(join(DIST, latestAliasPrefix.slice(1), 'search-index.json'), JSON.stringify(latestAliasSearchIndex));
writeVersionedLlms(ROOT, LATEST_VERSION, latestAliasPrefix);
total += latestAliasCount;
console.log(`✓ ${latestAliasPrefix} alias: ${latestAliasCount} pages + search-index.json + llms.txt`);

// 3. Archived minor snapshots (/v/<id>/...)
for (const archived of ARCHIVED_VERSIONS) {
  const srcRoot = sourceRootForVersion(archived);
  const prefix = `/v/${archived.id}`;
  const indexUrl = `${prefix}/search-index.json`;
  const archivedIndex = [];
  let archivedCount = 0;
  for (const s of SECTION_DEFS) {
    archivedCount += buildSection({
      srcRoot,
      dirName: s.dirName,
      docsPrefix: prefix,
      navSection: s.navSection,
      versionInfo: archived,
      searchIndex: archivedIndex,
      searchIndexUrl: indexUrl,
    });
  }
  buildDocsLanding({
    srcRoot,
    docsPrefix: prefix,
    versionInfo: archived,
    searchIndexUrl: indexUrl,
  });
  archivedCount++;
  writeFileSync(join(DIST, prefix.slice(1), 'search-index.json'), JSON.stringify(archivedIndex));
  writeVersionedLlms(srcRoot, archived, prefix);
  total += archivedCount;
  console.log(`✓ ${prefix} archive (v${archived.exact}): ${archivedCount} pages + search-index.json + llms.txt`);
}

// 4. Templates gallery and starter status (unversioned site-wide routes)
write('/templates', renderGallery(STARTERS, VERSION));
write('/templates/agents', renderAgentGuide(STARTERS, VERSION));
writeFileSync(join(DIST, 'templates/catalog.json'), JSON.stringify(publicCatalog(STARTERS), null, 2));
writeFileSync(join(DIST, 'templates/llms.txt'), catalogLlms(STARTERS));
total += 2;
console.log(`✓ templates: 2 pages, ${publishedTemplates(STARTERS).length} verified starters`);

write('/templates/status', renderStatusOverview(STARTER_STATUS, STARTERS, VERSION));
writeFileSync(join(DIST, 'templates/status.json'), JSON.stringify(publicStatus(STARTER_STATUS, STARTERS), null, 2));
writeFileSync(join(DIST, 'templates/status/llms.txt'), statusLlms(STARTER_STATUS, STARTERS));
SEARCH_INDEX.push({ route: '/templates/status', title: 'Starter build status', section: 'Starter status', headings: ['Build phases', 'Build journals'], text: 'Current planned, building, local verification, review and live phases for What Framework starters.' });
for (const entry of STARTER_STATUS.entries) {
  write(statusPath(entry), renderStatusReference(entry, STARTERS, STARTER_STATUS, VERSION));
  const template = STARTERS.templates.find(template => template.slug === entry.slug);
  const learning = learningFor(entry.slug);
  const learningText = learning ? [
    learning.overview,
    ...learning.sourceFiles.flatMap(source => [source.label, source.path, source.note]),
    ...learning.examples.flatMap(example => [example.title, example.path, example.notes, example.code]),
    ...learning.issues.flatMap(issue => [issue.title, issue.problem, issue.fix, issue.proof, issue.takeaway, issue.before || '', issue.after || '']),
    ...learning.smooth,
    ...learning.boundaries,
  ] : [];
  SEARCH_INDEX.push({ route: statusPath(entry), title: `${template.name}: build status`, section: 'Starter status', headings: ['Product scope', 'Learning journal', 'Verification record', 'Build journal', 'Implementation lessons', 'Known limitations'], text: [template.description, entry.summary, ...learningText, ...entry.lessons, ...entry.limitations, ...entry.journal.map(event => event.summary)].join(' ').slice(0, 6000) });
}
total += 1 + STARTER_STATUS.entries.length;
console.log(`✓ starter status: ${1 + STARTER_STATUS.entries.length} pages`);

writeFileSync(join(DIST, 'search-index.json'), JSON.stringify(SEARCH_INDEX));
console.log(`✓ search-index.json (${SEARCH_INDEX.length} latest pages indexed)`);

// Headband docs search (search/build-step.mjs): writes /docs/search.js with its
// config for the canonical latest docs, and on a Vercel production build syncs
// the Headband index from the latest pages above.
try {
  await runDocsSearch({ distDir: DIST, entries: SEARCH_INDEX });
} catch (err) {
  console.warn(`[docs-search] warning: skipped: ${err instanceof Error ? err.message : String(err)}`);
}

// ---------------------------------------------------------------------------
// 404
// ---------------------------------------------------------------------------
const NOT_FOUND_BODY = `
    <main class="content" style="max-width:44rem;margin:0 auto;padding:6rem 1.5rem">
      <p style="font-family:var(--font-mono,monospace);font-size:.875rem;letter-spacing:.08em;text-transform:uppercase;opacity:.6;margin:0 0 .75rem">404</p>
      <h1 style="margin:0 0 1rem">This page does not exist</h1>
      <p style="font-size:1.0625rem;line-height:1.7;opacity:.8">
        The link may be out of date, or the page may have moved. Search above, or start from one of these:
      </p>
      <ul style="line-height:2.2;padding-left:1.25rem">
        <li><a href="/docs/learn/">Learn</a>, the guides, start to finish</li>
        <li><a href="/docs/tutorial/">Tutorial</a>, build a real app step by step</li>
        <li><a href="/docs/reference/">Reference</a>, every API</li>
        <li><a href="/docs">All documentation</a></li>
      </ul>
    </main>`;

writeFileSync(
  join(DIST, '404.html'),
  withLittleFriend(stampVersion(renderPage({
    title: 'Page not found',
    navSection: null,
    layoutInner: NOT_FOUND_BODY,
    docsPrefix: '/docs',
    versionInfo: LATEST_VERSION,
    relSlug: null,
    canonicalUrl: null,
    searchIndexUrl: '/search-index.json',
  }), LATEST_VERSION.exact)),
);
console.log('✓ 404 page');

const links = checkLinks(DIST);
console.log(`✓ ${links.checked} internal links checked across ${links.pages} HTML pages, LLM indexes and search`);
console.log(`✓ assets copied`);
console.log(`Build complete -> ${DIST} (${total} pages)`);
