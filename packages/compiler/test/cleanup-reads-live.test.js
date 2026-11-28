// A useEffect cleanup sees the values of the run that made it, as React's
// does: `useEffect(() => { join(roomId); return () => leave(roomId); })` leaves
// the old room when `roomId` changes. A component runs once, so the compiler
// reads each prop and each state accessor a cleanup reads when the run that
// returns it starts, into a local the cleanup reads (common.js
// keepCleanupValues; GOTCHAS.md, section 27). A cleanup the component made
// once, outside the effect, still reads the values of when it runs: reported
// at build time in development (ERR_CLEANUP_READS_LIVE), and on the page.
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';
import { compileJSX } from '../../../test-utils/compile.js';
import { loadCompiled } from '../../../test-utils/load-compiled.js';

const { document, cleanup: uninstall } = installDOM();
after(uninstall);

const { h, mount, flushSync, getDiagnostics, clearDiagnostics } = await import('what-framework');
const { hydrate } = await import('what-core/render');
const { renderToHydratableString } = await import('what-server');

let file = 0;
function compiled(source, options = {}) {
  const warn = console.warn;
  const seen = [];
  console.warn = (...args) => seen.push(args.join(' '));
  try {
    const code = compileJSX(source, { filename: `/proj/src/cleanup-${file++}.jsx`, ...options });
    return { code, seen: seen.filter((w) => w.includes('ERR_CLEANUP_READS_LIVE')) };
  } finally {
    console.warn = warn;
  }
}
const warnings = (source) => compiled(source).seen;

const H = `import { useEffect, useState, useSignal } from 'what-framework';\n`;

const ROOMS = `${H}
  import { signal } from 'what-framework';
  export const room = signal('a');
  export const other = signal('x');
  export const log = [];
  const join = (r) => log.push('join ' + r);
  const leave = (r) => log.push('leave ' + r);
  export function Destructured({ roomId }) { useEffect(() => { join(roomId); return () => leave(roomId); }); return <h2>{roomId}</h2>; }
  export function FromProps(props) { useEffect(() => { join(props.roomId); return () => leave(props.roomId); }); return <h2>{props.roomId}</h2>; }
  export function Once({ roomId }) { useEffect(() => { join(roomId); return () => leave(roomId); }, []); return <h2>{roomId}</h2>; }
  export function Nested({ roomId }) { useEffect(() => { join(roomId); return () => { [1].forEach(() => leave(roomId)); }; }); return <h2>{roomId}</h2>; }
  export function Declared({ roomId }) { function subscribe() { join(roomId); return () => leave(roomId); } useEffect(subscribe); return <h2>{roomId}</h2>; }
  export function OnlyCleanup({ roomId, note }) { useEffect(() => { join(roomId); return () => leave(roomId + ':' + note); }); return <h2>{roomId}</h2>; }
  export let pick = null;
  export function State() {
    const [current, setCurrent] = useState('s1');
    pick = setCurrent;
    useEffect(() => { join(current()); return () => leave(current()); }, [current]);
    return <h2>{current()}</h2>;
  }
  export function Signal() { const sig = useSignal('g1'); pick = sig; useEffect(() => () => leave(sig())); return <h2>{sig()}</h2>; }
  export const hosts = {
    Destructured: () => <Destructured roomId={room()} />,
    FromProps: () => <FromProps roomId={room()} />,
    Once: () => <Once roomId={room()} />,
    Nested: () => <Nested roomId={room()} />,
    Declared: () => <Declared roomId={room()} />,
    OnlyCleanup: () => <OnlyCleanup roomId={room()} note={other()} />,
    Page: () => <main><Destructured roomId={room()} /></main>,
  };
`;

