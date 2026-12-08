// A registry island whose loader fails is not marked hydrated: the next
// hydrateIslands() call tries it again. A call made while an island waits or
// loads does not start a second hydration of it, and an island taken out of
// the page while its loader runs is never mounted.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM();
const { h } = await import('what-core');
const { renderToString } = await import('../src/index.js');
const { Island, island, hydrateIslands, getIslandStatus, useIslandStore } = await import('../src/islands.js');

// The IntersectionObserver the 'visible' mode makes, driven by the test.
const observers = [];
globalThis.IntersectionObserver = window.IntersectionObserver = class {
  constructor(callback) { this.callback = callback; this.targets = []; observers.push(this); }
  observe(el) { this.targets.push(el); }
  disconnect() {}
  enter() { this.callback(this.targets.map((target) => ({ target, isIntersecting: true })), this); }
};

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

function page(name, mode = 'load', stores) {
  const host = document.createElement('div');
  host.innerHTML = renderToString(h(Island, { name, mode, stores }, h('b', null, 'server')));
  document.body.append(host);
  return host;
}

// The runtime logs a failed hydration. Keep it out of the test output, and
// count it.
async function quietErrors(fn) {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args);
  try { await fn(); } finally { console.error = original; }
  return errors;
}

describe('a registry island whose loader fails', () => {
  it('is tried again by the next hydrateIslands() call', async () => {
    let attempts = 0;
    island('Flaky', async () => {
      attempts++;
      if (attempts === 1) throw new Error('chunk failed to load');
      return { default: () => h('b', { class: 'live' }, 'client') };
    }, { mode: 'load' });
    const host = page('Flaky');
    const hydrated = [];
    host.addEventListener('island:hydrated', (e) => hydrated.push(e.detail.name));
    const before = getIslandStatus().hydrated;

    const errors = await quietErrors(async () => { hydrateIslands(); await flush(); });
    assert.equal(attempts, 1);
    assert.equal(errors.length, 1, 'the failure is still logged');
    assert.ok(host.querySelector('[data-island="Flaky"]'), 'the marker stays for a retry');
    assert.equal(getIslandStatus().hydrated, before, 'a failed island is not counted as hydrated');

    hydrateIslands();
    await flush();
    assert.equal(attempts, 2, 'the second call retries the loader');
    assert.deepEqual(hydrated, ['Flaky']);
    assert.ok(host.querySelector('[data-island="Flaky"][data-island-hydrated="true"]'), 'data-island stays and marks hydrated');
    assert.equal(host.querySelector('[data-island-mode]'), null, 'transient payload attributes are stripped');
    assert.ok(host.querySelector('b.live'));
    assert.equal(getIslandStatus().hydrated, before + 1);

    hydrateIslands();
    await flush();
    assert.equal(attempts, 2, 'a hydrated island is not loaded again');
    host.remove();
  });

  it('is scheduled once when hydrateIslands() runs again before its turn', async () => {
    let attempts = 0;
    island('Later', async () => { attempts++; return { default: () => h('b', null, 'client') }; }, { mode: 'visible' });
    const host = page('Later', 'visible');
    const el = host.querySelector('[data-island="Later"]');
    const watching = () => observers.filter((o) => o.targets.includes(el));

    hydrateIslands();
    hydrateIslands();
    assert.equal(watching().length, 1, 'one observer for the island, not one per call');
    watching()[0].enter();
    await flush();
    assert.equal(attempts, 1);
    assert.equal(getIslandStatus().pending, 0);
    host.remove();
  });

  it('is hydrated once when hydrateIslands() runs again while it loads', async () => {
    let attempts = 0;
    let release;
    island('Slow', () => {
      attempts++;
      return new Promise((resolve) => { release = () => resolve({ default: () => h('b', null, 'client') }); });
    }, { mode: 'load' });
    const host = page('Slow');
    const hydrated = [];
    host.addEventListener('island:hydrated', (e) => hydrated.push(e.detail.name));

    hydrateIslands();
    await flush();
    hydrateIslands();
    await flush();
    assert.equal(attempts, 1, 'no second load while the first runs');
    release();
    await flush();
    assert.deepEqual(hydrated, ['Slow']);
    assert.equal(getIslandStatus().pending, 0);
    host.remove();
  });

  it('is not mounted when it left the page while its loader ran', async () => {
    let release;
    let rendered = 0;
    island('Gone', () => new Promise((resolve) => {
      release = () => resolve({ default: () => { rendered++; return h('b', null, 'client'); } });
    }), { mode: 'load' });
    const host = page('Gone');
    const hydrated = [];
    host.addEventListener('island:hydrated', (e) => hydrated.push(e.detail.name));
    const before = getIslandStatus().hydrated;

    hydrateIslands();
    await flush();
    host.remove();
    release();
    await flush();
    assert.equal(rendered, 0, 'the component never runs');
    assert.deepEqual(hydrated, []);
    assert.equal(getIslandStatus().hydrated, before);
  });
});

describe('a hydrateIslands() call that retries an island', () => {
  it('keeps the shared store state the client changed', async () => {
    const payload = document.createElement('script');
    payload.type = 'application/json';
    payload.id = '__what_data';
    payload.textContent = JSON.stringify({ islandStores: { basket: { items: 1 } } });
    document.body.append(payload);

    let attempts = 0;
    island('Basket', async () => {
      attempts++;
      if (attempts === 1) throw new Error('chunk failed to load');
      return { default: () => h('b', null, 'client') };
    }, { mode: 'load', stores: ['basket'] });
    const host = page('Basket', 'load', ['basket']);

    await quietErrors(async () => { hydrateIslands(); await flush(); });
    const basket = useIslandStore('basket');
    assert.equal(basket.items, 1, 'the server value is applied');
    basket.items = 5;

    hydrateIslands();
    await flush();
    assert.equal(attempts, 2);
    assert.equal(basket.items, 5, 'the retry does not reset the store to the server value');
    host.remove();
    payload.remove();
  });
});
