// A context provider handed a function (docs/GOTCHAS.md 24, docs/API.md
// "Provide a signal"): `<Theme value={store.theme}>` provides the signal
// itself, and readers call it. Compiled JSX hands a member expression over as
// a live prop, a getter whose value is the function: the provider stores it
// and never calls it as an updater, which wrote the user's signal. Client,
// server and hydration agree.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

installDOM();
const { h, mount, hydrate, flushSync, untrack } = await import('what-core');
const { __resetHydrationData } = await import('what-core/internal');
const { renderToHydratableString } = await import('../src/index.js');

const source = `
  import { signal, useContext, createContext } from 'what-framework';
  export const theme = signal('light');
  export const store = { theme: signal('light'), other: signal('night'), useOther: signal(false) };
  export const calls = [];
  export const actions = { save: () => { calls.push('save'); return 'saved'; } };
  export const Theme = createContext(null);
  export const Save = createContext(null);
  function Reader() {
    const t = useContext(Theme);
    return <p>{typeof t === 'function' ? 'fn:' + t() : 'value:' + String(t)}</p>;
  }
  // Reads the context where it renders, so it follows the provider (gotcha 24).
  function LiveReader() {
    return <p>{'fn:' + useContext(Theme)()}</p>;
  }
  function Saver() {
    const save = useContext(Save);
    return <b>{typeof save}</b>;
  }
  export const Member = () => <Theme value={store.theme}><Reader /></Theme>;
  export const ProviderMember = () => <Theme.Provider value={store.theme}><Reader /></Theme.Provider>;
  export const Identifier = () => <Theme value={theme}><Reader /></Theme>;
  export const Switching = () => <Theme value={store.useOther() ? store.other : store.theme}><LiveReader /></Theme>;
  export const Callback = () => <Save value={actions.save}><Saver /></Save>;
`;

const client = await loadCompiled(source, {});
const hydratable = await loadCompiled(source, { pluginOptions: { hydratable: true } });
const server = await loadCompiled(source, { pluginOptions: { generate: 'ssr' } });

const resetStores = (mod) => {
  mod.theme('light');
  mod.store.theme('light');
  mod.store.other('night');
  mod.store.useOther(false);
  mod.calls.length = 0;
};

const text = (el) => el.textContent;

describe('a context provider handed a function', () => {
  for (const name of ['Member', 'ProviderMember', 'Identifier']) {
    it(`${name}: readers get the signal and follow it; the signal is not written`, () => {
      resetStores(client);
      const host = document.createElement('div');
      const stop = mount(h(client[name]), host);
      try {
        flushSync();
        assert.equal(text(host), 'fn:light');
        const sig = name === 'Identifier' ? client.theme : client.store.theme;
        assert.equal(untrack(sig), 'light');
        sig('dark');
        flushSync();
        assert.equal(text(host), 'fn:dark');
      } finally {
        stop();
      }
    });
  }

  it('a live value that changes to another signal hands the readers that one', () => {
    resetStores(client);
    const host = document.createElement('div');
    const stop = mount(h(client.Switching), host);
    try {
      flushSync();
      assert.equal(text(host), 'fn:light');
      client.store.useOther(true);
      flushSync();
      assert.equal(text(host), 'fn:night');
      assert.equal(untrack(client.store.theme), 'light');
      assert.equal(untrack(client.store.other), 'night');
    } finally {
      stop();
    }
  });

  it('a callback is provided, not called', () => {
    resetStores(client);
    const host = document.createElement('div');
    const stop = mount(h(client.Callback), host);
    try {
      flushSync();
      assert.equal(text(host), 'function');
      assert.deepEqual(client.calls, []);
    } finally {
      stop();
    }
  });

  for (const name of ['Member', 'ProviderMember', 'Identifier', 'Switching', 'Callback']) {
    it(`${name}: the server renders what the client does, and hydration adopts it with no mismatch`, () => {
      resetStores(server);
      resetStores(hydratable);
      const html = renderToHydratableString(h(server[name]));
      document.body.innerHTML = `<div id="app" data-what-owner="">${html}</div>`;
      __resetHydrationData();
      const app = document.getElementById('app');
      const problems = [];
      const stop = hydrate(h(hydratable[name]), app, { onHydrationError: (info) => problems.push(info) });
      try {
        flushSync();
        assert.deepEqual(problems, []);
        assert.equal(text(app), name === 'Callback' ? 'function' : 'fn:light');
        assert.equal(untrack(hydratable.store.theme), 'light');
        assert.deepEqual(hydratable.calls, []);
      } finally {
        stop();
      }
    });
  }
});