describe('a cleanup sees the values of the run that made it', () => {
  it('compiles each shape with no warning, the values kept in locals of the run', () => {
    const { code, seen } = compiled(ROOMS);
    assert.deepEqual(seen, []);
    const destructured = code.slice(code.indexOf('export function Destructured'), code.indexOf('export function FromProps'));
    assert.match(destructured, /useEffect\(\(\) => \{\s+const _roomId = _props\.roomId;\s+join\(_props\.roomId\);\s+return \(\) => leave\(_roomId\);/);
    const only = code.slice(code.indexOf('export function OnlyCleanup'), code.indexOf('export let pick'));
    assert.match(only, /_\$untrack\(\(\) => _props\d*\.note\)/, 'a value only the cleanup reads is read untracked');
    assert.doesNotMatch(only, /_\$untrack\(\(\) => _props\d*\.roomId\)/, 'a value the run reads is read as the run reads it');
  });

  for (const name of ['Destructured', 'FromProps', 'Nested', 'Declared']) {
    it(`${name}: leaves the old room when the prop changes`, async () => {
      const mod = await loadCompiled(ROOMS);
      mod.room('a');
      const host = document.createElement('div');
      const stop = mount(h(mod.hosts[name], {}), host);
      flushSync();
      mod.room('b'); flushSync();
      mod.room('c'); flushSync();
      stop(); flushSync();
      assert.deepEqual(mod.log, ['join a', 'leave a', 'join b', 'leave b', 'join c', 'leave c']);
    });
  }

  it('an effect that runs once leaves the room it joined, as React\'s does', async () => {
    const mod = await loadCompiled(ROOMS);
    mod.room('a');
    const host = document.createElement('div');
    const stop = mount(h(mod.hosts.Once, {}), host);
    flushSync();
    mod.room('b'); flushSync();
    stop(); flushSync();
    assert.deepEqual(mod.log, ['join a', 'leave a']);
  });

  it('a value only the cleanup reads is the run\'s, and does not run the effect again', async () => {
    const mod = await loadCompiled(ROOMS);
    mod.room('a');
    const host = document.createElement('div');
    const stop = mount(h(mod.hosts.OnlyCleanup, {}), host);
    flushSync();
    mod.other('y'); flushSync();
    assert.deepEqual(mod.log, ['join a']);
    mod.room('b'); flushSync();
    stop(); flushSync();
    assert.deepEqual(mod.log, ['join a', 'leave a:x', 'join b', 'leave b:y']);
  });

  it('state read in a cleanup is the run\'s, with a dependency array and without', async () => {
    const mod = await loadCompiled(ROOMS);
    const host = document.createElement('div');
    let stop = mount(h(mod.State, {}), host);
    flushSync();
    mod.pick('s2'); flushSync();
    stop(); flushSync();
    assert.deepEqual(mod.log, ['join s1', 'leave s1', 'join s2', 'leave s2']);
    mod.log.length = 0;
    stop = mount(h(mod.Signal, {}), host);
    flushSync();
    mod.pick('g2'); flushSync();
    stop(); flushSync();
    assert.deepEqual(mod.log, ['leave g1'], 'an effect that reads nothing itself is not run again, and its cleanup sees the value of its run');
  });
});

describe('server render and hydration', () => {
  it('a hydrated component\'s cleanup leaves the room of its run', async () => {
    const server = await loadCompiled(ROOMS, { pluginOptions: { generate: 'ssr' } });
    const client = await loadCompiled(ROOMS, { pluginOptions: { hydratable: true } });
    const html = renderToHydratableString(h(server.hosts.Page, {}));
    assert.match(html, /<h2[^>]*>(<!--\$-->)?a(<!--\/\$-->)?<\/h2>/);
    assert.deepEqual(server.log, [], 'the server runs no effect');
    const host = document.createElement('div');
    host.innerHTML = html;
    document.body.appendChild(host);
    const errors = [];
    client.room('a');
    const stop = hydrate(h(client.hosts.Page, {}), host, { onHydrationError: (e) => errors.push(e) });
    flushSync();
    assert.deepEqual(errors, []);
    client.room('b'); flushSync();
    stop(); flushSync();
    assert.deepEqual(client.log, ['join a', 'leave a', 'join b', 'leave b']);
    host.remove();
  });
});

describe('ERR_CLEANUP_READS_LIVE: a cleanup the component made once', () => {
  it('is reported, with the component, the hook, where the cleanup is returned, and the fix', () => {
    const [found, ...more] = warnings(`${H}export function ChatRoom({ roomId }) {
  const stop = () => leave(roomId);
  useEffect(() => {
    join(roomId);
    return stop;
  });
  return <h2>{roomId}</h2>;
}`);
    assert.deepEqual(more, []);
    assert.ok(found.includes('the useEffect cleanup in <ChatRoom>') && found.includes('`stop`, reads `roomId`, which its run reads too'), found);
    assert.match(found, /cleanup-\d+\.jsx:6:12/);
    assert.ok(found.includes('write the cleanup in the effect and return it there'), found);
  });

  it('is reported for a state accessor', () => {
    assert.equal(warnings(`${H}export function ChatRoom() { const [room] = useState('a'); function stop() { leave(room()); } useEffect(() => { join(room()); return stop; }, [room]); return <h2 />; }`).length, 1);
  });
});

describe('ERR_CLEANUP_READS_LIVE: not reported', () => {
  for (const [shape, source] of [
    ['a cleanup the effect returns', `${H}export function ChatRoom({ roomId }) { useEffect(() => { join(roomId); return () => leave(roomId); }); return <h2 />; }`],
    ['the value kept in a local', `${H}export function ChatRoom({ roomId }) { useEffect(() => { const room = roomId; join(room); return () => leave(room); }); return <h2 />; }`],
    ['a cleanup of the component in an effect that runs once ([])', `${H}export function ChatRoom({ roomId }) { const stop = () => leave(roomId); useEffect(() => { join(roomId); return stop; }, []); return <h2 />; }`],
    ['a cleanup of the component that reads what its run does not', `${H}export function Save({ draft, id }) { const stop = () => save(draft); useEffect(() => { load(id); return stop; }); return <p />; }`],
    ['an effect with no cleanup', `${H}export function ChatRoom({ roomId }) { useEffect(() => { join(roomId); }); return <h2 />; }`],
    ['useEffect from another library', `import { useEffect } from 'react';\nexport function ChatRoom({ roomId }) { const stop = () => leave(roomId); useEffect(() => { join(roomId); return stop; }); return <h2 />; }`],
    ['a lower-case helper', `${H}export function useRoom({ roomId }) { const stop = () => leave(roomId); useEffect(() => { join(roomId); return stop; }); }`],
  ]) {
    it(shape, () => {
      assert.deepEqual(warnings(source), []);
    });
  }

  it('a production build reports nothing and carries nothing for the page, and keeps the values all the same', () => {
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const { code, seen } = compiled(`${H}export function ChatRoom({ roomId }) { const stop = () => leave(roomId); useEffect(() => { join(roomId); return stop; }); useEffect(() => { join(roomId); return () => leave(roomId); }); return <h2 />; }`, { production: true, pluginOptions: { devMetadata: true, projectRoot: '/proj' } });
      assert.deepEqual(seen, []);
      assert.doesNotMatch(code, /_\$buildDiagnostics/);
      assert.match(code, /const _roomId = _props\.roomId;/);
    } finally {
      process.env.NODE_ENV = env;
    }
  });

  it('the server target keeps its effects as written: a server render runs none', () => {
    const { code } = compiled(`${H}export function ChatRoom({ roomId }) { useEffect(() => { join(roomId); return () => leave(roomId); }); return <h2 />; }`, { pluginOptions: { generate: 'ssr' } });
    assert.match(code, /return \(\) => leave\(_props\.roomId\);/);
  });
});

describe('ERR_CLEANUP_READS_LIVE: on the page', () => {
  it('a development build reports it when the module loads', async () => {
    const warn = console.warn;
    console.warn = () => {};
    try {
      clearDiagnostics();
      await loadCompiled(`${H}export function ChatRoom({ roomId }) { const stop = () => leave(roomId); useEffect(() => { join(roomId); return stop; }); return <h2>{roomId}</h2>; }`,
        { filename: '/proj/src/Chat.jsx', pluginOptions: { devMetadata: true, projectRoot: '/proj' } });
    } finally {
      console.warn = warn;
    }
    const [event] = getDiagnostics().events.filter((e) => e.code === 'ERR_CLEANUP_READS_LIVE');
    assert.equal(event.loc, 'src/Chat.jsx:2:113');
    assert.equal(event.message, 'The useEffect cleanup in <ChatRoom> reads `roomId` when it runs, not the value its run used.');
  });
});
