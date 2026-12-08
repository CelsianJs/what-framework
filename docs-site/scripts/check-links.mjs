import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const origin = 'https://whatfw.com';
const hosts = new Set(['whatfw.com', 'www.whatfw.com']);
const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const path = join(dir, entry.name);
  return entry.isDirectory() ? walk(path) : [path];
});

function readPage(html) {
  const anchors = new Set();
  const links = [];
  // Match opening tags while skipping comments and raw-text bodies.
  for (const [, rawTag, rawAttrs, tag = rawTag, attributes = rawAttrs] of html.matchAll(
    /<!--[\s\S]*?-->|<(script|style|textarea|title)\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>[\s\S]*?<\/\1\s*>|<([a-z][\w:-]*)\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi,
  )) {
    if (!tag) continue;
    for (const [, key, double, single, bare] of attributes.matchAll(
      /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
    )) {
      const value = (double ?? single ?? bare ?? '').replaceAll('&amp;', '&');
      const name = key.toLowerCase();
      if (name === 'id' || (tag.toLowerCase() === 'a' && name === 'name')) anchors.add(value);
      if (value && ['href', 'src', 'action'].includes(name)) links.push(value);
    }
  }
  return { anchors, links };
}

export function checkLinks(dist) {
  const files = walk(dist);
  const targets = new Set(files);
  const pages = new Map(files.filter((file) => file.endsWith('.html'))
    .map((file) => [file, readPage(readFileSync(file, 'utf8'))]));
  const problems = [];
  let checked = 0;

  function check(source, ref) {
    const base = new URL('/' + relative(dist, source).replace(/(^|\/)index\.html$/, '$1'), origin);
    try {
      const url = new URL(ref, base);
      if (!hosts.has(url.hostname) || !['http:', 'https:'].includes(url.protocol)) return;
      checked++;
      const path = join(dist, decodeURIComponent(url.pathname));
      const target = targets.has(path) ? path : join(path, 'index.html');
      const fragment = decodeURIComponent(url.hash.slice(1)).split(':~:')[0];
      if (!targets.has(target)) {
        problems.push(`${relative(dist, source)}: ${ref} (missing target)`);
      } else if (fragment && fragment.toLowerCase() !== 'top' && pages.has(target) && !pages.get(target).anchors.has(fragment)) {
        problems.push(`${relative(dist, source)}: ${ref} (missing anchor)`);
      }
    } catch (error) {
      if (!(error instanceof URIError || error instanceof TypeError)) throw error;
      problems.push(`${relative(dist, source)}: ${ref} (invalid URL)`);
    }
  }

  for (const [file, { links }] of pages) {
    for (const link of links) check(file, link);
  }
  for (const file of files.filter((path) => /\/llms[^/]*\.txt$/.test(path))) {
    for (const [, link] of readFileSync(file, 'utf8').matchAll(/\]\(([^)]+)\)/g)) check(file, link);
  }
  for (const indexPath of files.filter((path) => /(^|\/)search-index\.json$/.test(path))) {
    for (const entry of JSON.parse(readFileSync(indexPath, 'utf8'))) check(indexPath, entry.route);
  }

  if (problems.length) {
    throw new Error(`docs-site build: ${problems.length} broken internal links\n${problems.join('\n')}`);
  }
  return { checked, pages: pages.size };
}
