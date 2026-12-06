// A chain of guard redirects is followed for up to MAX_REDIRECTS (10) hops.
// One hop more is stopped as "too many redirects", even with no cycle in it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM('<!DOCTYPE html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/a0' });
const { h, mount } = await import('what-core');
const { captureDiagnostics } = await import('what-core/testing');
const { Router, navigate } = await import('../src/index.js');

// /<prefix>0 redirects to /<prefix>1, and so on, `hops` times; the last page
// renders "end".
function chain(prefix, hops) {
  return Array.from({ length: hops + 1 }, (_, i) => ({
    path: `/${prefix}${i}`,
    component: () => h('p', {}, i === hops ? 'end' : `page ${i}`),
    middleware: i === hops ? [] : [() => `/${prefix}${i + 1}`],
  }));
}

const routes = [...chain('a', 10), ...chain('b', 11)];
let stop = () => {};

async function settle(until) {
  for (let i = 0; i < 400 && !until(); i++) await new Promise((r) => setTimeout(r, 5));
}

test('ten redirects in a row reach the last page', async () => {
  const { events } = await captureDiagnostics(async () => {
    stop = mount(h(Router, { routes }), document.getElementById('app'));
    await settle(() => document.body.textContent.includes('end') || document.body.textContent.includes('redirects'));
  });
  const text = document.body.textContent;
  assert.deepEqual(events.filter((e) => e.code === 'ERR_REDIRECT_CYCLE'), []);
  assert.equal(location.pathname, '/a10');
  assert.match(text, /end/);
});

test('eleven redirects in a row are stopped as too many', async () => {
  const { events } = await captureDiagnostics(async () => {
    navigate('/b0');
    await settle(() => document.body.textContent.includes('redirects') || location.pathname === '/b11');
  });
  const text = document.body.textContent;
  stop();
  const loop = events.find((e) => e.code === 'ERR_REDIRECT_CYCLE');
  assert.ok(loop, JSON.stringify({ codes: events.map((e) => e.code), path: location.pathname, text }));
  assert.match(loop.message, /too many redirects/);
  assert.match(text, /Too many redirects/);
  assert.doesNotMatch(text, /end/);
});
