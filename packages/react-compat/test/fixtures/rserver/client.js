import { createElement as h, Suspense, useId, useLayoutEffect, useState } from 'react';
import { hydrateRoot } from 'react-dom/client';

export function Field({ commit }) {
  const id = useId();
  const [count, setCount] = useState(0);
  useLayoutEffect(() => { commit?.(); }, []);
  return h('main', { id: 'scene' },
    h('label', { htmlFor: id }, 'Name'),
    h('input', { id, defaultValue: 'server' }),
    h('button', { onClick: () => setCount(count + 1) }, 'Count ', count),
  );
}

export function StreamScene({ first, second, bind }) {
  return h('main', { id: 'stream' },
    h(Suspense, { fallback: h('p', { id: 'first-fallback' }, 'First waiting') }, h(first, { bind })),
    h(Suspense, { fallback: h('p', { id: 'second-fallback' }, 'Second waiting') }, h(second, { bind })),
  );
}

export function start() {
  window.hydrationErrors = [];
  const options = { identifierPrefix: 'browser-', onRecoverableError: (error) => window.hydrationErrors.push(String(error)) };
  const root = hydrateRoot(document.querySelector('#app'), h(Field, {
    commit: () => { window.didCommit = typeof root.render === 'function'; },
  }), options);
  return root;
}

export function startStream() {
  window.hydrationErrors = [];
  window.didClaim = [];
  const bind = (node) => { if (node) window.didClaim.push(node); };
  const first = ({ bind: ref }) => h('strong', { id: 'first', ref }, 'First ready');
  const second = ({ bind: ref }) => h('strong', { id: 'second', ref }, 'Second ready');
  return hydrateRoot(document.querySelector('#app'), h(StreamScene, { first, second, bind }), {
    onRecoverableError: (error) => window.hydrationErrors.push(String(error)),
  });
}
