// What hydration's recovery leaves untouched, and what it reports without
// being asked.
//
// hydration-mismatch.test.js holds each kind of mismatch to one report and to
// the DOM a client render leaves. A recovery that threw away more of the
// server's DOM than the one node that differed still passes that: the page
// ends up looking right, with new nodes where the server's would have done
// (focus, scroll position and a running animation go with the old ones).
// These tests hold recoveries to the nodes they keep, and cover four claims
// nothing else did: the diagnostic when no handler is installed, text the
// HTML parser rewrote, a child that is neither text nor a number, and a
// select whose option the walk rewrites.

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';
import { withResolvers } from '../../../test-utils/with-resolvers.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

installDOM();

const { h, hydrate, flushSync, signal, computed } = await import('../src/index.js');
const { getDiagnostics, clearDiagnostics } = await import('../src/diagnostics.js');

const quiet = (fn) => {
  const { warn, error } = console;
  console.warn = () => {};
  console.error = () => {};
  try { return fn(); } finally { console.warn = warn; console.error = error; }
};

const mismatches = () => getDiagnostics().events.filter((e) => e.code === 'ERR_HYDRATION_MISMATCH');

// The server's markup in a container, hydrated with `tree`.
function hydrateServer(serverHTML, tree, options) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  host.innerHTML = serverHTML;
  const reports = [];
  const before = host.innerHTML;
  const stop = quiet(() => hydrate(tree, host, options === null ? undefined : { onHydrationError: (info) => reports.push(info), ...options }));
  flushSync();
  return { host, reports, before, stop: () => { stop(); host.remove(); } };
}

beforeEach(() => clearDiagnostics());

describe('a recovery replaces the node that differed and nothing after it', () => {
  it('another element where the client renders one: one report, and the client\'s markup', () => {
    const run = hydrateServer('<div><span>a</span><p id="keep">b</p></div>',
      h('div', null, h('p', null, 'a'), h('p', { id: 'keep' }, 'b')));
    try {
      assert.deepEqual(run.reports.map((r) => [r.kind, r.expected, r.found]), [['tag', '<p>', '<span>']]);
      assert.equal(run.host.innerHTML, '<div><p>a</p><p id="keep">b</p></div>');
    } finally {
      run.stop();
    }
  });

  it('keeps the identity of every sibling after the one it replaced', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    host.innerHTML = '<div><span>a</span><p id="keep">b</p><i id="last">c</i></div>';
    const keep = host.querySelector('#keep');
    const keepText = keep.firstChild;
    const last = host.querySelector('#last');
    const reports = [];
    const stop = quiet(() => hydrate(
      h('div', null, h('p', null, 'a'), h('p', { id: 'keep' }, 'b'), h('i', { id: 'last' }, 'c')),
      host, { onHydrationError: (info) => reports.push(info) },
    ));
    try {
      assert.equal(reports.length, 1);
      assert.equal(host.querySelector('#keep'), keep, 'the element after the mismatch is the server\'s node');
      assert.equal(keep.firstChild, keepText, 'and so is its text');
      assert.equal(host.querySelector('#last'), last);
      assert.equal(host.querySelector('span'), null, 'the server\'s differing element is gone');
      assert.equal(host.firstChild.childNodes.length, 3, 'with nothing left over');
    } finally {
      stop();
      host.remove();
    }
  });

  it('text where the client renders an element: the element after it is still the server\'s', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    host.innerHTML = '<div>stray<p id="keep">b</p></div>';
    const keep = host.querySelector('#keep');
    const reports = [];
    const stop = quiet(() => hydrate(
      h('div', null, h('b', null, 'a'), h('p', { id: 'keep' }, 'b')),
      host, { onHydrationError: (info) => reports.push(info) },
    ));
    try {
      assert.deepEqual(reports.map((r) => [r.kind, r.expected, r.found]), [['text', '<b>', '"stray"']]);
      assert.equal(host.querySelector('#keep'), keep);
      assert.equal(host.innerHTML, '<div><b>a</b><p id="keep">b</p></div>');
    } finally {
      stop();
      host.remove();
    }
  });

  it('the kept sibling is live: a signal it reads still updates it', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    host.innerHTML = '<div><span>a</span><p id="keep"><!--$-->1<!--/$--></p></div>';
    const keep = host.querySelector('#keep');
    const count = signal(1);
    const stop = quiet(() => hydrate(
      h('div', null, h('p', null, 'a'), h('p', { id: 'keep' }, () => count())),
      host, { onHydrationError: () => {} },
    ));
    try {
      count(2);
      flushSync();
      assert.equal(host.querySelector('#keep'), keep);
      assert.equal(keep.textContent, '2');
    } finally {
      stop();
      host.remove();
    }
  });
});

