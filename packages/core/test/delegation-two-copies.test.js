// Two copies of what-core on one page (a library that bundles its own beside
// the app's) keep their delegated handlers in the same `$$` properties. Each
// handler runs once, whichever copy set it and whichever copy delegated the
// event first: the copies share one listener per event and root. A copy that
// delegates for its own subtree (an element, a shadow root) is a root the
// other's walk starts above. React's change event (`_$changes`) replaces the
// plain `change` listener another copy put down. Development reports the
// second copy once (ERR_SECOND_CORE_COPY). Each copy is a real bundle of
// what-core's source; the same pages run in Chromium, WebKit and Firefox in
// delegation-two-copies-browser.test.js.

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { installDOM } from '../../../test-utils/dom.js';

const { window, cleanup } = installDOM();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const dir = mkdtempSync(path.join(tmpdir(), 'what-two-copies-'));

const entry = `
  export { delegateEvents, _$changes } from ${JSON.stringify(path.join(root, 'packages/core/src/render.js'))};
  export { getDiagnostics, clearDiagnostics } from ${JSON.stringify(path.join(root, 'packages/core/src/index.js'))};
`;

// Each bundle inlines its own what-core: two module graphs, two copies.
async function copy(name, dev) {
  const file = path.join(dir, `${name}-entry.mjs`);
  writeFileSync(file, entry);
  const out = path.join(dir, `${name}.mjs`);
  await build({ entryPoints: [file], bundle: true, format: 'esm', outfile: out, platform: 'neutral',
    define: { __WHAT_DEV__: String(dev) }, logLevel: 'silent' });
  return import(pathToFileURL(out).href);
}

const { a, b } = await (async () => ({ a: await copy('a', true), b: await copy('b', true) }))();
after(() => {
  cleanup();
  rmSync(dir, { recursive: true, force: true });
});

const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, composed: true }));
const host = () => {
  const el = document.createElement('div');
  document.body.appendChild(el);
  return el;
};

describe('two copies of what-core on one page', () => {
  before(() => {
    a.clearDiagnostics();
    b.clearDiagnostics();
    a.delegateEvents(['click', 'input']);
    b.delegateEvents(['click', 'keydown']);
  });

  it('run each delegated handler once, whichever copy set it', () => {
    const seen = [];
    const outer = host();
    const inner = outer.appendChild(document.createElement('button'));
    outer.$$click = () => seen.push('app');
    inner.$$click = () => seen.push('library');
    click(inner);
    assert.deepEqual(seen, ['library', 'app'], 'innermost first, each once');
  });

  it('stop at a handler that stops the event, in either copy', () => {
    const seen = [];
    const outer = host();
    const inner = outer.appendChild(document.createElement('button'));
    outer.$$click = () => seen.push('outer');
    inner.$$click = (e) => { seen.push('inner'); e.stopPropagation(); };
    click(inner);
    assert.deepEqual(seen, ['inner']);
  });

  it('an event only the second copy delegates is heard once, by its listener', () => {
    const seen = [];
    const el = host();
    el.$$keydown = () => seen.push('keydown');
    el.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true }));
    assert.deepEqual(seen, ['keydown']);
  });

  it("a root one copy delegates for its own subtree is one the other's walk starts above", () => {
    const seen = [];
    const outer = host();
    const widget = outer.appendChild(document.createElement('section'));
    const button = widget.appendChild(document.createElement('button'));
    b.delegateEvents(['click'], widget);
    a.delegateEvents(['click'], widget);
    outer.$$click = () => seen.push('outer');
    button.$$click = () => seen.push('button');
    click(button);
    assert.deepEqual(seen, ['button', 'outer']);
  });

  it("React's change event replaces the plain change listener the other copy put down", () => {
    const form = host();
    a.delegateEvents(['change'], form);
    b._$changes(form);
    a._$changes(form);
    const input = form.appendChild(document.createElement('input'));
    const seen = [];
    input.$$change = (e) => seen.push(e.type);
    input.value = 'x';
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    input.dispatchEvent(new window.Event('change', { bubbles: true }));
    assert.deepEqual(seen, ['input'], 'once per edit: a text field reports its edits, not the commit');
  });

  it('development reports the second copy once, with the fix', () => {
    assert.deepEqual(a.getDiagnostics().events.filter((d) => d.code === 'ERR_SECOND_CORE_COPY'), [], 'the first copy is not a second one');
    const reports = b.getDiagnostics().events.filter((d) => d.code === 'ERR_SECOND_CORE_COPY');
    assert.equal(reports.length, 1);
    assert.equal(reports[0].count, 1, 'once, however many events it delegates');
    assert.match(reports[0].fix ?? reports[0].suggestion ?? '', /peerDependencies/);
  });
});
