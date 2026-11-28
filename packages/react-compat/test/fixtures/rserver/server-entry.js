import { createElement as h, use } from 'react';
import { renderToString, renderToPipeableStream } from 'react-dom/server.node';
import { Field, StreamScene } from './client.js';

export function page() {
  return renderToString(h(Field), { identifierPrefix: 'browser-' });
}

export function stream(a, b, res) {
  const first = () => h('strong', { id: 'first' }, use(a));
  const second = () => h('strong', { id: 'second' }, use(b));
  const request = renderToPipeableStream(h(StreamScene, { first, second }), {
    nonce: 'rserver',
    onShellReady() {
      res.write('<!DOCTYPE html><html><body><div id="app">');
      request.pipe(res);
    },
    onShellError(error) { res.destroy(error); },
  });
}
