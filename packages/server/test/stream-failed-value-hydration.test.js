// A value that fails inside a streamed <Suspense> (docs/ASYNC.md, "Server
// rendering and hydration"): the server writes what the browser shows for it,
// the <ErrorBoundary>'s fallback around it, or with none the binding that
// read it empty; and hydrate() adopts that page whole. The component that
// read the value fails as it adopts the failure, and the walk carries on
// after it: the rest of the page hydrates, nothing fetches again, and no
// mismatch is reported. Three nestings, with the page hydrated after the
// whole stream and while the boundary was still waiting.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { installDOM } from '../../../test-utils/dom.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';
import { content } from './stream-helpers.js';

installDOM();
const { h, hydrate, applyStreamedBoundaries } = await import('what-core');
const { __resetHydrationData } = await import('what-core/internal');
const { renderToStream } = await import('../src/index.js');

const fetches = [];
globalThis.__failedValueFetches = fetches;

const fallback = `({ error, reset }) => <p class="eb">caught: {error.message}<button class="retry" onClick={reset}>retry</button></p>`;
const NESTINGS = {
  'ErrorBoundary > Suspense': (inner) => `<ErrorBoundary fallback={${fallback}}><Suspense fallback={<p class="fb">loading</p>}>${inner}</Suspense></ErrorBoundary>`,
  'Suspense > ErrorBoundary': (inner) => `<Suspense fallback={<p class="fb">loading</p>}><ErrorBoundary fallback={${fallback}}>${inner}</ErrorBoundary></Suspense>`,
  'Suspense, no boundary': (inner) => `<Suspense fallback={<p class="fb">loading</p>}>${inner}</Suspense>`,
};

const source = (wrap) => `
  import { useState, Suspense, ErrorBoundary, createResource } from 'what-framework';
  const fetches = globalThis.__failedValueFetches;
  function Failing() {
    const [v] = createResource(() => {
      const side = typeof window === 'undefined' || globalThis.__failedValueServer ? 'server' : 'client';
      fetches.push(side);
      return new Promise((resolve, reject) => setTimeout(() => (side === 'server' || globalThis.__failedValueFails ? reject(new Error('nope')) : resolve('landed')), 2));
    });
    return <p class="failing">{v()}</p>;
  }
  function Clicker() {
    const [n, setN] = useState(0);
    return <button class="clk" onClick={() => setN(n() + 1)}>clicks {n()}</button>;
  }
  export function Page() {
    return <main><h1>title</h1>${wrap('<Failing />')}<Clicker /></main>;
  }`;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const quietly = async (fn) => {
  const { error, warn } = console;
  const logged = [];
  console.error = (...args) => logged.push(args.map(String).join(' '));
  console.warn = () => {};
  try {
    return { result: await fn(), logged };
  } finally {
    console.error = error;
    console.warn = warn;
  }
};

async function serverChunks(server, options = {}) {
  const errors = [];
  globalThis.__failedValueServer = true;
  try {
    const stream = renderToStream(h(server.Page), { ...options, onError: (error) => errors.push(error.message) });
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    return { chunks, errors };
  } finally {
    globalThis.__failedValueServer = false;
  }
}

