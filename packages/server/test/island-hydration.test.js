// Island hydration: a server-rendered island must reuse its DOM through the
// core hydrate() (not silently do nothing), and pick up island store state from
// the #__what_data payload renderDocument emits.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

const { dom } = installDOM();

const { h, signal } = await import('what-core');
const { renderToString, renderDocument } = await import('../src/index.js');
const {
  Island,
  island,
  hydrateIslands,
  createIslandStore,
  useIslandStore,
} = await import('../src/islands.js');

// Run a render as the server would see it: no `document` global.
async function asServer(fn) {
  const saved = globalThis.document;
  delete globalThis.document;
  try {
    return await fn();
  } finally {
    globalThis.document = saved;
  }
}

async function flush() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

let clicks = 0;

function Counter({ label }) {
  const count = signal(0);
  return h('button', { onclick: () => { clicks++; count(c => c + 1); } }, `${label}:${count()}`);
}

describe('island hydration', () => {
  it('reuses the server-rendered DOM and wires handlers', async () => {
    const html = await asServer(() =>
      renderToString(
        Island({
          name: 'counter',
          props: { label: 'hi' },
          mode: 'load',
          children: [h(Counter, { label: 'hi' })],
        })
      )
    );
    assert.match(html, /data-island="counter"/);
    assert.match(html, /<button>hi:0<\/button>/);

    const app = document.getElementById('app');
    app.innerHTML = html;
    const buttonBefore = app.querySelector('button');

    island('counter', () => ({ default: Counter }), { mode: 'load' });
    hydrateIslands();
    await flush();

    const host = app.querySelector('[data-island="counter"]');
    assert.ok(host, 'data-island must remain on the host so [data-island] CSS does not stop matching');
    assert.equal(host.getAttribute('data-island-hydrated'), 'true', 'hydrated host must carry data-island-hydrated="true"');
    for (const transient of [
      'data-island-mode',
      'data-island-props',
      'data-island-vnodes',
      'data-island-priority',
      'data-island-stores',
      'data-what-owner',
      'data-what-row',
    ]) {
      assert.equal(host.hasAttribute(transient), false, `transient attribute ${transient} should be removed after hydration`);
    }

    const buttonAfter = app.querySelector('button');
    assert.equal(buttonAfter, buttonBefore, 'hydrate() should reuse the existing node, not remount');
    assert.equal(app.querySelectorAll('button').length, 1, 'island must not be rendered twice');

    buttonAfter.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
    assert.equal(clicks, 1, 'handlers should be attached by hydration');
  });

  it('reports an island\'s mismatches to the onHydrationError it was given', async () => {
    const html = await asServer(() => renderToString(Island({
      name: 'labelled', props: { label: 'server' }, mode: 'load', children: [h(Counter, { label: 'server' })],
    })));
    const app = document.getElementById('app');
    app.innerHTML = html;
    const reports = [];
    island('labelled', () => ({ default: () => h(Counter, { label: 'client' }) }), { mode: 'load' });
    hydrateIslands({ onHydrationError: (report) => reports.push(report) });
    await flush();
    assert.equal(app.querySelector('button').textContent, 'client:0');
    assert.deepEqual(reports.map((report) => report.kind), ['text']);
  });

  it('hydrates island stores from the #__what_data payload', async () => {
    function Page() {
      const store = createIslandStore('cart', { items: 0 });
      store.items = 3;
      return h('p', {}, `items:${store.items}`);
    }

    const html = await asServer(() => renderDocument({ default: Page }));
    const payloadScript = html.match(/<script id="__what_data"[\s\S]*?<\/script>/);
    assert.ok(payloadScript, 'renderDocument should emit the hydration payload');

    document.body.innerHTML = payloadScript[0];
    hydrateIslands();

    const store = useIslandStore('cart', { items: 0 });
    assert.equal(store.items, 3, 'island store state should survive into the client');
  });

  it('keeps [data-island] matching after hydration and makes hydrateIslands() idempotent', async () => {
    let loads = 0;
    let mounts = 0;
    function Panel({ title }) {
      mounts++;
      return h('section', { class: 'panel' }, title);
    }

    const html = await asServer(() =>
      renderToString(
        Island({
          name: 'panel-idempotent',
          props: { title: 'Stable' },
          mode: 'load',
          children: [h(Panel, { title: 'Stable' })],
        })
      )
    );

    const style = document.createElement('style');
    style.textContent = '[data-island] { display: contents; }';
    document.head.appendChild(style);

    const container = document.createElement('div');
    document.body.appendChild(container);
    container.innerHTML = html;
    const host = container.querySelector('[data-island="panel-idempotent"]');
    assert.equal(dom.window.getComputedStyle(host).display, 'contents', 'before hydration, [data-island] matches');

    island('panel-idempotent', () => {
      loads++;
      return { default: Panel };
    }, { mode: 'load' });

    // Reset mount counter after SSR render so we count client mounts only.
    mounts = 0;

    // Call hydrateIslands() twice back-to-back before hydration completes
    hydrateIslands();
    hydrateIslands();
    await flush();

    assert.equal(loads, 1, 'loader runs once even when hydrateIslands() is called twice before completion');
    assert.equal(mounts, 1, 'component mounts once');
    assert.equal(host.getAttribute('data-island'), 'panel-idempotent', 'data-island remains intact');
    assert.equal(host.getAttribute('data-island-hydrated'), 'true');
    assert.equal(dom.window.getComputedStyle(host).display, 'contents', 'after hydration, [data-island] still matches without reflow');

    // Call hydrateIslands() again after hydration has completed
    hydrateIslands();
    await flush();
    assert.equal(loads, 1, 'repeated hydrateIslands() after hydration does not re-load');
    assert.equal(mounts, 1, 'repeated hydrateIslands() after hydration does not re-mount');

    // Pre-marked elements (for example hydrated by another runtime or compiler-emitted island)
    // are skipped without warnings or re-hydration.
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));
    try {
      const preHydrated = document.createElement('div');
      preHydrated.setAttribute('data-island', 'external-already-done');
      preHydrated.setAttribute('data-island-hydrated', 'true');
      container.appendChild(preHydrated);

      hydrateIslands();
      await flush();
      assert.deepEqual(warnings, [], 'pre-hydrated [data-island-hydrated] elements must be skipped silently');
    } finally {
      console.warn = origWarn;
      container.remove();
      style.remove();
    }
  });

  it('supports custom host tag (as), class/className, and string or object style across SSR and hydration', async () => {
    let clicked = 0;
    function ActionBadge({ text }) {
      return h('button', { onclick: () => { clicked++; } }, text);
    }

    // String style + class + semantic tag
    const sectionHtml = await asServer(() =>
      renderToString(
        Island({
          name: 'custom-section',
          as: 'section',
          class: 'hero-island',
          className: 'ignored-fallback',
          style: 'display: grid; gap: 12px',
          props: { text: 'Launch' },
          mode: 'load',
          children: [h(ActionBadge, { text: 'Launch' })],
        })
      )
    );
    assert.match(sectionHtml, /^<section\b[^>]*\bdata-island="custom-section"/);
    assert.match(sectionHtml, /\bclass="hero-island"/);
    assert.doesNotMatch(sectionHtml, /ignored-fallback/);
    assert.match(sectionHtml, /\bstyle="display: grid; gap: 12px"/);
    assert.match(sectionHtml, /<\/section>$/);

    // Object style + className fallback + inline tag
    const spanHtml = await asServer(() =>
      renderToString(
        Island({
          name: 'custom-span',
          as: 'span',
          className: 'inline-pill',
          style: { display: 'inline-flex', backgroundColor: 'rebeccapurple' },
          mode: 'static',
          children: ['ok'],
        })
      )
    );
    assert.match(spanHtml, /^<span\b[^>]*\bdata-island="custom-span"/);
    assert.match(spanHtml, /\bclass="inline-pill"/);
    assert.match(spanHtml, /\bstyle="display:inline-flex;background-color:rebeccapurple"/);
    assert.match(spanHtml, /<\/span>$/);

    // Default tag (div) omits class and style when not provided
    const defaultHtml = await asServer(() =>
      renderToString(Island({ name: 'plain-default', mode: 'static', children: ['plain'] }))
    );
    assert.match(defaultHtml, /^<div\b/);
    assert.doesNotMatch(defaultHtml, /\bclass=/);
    assert.doesNotMatch(defaultHtml, /\bstyle=/);

    // Custom elements with hyphens are allowed
    const customElHtml = await asServer(() =>
      renderToString(Island({ name: 'web-comp', as: 'x-island-host', mode: 'static', children: ['hi'] }))
    );
    assert.match(customElHtml, /^<x-island-host\b/);

    // Client hydration preserves host tag, class, style, and wires handlers
    const container = document.createElement('div');
    document.body.appendChild(container);
    container.innerHTML = sectionHtml;
    const hostBefore = container.querySelector('section[data-island="custom-section"]');
    const btnBefore = hostBefore.querySelector('button');

    island('custom-section', () => ({ default: ActionBadge }), { mode: 'load' });
    hydrateIslands();
    await flush();

    try {
      assert.equal(hostBefore.tagName, 'SECTION');
      assert.equal(hostBefore.getAttribute('data-island'), 'custom-section');
      assert.equal(hostBefore.getAttribute('data-island-hydrated'), 'true');
      assert.equal(hostBefore.getAttribute('class'), 'hero-island');
      assert.equal(hostBefore.getAttribute('style'), 'display: grid; gap: 12px');
      assert.equal(hostBefore.querySelector('button'), btnBefore);

      btnBefore.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
      assert.equal(clicked, 1);
    } finally {
      container.remove();
    }
  });

  it('rejects dangerous or invalid host tags in <Island as=...>', () => {
    const disallowed = [
      'script', 'style', 'iframe', 'object', 'embed',
      'link', 'meta', 'base', 'title', 'textarea',
      'DIV', 'Section', '', '1div', 'div onclick=alert(1)', 'div><script>',
      null, 42, {},
    ];
    for (const badTag of disallowed) {
      assert.throws(
        () => Island({ name: 'bad-host', as: badTag, children: ['x'] }),
        /Invalid <Island as=/,
        `expected as=${JSON.stringify(badTag)} to throw`
      );
    }
  });
});
