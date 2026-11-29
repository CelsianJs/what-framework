// A throw inside compiled hydratable JSX, between an element's claim and its
// exit, leaves the template cursor inside that element. Whatever catches the
// throw and carries on (a component's failure, an <ErrorBoundary> taking it)
// puts the cursor back, so the rest of the page is claimed where it is: the
// <ErrorBoundary> shows its fallback, and what follows it hydrates and works,
// with no mismatch. The same holds for hydratable output built on the client.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';
import { collect } from './stream-helpers.js';

installDOM();
const { h, hydrate, mount } = await import('what-core');
const { __resetHydrationData } = await import('what-core/internal');
const { renderToHydratableString, renderToStream } = await import('../src/index.js');

const page = (boundary) => `
  import { useState, ErrorBoundary } from 'what-framework';
  const boom = () => { throw new Error('boom'); };
  function Boom() { throw new Error('boom'); }
  function Inner() { return <div class="inner"><p>{boom()}</p></div>; }
  function Clicker() {
    const [n, setN] = useState(0);
    return <button class="clk" onClick={() => setN(n() + 1)}>clicks {n()}</button>;
  }
  export function Page() {
    return <main><section>${boundary}</section><Clicker /><footer>end</footer></main>;
  }`;

const CASES = [
  ['the boundary\'s own JSX throws', '<ErrorBoundary fallback={<p class="eb">eb</p>}><div class="in"><p>{boom()}</p></div></ErrorBoundary>'],
  ['the server showed the fallback and the client\'s children throw too', '<ErrorBoundary fallback={<p class="eb">eb</p>}><Boom /><div class="in"><p>{boom()}</p></div></ErrorBoundary>'],
  ['a component throws inside the element it claimed', '<ErrorBoundary fallback={<p class="eb">eb</p>}><Inner /></ErrorBoundary>'],
  ['a component throws inside the element it claimed, with no boundary', '<Inner />'],
];

const quietly = (fn) => {
  const { error, warn } = console;
  console.error = () => {};
  console.warn = () => {};
  try {
    return fn();
  } finally {
    console.error = error;
    console.warn = warn;
  }
};

describe('a throw in compiled hydratable JSX', () => {
  for (const [name, boundary] of CASES) {
    const hasBoundary = boundary.startsWith('<ErrorBoundary');
    it(`${name}: the page after it hydrates`, async () => {
      const server = await loadCompiled(page(boundary), { pluginOptions: { generate: 'ssr' } });
      const client = await loadCompiled(page(boundary), { pluginOptions: { hydratable: true } });
      const html = hasBoundary
        ? quietly(() => renderToHydratableString(h(server.Page)))
        : await collect(renderToStream(h(server.Page), { onError() {} }));
      document.body.innerHTML = `<div id="app" data-what-owner="">${html}</div>`;
      __resetHydrationData();
      const app = document.getElementById('app');
      const button = app.querySelector('.clk');
      const problems = [];
      const stop = quietly(() => hydrate(h(client.Page), app, { onHydrationError: (info) => problems.push(`${info.kind} ${info.component}`) }));
      try {
        assert.deepEqual(problems, []);
        assert.equal(app.querySelector('.clk'), button, 'the server\'s button is adopted');
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(button.textContent, 'clicks 1');
        if (hasBoundary) assert.equal(app.querySelector('section').textContent, 'eb');
      } finally {
        stop();
      }
    });

    if (!hasBoundary) continue;
    it(`${name}: built on the client, what follows renders`, async () => {
      const client = await loadCompiled(page(boundary), { pluginOptions: { hydratable: true } });
      document.body.innerHTML = '<div id="app"></div>';
      const app = document.getElementById('app');
      const stop = quietly(() => mount(h(client.Page), app));
      try {
        assert.deepEqual([...app.querySelector('main').children].map((el) => el.localName), ['section', 'button', 'footer']);
        app.querySelector('.clk').click();
        await new Promise((resolve) => setTimeout(resolve, 0));
        assert.equal(app.querySelector('.clk').textContent, 'clicks 1');
        assert.equal(app.querySelector('section').textContent, 'eb');
      } finally {
        stop();
      }
    });
  }
});
