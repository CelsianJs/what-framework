import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as React from 'react';
import * as DOM from 'react-dom';
import * as Server from 'react-dom/server';
import * as What from 'what-react';
import * as WhatDOM from 'what-react/dom';
import * as WhatServer from 'what-react/dom/server';
import { installDOM } from '../../test-utils/dom.js';
import { markupScene, resourceScene, activityScene, documentScene } from '../../packages/react-compat/test/_helpers/rserver-corpus.mjs';

installDOM();

test('synchronous markup matches React 19 for text, fields, Suspense and positional ids', () => {
  const options = { identifierPrefix: 'app-' };
  assert.equal(WhatServer.renderToString(markupScene(What), options), Server.renderToString(markupScene(React), options));
  assert.equal(WhatServer.renderToStaticMarkup(markupScene(What), options), Server.renderToStaticMarkup(markupScene(React), options));
});

test('resources match React 19 by parsed tag, attributes and text', () => {
  const tags = (html) => {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    return [...tpl.content.querySelectorAll('*')].map((el) => [
      el.localName,
      [...el.attributes].map((attr) => [attr.name, attr.value]).sort(),
      el.localName === 'style' || el.localName === 'title' ? el.textContent : '',
    ]).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  };
  const actual = WhatServer.renderToString(What.createElement(() => resourceScene(What, WhatDOM)));
  const expected = Server.renderToString(React.createElement(() => resourceScene(React, DOM)));
  assert.deepEqual(tags(actual), tags(expected));
});

test('the static renderer emits the same fallback when a component suspends', () => {
  const waiting = new Promise(() => {});
  const scene = (R) => R.createElement(R.Suspense, { fallback: R.createElement('p', null, 'Working') },
    R.createElement(() => R.use(waiting)));
  assert.equal(WhatServer.renderToStaticMarkup(scene(What)), Server.renderToStaticMarkup(scene(React)));
  assert.match(WhatServer.renderToString(scene(What)), /^<!--\$!--><template><\/template><p>Working<\/p><!--\/\$-->$/);
  assert.match(Server.renderToString(scene(React)), /^<!--\$!--><template[^>]*><\/template><p>Working<\/p><!--\/\$-->$/);
});

test('deep array paths keep their React 19 ids when they outgrow the numeric path', () => {
  function scene(R) {
    const h = R.createElement;
    function Field() { return h('input', { id: R.useId() }); }
    let child = h(Field, { key: 'field' });
    for (let depth = 0; depth < 30; depth++) {
      const list = Array(depth % 2 === 0 ? 4 : 7).fill(null);
      list[depth % list.length] = child;
      child = h('section', { key: 'section' }, list);
    }
    return child;
  }
  assert.equal(WhatServer.renderToString(scene(What)), Server.renderToString(scene(React)));
});

test('<Activity> and a whole document match React 19 in every server API', async () => {
  const { PassThrough } = await import('node:stream');
  const piped = (Api, element) => new Promise((resolve, reject) => {
    let html = '';
    const dest = new PassThrough();
    dest.on('data', (chunk) => { html += chunk; });
    dest.on('end', () => resolve(html));
    const stream = Api.renderToPipeableStream(element, { onAllReady: () => stream.pipe(dest), onError: reject });
  });
  for (const scene of [activityScene, documentScene]) {
    assert.equal(WhatServer.renderToString(scene(What)), Server.renderToString(scene(React)));
    assert.equal(WhatServer.renderToStaticMarkup(scene(What)), Server.renderToStaticMarkup(scene(React)));
    assert.equal(await piped(WhatServer, scene(What)), await piped(Server, scene(React)));
  }
});
