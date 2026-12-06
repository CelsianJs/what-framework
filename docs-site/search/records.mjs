// Build-time only: turns the pages the build just wrote into the records the
// Headband index holds.
//
// Which pages exist comes from the site's own search index (the SEARCH_INDEX
// that build.mjs writes to /search-index.json), so Headband and the local
// fallback always know the same pages. The text comes from each page's built
// HTML, so a record holds what a reader sees.
//
// One record per page top and one per h2 or h3 with an id inside <main>. Text
// belongs to the nearest anchored heading above it, else to the page top. Code
// blocks go to `code`, prose to `body`. The table of contents, scripts and
// styles are left out.

/** Longest prose and code kept per record. A docs sub-section is far shorter. */
export const MAX_BODY_CHARS = 12_000;
export const MAX_CODE_CHARS = 4_000;

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', rarr: '→', larr: '←', hellip: '…', mdash: '—', ndash: '–', times: '×', copy: '©' };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

/** Plain text of an HTML fragment, whitespace collapsed. */
export function textify(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/\s+/g, ' ').trim();
}

/** The inside of the page's <main>, without the table of contents, scripts and styles. */
export function mainOf(html) {
  const start = html.indexOf('<main');
  const end = html.lastIndexOf('</main>');
  if (start < 0 || end < start) return null;
  return html
    .slice(html.indexOf('>', start) + 1, end)
    .replace(/<aside class="toc"[\s\S]*?<\/aside>/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ');
}

/** Prose and code of a fragment, apart. */
function proseAndCode(fragment) {
  const code = [];
  const prose = fragment.replace(/<pre[\s\S]*?<\/pre>/gi, (m) => {
    code.push(textify(m));
    return ' ';
  });
  return { body: textify(prose), code: code.filter(Boolean).join('\n') };
}

/**
 * The page's sections: its intro, then one per h2 or h3 with an id, in order.
 * An id the index cannot use as an anchor (see ANCHOR_RE) still splits the
 * text, so the text under it is not credited to the heading before.
 */
export function sectionsOf(main) {
  const re = /<h([23])\b([^>]*)>([\s\S]*?)<\/h\1>/gi;
  const marks = [];
  let m;
  while ((m = re.exec(main))) {
    const id = /\sid="([^"]*)"/i.exec(m[2])?.[1] ?? '';
    marks.push({ at: m.index, end: re.lastIndex, id: decodeEntities(id), title: textify(m[3]) });
  }
  const anchored = marks.filter((h) => h.id);
  const intro = main.slice(0, anchored[0]?.at ?? main.length);
  const sections = anchored.map((h, i) => {
    const next = anchored[i + 1]?.at ?? main.length;
    return { id: h.id, title: h.title, html: main.slice(h.end, next) };
  });
  return { intro, sections };
}

/** An anchor the box will link to: letters, digits, `-` and `_`. */
export const ANCHOR_RE = /^[A-Za-z0-9_-]+$/;

/** A record id the engine takes: letters, digits, `-` and `_` only. */
export function pageId(route) {
  return route.replace(/^\/+|\/+$/g, '').replace(/[^A-Za-z0-9_-]+/g, '-') || 'home';
}

/**
 * @param {{ route: string, title: string, section: string, headings?: string[], text?: string }[]} entries
 *   the site's own search index, in reading order
 * @param {(route: string) => string} readHtml the built HTML of a route
 */
export function buildDocsRecords(entries, readHtml) {
  const records = [];
  const ids = new Set();
  let order = 0;
  const push = (r) => {
    let id = r.id;
    for (let n = 2; ids.has(id); n++) id = `${r.id}-${n}`;
    ids.add(id);
    records.push({ ...r, id, order: order++ });
  };

  for (const entry of entries) {
    const main = mainOf(readHtml(entry.route));
    if (main === null) throw new Error(`no <main> in the built page ${entry.route}`);
    const { intro, sections } = sectionsOf(main);
    const usable = sections.filter((s) => ANCHOR_RE.test(s.id) && s.title);
    const top = proseAndCode(intro);
    const base = pageId(entry.route);
    push({
      id: base,
      page: entry.route,
      anchor: '',
      title: entry.title,
      pageTitle: entry.title,
      group: entry.section,
      headings: usable.map((s) => s.title),
      body: top.body.slice(0, MAX_BODY_CHARS),
      code: top.code.slice(0, MAX_CODE_CHARS),
    });
    for (const s of usable) {
      const { body, code } = proseAndCode(s.html);
      const sub = [...s.html.matchAll(/<h([4-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi)].map((h) => textify(h[2])).filter(Boolean);
      push({
        id: `${base}__${s.id}`,
        page: entry.route,
        anchor: s.id,
        title: s.title,
        pageTitle: entry.title,
        group: entry.section,
        headings: sub,
        body: body.slice(0, MAX_BODY_CHARS),
        code: code.slice(0, MAX_CODE_CHARS),
      });
    }
  }
  return records;
}

/**
 * What the box needs to build a link and a label from a hit without trusting
 * the index: every page the build wrote, with its title and section.
 */
export function pageLabels(entries) {
  const out = {};
  for (const e of entries) out[e.route] = [e.title, e.section];
  return out;
}
