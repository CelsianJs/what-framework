// SVG's XLink and XML attributes in React's spelling (`xlinkHref`, `xlinkTitle`,
// `xmlLang`), written as constants, are written into compiled markup under
// their qualified names (`xlink:href`), which the HTML parser places in their
// namespaces inside <svg>: `<use xlinkHref="#icon" />` draws. Written as they
// were spelled, they parsed as `xlinkhref`, an attribute no browser reads. The
// server writes the same names, and hydration adopts them. The draw itself is
// checked in Chromium, WebKit and Firefox by react-habits-browser.mjs.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';
import { compileJSX } from '../../../test-utils/compile.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

const { document, cleanup } = installDOM();
after(cleanup);

const { h, mount, flushSync } = await import('what-framework');
const { hydrate } = await import('what-core/render');
const { renderToString, renderToHydratableString } = await import('what-server');

const XLINK = 'http://www.w3.org/1999/xlink';
const XML = 'http://www.w3.org/XML/1998/namespace';

const SOURCE = `
  import { signal } from 'what-framework';
  export const href = signal('#b');
  export function Icon() {
    return <svg width="10" height="10"><use class="static" xlinkHref="#a" xlinkTitle="A" /><text xmlLang="en">t</text></svg>;
  }
  export const Use = () => <use class="root" xlinkHref="#a" />;
  export function Both() {
    return <svg><use class="dynamic" xlinkHref={href()} /><Use /></svg>;
  }
  export const Page = () => <div><Icon /><Both /></div>;
`;

describe('the compiled markup', () => {
  it('writes the qualified names in the template, and installs no namespace writer for constants alone', () => {
    const code = compileJSX(`export const I = () => <svg><use xlinkHref="#a" xlinkTitle="A" /><text xmlLang="en" xmlSpace="preserve">t</text></svg>;`);
    assert.match(code, /_\$template\("<svg><use xlink:href=#a xlink:title=A><\/use><text xml:lang=en xml:space=preserve>t"\)/);
    assert.doesNotMatch(code, /_\$xlink/);
  });

  it('a root <use> outside an <svg> too', () => {
    assert.match(compileJSX(`export const U = () => <use xlinkHref="#a" />;`), /_\$template\("<svg><use xlink:href=#a>", 2\)/);
  });

  it('the server writes the qualified names, for a constant and for a value', () => {
    const code = compileJSX(SOURCE, { pluginOptions: { generate: 'ssr' } });
    assert.match(code, /<use class=\\"static\\" xlink:href=\\"#a\\" xlink:title=\\"A\\"><\/use><text xml:lang=\\"en\\">t<\/text>/);
    assert.match(code, /\["url", "xlink:href"\]/);
  });

  it('leaves xmlns and an attribute that is not one of them as written', () => {
    assert.match(compileJSX(`export const S = () => <svg xmlns="http://www.w3.org/2000/svg" xmlnsXlink="http://www.w3.org/1999/xlink" xlink:href="#x"><g xlinkhref="#y" /></svg>;`),
      /<svg xmlns=http:\/\/www\.w3\.org\/2000\/svg xmlnsXlink=http:\/\/www\.w3\.org\/1999\/xlink xlink:href=#x><g xlinkhref=#y>/);
  });
});

describe('in a DOM', () => {
  it('the static attribute is in the XLink namespace, where <use> reads it', async () => {
    const mod = await loadCompiled(SOURCE);
    const host = document.createElement('div');
    const stop = mount(h(mod.Page, {}), host);
    flushSync();
    const use = host.querySelector('use.static');
    assert.equal(use.getAttributeNS(XLINK, 'href'), '#a');
    assert.equal(use.getAttributeNS(XLINK, 'title'), 'A');
    assert.equal(host.querySelector('text').getAttributeNS(XML, 'lang'), 'en');
    assert.equal(host.querySelector('use.root').getAttributeNS(XLINK, 'href'), '#a');
    assert.equal(host.querySelector('use.dynamic').getAttributeNS(XLINK, 'href'), '#b');
    mod.href('#c'); flushSync();
    assert.equal(host.querySelector('use.dynamic').getAttributeNS(XLINK, 'href'), '#c');
    stop();
  });
});

describe('server render and hydration', () => {
  it('the server writes them under their qualified names, from compiled JSX and from h()', async () => {
    const server = await loadCompiled(SOURCE, { pluginOptions: { generate: 'ssr' } });
    const html = renderToString(h(server.Page, {}));
    assert.match(html, /<use class="static" xlink:href="#a" xlink:title="A"><\/use><text xml:lang="en">t<\/text>/);
    assert.match(html, /<use class="dynamic" xlink:href="#b"><\/use>/);
    assert.equal(renderToString(h('svg', null, h('use', { xlinkHref: '#v' }))), '<svg><use xlink:href="#v"></use></svg>');
  });

  it('hydration adopts the server\'s attributes in their namespace', async () => {
    const server = await loadCompiled(SOURCE, { pluginOptions: { generate: 'ssr' } });
    const client = await loadCompiled(SOURCE, { pluginOptions: { hydratable: true } });
    const host = document.createElement('div');
    host.innerHTML = renderToHydratableString(h(server.Page, {}));
    document.body.appendChild(host);
    const errors = [];
    const stop = hydrate(h(client.Page, {}), host, { onHydrationError: (e) => errors.push(e) });
    flushSync();
    assert.deepEqual(errors, []);
    assert.equal(host.querySelector('use.static').getAttributeNS(XLINK, 'href'), '#a');
    client.href('#d'); flushSync();
    assert.equal(host.querySelector('use.dynamic').getAttributeNS(XLINK, 'href'), '#d');
    stop();
    host.remove();
  });
});
