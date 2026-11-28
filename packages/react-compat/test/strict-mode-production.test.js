// what-react: StrictMode in production renders its children and nothing
// more (React's production build): no second render, no second
// initializer call, no effect cleaned up and set up again. Its own file, so
// the framework loads in the production tier (env.js reads __WHAT_DEV__).
// `npm run check:size` proves StrictMode's development code is not in a
// production bundle.
// Run: node --test packages/react-compat/test/strict-mode-production.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

globalThis.__WHAT_DEV__ = false;
installDOM('<!DOCTYPE html><html><body></body></html>');

const { createElement: h, useState, useEffect, useLayoutEffect, Component, StrictMode, act } = await import('../src/index.js');
const { createRoot } = await import('../src/dom.js');
const { __DEV__ } = await import('what-core/internal');

test('StrictMode in production: one render, one initializer call, effects set up once', () => {
  assert.equal(__DEV__, false);
  const log = [];
  function Child() {
    log.push('render');
    const [value] = useState(() => { log.push('init'); return 1; });
    useLayoutEffect(() => { log.push('layout mount'); return () => log.push('layout unmount'); }, []);
    useEffect(() => { log.push('passive mount'); return () => log.push('passive unmount'); }, []);
    return h('span', null, value);
  }
  class Klass extends Component {
    constructor(props) { super(props); log.push('constructor'); }
    componentDidMount() { log.push('didMount'); }
    render() { log.push('class render'); return null; }
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(h(StrictMode, null, h(Child), h(Klass))));
  assert.deepEqual(log, ['render', 'init', 'constructor', 'class render', 'layout mount', 'didMount', 'passive mount']);
  act(() => root.unmount());
});