describe('the diagnostic does not depend on a handler', () => {
  it('development reports ERR_HYDRATION_MISMATCH when hydrate() was given no onHydrationError', () => {
    const run = hydrateServer('<p>Hello Bob</p>', h('p', null, 'Hello ', 'Ada'), null);
    try {
      const events = mismatches();
      assert.equal(events.length, 1, 'one coded diagnostic');
      assert.equal(events[0].data.kind, 'text');
      assert.equal(events[0].data.expected, '"Ada"');
      assert.equal(events[0].data.found, '"Bob"');
      assert.equal(run.host.textContent, 'Hello Ada', 'and the client\'s text is in place');
    } finally {
      run.stop();
    }
  });

  it('a handler and the diagnostic get the same record', () => {
    const run = hydrateServer('<p>Hello Bob</p>', h('p', null, 'Hello ', 'Ada'));
    try {
      assert.equal(run.reports.length, 1);
      assert.deepEqual(mismatches().map((e) => e.data), run.reports);
    } finally {
      run.stop();
    }
  });
});

describe('text the HTML parser rewrote is the same text', () => {
  // The parser turns a carriage return, alone or before a line feed, into a
  // line feed. The client's string still holds it.
  for (const [name, client, parsed] of [
    ['a carriage return first in the text', '\rabc', '\nabc'],
    ['a carriage return and line feed first in the text', '\r\nabc', '\nabc'],
    ['a carriage return inside the text', 'ab\rc', 'ab\nc'],
    ['a carriage return last in the text', 'abc\r', 'abc\n'],
  ]) {
    it(`${name} is claimed, not reported`, () => {
      const run = hydrateServer(`<p>${client}</p>`, h('p', null, client));
      try {
        const text = run.host.querySelector('p').firstChild;
        assert.equal(text.data, parsed, 'the parser\'s text');
        assert.deepEqual(run.reports, []);
        assert.deepEqual(mismatches(), []);
        assert.equal(run.host.innerHTML, run.before, 'the server\'s DOM is as it was');
      } finally {
        run.stop();
      }
    });
  }
});

describe('a child that is neither text, a number, a node nor a vnode claims the text of its String()', () => {
  for (const [name, value, text] of [
    ['a bigint', 10n, '10'],
    ['an object with toString', { toString: () => 'obj' }, 'obj'],
  ]) {
    it(`${name} keeps the server's text node, with no report`, () => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      host.innerHTML = `<p>${text}</p><b>after</b>`;
      const node = host.querySelector('p').firstChild;
      const after = host.querySelector('b');
      const reports = [];
      const stop = quiet(() => hydrate([h('p', null, value), h('b', null, 'after')], host, { onHydrationError: (info) => reports.push(info) }));
      try {
        assert.deepEqual(reports, []);
        assert.equal(host.querySelector('p').firstChild, node, 'the server\'s text node');
        assert.equal(host.innerHTML, `<p>${text}</p><b>after</b>`);
        assert.equal(host.querySelector('b'), after);
      } finally {
        stop();
        host.remove();
      }
    });
  }
});

const selects = await loadCompiled(`
  export const Pick = (props) => <form><select value={props.value()}><option value="a">A</option><option value="b">B</option><option value="c">C</option></select></form>;
  export const PickDefault = (props) => <form><select defaultValue={props.value}><option value="a">A</option><option value="b">B</option><option value="c">C</option></select></form>;
`, { pluginOptions: { hydratable: true } });

