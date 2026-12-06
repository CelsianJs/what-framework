// isUnsafeUrl (what-core markup rules) answers a string without a colon at
// once: no refused scheme can be in it. Everything with a colon still goes
// through the full rule, so a scheme hidden by whitespace, control
// characters, letter case or a `;` list is refused, and so is a value that
// only becomes a hostile string through its toString.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { h } from 'what-core';
import { isUnsafeUrl } from 'what-core/internal/markup-rules';
import { renderToString } from '../src/index.js';

const HIDDEN = [
  'java\tscript:alert(1)',
  'java\nscript:alert(1)',
  'java\u0000script:alert(1)',
  'java​script:alert(1)'.replace('​', '\u0085'),
  '  \u000cJAVASCRIPT:alert(1)',
  'jav&#x09;ascript:alert(1)'.replace('&#x09;', '\t'),
  'D A T A:text/html,x',
  'vb\rscript:msgbox(1)',
  '/ok;javascript:alert(1)',
  '#x; data:,x',
];

describe('isUnsafeUrl', () => {
  it('refuses a scheme hidden by whitespace, control characters, case or a list', () => {
    for (const url of HIDDEN) assert.equal(isUnsafeUrl(url), true, JSON.stringify(url));
  });

  it('allows a string with no colon, whatever it spells', () => {
    for (const url of ['/u/1?a=1&b=2', 'javascript', 'java script alert(1)', '#data', '', 'data', '../x;y']) {
      assert.equal(isUnsafeUrl(url), false, JSON.stringify(url));
    }
  });

  it('judges a value that is not a string by its text, and refuses one with none', () => {
    assert.equal(isUnsafeUrl({ toString: () => 'javascript:alert(1)' }), true);
    assert.equal(isUnsafeUrl({ toString: () => '/fine' }), false);
    assert.equal(isUnsafeUrl(Object.create(null)), true);
    assert.equal(isUnsafeUrl({ toString: null }), true);
    assert.equal(isUnsafeUrl(42), false);
  });

  it('keeps the server from writing any of them', () => {
    for (const url of HIDDEN) assert.equal(renderToString(h('a', { href: url }, 'x')), '<a>x</a>', JSON.stringify(url));
    assert.equal(renderToString(h('a', { href: '/u/1?a=1&b=2' }, 'x')), '<a href="/u/1?a=1&amp;b=2">x</a>');
  });
});
