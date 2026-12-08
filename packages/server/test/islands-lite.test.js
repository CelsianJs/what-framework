// Lightweight client-only island loader (what-server/islands-lite) tests:
// - Verifies real esbuild production bundle size (< 2,048 bytes gzipped) and
//   proves zero dependency on what-core, hydrate(), or hydration-data.
// - Verifies runtime DOM behavior: setup functions, onMount() helper, object
//   exports, all trigger modes, priority ordering, attribute stability,
//   idempotency, dispose() cleanup, and coexistence with full hydrateIslands().

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';
import { installDOM } from '../../../test-utils/dom.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');

const { dom, cleanup: cleanupDom } = installDOM();
after(cleanupDom);

const { h } = await import('what-core');
const { renderToString } = await import('../src/index.js');
const { Island, island, hydrateIslands } = await import('../src/islands.js');
const {
  registerLightIsland,
  mountLightIslands,
  onMount,
} = await import('../src/islands-lite.js');

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setTimeout(r, 0));
};

describe('what-server/islands-lite bundle budget', () => {
  for (const [specifier, mountHelper] of [
    ['what-server/islands-lite', 'onMount'],
    ['what-framework/islands-lite', 'onLightMount'],
  ]) {
    it(`${specifier} bundles under 2,048 bytes gzipped with zero what-core/hydration-data`, async () => {
      const result = await build({
        stdin: {
          contents: `
            import { registerLightIsland, mountLightIslands, ${mountHelper} } from ${JSON.stringify(specifier)};
            registerLightIsland('hero-canvas', () => (el, props) => {
              ${mountHelper}(() => {
                const c = el.querySelector('canvas');
                if (c) c.dataset.speed = String(props.speed || 1);
                return () => { if (c) delete c.dataset.speed; };
              });
            }, { mode: 'visible', priority: 10 });
            window.__disposeIslands = mountLightIslands();
          `,
          resolveDir: REPO,
          sourcefile: 'islands-lite-entry.js',
          loader: 'js',
        },
        bundle: true,
        minify: true,
        format: 'esm',
        platform: 'browser',
        target: 'es2022',
        conditions: ['production'],
        treeShaking: true,
        metafile: true,
        write: false,
        logLevel: 'silent',
      });

      const code = result.outputFiles[0].contents;
      const text = Buffer.from(code).toString('utf8');
      const gzipBytes = gzipSync(code, { level: 9 }).length;
      const inputs = Object.keys(result.metafile.inputs);

      assert.ok(
        gzipBytes < 2048,
        `${specifier} gzipped bundle must stay under 2,048 B, got ${gzipBytes} B (min ${code.length} B)`,
      );
      assert.ok(
        !inputs.some((file) => file.includes('packages/core/') || file.includes('hydration-data')),
        `${specifier} must not pull any what-core or hydration-data modules: ${inputs.join(', ')}`,
      );
      assert.doesNotMatch(text, /__what_data|__readHydrationData|ERR_HYDRATION_MISMATCH/);
    });
  }
});

