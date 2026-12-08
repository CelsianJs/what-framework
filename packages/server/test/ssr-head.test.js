// SSR head collection. <Head> declared anywhere in the tree is
// captured during renderToStringWithHead and emitted as escaped <head> HTML.
// renderToString stays body-only and must not throw when a tree uses <Head>.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { h, Head } from 'what-core';
import { renderToString, renderToStringWithHead, renderDocument, renderDocumentStream } from '../src/index.js';

describe('SSR head collection', () => {
  it('collects <title> from a Head component', () => {
    function Page() {
      return h('div', {}, h(Head, { title: 'Hello World' }), h('p', {}, 'body'));
    }
    const { body, head } = renderToStringWithHead(h(Page));
    assert.match(head, /<title>Hello World<\/title>/);
    assert.match(body, /<p>body<\/p>/);
  });

  it('collects meta tags and de-dupes by name (last wins)', () => {
    function Page() {
      return h(
        'div',
        {},
        h(Head, { meta: [{ name: 'description', content: 'first' }] }),
        h(Head, { meta: [{ name: 'description', content: 'second' }] })
      );
    }
    const { head } = renderToStringWithHead(h(Page));
    const matches = head.match(/name="description"/g) || [];
    assert.equal(matches.length, 1, 'description meta must be de-duped');
    assert.match(head, /content="second"/);
    assert.doesNotMatch(head, /content="first"/);
  });

  it('collects link tags', () => {
    function Page() {
      return h(Head, { link: [{ rel: 'canonical', href: 'https://x.com/p' }] });
    }
    const { head } = renderToStringWithHead(h(Page));
    assert.match(head, /<link[^>]*rel="canonical"[^>]*>/);
    assert.match(head, /href="https:\/\/x\.com\/p"/);
  });

  it('escapes head attribute/title values to prevent breakout', () => {
    function Page() {
      return h(Head, {
        title: '</title><script>alert(1)</script>',
        meta: [{ name: 'x', content: '"><img src=x onerror=alert(1)>' }],
      });
    }
    const { head } = renderToStringWithHead(h(Page));
    assert.doesNotMatch(head, /<script>alert\(1\)/);
    assert.ok(!head.includes('"><img'), 'raw attribute breakout must be escaped');
  });

  it('renderToString still returns body-only and does not throw with <Head>', () => {
    function Page() {
      return h('div', {}, h(Head, { title: 'ignored' }), h('p', {}, 'hi'));
    }
    const body = renderToString(h(Page));
    assert.equal(typeof body, 'string');
    assert.match(body, /<p>hi<\/p>/);
    assert.doesNotMatch(body, /<title>/, 'head must not leak into body');
  });

  it('Head renders its children into the body on the server', () => {
    function Page() {
      return h(Head, { title: 'T' }, h('span', {}, 'child'));
    }
    const { body } = renderToStringWithHead(h(Page));
    assert.match(body, /<span>child<\/span>/);
  });

  it('does not leak head between sequential renders', () => {
    const a = renderToStringWithHead(h(() => h(Head, { title: 'A' })));
    const b = renderToStringWithHead(h(() => h('div', {}, 'no head')));
    assert.match(a.head, /<title>A<\/title>/);
    assert.doesNotMatch(b.head, /<title>/, 'second render must start with a fresh sink');
  });
});

