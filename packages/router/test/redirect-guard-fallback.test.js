// What a page that sends the visitor elsewhere leaves in the history, and
// what a nested group hands its children. Each was a branch no test reached:
// <Redirect> pushing a history entry (Back returns to the page that
// redirects, which redirects again), asyncGuard's string fallback, and a
// group's `loading` reaching a child that declares none.
//
// Own file: the router keeps module-scoped URL state.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM('<!doctype html><html><body><div id="app"></div></body></html>', { url: 'http://localhost/start' });

const { h, mount } = await import('what-core');
const { Router, Redirect, asyncGuard, nestedRoutes, navigate } = await import('../src/index.js');

const flush = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const app = () => document.getElementById('app');

async function until(check, what) {
  for (let i = 0; i < 100 && !check(); i++) await flush(5);
  assert.ok(check(), what);
}

describe('a page that sends the visitor elsewhere replaces its history entry', () => {
  const routes = [
    { path: '/start', component: () => h('p', { id: 'start' }, 'start') },
    { path: '/old', component: () => h(Redirect, { to: '/new' }) },
    { path: '/new', component: () => h('p', { id: 'new' }, 'new') },
    { path: '/admin', component: asyncGuard(async () => false, { fallback: '/new' })(() => h('p', { id: 'admin' }, 'admin')) },
    { path: '/login', component: () => h('p', { id: 'login' }, 'login') },
  ];

  for (const [from, what] of [['/old', '<Redirect>'], ['/admin', "asyncGuard's string fallback"]]) {
    it(`${what}: the URL is the target's and the history has one entry for the visit`, async () => {
      app().innerHTML = '';
      await navigate('/start');
      const stop = mount(h(Router, { routes }), '#app');
      await until(() => app().querySelector('#start'), 'the start page renders');
      const before = history.length;
      await navigate(from);
      await until(() => app().querySelector('#new'), `${what} reaches /new: ${app().innerHTML}`);
      assert.equal(location.pathname, '/new');
      assert.equal(history.length, before + 1, 'the page that redirected is not left in the history');
      stop();
    });
  }
});

describe('nestedRoutes', () => {
  it("hands the group's loading and error to a child that declares none, and keeps a child's own", () => {
    const Loading = () => null;
    const Failed = () => null;
    const Own = () => null;
    const [plain, own] = nestedRoutes('/docs', [
      { path: '/a', component: () => null },
      { path: '/b', component: () => null, loading: Own, error: Own },
    ], { loading: Loading, error: Failed });
    assert.equal(plain.loading, Loading);
    assert.equal(plain.error, Failed);
    assert.equal(own.loading, Own);
    assert.equal(own.error, Own);
  });
});
