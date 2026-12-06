import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDocsRecords, decodeEntities, mainOf, pageId, pageLabels, sectionsOf, textify } from '../records.mjs';

const PAGE = `<!DOCTYPE html><html><body><nav>Nav text</nav><div class="layout"><aside class="sidebar">Sidebar</aside>
<main class="content">
  <h1>Signals</h1>
  <p>Signals hold state &amp; notify &lt;effects&gt; &#8212; &#x41;.</p>
  <aside class="toc"><a href="#reading">Reading</a></aside>
  <h2 id="reading">Reading <code>signal()</code></h2>
  <p>Call it like a function.</p>
  <pre><code>const n = count();</code></pre>
  <script>window.demo = 'never indexed';</script>
  <h4>Inside reading</h4>
  <h3 id="bad id">Ignored heading</h3>
  <p>Text under an unusable id.</p>
  <h2 id="writing">Writing</h2>
  <style>.x{color:red}</style>
  <p>Pass a value.</p>
  <h2>No id here</h2>
  <p>Still under writing.</p>
</main></div></body></html>`;

test('decodeEntities reads named and numeric entities, and leaves unknown ones', () => {
  assert.equal(decodeEntities('&amp;&lt;&gt;&quot;&#39;&#8212;&#x41;&bogus;'), `&<>"'—A&bogus;`);
});

test('textify drops tags, scripts and styles and collapses whitespace', () => {
  assert.equal(textify('<p>a <b>b</b></p>\n<script>x()</script><style>.y{}</style> c'), 'a b c');
});

test('mainOf keeps only <main>, without the table of contents', () => {
  const main = mainOf(PAGE);
  assert.ok(main.includes('Signals hold state'));
  assert.ok(!main.includes('Nav text'));
  assert.ok(!main.includes('Sidebar'));
  assert.ok(!main.includes('class="toc"'));
  assert.ok(!main.includes('never indexed'));
  assert.equal(mainOf('<html><body>no main</body></html>'), null);
});

test('sectionsOf splits at h2 and h3 with ids, in order', () => {
  const { intro, sections } = sectionsOf(mainOf(PAGE));
  assert.ok(intro.includes('Signals hold state'));
  assert.deepEqual(sections.map((s) => s.id), ['reading', 'bad id', 'writing']);
  assert.equal(sections[0].title, 'Reading signal()');
  assert.ok(sections[2].html.includes('Still under writing'));
});

test('buildDocsRecords: one top and one record per usable anchor, prose and code apart', () => {
  const entries = [{ route: '/docs/learn/signals', title: 'Signals', section: 'Learn', headings: [], text: '' }];
  const records = buildDocsRecords(entries, () => PAGE);
  assert.deepEqual(records.map((r) => r.id), ['docs-learn-signals', 'docs-learn-signals__reading', 'docs-learn-signals__writing']);
  const [top, reading, writing] = records;
  assert.equal(top.anchor, '');
  assert.equal(top.title, 'Signals');
  assert.equal(top.group, 'Learn');
  assert.deepEqual(top.headings, ['Reading signal()', 'Writing']);
  assert.equal(top.body, 'Signals Signals hold state & notify <effects> — A.');
  assert.equal(reading.page, '/docs/learn/signals');
  assert.equal(reading.anchor, 'reading');
  assert.equal(reading.pageTitle, 'Signals');
  assert.equal(reading.body, 'Call it like a function. Inside reading');
  assert.equal(reading.code, 'const n = count();');
  assert.deepEqual(reading.headings, ['Inside reading']);
  // The unusable id still splits: its text is not credited to "reading".
  assert.ok(!reading.body.includes('unusable id'));
  assert.ok(!records.some((r) => r.body.includes('unusable id')));
  assert.equal(writing.body, 'Pass a value. No id here Still under writing.');
  assert.deepEqual(records.map((r) => r.order), [0, 1, 2]);
});

test('buildDocsRecords keeps ids unique and throws on a page with no <main>', () => {
  const html = '<main><h2 id="a">A</h2><p>x</p></main>';
  const records = buildDocsRecords(
    [
      { route: '/a/b', title: 'One', section: 'S' },
      { route: '/a-b', title: 'Two', section: 'S' },
    ],
    () => html
  );
  assert.equal(new Set(records.map((r) => r.id)).size, records.length);
  assert.ok(records.every((r) => /^[A-Za-z0-9_-]+$/.test(r.id)));
  assert.throws(() => buildDocsRecords([{ route: '/x', title: 'X', section: 'S' }], () => '<div></div>'), /no <main> in the built page \/x/);
});

test('pageId and pageLabels', () => {
  assert.equal(pageId('/docs/learn/signals'), 'docs-learn-signals');
  assert.equal(pageId('/templates/status/what-starter-orbit/'), 'templates-status-what-starter-orbit');
  assert.equal(pageId('/'), 'home');
  assert.deepEqual(pageLabels([{ route: '/docs/x', title: 'X', section: 'Learn' }]), { '/docs/x': ['X', 'Learn'] });
});
