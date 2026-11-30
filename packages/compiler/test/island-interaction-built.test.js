// A `client:interaction` island built in the browser (a key that changed
// after hydration, a client navigation) has no server HTML in its element:
// nothing on the page could be clicked, focused or hovered to wake it, so it
// renders at once. An island the server rendered still waits for the first
// interaction with its HTML.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

const { document, window, cleanup } = installDOM();
after(cleanup);

const { h, mount, flushSync } = await import('what-framework');
const { hydrate } = await import('what-core/render');
const { renderToHydratableString } = await import('what-server');

const SOURCE = `
  import { signal, useState } from 'what-framework';
  export const id = signal(1);
  export function Editor(props) {
    const [text, setText] = useState(props.seed);
    return <b class="ed" onClick={() => setText(text() + '!')}>{text()}</b>;
  }
  export function Page() {
    return <main><div class="interaction"><Editor client:interaction key={id()} seed={'i' + id()} /></div></main>;
  }
`;

const server = await loadCompiled(SOURCE, { pluginOptions: { generate: 'ssr' } });
const client = await loadCompiled(SOURCE, { pluginOptions: { hydratable: true } });

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

test('the server\'s island waits for an interaction; re-keyed, the new island renders at once', async () => {
  client.id(1);
  const host = document.body.appendChild(document.createElement('div'));
  host.innerHTML = renderToHydratableString(h(server.Page, {}));
  const errors = [];
  const stop = hydrate(h(client.Page, {}), host, { onHydrationError: (e) => errors.push(e) });
  try {
    for (let i = 0; i < 5; i++) await tick();
    const island = host.querySelector('[data-island]');
    assert.equal(island.hasAttribute('data-island-hydrated'), false, 'it waits for an interaction');
    click(host.querySelector('.ed'));
    flushSync();
    assert.equal(island.hasAttribute('data-island-hydrated'), true);
    assert.equal(host.querySelector('.ed').textContent, 'i1!');

    client.id(2);
    flushSync();
    const fresh = host.querySelector('[data-island]');
    assert.notEqual(fresh, island);
    for (let i = 0; i < 5 && !fresh.querySelector('.ed'); i++) await tick();
    flushSync();
    assert.equal(fresh.querySelector('.ed')?.textContent, 'i2', 'its content, with the new props, without an interaction');
    assert.equal(fresh.hasAttribute('data-island-hydrated'), true);
    click(fresh.querySelector('.ed'));
    flushSync();
    assert.equal(fresh.querySelector('.ed').textContent, 'i2!');
    assert.deepEqual(errors, []);
  } finally {
    stop();
    host.remove();
  }
});

test('built in the browser from the start, it renders at once', async () => {
  client.id(5);
  const host = document.body.appendChild(document.createElement('div'));
  const stop = mount(h(client.Page, {}), host);
  try {
    for (let i = 0; i < 5 && !host.querySelector('.ed'); i++) await tick();
    flushSync();
    assert.equal(host.querySelector('.ed')?.textContent, 'i5');
  } finally {
    stop();
    host.remove();
  }
});