describe('a select whose option the server marked selected', () => {
  // The server writes `selected` on the option its select's value names. The
  // compiled template's options have no such attribute, so the walk rewrites
  // that option's attributes, and the select has to show the same option
  // afterwards. Twice: the first hydration of a page runs before any select
  // value was written, the second after.
  const server = '<form><select><option value="a">A</option><option value="b" selected>B</option><option value="c">C</option></select></form>';
  for (const [name, component, props] of [
    ['value', 'Pick', () => ({ value: () => 'b' })],
    ['defaultValue', 'PickDefault', () => ({ value: 'b' })],
  ]) {
    it(`${name}: the select shows the server's option after hydration, with no error and no report`, () => {
      for (const round of ['first', 'second']) {
        const host = document.createElement('div');
        document.body.appendChild(host);
        host.innerHTML = server;
        const select = host.querySelector('select');
        const options = [...select.options];
        assert.equal(select.value, 'b', 'the server\'s selection, before hydration');
        const reports = [];
        const errors = [];
        const { error } = console;
        console.error = (...args) => errors.push(args.map(String).join(' '));
        let stop;
        try {
          stop = hydrate(h(selects[component], props()), host, { onHydrationError: (info) => reports.push(info) });
          flushSync();
        } finally {
          console.error = error;
        }
        try {
          assert.deepEqual(errors, [], `${round} hydration: no component error`);
          assert.deepEqual(reports, [], `${round} hydration: no mismatch`);
          assert.equal(host.querySelector('select'), select, 'the server\'s select');
          assert.deepEqual([...select.options], options, 'and its options');
          assert.equal(select.value, 'b', `${round} hydration: the same option is shown`);
          assert.equal(select.selectedIndex, 1);
        } finally {
          stop();
          host.remove();
        }
      }
    });
  }
});

describe('text the server holds in more than one node', () => {
  // A browser splits a long text into several nodes, and so does any script
  // that ran before hydration. The DOM API builds the same shape here.
  const paragraph = (...parts) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const p = host.appendChild(document.createElement('p'));
    const nodes = parts.map((part) => p.appendChild(document.createTextNode(part)));
    return { host, p, nodes };
  };

  it('one text of the client\'s across two of the server\'s nodes is claimed, not reported', () => {
    const { host, p, nodes } = paragraph('ab', 'cd');
    const reports = [];
    const stop = quiet(() => hydrate(h('p', null, 'abcd'), host, { onHydrationError: (info) => reports.push(info) }));
    try {
      assert.deepEqual(reports, []);
      assert.deepEqual(mismatches(), []);
      assert.deepEqual([...p.childNodes], nodes, 'both of the server\'s nodes, untouched');
      assert.deepEqual(nodes.map((n) => n.data), ['ab', 'cd']);
    } finally {
      stop();
      host.remove();
    }
  });

  it('after a text that differed, the next text is found where it runs on into the following node', () => {
    // The server rendered "Bob" and " world". Its " world" starts in the
    // first node and ends in the second.
    const { host, p, nodes } = paragraph('Bob worl', 'd');
    const reports = [];
    const stop = quiet(() => hydrate(h('p', null, 'Ada', ' world'), host, { onHydrationError: (info) => reports.push(info) }));
    try {
      assert.deepEqual(reports.map((r) => [r.kind, r.expected, r.found]), [['text', '"Ada"', '"Bob worl"']], 'one report, for the text that differed');
      assert.equal(p.textContent, 'Ada world');
      assert.equal(p.firstChild, nodes[0], 'the differing node took the client\'s text in place');
      assert.equal(p.lastChild, nodes[1], 'and the node the text runs on into is the server\'s');
      assert.equal(nodes[1].data, 'd');
    } finally {
      stop();
      host.remove();
    }
  });
});

describe('a reactive attribute whose first value has not landed', () => {
  it('the server\'s attribute goes until the value lands, as a client render shows none yet', async () => {
    const gate = withResolvers();
    const host = document.createElement('div');
    document.body.appendChild(host);
    host.innerHTML = '<p title="from the server">x</p>';
    const p = host.querySelector('p');
    const reports = [];
    function App() {
      const name = computed(() => gate.promise);
      return h('p', { title: () => name() }, 'x');
    }
    const stop = quiet(() => hydrate(h(App), host, { onHydrationError: (info) => reports.push(info) }));
    try {
      assert.equal(host.querySelector('p'), p, 'the server\'s element');
      assert.equal(p.hasAttribute('title'), false, 'no attribute while the value is on its way');
      assert.deepEqual(reports, []);
      gate.resolve('ada');
      await new Promise((resolve) => setImmediate(resolve));
      flushSync();
      assert.equal(p.getAttribute('title'), 'ada');
    } finally {
      stop();
      host.remove();
    }
  });
});