describe('islands-lite runtime mounting and lifecycle', () => {
  it('mounts plain setup function, revives props, preserves data-island, and cleans up on dispose()', async () => {
    const html = renderToString(
      Island({
        name: 'canvas-setup',
        as: 'section',
        class: 'viz',
        clientOnly: true,
        mode: 'load',
        props: { color: '#0ff', count: 4 },
        children: [h('canvas', { width: '320', height: '160' })],
      })
    );
    assert.match(html, /data-island="canvas-setup"/);
    assert.match(html, /data-island-lite="true"/);

    const root = document.createElement('div');
    root.innerHTML = html;
    document.body.appendChild(root);

    const events = [];
    root.addEventListener('island:hydrated', (e) => events.push(e.detail));

    let cleaned = 0;
    let receivedProps = null;
    registerLightIsland('canvas-setup', async () => ({
      default: (el, props) => {
        receivedProps = props;
        const canvas = el.querySelector('canvas');
        canvas.setAttribute('data-color', props.color);
        return () => {
          cleaned++;
          canvas.removeAttribute('data-color');
        };
      },
    }), { mode: 'load' });

    const dispose = mountLightIslands({ root });
    // Second call while mounted/scheduled must be idempotent
    const dispose2 = mountLightIslands({ root });
    await flush();

    try {
      const host = root.querySelector('section[data-island="canvas-setup"]');
      assert.ok(host, 'data-island must remain intact on host');
      assert.equal(host.getAttribute('data-island-hydrated'), 'true');
      assert.equal(host.hasAttribute('data-island-props'), false);
      assert.equal(host.hasAttribute('data-island-mode'), false);
      assert.equal(host.hasAttribute('data-island-lite'), false);
      assert.deepEqual(receivedProps, { color: '#0ff', count: 4 });
      assert.equal(host.querySelector('canvas').getAttribute('data-color'), '#0ff');
      assert.deepEqual(events, [{ name: 'canvas-setup', mode: 'load', lite: true }]);

      dispose();
      dispose(); // idempotent dispose
      dispose2();
      assert.equal(cleaned, 1, 'dispose() runs the island cleanup once');
      assert.equal(host.querySelector('canvas').hasAttribute('data-color'), false);
    } finally {
      root.remove();
    }
  });

  it('supports onMount() helper and object exports ({ mount } / { setup })', async () => {
    const root = document.createElement('div');
    root.innerHTML = [
      renderToString(Island({ name: 'with-onmount', lite: true, mode: 'load', props: { fps: 60 }, children: [h('canvas')] })),
      renderToString(Island({ name: 'with-object', mode: 'light', props: { label: 'chart' }, children: [h('div')] })),
    ].join('');
    document.body.appendChild(root);

    const log = [];
    registerLightIsland('with-onmount', () => function CanvasIsland() {
      onMount((host, p) => {
        log.push(`mount:${host.tagName}:${p.fps}`);
        return () => log.push('cleanup:onmount');
      });
    }, { mode: 'load' });

    registerLightIsland('with-object', () => ({
      default: {
        mount(el, props) {
          log.push(`obj:${props.label}`);
          return () => log.push('cleanup:obj');
        },
      },
    }), { mode: 'load' });

    const dispose = mountLightIslands({ root });
    await flush();

    try {
      assert.deepEqual(log, ['mount:DIV:60', 'obj:chart']);
      dispose();
      assert.deepEqual(log, ['mount:DIV:60', 'obj:chart', 'cleanup:obj', 'cleanup:onmount']);
    } finally {
      root.remove();
    }
  });

  it('respects trigger modes (visible, action, media, static) and priority order', async () => {
    const observers = [];
    const prevIO = globalThis.IntersectionObserver;
    const prevMM = window.matchMedia;

    globalThis.IntersectionObserver = window.IntersectionObserver = class {
      constructor(cb, opts) {
        this.cb = cb;
        this.opts = opts;
        this.targets = [];
        this.disconnected = false;
        observers.push(this);
      }
      observe(el) { this.targets.push(el); }
      disconnect() { this.disconnected = true; }
      trigger(isIntersecting) {
        this.cb(this.targets.map((target) => ({ target, isIntersecting })), this);
      }
    };

    const mediaListeners = new Map();
    window.matchMedia = (query) => {
      const listeners = new Set();
      const mq = {
        media: query,
        matches: false,
        addEventListener(_type, fn) { listeners.add(fn); },
        removeEventListener(_type, fn) { listeners.delete(fn); },
        fire(matches) {
          mq.matches = matches;
          for (const fn of [...listeners]) fn({ matches });
        },
      };
      mediaListeners.set(query, mq);
      return mq;
    };

    const order = [];
    const root = document.createElement('div');
    root.innerHTML = [
      renderToString(Island({ name: 'low', lite: true, mode: 'load', priority: 1 })),
      renderToString(Island({ name: 'high', lite: true, mode: 'load', priority: 10 })),
      renderToString(Island({ name: 'seen', lite: true, mode: 'visible' })),
      renderToString(Island({ name: 'clicked', lite: true, mode: 'action' })),
      renderToString(Island({ name: 'mobile', lite: true, mode: 'media' })),
      renderToString(Island({ name: 'never', lite: true, mode: 'static' })),
    ].join('');
    document.body.appendChild(root);

    let releaseGate;
    const gate = new Promise((r) => { releaseGate = r; });

    registerLightIsland('low', () => () => { order.push('low'); }, { mode: 'load', priority: 1 });
    registerLightIsland('high', async () => { await gate; return () => { order.push('high'); }; }, { mode: 'load', priority: 10 });
    registerLightIsland('seen', () => () => { order.push('seen'); }, { mode: 'visible' });
    registerLightIsland('clicked', () => () => { order.push('clicked'); }, { mode: 'action' });
    registerLightIsland('mobile', () => () => { order.push('mobile'); }, { mode: 'media', media: '(max-width: 600px)' });
    registerLightIsland('never', () => () => { order.push('never'); }, { mode: 'static' });

    const dispose = mountLightIslands({ root });
    try {
      releaseGate();
      await flush();
      assert.deepEqual(order, ['high', 'low'], 'higher priority load island mounts first');

      observers.at(-1).trigger(true);
      await flush();
      assert.deepEqual(order, ['high', 'low', 'seen']);

      root.querySelector('[data-island="clicked"]').dispatchEvent(new dom.window.Event('click'));
      await flush();
      assert.deepEqual(order, ['high', 'low', 'seen', 'clicked']);

      mediaListeners.get('(max-width: 600px)').fire(true);
      await flush();
      assert.deepEqual(order, ['high', 'low', 'seen', 'clicked', 'mobile']);

      assert.equal(root.querySelector('[data-island="never"]').hasAttribute('data-island-hydrated'), false);
    } finally {
      dispose();
      root.remove();
      globalThis.IntersectionObserver = window.IntersectionObserver = prevIO;
      window.matchMedia = prevMM;
    }
  });

  it('coexists cleanly with full hydrateIslands(): hydrateIslands skips lite islands without warning', async () => {
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(' '));

    const root = document.createElement('div');
    root.innerHTML = [
      renderToString(Island({ name: 'full-widget', mode: 'load', children: [h('span', {}, 'full')] })),
      renderToString(Island({ name: 'lite-canvas', clientOnly: true, mode: 'load', children: [h('canvas')] })),
      renderToString(Island({ name: 'light-mode', mode: 'light', children: [h('canvas')] })),
    ].join('');
    document.body.appendChild(root);

    let fullMounted = 0;
    let liteMounted = 0;
    island('full-widget', () => ({ default: () => { fullMounted++; return h('span', {}, 'full'); } }), { mode: 'load' });
    registerLightIsland('lite-canvas', () => () => { liteMounted++; }, { mode: 'load' });
    registerLightIsland('light-mode', () => () => { liteMounted++; }, { mode: 'load' });

    let disposeLite = () => {};
    try {
      hydrateIslands();
      disposeLite = mountLightIslands({ root });
      await flush();

      assert.equal(fullMounted, 1);
      assert.equal(liteMounted, 2);
      assert.deepEqual(warnings, [], 'neither runtime should warn about islands owned by the other');
    } finally {
      disposeLite();
      root.remove();
      console.warn = origWarn;
    }
  });

  it('releases failed islands for retry and cleans up partial onMount hooks on error', async () => {
    const events = [];
    const errors = [];
    const root = document.createElement('div');
    root.innerHTML = renderToString(Island({ name: 'flaky-lite', lite: true, mode: 'load' }));
    document.body.appendChild(root);

    let attempts = 0;
    registerLightIsland('flaky-lite', async () => {
      attempts++;
      if (attempts === 1) throw new Error('chunk fetch failed');
      return () => {
        onMount(() => () => events.push('cleanup-first'));
        onMount(() => {
          if (attempts === 2) throw new Error('second hook failed');
          events.push('mounted-third');
          return () => events.push('cleanup-third');
        });
      };
    }, { mode: 'load' });

    let dispose1 = () => {};
    let dispose2 = () => {};
    let dispose3 = () => {};
    try {
      dispose1 = mountLightIslands({ root, onError: (e) => errors.push(e.message) });
      await flush();
      assert.equal(attempts, 1);
      assert.deepEqual(errors, ['chunk fetch failed']);
      assert.equal(root.querySelector('[data-island="flaky-lite"]').hasAttribute('data-island-hydrated'), false);

      dispose2 = mountLightIslands({ root, onError: (e) => errors.push(e.message) });
      await flush();
      assert.equal(attempts, 2);
      assert.deepEqual(errors, ['chunk fetch failed', 'second hook failed']);
      assert.deepEqual(events, ['cleanup-first'], 'partial onMount cleanup runs when a later callback throws');
      assert.equal(root.querySelector('[data-island="flaky-lite"]').hasAttribute('data-island-hydrated'), false);

      dispose3 = mountLightIslands({ root, onError: (e) => errors.push(e.message) });
      await flush();
      assert.equal(attempts, 3);
      assert.deepEqual(events, ['cleanup-first', 'mounted-third']);
      assert.equal(root.querySelector('[data-island="flaky-lite"]').getAttribute('data-island-hydrated'), 'true');
    } finally {
      dispose1();
      dispose2();
      dispose3();
      root.remove();
    }
  });

  it('rejects non-container and void tags on <Island as> while allowing containers and custom elements', () => {
    for (const bad of ['script', 'template', 'plaintext', 'noscript', 'input', 'img', 'select']) {
      assert.throws(() => Island({ name: 'bad', as: bad }), /Invalid <Island as=/, `expected ${bad} to be rejected`);
    }
    assert.ok(renderToString(Island({ name: 'ok-section', as: 'section', lite: true })).startsWith('<section '));
    assert.ok(renderToString(Island({ name: 'ok-custom', as: 'x-island-box', lite: true })).startsWith('<x-island-box '));
  });
});
