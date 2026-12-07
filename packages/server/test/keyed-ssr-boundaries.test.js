import assert from 'node:assert/strict';
import { it } from 'node:test';
import { ErrorBoundary, getResponse, h, signal, Suspense } from 'what-framework';
import { mapArray } from 'what-framework/render';
import { redirect } from 'what-framework/router';
import { renderToHydratableString, renderToStream, renderToString } from 'what-framework/server';

const missingPrice = new Error('missing price');
const page = child => h('main', {}, h('header', {}, 'top'), child, h('footer', {}, 'end'));
const list = (fail) => mapArray(signal(['A', 'B', 'C']), item => {
  if (item() === 'B' && fail) fail();
  return h('b', {}, item());
}, { key: item => item });
const broken = () => list(() => { throw missingPrice; });
const boundary = child => h(ErrorBoundary, {
  fallback: ({ error }) => {
    assert.equal(error, missingPrice);
    return h('em', {}, 'caught');
  },
}, child);

for (const [name, render] of [
  ['string', renderToString],
  ['hydratable string', renderToHydratableString],
]) {
  const hydratable = render === renderToHydratableString;

  it(`${name} renders every row of a successful keyed list`, () => {
    assert.match(render(page(list())), /<b>A<\/b><b>B<\/b><b>C<\/b>/);
  });

  it(`${name} propagates the original unhandled keyed error`, () => {
    assert.throws(() => render(page(broken())), error => error === missingPrice);
  });

  it(`${name} dispatches a keyed error to ErrorBoundary`, () => {
    const html = render(page(boundary(broken())));
    assert.match(html, /<em>caught<\/em>(?:<!--\/b-->)?<footer>end<\/footer>/);
    assert.doesNotMatch(html, /<b>[ABC]<\/b>/);
    if (hydratable) assert.match(html, /<!--b!--><em>/);
  });

  it(`${name} dispatches a keyed suspension through ErrorBoundary to Suspense`, () => {
    const pending = Promise.resolve();
    const html = render(page(h(Suspense, { fallback: h('i', {}, 'waiting') },
      boundary(list(() => { throw pending; })))));
    assert.match(html, /<i>waiting<\/i>(?:<!--\/b-->)?<footer>end<\/footer>/);
    assert.doesNotMatch(html, /<em>|<b>[ABC]<\/b>/);
    if (hydratable) assert.match(html, /<!--b!--><i>/);
  });

  it(`${name} claims a keyed redirect before it reaches ErrorBoundary`, () => {
    let response;
    const html = render(h(() => {
      response = getResponse();
      return page(boundary(list(() => redirect('/prices'))));
    }));
    assert.equal(response.status, 302);
    assert.equal(response.location, '/prices');
    assert.match(html, /<footer>end<\/footer>/);
    assert.doesNotMatch(html, /<em>|<b>[ABC]<\/b>/);
  });
}

it('streaming reports a keyed error once and leaves the region empty or uses the boundary', async () => {
  for (const [child, phase, region] of [
    [broken(), 'render', '<!--$--><!--/$-->'],
    [boundary(broken()), 'boundary', '<!--b!--><em>caught</em><!--/b-->'],
  ]) {
    const errors = [];
    const { readable } = renderToStream(page(child), {
      onError: (error, ctx) => errors.push({ error, phase: ctx.phase }),
    });
    const html = await new Response(readable).text();
    assert.equal(html, `<main><header>top</header>${region}<footer>end</footer></main>`);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].error, missingPrice);
    assert.equal(errors[0].phase, phase);
  }
});