// The page a browser shows once every chunk ran: swapped, scripts gone, the
// data elements kept.
function settledBody(html) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="app">${html}</div></body></html>`, { runScripts: 'dangerously' });
  try {
    for (const el of dom.window.document.querySelectorAll('script:not([type="application/json"]), template')) el.remove();
    return dom.window.document.body.innerHTML;
  } finally {
    dom.window.close();
  }
}

const visible = (el) => content(el.innerHTML.replace(/<script[^]*?<\/script>/g, ''));

describe('a value that fails in a streamed <Suspense>', () => {
  for (const [name, wrap] of Object.entries(NESTINGS)) {
    const caught = name !== 'Suspense, no boundary';
    describe(name, async () => {
      const server = await loadCompiled(source(wrap), { pluginOptions: { generate: 'ssr' } });
      const client = await loadCompiled(source(wrap), { pluginOptions: { hydratable: true } });

      it(caught ? 'the server streams the boundary\'s fallback in place of the component' : 'the server streams the component with the binding empty, as a browser shows it', async () => {
        const { chunks, errors } = await serverChunks(server);
        assert.deepEqual(errors, ['nope']);
        const page = content(settledBody(chunks.join('')).replace(/<script[^]*?<\/script>/g, ''));
        assert.equal(page, caught
          ? '<div id="app"><main><h1>title</h1><p class="eb">caught: An error occurred while rendering on the server.<button class="retry">retry</button></p><button class="clk">clicks 0</button></main></div>'
          : '<div id="app"><main><h1>title</h1><p class="failing"></p><button class="clk">clicks 0</button></main></div>');
      });

      it('hydrates the whole page after the stream: no mismatch, nothing fetches, the rest of the page works', async () => {
        const { chunks } = await serverChunks(server);
        document.body.innerHTML = settledBody(chunks.join(''));
        __resetHydrationData();
        fetches.length = 0;
        const problems = [];
        const app = document.getElementById('app');
        const kept = app.querySelector('.eb, .failing');
        const { result: stop, logged } = await quietly(async () => {
          const stop = hydrate(h(client.Page), app, { onHydrationError: (info) => problems.push(`${info.kind} ${info.component}`) });
          await wait(20);
          return stop;
        });
        try {
          assert.deepEqual(problems, []);
          assert.deepEqual(fetches, []);
          assert.ok(!logged.some((line) => /TypeError/.test(line)), logged.join('\n'));
          app.querySelector('.clk').click();
          await wait(0);
          assert.equal(app.querySelector('.clk').textContent, 'clicks 1');
          if (caught) {
            assert.match(visible(app), /<p class="eb">caught: An error occurred while rendering on the server\.<button class="retry">retry<\/button><\/p>/);
            if (name === 'Suspense > ErrorBoundary') assert.equal(app.querySelector('.eb'), kept, 'the server\'s fallback is adopted in place');
          } else {
            assert.equal(app.querySelector('.failing'), kept);
            assert.ok(logged.some((line) => line.includes('Failing')), 'the failure is reported');
          }
        } finally {
          stop();
        }
      });

      it('hydrates while the boundary is waiting, then adopts what arrives', async () => {
        const { chunks } = await serverChunks(server, { noScripts: true });
        document.body.innerHTML = `<div id="app" data-what-owner="">${chunks[0]}</div>`;
        __resetHydrationData();
        fetches.length = 0;
        const problems = [];
        const app = document.getElementById('app');
        const { result: stop, logged } = await quietly(async () => {
          const stop = hydrate(h(client.Page), app, { onHydrationError: (info) => problems.push(`${info.kind} ${info.component}`) });
          app.querySelector('.clk').click();
          app.insertAdjacentHTML('beforeend', chunks.slice(1).join(''));
          applyStreamedBoundaries();
          await wait(20);
          return stop;
        });
        try {
          assert.deepEqual(problems, []);
          assert.deepEqual(fetches, []);
          assert.ok(!logged.some((line) => /TypeError/.test(line)), logged.join('\n'));
          assert.equal(app.querySelector('.clk').textContent, 'clicks 1');
          assert.match(visible(app), caught ? /<p class="eb">caught: An error occurred while rendering on the server\.<button class="retry">retry<\/button><\/p>/ : /<p class="failing"><\/p>/);
        } finally {
          stop();
        }
      });

      if (caught) {
        it('reset() renders the children again, which fetch', async () => {
          const { chunks } = await serverChunks(server);
          document.body.innerHTML = settledBody(chunks.join(''));
          __resetHydrationData();
          fetches.length = 0;
          const app = document.getElementById('app');
          const { result: stop } = await quietly(async () => {
            const stop = hydrate(h(client.Page), app);
            await wait(5);
            app.querySelector('.retry').click();
            await wait(20);
            return stop;
          });
          try {
            assert.deepEqual(fetches, ['client']);
            assert.equal(app.querySelector('.failing')?.textContent, 'landed');
            assert.equal(app.querySelector('.eb'), null);
          } finally {
            stop();
          }
        });
      }
    });
  }
});
