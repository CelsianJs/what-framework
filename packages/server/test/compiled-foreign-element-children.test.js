// An element whose markup is decided where it is placed (ssr-runtime.js
// ssrElement) can be handed its children as h() children: the text of an
// <option> whose text is its value, the elements inside one. In a template
// that also holds SVG or MathML, the stream places such an element in foreign
// content, where it is written with its children as the string renderers
// write it. It threw `children.parts is not a function` there and the
// stream reported the page as failed.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { h } from 'what-core';
import { ssrElement, ssrForeign, ssrTemplate } from '../src/ssr-runtime.js';
import { renderToString, renderToHydratableString, renderToStream } from '../src/index.js';
import { collect, content } from './stream-helpers.js';

const PAGE = ssrTemplate(['<div><svg viewBox="0 0 1 1"></svg><select>', '</select><p>', '</p></div>'], [null, null]);

function page() {
  return ssrForeign(PAGE,
    ssrElement('option', {}, ['C <b> & "q"', () => ' reactive <i>', h('em', null, 'vnode')]),
    ssrElement('span', { title: 'a"b' }, ['text <x>', 2]));
}

describe('a placed element with h() children, in a template that holds SVG', () => {
  it('streams what the string renderers write, with its text escaped', async () => {
    const errors = [];
    const streamed = await collect(renderToStream(page(), { onError: (e) => errors.push(e) }));
    assert.deepEqual(errors, []);
    const html = renderToString(page());
    assert.equal(content(streamed), html);
    assert.ok(streamed.includes(renderToHydratableString(page())), streamed);
    assert.ok(html.includes('<option>C &lt;b&gt; &amp; &quot;q&quot; reactive &lt;i&gt;<em>vnode</em></option>'), html);
    assert.ok(html.includes('<span title="a&quot;b">text &lt;x&gt;2</span>'), html);
  });
});
