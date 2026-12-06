// whatfw.com static build, rendered through What Framework (what-server's
// renderToString). Chrome (head/nav/sidebar) is authored as What; page content
// is preserved verbatim via dangerouslySetInnerHTML so visuals never drift.
// Output: dist/<clean-route>/index.html  (no .html in URLs).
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
const STARTERS = validateCatalog(JSON.parse(readFileSync(join(ROOT, 'templates/catalog.json'), 'utf8')), {
  assetExists: source => existsSync(join(ROOT, source.slice(1))),
});
const STARTER_STATUS = validateStatus(JSON.parse(readFileSync(join(ROOT, 'templates/status.json'), 'utf8')), STARTERS);
validateLearning(STARTERS);

// ---------------------------------------------------------------------------
// Version, read from the framework source of truth at BUILD time so the nav
// badge / footer cannot drift from the released package.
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

// ---------------------------------------------------------------------------
// Shared chrome
// ---------------------------------------------------------------------------
const BADGE = `v${VERSION}`;

// Stamp any hardcoded version badge / footer version in preserved page content
// with the build-time version. Targeted (badge + footer only) so prose like
// "React Router v6" is never touched.
function stampVersion(html) {
  return html
    .replace(/(<span class="logo-badge">)v[^<]+(<\/span>)/g, `$1${BADGE}$2`)
    .replace(/(<div class="footer-meta">)v[^\s<&]+/g, `$1${BADGE}`);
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

const NAV_ITEMS = [
  ['learn', '/docs/learn', 'Learn'],
  ['reference', '/docs/reference', 'Reference'],
  ['tutorial', '/docs/tutorial', 'Tutorial'],
  ['templates', '/templates', 'Templates'],
];

function mobileNav(links, sidebar = '') {
  return `<details class="docs-menu">
        <summary>Docs menu</summary>
        <div class="docs-menu-panel">
          <div class="docs-menu-links">${links}</div>
          ${sidebar}
        </div>
      </details>`;
}

function navInner(activeSection, layoutInner) {
  const links = NAV_ITEMS.map(([key, href, label]) =>
    `        <a href="${href}"${key === activeSection ? ' class="active"' : ''}>${label}</a>`
  ).join('\n');
  return `
    <div class="nav-left">
      <a href="/docs" class="logo">What <span class="logo-badge">${BADGE}</span></a>
      <div class="nav-links">
${links}
      </div>
    </div>
    <div class="nav-right">
      ${mobileNav(links, layoutInner.match(/<aside class="sidebar">([\s\S]*?)<\/aside>/)?.[1])}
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
    // one. Both separators are matched: the site used an em-dash until 2026-08-11
    // and a page authored before then must not end up "Signals · What Framework ·
    // What Framework".
    .replace(/\s*[·—]\s*What Framework\s*$/, '').trim();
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
// that loads the REAL What global (built to /what.global.js). The demo scripts
// (which read window.What synchronously) then run on the real framework.
//
// This runs over both regions (`layoutInner` and `trailing`) and replaces
// every occurrence. A page whose demo <script> sits inside <main> is in
// `layoutInner`, so a substitution over `trailing` alone would leave its "Live
// Demo" running on a hand-written signal/effect reimplementation instead of the
// real framework. A docs site whose demos are not the product is the one kind
// of drift nobody thinks to check for.
function useRealWhat(html) {
  return html.replace(
    /<script>(?:(?!<\/script>)[\s\S])*?window\.What\s*=(?:(?!<\/script>)[\s\S])*?<\/script>/g,
    '<script src="/what.global.js"></script>'
  );
}

// section base e.g. "/docs/learn"; rewrites links *within* that section + cross-section.
function rewriteLinks(html, base) {
  return html
    .replace(/href="\.\/([\w-]+)\.html([?#][^"]*)?"/g, (_, p, suffix = '') => `href="${base}/${p}${suffix}"`)
    .replace(/href="\.\/"/g, `href="${base}"`)
    .replace(/href="\.\.\/([a-z]+)\/([\w-]+)\.html([?#][^"]*)?"/g, (_, sec, p, suffix = '') => `href="/docs/${sec}/${p}${suffix}"`)
    .replace(/href="\.\.\/([a-z]+)\/"/g, (_, sec) => `href="/docs/${sec}"`)
    .replace(/href="\.\.\/"/g, `href="/docs"`);
}

// ---------------------------------------------------------------------------
// Search index, extracted from each page's <main> at build time and written
// to dist/search-index.json. docs/search.js searches Headband first and falls
// back to this index client-side (T6-03); it also lists the pages the Headband
// index holds (search/records.mjs).
// ---------------------------------------------------------------------------
const SEARCH_INDEX = [];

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

function indexPage({ route, title, section, layoutInner }) {
  const ms = layoutInner.indexOf('<main');
  const me = layoutInner.indexOf('</main>');
  let main = ms >= 0 && me > ms
    ? layoutInner.slice(layoutInner.indexOf('>', ms) + 1, me)
    : layoutInner;
  main = main.replace(/<aside class="toc">[\s\S]*?<\/aside>/, ' '); // skip the TOC
  const headings = [...main.matchAll(/<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/g)].map((m) => textify(m[2]));
  // The title is raw <title> text ("&lt;For&gt;"); the index holds plain text.
  SEARCH_INDEX.push({ route, title: decodeEntities(title), section, headings, text: textify(main).slice(0, 6000) });
}

const HEAD = (title) => `<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title} · What Framework</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800;900&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet">
  <link rel="stylesheet" href="/docs/styles.css">
  <script src="/theme.js"></script>
  <script src="/docs/copy-code.js"></script>
  <script src="/docs/search.js" defer></script>
</head>`;

// ---------------------------------------------------------------------------
// Page render, chrome through What's renderToString, content preserved.
// ---------------------------------------------------------------------------
// The "On This Page" active-section highlight. This was hand-pasted into the
// trailing <script> of individual pages, which meant 17 of the 29 pages that
// have a .toc got it and 12 did not (every tutorial page, plus effects,
// lifecycle, context, control-flow and coming-from-react), so their highlight
// silently never moved. Emitting it from the shared chrome is the only version
// of this that cannot drift; stripTocSpy() below removes the hand-pasted copies
// on the way in so there is exactly one implementation.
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

// Drop a page's own copy of the scroll-spy so the shared one is the only one.
// Matches a <script> block that constructs an IntersectionObserver over .toc-links.
function stripTocSpy(html) {
  return html.replace(
    /<script>(?:(?!<\/script>)[\s\S])*?IntersectionObserver(?:(?!<\/script>)[\s\S])*?toc-links(?:(?!<\/script>)[\s\S])*?<\/script>/g,
    ''
  ).replace(
    /<script>(?:(?!<\/script>)[\s\S])*?toc-links(?:(?!<\/script>)[\s\S])*?IntersectionObserver(?:(?!<\/script>)[\s\S])*?<\/script>/g,
    ''
  );
}

function renderPage({ title, navSection, layoutInner, trailing }) {
  const nav = renderToString(h('nav', { 'aria-label': 'Documentation', dangerouslySetInnerHTML: { __html: navInner(navSection, layoutInner) } }));
  const layout = renderToString(h('div', { class: 'layout', dangerouslySetInnerHTML: { __html: layoutInner } }));
  const tocSpy = layoutInner.includes('toc-links') ? '\n\n  ' + TOC_SPY : '';
  const body = `  ${nav}\n\n  ${layout}${trailing ? '\n\n  ' + trailing : ''}${tocSpy}`;
  return `<!DOCTYPE html>
<html lang="en">
${HEAD(title)}
<body>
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

function write(routePath, html) {
  const dir = join(DIST, routePath.replace(/^\//, ''));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.html'), withLittleFriend(stampVersion(html)));
}

function copyAsset(rel) {
  const src = join(ROOT, rel);
  const dest = join(DIST, rel);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------
// A docs section whose pages share the nav + layout pattern (learn/reference/tutorial).
function buildSection({ dirRel, base, navSection }) {
  const dir = join(ROOT, ...dirRel.split('/'));
  let count = 0;
  for (const file of readdirSync(dir)) {
    if (!file.endsWith('.html')) continue;
    const slug = file === 'index.html' ? '' : file.replace('.html', '');
    const route = slug ? `${base}/${slug}` : base;
    const src = readFileSync(join(dir, file), 'utf8');
    if (!src.includes('<div class="layout">')) {
      console.warn(`  ! skip ${dirRel}/${file} (no .layout block)`);
      continue;
    }
    const { title, layoutInner, trailing } = extract(src);
    const rewritten = useRealWhat(rewriteLinks(layoutInner, base));
    indexPage({ route, title, section: navSection[0].toUpperCase() + navSection.slice(1), layoutInner: rewritten });
    const html = renderPage({
      title,
      navSection,
      layoutInner: rewritten,
      trailing: stripTocSpy(useRealWhat(rewriteLinks(trailing, base))),
    });
    write(route, html);
    count++;
  }
  return count;
}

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

const SECTIONS = [
  { dirRel: 'docs/learn', base: '/docs/learn', navSection: 'learn' },
  { dirRel: 'docs/reference', base: '/docs/reference', navSection: 'reference' },
  { dirRel: 'docs/tutorial', base: '/docs/tutorial', navSection: 'tutorial' },
];
let total = 0;
for (const s of SECTIONS) {
  const n = buildSection(s);
  total += n;
  console.log(`✓ ${s.navSection}: ${n} pages`);
}

// Standalone pages (home, docs landing), no shared layout/sidebar. Preserve the
// full <head> (meta/OG/title) and <body> verbatim; rewrite asset + .html links to
// absolute clean routes; route the body through What via a transparent wrapper
// (display:contents generates no box, so visuals are untouched).
function buildStandalone({ srcRel, route, headReplaces = [], bodyReplaces = [] }) {
  const src = readFileSync(join(ROOT, ...srcRel.split('/')), 'utf8');
  let head = src.slice(src.indexOf('<head>') + 6, src.indexOf('</head>'));
  let body = src.slice(src.indexOf('<body>') + 6, src.indexOf('</body>'));
  for (const [re, to] of headReplaces) head = head.replace(re, to);
  // strip .html from internal hrefs, then page-specific relative→absolute
  body = body.replace(/href="((?:\.{1,2}\/|\/)[^"]*?)\.html(#[^"]*)?"/g, (_, p, hash) => `href="${p}${hash || ''}"`);
  for (const [re, to] of bodyReplaces) body = body.replace(re, to);
  const rendered = renderToString(h('div', { style: 'display:contents', dangerouslySetInnerHTML: { __html: body } }));
  const html = `<!DOCTYPE html>
<html lang="en">
<head>${head}</head>
<body>
${rendered}
</body>
</html>
`;
  write(route, html);
}

buildStandalone({
  srcRel: 'index.html',
  route: '/',
  headReplaces: [[/(href|src)="\.\/([^"]+)"/g, '$1="/$2"']], // ./design-system.css → /design-system.css
  bodyReplaces: [],
});
total++;
console.log('✓ home: 1 page');

buildStandalone({
  srcRel: 'docs/index.html',
  route: '/docs',
  headReplaces: [
    [/href="\.\/styles\.css"/g, 'href="/docs/styles.css"'],
    [/src="\.\.\/theme\.js"/g, 'src="/theme.js"'],
    [/src="\.\/copy-code\.js"/g, 'src="/docs/copy-code.js"'],
    [/src="\.\/search\.js"/g, 'src="/docs/search.js"'],
    [/href="\.\.\/favicon\.svg"/g, 'href="/favicon.svg"'],
  ],
  bodyReplaces: [
    [/href="\.\/(learn|reference|tutorial)\//g, 'href="/docs/$1/'],
    [/href="\.\.\/"/g, 'href="/"'],
    [/<div class="nav-links">([\s\S]*?)<\/div>(\s*<\/div>\s*<div class="nav-right">)/,
      (_, links, right) => `<div class="nav-links">${links}</div>${right}${mobileNav(links)}`],
  ],
});
total++;
console.log('✓ docs landing: 1 page');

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
console.log(`✓ search-index.json (${SEARCH_INDEX.length} pages indexed)`);

// Headband docs search (search/build-step.mjs): writes /docs/search.js with its
// config, and on a Vercel production build syncs the Headband index from the
// pages above. It never fails the build: the box then searches the index it
// had, and search-index.json is its fallback either way.
try {
  await runDocsSearch({ distDir: DIST, entries: SEARCH_INDEX });
} catch (err) {
  console.warn(`[docs-search] warning: skipped: ${err instanceof Error ? err.message : String(err)}`);
}

// ---------------------------------------------------------------------------
// 404
// ---------------------------------------------------------------------------
// The most likely error state on a docs site, and the one it had no answer for.
// Any unmatched path returned Vercel's raw platform page: the body was literally
// "The page could not be found / NOT_FOUND / iad1::jgm8q-...". No nav, no search,
// no way back, not even the site's own styling. Docs URLs break routinely, since
// every rename orphans whatever linked to the old path.
//
// Vercel serves a root 404.html automatically for static output, so this is the
// whole fix. It is built from the same chrome as every other page, which means
// the nav, the theme toggle and the search box all work from it.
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
  withLittleFriend(stampVersion(renderPage({ title: 'Page not found', navSection: null, layoutInner: NOT_FOUND_BODY }))),
);
console.log('✓ 404 page');

const links = checkLinks(DIST);
console.log(`✓ ${links.checked} internal links checked across ${links.pages} HTML pages, LLM indexes and search`);
console.log(`✓ assets copied`);
console.log(`Build complete → ${DIST} (${total} pages)`);
