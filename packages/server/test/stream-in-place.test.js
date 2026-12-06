// Work the stream does in place. A component's output, and a part of
// compiled markup that is a reactive child or a component, run where the
// stream stands instead of going through its work stack, with the rest of the
// markup they are in queued under them only while they run (stream.js
// runInPlace). What they leave to do (a value to render later, a suspension,
// an error) is on the stack exactly where the loop would have it, so the
// stream writes what it wrote before: the same HTML as the hydratable string
// renderer for a synchronous page however deep, the fallback and then the
// content for a component that waits inside a <Suspense>, an error comment in
// place of a component that throws. Random words are drawn from the platform
// a block at a time, and a stream draws none for boundary ids until it
// detaches a boundary.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadCompiled } from '../../../test-utils/load-compiled.js';
import { collect, content, keyShape, settle, stableIds } from './stream-helpers.js';
import { renderToHydratableString, renderToStream } from '../src/index.js';

const { h } = await import('what-framework');

const mod = await loadCompiled(`
  import { Suspense, createResource } from 'what-framework';

  function Leaf(props) {
    return <b class="leaf" title={'t' + props.n}>{props.n}</b>;
  }

  function Nest(props) {
    return <div class="nest">{props.depth > 0 ? <Nest depth={props.depth - 1} /> : <Leaf n={0} />}<i>{props.depth}</i></div>;
  }

  export function Deep(props) {
    return <main>{props.items.map((n) => <section key={n}><Nest depth={props.depth} /><Leaf n={n} /></section>)}</main>;
  }

  function Slow(props) {
    const [value] = createResource(() => new Promise((resolve) => setTimeout(() => resolve('late ' + props.n), 5)));
    return <p class="slow">{value()}</p>;
  }

  function Holder(props) {
    return <div class="holder"><Leaf n={1} /><Slow n={props.n} /><Leaf n={2} /></div>;
  }

  export function Waiting(props) {
    return (
      <main>
        <Leaf n={0} />
        <Suspense fallback={<p class="fallback">loading</p>}>
          <section><Holder n={props.n} /></section>
        </Suspense>
        <footer>{props.n}</footer>
      </main>
    );
  }

  export function Blocking(props) {
    return <main><Holder n={props.n} /><footer>end</footer></main>;
  }

  function Broken() {
    throw new Error('broken');
  }

  function Around(props) {
    return <div class="around"><Leaf n={1} />{props.broken ? <Broken /> : null}<Leaf n={2} /></div>;
  }

  export function Failing() {
    return <main><Around broken={true} /><Around broken={false} /><footer>end</footer></main>;
  }
`, { pluginOptions: { generate: 'ssr' } });

const quiet = { onError() {} };

describe('work the stream does in place', () => {
  it('a synchronous page deeper than it runs in place streams what the hydratable string renderer writes', async () => {
    for (const depth of [0, 3, 70, 150]) {
      const page = () => h(mod.Deep, { items: [1, 2, 3], depth });
      const streamed = await collect(renderToStream(page()));
      assert.equal(keyShape(streamed), keyShape(renderToHydratableString(page())), `depth ${depth}`);
    }
  });

  it('a component that waits inside in-place work, in a <Suspense>: the fallback goes out with the shell, then the content', async () => {
    const chunks = [];
    for await (const chunk of renderToStream(h(mod.Waiting, { n: 7 }))) chunks.push(chunk);
    const shell = stableIds(chunks[0]);
    assert.match(shell, /<p class="fallback">loading<\/p>/);
    assert.match(shell, /<footer>7<\/footer>/);
    assert.doesNotMatch(shell, /late 7/);
    const page = content(settle(chunks.join('')));
    assert.match(page, /<section><div class="holder"><b class="leaf" title="t1">1<\/b><p class="slow">late 7<\/p><b class="leaf" title="t2">2<\/b><\/div><\/section>/);
    assert.doesNotMatch(page, /loading/);
  });

  it('a component that waits inside in-place work, outside any <Suspense>: the stream waits there and writes it in place', async () => {
    const html = content(await collect(renderToStream(h(mod.Blocking, { n: 3 }))));
    assert.match(html, /<main><div class="holder"><b class="leaf" title="t1">1<\/b><p class="slow">late 3<\/p><b class="leaf" title="t2">2<\/b><\/div><footer>end<\/footer><\/main>/);
  });

  it('a component that throws inside in-place work is an error comment where it stood, and the markup around it is written', async () => {
    const html = content(await collect(renderToStream(h(mod.Failing, {}), quiet)));
    assert.match(html, /<main><div class="around"><b class="leaf" title="t1">1<\/b><!-- SSR Error[^>]*--><b class="leaf" title="t2">2<\/b><\/div><div class="around"><b class="leaf" title="t1">1<\/b><b class="leaf" title="t2">2<\/b><\/div><footer>end<\/footer><\/main>/);
  });
});

describe('random words', () => {
  it('a stream with no boundary draws none for boundary ids, and renders\' salts are drawn a block at a time', async () => {
    const { getRandomValues } = globalThis.crypto;
    let draws = 0;
    globalThis.crypto.getRandomValues = function (array) {
      draws++;
      return getRandomValues.call(this, array);
    };
    try {
      for (let i = 0; i < 20; i++) await collect(renderToStream(h(mod.Deep, { items: [1, 2], depth: 1 })));
    } finally {
      delete globalThis.crypto.getRandomValues;
    }
    assert.ok(draws <= 1, `${draws} draws for 20 streams`);
  });
});
