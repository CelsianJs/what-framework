// A key on a `client:*` island (`<Editor client:load key={id()} />`) reaches
// the island as a key on a component does (lone-key.test.js): the island is
// built again, fresh, in its place whenever the key's value changes, the old
// one disposed with what it built, and the same value keeps it. The new
// island hydrates by its trigger, as one built in the browser does. The
// server writes the island's markers as before, inside the function child the
// browser builds it in, so the page hydrates with no mismatch. A key that
// cannot change costs nothing, and `client:static`, which never runs in the
// browser, keeps the server's HTML whatever its key does.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { installDOM } from '../../../test-utils/dom.js';
import { compileJSX } from '../../../test-utils/compile.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

const { document, window, cleanup } = installDOM();
after(cleanup);

const { h, flushSync, getDiagnostics, clearDiagnostics } = await import('what-framework');
const { hydrate } = await import('what-core/render');
const { renderToHydratableString } = await import('what-server');

const ssr = { pluginOptions: { generate: 'ssr' } };
const body = (code) => code.slice(code.indexOf('export function'));

const SOURCE = `
  import { signal, useState, onCleanup } from 'what-framework';
  export const id = signal(1);
  export const log = { built: [], cleaned: [] };
  export function Editor(props) {
    const [text, setText] = useState(props.seed);
    log.built.push(props.seed);
    onCleanup(() => log.cleaned.push(props.seed));
    return <b class="ed" onClick={() => setText(text() + '!')}>{text()}</b>;
  }
  export function Page() {
    return (
      <main>
        <div class="load"><Editor client:load key={id()} seed={'l' + id()} /></div>
        <div class="fixed"><Editor client:load key="a" seed="f" /></div>
        <div class="static"><Editor client:static key={id()} seed={'s' + id()} /></div>
      </main>
    );
  }
`;

const server = await loadCompiled(SOURCE, ssr);
const client = await loadCompiled(SOURCE, { pluginOptions: { hydratable: true } });

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

test('the key of an island that can change builds it in a reactive child that reads the key, on both targets', () => {
  const src = `import { signal } from 'what-framework';
    const id = signal(1);
    export function A(p) { return <div><Chart client:visible key={id()} data={p.data} /><Chart client:idle key={p.id} /></div>; }`;
  const dom = body(compileJSX(src));
  assert.match(dom, /_\$keyed\(\(\) => id\(\), \(\) => _\$createComponent\(_\$Island, \{\s*component: Chart,\s*name: "Chart",\s*mode: "visible"/);
  assert.match(dom, /_\$keyed\(\(\) => p\.id, \(\) => _\$createComponent\(_\$Island/);
  assert.doesNotMatch(dom, /key:/, 'the key is no island prop');
  const serverOut = body(compileJSX(src, ssr));
  assert.match(serverOut, /\(\) => _\$ssrIsland\(\{\s*component: Chart,\s*name: "Chart",\s*mode: "visible"/);
  assert.match(serverOut, /\(\) => _\$ssrIsland\(\{\s*component: Chart,\s*name: "Chart",\s*mode: "idle"/);
});

test('a key that cannot change, and a client:static island, cost nothing: the output is the unkeyed one', () => {
  const keyed = `import { signal } from 'what-framework';
    const id = signal(1);
    export function A() { return <div><Chart client:load key="a" /><Chart client:static key={id()} /></div>; }`;
  const plain = keyed.replace(/ key=("a"|\{id\(\)\})/g, (m) => ' '.repeat(m.length));
  for (const options of [{}, { pluginOptions: { hydratable: true } }, ssr]) {
    assert.equal(compileJSX(keyed, options), compileJSX(plain, options));
  }
});

test('the server writes the island markers inside the function child; hydration adopts them with no mismatch; a new key builds the island again', async () => {
  const html = renderToHydratableString(h(server.Page, {}));
  assert.match(html, /<div class="load"><!--\$--><div data-hk="\d+" data-island="Editor" data-island-mode="load" data-hydrate="load" data-island-self="1" data-island-props="\{&quot;seed&quot;:&quot;l1&quot;\}"><b [^>]*class="ed">[\s\S]*?<\/div><!--\/\$--><\/div>/);
  assert.match(html, /<div class="fixed"><div data-hk="\d+" data-island="Editor"/, 'no function child for a key that cannot change');
  assert.match(html, /<div class="static"><div data-hk="\d+" data-island="Editor" data-island-mode="static"/);

  client.id(1);
  const host = document.body.appendChild(document.createElement('div'));
  host.innerHTML = html;
  const islands = [...host.querySelectorAll('[data-island]')];
  const editors = [...host.querySelectorAll('.ed')];
  clearDiagnostics();
  const errors = [];
  const stop = hydrate(h(client.Page, {}), host, { onHydrationError: (e) => errors.push(e) });
  for (let i = 0; i < 20 && host.querySelectorAll('[data-island-hydrated]').length < 2; i++) await tick();
  flushSync();
  assert.deepEqual(errors, []);
  assert.deepEqual(getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH'), []);
  assert.deepEqual([...host.querySelectorAll('[data-island]')], islands, 'every island element adopted');
  assert.deepEqual([...host.querySelectorAll('.ed')], editors, 'and the content each hydrated into');
  assert.deepEqual(client.log.built.sort(), ['f', 'l1']);
  client.log.built.length = 0;

  const [load, fixed] = editors;
  click(load);
  click(fixed);
  flushSync();
  assert.equal(load.textContent, 'l1!');

  client.id(1);
  flushSync();
  assert.equal(host.querySelector('.load .ed'), load, 'the same key keeps the island');

  client.id(2);
  flushSync();
  assert.equal(load.isConnected, false, "the old island's content is gone");
  assert.deepEqual(client.log.cleaned, ['l1'], 'and its cleanups ran');
  const fresh = host.querySelector('.load [data-island]');
  assert.notEqual(fresh, islands[0], 'a new island element, in the same place');
  assert.equal(fresh.getAttribute('data-island-mode'), 'load');
  for (let i = 0; i < 20 && !fresh.querySelector('.ed'); i++) await tick();
  flushSync();
  assert.equal(fresh.querySelector('.ed').textContent, 'l2', 'built fresh with the new props, once its trigger fired');
  assert.deepEqual(client.log.built, ['l2']);
  assert.equal(host.querySelector('.fixed .ed'), fixed, 'a key that cannot change keeps its island');
  assert.equal(fixed.textContent, 'f!');
  assert.equal(host.querySelector('.static [data-island]'), islands[2], 'a static island keeps the server HTML');
  assert.equal(islands[2].textContent, 's1');

  stop();
  assert.deepEqual(client.log.cleaned.sort(), ['f', 'l1', 'l2']);
  host.remove();
});