describe('document viewport meta configuration', () => {
  const countViewport = (html) => (html.match(/<meta\b[^>]*\bname\s*=\s*["']?viewport["']?/gi) || []).length;

  it('emits the default viewport meta tag when omitted', async () => {
    const html = await renderDocument({ default: () => h('main', {}, 'hi') });
    assert.equal(countViewport(html), 1);
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  });

  it('uses custom options.viewport string and escapes it safely', async () => {
    const html = await renderDocument(
      { default: () => h('main', {}, 'hi') },
      {},
      { viewport: 'width=device-width, initial-scale=1, viewport-fit=cover' },
    );
    assert.equal(countViewport(html), 1);
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">/);

    const escaped = await renderDocument(
      { default: () => h('main', {}, 'hi') },
      {},
      { viewport: 'width=device-width"><script>alert(1)</script>' },
    );
    assert.doesNotMatch(escaped, /<script>alert\(1\)<\/script>/);
  });

  it('omits the default viewport meta tag when options.viewport is false', async () => {
    const html = await renderDocument(
      { default: () => h('main', {}, 'hi') },
      {},
      { viewport: false },
    );
    assert.equal(countViewport(html), 0);
  });

  it('suppresses the default viewport meta when <Head> provides one (no duplicates)', async () => {
    function PageWithMetaProp() {
      return h('div', {},
        h(Head, { meta: [{ name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' }] }),
        h('p', {}, 'ok'),
      );
    }
    const html = await renderDocument({ default: PageWithMetaProp });
    assert.equal(countViewport(html), 1, 'must emit exactly one viewport meta tag');
    assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">/);

    function PageWithMetaChild() {
      return h('div', {},
        h(Head, {}, h('meta', { name: 'viewport', content: 'width=1024' })),
        h('p', {}, 'ok'),
      );
    }
    const htmlChild = await renderDocument(
      { default: PageWithMetaChild },
      {},
      { viewport: 'width=device-width, initial-scale=1' },
    );
    assert.equal(countViewport(htmlChild), 1, '<Head> viewport must replace options.viewport without duplicating');
    assert.match(htmlChild, /<meta name="viewport" content="width=1024">/);
  });

  it('suppresses the default viewport meta when options.head already includes one (case-insensitive)', async () => {
    const html = await renderDocument(
      { default: () => h('main', {}, 'hi') },
      {},
      { head: "<meta NAME='viewport' content='width=device-width, initial-scale=2'>" },
    );
    assert.equal(countViewport(html), 1);
    assert.match(html, /content='width=device-width, initial-scale=2'/);

    // Non-viewport meta with similar prefix must NOT suppress the default viewport
    const nonMatch = await renderDocument(
      { default: () => h('main', {}, 'hi') },
      {},
      { head: '<meta name="viewport-custom" content="1">' },
    );
    assert.match(nonMatch, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  });

  it('applies the same viewport handling in renderDocumentStream', async () => {
    const stream = await renderDocumentStream(
      { default: () => h('main', {}, h(Head, { meta: [{ name: 'viewport', content: 'width=device-width, viewport-fit=cover' }] }), 'hi') },
      {},
      { viewport: 'width=device-width, initial-scale=1' },
    );
    let html = '';
    for await (const chunk of stream) html += chunk;
    assert.equal(countViewport(html), 1);
    assert.match(html, /viewport-fit=cover/);
  });
});

describe('document htmlAttrs and bodyAttrs', () => {
  it('merges bodyClass with bodyAttrs.class and lang with htmlAttrs.lang without duplicates', async () => {
    const html = await renderDocument(
      { default: () => h('main', {}, 'hi') },
      {},
      {
        lang: 'en',
        htmlAttrs: { lang: 'fr', dir: 'rtl', class: 'theme-dark', 'data-env': 'prod', 'data-flag': true, 'data-off': false, hidden: true, inert: false, 'data-skip': null, 'data-undef': undefined },
        bodyClass: 'site-shell dark',
        bodyAttrs: { class: 'dark page-docs', 'data-page': 'docs', 'data-ready': true, 'data-modal': false },
      },
    );
    const htmlOpen = html.match(/<html\b[^>]*>/)?.[0] || '';
    const bodyOpen = html.match(/<body\b[^>]*>/)?.[0] || '';

    assert.equal((htmlOpen.match(/\blang=/gi) || []).length, 1, 'only one lang attribute on <html>');
    assert.match(htmlOpen, /<html lang="fr"/);
    assert.match(htmlOpen, /\bdir="rtl"/);
    assert.match(htmlOpen, /\bclass="theme-dark"/);
    assert.match(htmlOpen, /\bdata-env="prod"/);
    assert.match(htmlOpen, /\bdata-flag="true"/);
    assert.match(htmlOpen, /\bdata-off="false"/);
    assert.match(htmlOpen, /\bhidden(?=[\s>])/);
    assert.doesNotMatch(htmlOpen, /\binert\b/);
    assert.doesNotMatch(htmlOpen, /data-skip|data-undef/);

    assert.equal((bodyOpen.match(/\bclass=/gi) || []).length, 1, 'only one class attribute on <body>');
    assert.match(bodyOpen, /<body class="site-shell dark page-docs"/);
    assert.match(bodyOpen, /\bdata-page="docs"/);
    assert.match(bodyOpen, /\bdata-ready="true"/);
    assert.match(bodyOpen, /\bdata-modal="false"/);
  });

  it('rejects unsafe attribute names and escapes values on htmlAttrs and bodyAttrs', async () => {
    const html = await renderDocument(
      { default: () => h('main', {}, 'safe') },
      {},
      {
        htmlAttrs: {
          'data-safe': 'a"b<script>',
          onload: 'alert(1)',
          ONCLICK: 'alert(2)',
          'bad attr': '1',
          'x" onload="alert(3)': '1',
          'a>b': '1',
          srcdoc: '<script>x</script>',
          outerHTML: '<img src=x>',
        },
        bodyAttrs: {
          'data-note': 'ok & "quoted"',
          onmouseover: 'alert(4)',
          'foo<bar': '1',
        },
      },
    );
    const htmlOpen = html.match(/<html\b[^>]*>/)?.[0] || '';
    const bodyOpen = html.match(/<body\b[^>]*>/)?.[0] || '';

    assert.match(htmlOpen, /data-safe="a&quot;b&lt;script&gt;"/);
    assert.doesNotMatch(htmlOpen, /onload|onclick|bad attr|srcdoc|outerHTML/i);
    assert.match(bodyOpen, /data-note="ok &amp; &quot;quoted&quot;"/);
    assert.doesNotMatch(bodyOpen, /onmouseover|foo<bar/i);
  });
});
