// what_navigate's page side against a router that refuses, redirects or
// accepts: the answer says which, and a relative path is read against the
// address the navigation started from.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM('<!DOCTYPE html><html><body></body></html>', { url: 'http://localhost/login' });
globalThis.PopStateEvent ??= window.PopStateEvent;
const { handleExtendedCommand } = await import('../src/client-commands.js');

// A router as devtools sees what-router: its signals by name. On popstate it
// refuses /blocked (puts the address back), redirects /settings to /login, and
// accepts anything else.
function fakeRouter() {
  let url = location.pathname + location.search + location.hash;
  let previous = url;
  window.addEventListener('popstate', () => {
    if (location.pathname === '/blocked') history.replaceState(null, '', previous);
    else if (location.pathname === '/settings') history.replaceState(null, '', '/login');
    url = location.pathname + location.search + location.hash;
    previous = url;
  });
  const signal = (read) => ({ peek: read });
  const signals = new Map([
    [1, { name: 'what-router:url', ref: signal(() => url) }],
    [2, { name: 'what-router:navigating', ref: signal(() => false) }],
  ]);
  // The page starts at `path`, router and address bar alike.
  const reset = (path) => {
    history.replaceState(null, '', path);
    url = previous = path;
  };
  return { _registries: { signals }, preview: (v) => v, reset };
}

const devtools = fakeRouter();
const navigate = (path) => handleExtendedCommand('navigate', { path, timeout: 200 }, devtools);

describe('what_navigate with a client router', () => {
  beforeEach(() => devtools.reset('/login'));

  it('reads a relative path against the address it started from', async () => {
    const answer = await navigate('users/9');
    assert.equal(answer.browser.path, '/users/9');
    assert.equal(answer.settled, true);
    assert.equal(answer.cancelled, undefined, JSON.stringify(answer));
    assert.equal(answer.redirected, undefined);
  });

  it('reports a guard that refused as cancelled', async () => {
    const answer = await navigate('/blocked');
    assert.equal(answer.browser.path, '/login');
    assert.equal(answer.cancelled, true);
  });

  it('reports a redirect with the path it landed on, not as cancelled', async () => {
    devtools.reset('/home');
    const answer = await navigate('/settings');
    assert.equal(answer.redirected, '/login');
    assert.equal(answer.cancelled, undefined);
  });

  it('navigating to the address it is at is no refusal', async () => {
    const answer = await navigate('/login');
    assert.equal(answer.cancelled, undefined);
    assert.equal(answer.redirected, undefined);
  });
});
