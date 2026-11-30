import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { h } from 'what-framework';
import { renderToHydratableString, renderToStream, renderToString, renderToStringAsync } from 'what-framework/server';
import { chromiumLaunches } from '../../../test-utils/chromium.js';
import { compileJSX } from '../../../test-utils/compile.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';
import { collect } from './stream-helpers.js';

const source = `
  import { ErrorBoundary, Suspense, useState } from 'what-framework';
  function formatPrice() { throw new Error('invalid price'); }
  export function Price() { return <p class="price">{formatPrice()}</p>; }
  function Counter() {
    const [n, setN] = useState(0);
    return <button onClick={() => setN(n() + 1)}>Clicks {n()}</button>;
  }
  export function Page() {
    return <main><h1>Order</h1>
      <ErrorBoundary fallback={<p>Outer fallback</p>}>
        <ErrorBoundary fallback={({ error }) => <b class="fallback">Price unavailable: {error.message}</b>}>
          <Suspense fallback={<i>Loading price</i>}><Price /></Suspense>
        </ErrorBoundary>
      </ErrorBoundary>
      <Counter /><footer>End</footer>
    </main>;
  }
`;

const throwingFallbackSource = source.replace(
  '<p>Outer fallback</p>',
  '({ error }) => <b class="fallback">Hook unavailable: {error.message}</b>',
).replace(
  '({ error }) => <b class="fallback">Price unavailable: {error.message}</b>',
  '() => { throw new Error("fallback failure"); }',
);
const { Page: FallbackPage } = await loadCompiled(throwingFallbackSource, { pluginOptions: { generate: 'ssr' } });
const { Page, Price } = await loadCompiled(source, { pluginOptions: { generate: 'ssr' } });
const browserAvailable = await chromiumLaunches(chromium);

function checkFallback(html) {
  assert.match(html, /class="fallback"[^>]*>Price unavailable: (?:<!--\$-->)?invalid price/);
  assert.doesNotMatch(html, /class="price"|Outer fallback|Loading price/);
}

describe('a synchronous throw from a compiled JSX child on the server', () => {
  it('reaches the nearest error boundary in renderToString', () => {
    checkFallback(renderToString(h(Page)));
  });

  it('reaches the nearest error boundary in renderToHydratableString', () => {
    const html = renderToHydratableString(h(Page));
    checkFallback(html);
    assert.match(html, /<!--b!--><b/);
  });

  it('reaches the nearest error boundary in renderToStream', async () => {
    const errors = [];
    const html = await collect(renderToStream(h(Page), {
      onError: (error, { phase }) => errors.push([error.message, phase]),
    }));
    checkFallback(html);
    assert.match(html, /<!--b!--><b/);
    assert.deepEqual(errors, [['invalid price', 'boundary']]);
  });

  it('throws from the synchronous renderers with no boundary', () => {
    for (const render of [renderToString, renderToHydratableString]) {
      assert.throws(() => render(h(Price)), /invalid price/, render.name);
    }
  });

  it('reports an unbounded reactive child failure to the stream error hook', async () => {
    const errors = [];
    const html = await collect(renderToStream(h(Price), {
      onError: (error, { phase }) => errors.push([error.message, phase]),
    }));
    assert.match(html, /class="price"[^>]*><!--\$--><!--\/\$--><\/p>/);
    assert.deepEqual(errors, [['invalid price', 'render']]);
  });

  it('an inner fallback that throws reaches the outer fallback in all server renderers', async () => {
    const errors = [];
    const options = { onError: (error, { phase }) => errors.push([error.message, phase]) };
    const asyncErrors = [];
    const buffered = await renderToStringAsync(h(FallbackPage), undefined, { onError: (error) => asyncErrors.push(error.message) });
    for (const html of [
      buffered.body,
      renderToString(h(FallbackPage)),
      renderToHydratableString(h(FallbackPage)),
      await collect(renderToStream(h(FallbackPage), options)),
    ]) {
      assert.match(html, /class="fallback"[^>]*>Hook unavailable: (?:<!--\$-->)?fallback failure/);
      assert.doesNotMatch(html, /class="price"|Loading price/);
    }
    assert.deepEqual(errors, [['invalid price', 'boundary'], ['fallback failure', 'boundary']]);
    assert.deepEqual(asyncErrors, ['invalid price', 'fallback failure']);
  });

  for (const [name, text, server, input] of [
    ['nearest boundary', 'Price unavailable: invalid price', Page, source],
    ['outer boundary after a fallback throws', 'Hook unavailable: fallback failure', FallbackPage, throwingFallbackSource],
  ]) {
    it(`adopts the ${name} and surrounding page in Chromium`, { skip: !browserAvailable }, () => checkAdoption(text, server, input));
  }
});

async function checkAdoption(text, server, input) {
  const client = compileJSX(input + `
    import { h, hydrate } from 'what-framework';
    export function adopt(app, onHydrationError) {
      return hydrate(h(Page), app, { onHydrationError });
    }
  `, { pluginOptions: { hydratable: true } });
  const { outputFiles } = await build({
    stdin: { contents: client, resolveDir: import.meta.dirname, loader: 'js' },
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'Client',
    conditions: ['development'],
  });

  const browser = await chromium.launch();
  try {
    for (const [name, html] of [
      ['hydratable string', renderToHydratableString(h(server))],
      ['stream', await collect(renderToStream(h(server), { onError() {} }))],
    ]) {
      const page = await browser.newPage();
      try {
        const errors = [];
        page.on('pageerror', (error) => errors.push(error.message));
        await page.setContent(`<!doctype html><div id="app" data-what-owner="">${html}</div>`);
        await page.addScriptTag({ content: outputFiles[0].text });
        const result = await page.evaluate(async () => {
          const app = document.getElementById('app');
          const selectors = ['main', 'h1', 'button', 'footer'];
          const nodes = selectors.map((selector) => app.querySelector(selector));
          const fallbackNode = app.querySelector('.fallback');
          const mismatches = [];
          const stop = globalThis.Client.adopt(app, ({ kind }) => mismatches.push(kind));
          try {
            const adopted = selectors.map((selector, i) => nodes[i] !== null && app.querySelector(selector) === nodes[i]);
            app.querySelector('button').click();
            await new Promise((resolve) => setTimeout(resolve, 0));
            return { adopted, keptFallback: fallbackNode !== null && app.querySelector('.fallback') === fallbackNode, mismatches, fallback: app.querySelector('.fallback')?.textContent, count: nodes[2]?.textContent };
          } finally {
            stop();
          }
        });
        assert.deepEqual(errors, [], name);
        const { keptFallback, ...view } = result;
        if (input === source) assert.equal(keptFallback, true, name);
        assert.deepEqual(view, {
          adopted: [true, true, true, true],
          mismatches: [],
          fallback: text,
          count: 'Clicks 1',
        }, name);
      } finally {
        await page.close();
      }
    }
  } finally {
    await browser.close();
  }
}
