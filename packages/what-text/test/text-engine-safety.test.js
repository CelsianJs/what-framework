// Safety test: enabling Pretext measure mode must NOT change visible DOM output.
// The measure hook is read-only — it populates a cache but never alters text nodes.
import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM();

const { signal, flushSync } = await import('../../core/src/reactive.js');
const { insert } = await import('../../core/src/render.js');
const { configureText, _resetTextEngineForTests, _setPretextForTests } = await import('../src/text-engine.js');

function createContainer() {
  const el = document.createElement('div');
  el.style.width = '400px';
  el.style.fontSize = '16px';
  el.style.fontFamily = 'sans-serif';
  document.body.appendChild(el);
  return el;
}

describe('text-engine safety: measure mode does not alter DOM output', () => {
  beforeEach(() => {
    _resetTextEngineForTests();
  });

  it('static text is identical with measure on vs off', () => {
    // OFF
    const offContainer = createContainer();
    insert(offContainer, 'Hello world');

    // ON
    _resetTextEngineForTests();
    _setPretextForTests({
      prepareWithSegments: (t) => ({ t }),
      layoutWithLines: (p, w, lh) => ({ lines: [{ text: p.t }], lineCount: 1, height: lh }),
    });
    configureText({ measure: true });
    const onContainer = createContainer();
    insert(onContainer, 'Hello world');

    assert.equal(onContainer.textContent, offContainer.textContent);
    assert.equal(onContainer.childNodes.length, offContainer.childNodes.length);
  });

  it('reactive text is identical with measure on vs off', () => {
    // OFF
    const offContainer = createContainer();
    const offSig = signal('initial');
    insert(offContainer, () => offSig());

    // ON
    _resetTextEngineForTests();
    _setPretextForTests({
      prepareWithSegments: (t) => ({ t }),
      layoutWithLines: (p, w, lh) => ({ lines: [{ text: p.t }], lineCount: 1, height: lh }),
    });
    configureText({ measure: true });
    const onContainer = createContainer();
    const onSig = signal('initial');
    insert(onContainer, () => onSig());

    assert.equal(onContainer.textContent, offContainer.textContent);

    // Update both signals
    offSig('updated value');
    onSig('updated value');
    flushSync();

    assert.equal(onContainer.textContent, offContainer.textContent);
    assert.equal(onContainer.textContent, 'updated value');
  });

  it('rapid updates produce identical DOM with measure on vs off', () => {
    // OFF
    const offContainer = createContainer();
    const offSig = signal('v0');
    insert(offContainer, () => offSig());

    // ON
    _resetTextEngineForTests();
    _setPretextForTests({
      prepareWithSegments: (t) => ({ t }),
      layoutWithLines: (p, w, lh) => ({ lines: [{ text: p.t }], lineCount: 1, height: lh }),
    });
    configureText({ measure: true });
    const onContainer = createContainer();
    const onSig = signal('v0');
    insert(onContainer, () => onSig());

    // Rapid updates
    for (let i = 1; i <= 50; i++) {
      offSig(`v${i}`);
      onSig(`v${i}`);
      flushSync();
    }

    assert.equal(onContainer.textContent, offContainer.textContent);
    assert.equal(onContainer.textContent, 'v50');
  });

  it('mixed static and reactive children are identical', () => {
    // OFF
    const offContainer = createContainer();
    const offSig = signal('dynamic');
    insert(offContainer, 'static ');
    insert(offContainer, () => offSig());

    // ON
    _resetTextEngineForTests();
    _setPretextForTests({
      prepareWithSegments: (t) => ({ t }),
      layoutWithLines: (p, w, lh) => ({ lines: [{ text: p.t }], lineCount: 1, height: lh }),
    });
    configureText({ measure: true });
    const onContainer = createContainer();
    const onSig = signal('dynamic');
    insert(onContainer, 'static ');
    insert(onContainer, () => onSig());

    assert.equal(onContainer.textContent, offContainer.textContent);
    assert.equal(onContainer.textContent, 'static dynamic');
  });
});

describe('text-engine: a measurement that fails', () => {
  beforeEach(() => {
    _resetTextEngineForTests();
  });

  it('is logged once, and the text still renders', async () => {
    _setPretextForTests({
      prepareWithSegments: () => { throw new Error('pretext failed'); },
      layoutWithLines: () => ({ lines: [], lineCount: 0, height: 0 }),
    });
    configureText({ measure: true });
    const warned = [];
    const original = console.warn;
    console.warn = (...args) => warned.push(args);
    try {
      for (const text of ['first', 'second']) {
        const el = createContainer();
        Object.defineProperty(el, 'clientWidth', { value: 400 });
        insert(el, () => text);
        assert.equal(el.textContent, text);
      }
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      console.warn = original;
    }
    assert.equal(warned.length, 1, JSON.stringify(warned.map((w) => String(w[0]))));
    assert.match(String(warned[0][0]), /\[what-text\] measure is on, but measuring text failed/);
    assert.equal(warned[0][1].message, 'pretext failed');
  });

  it('surfaces ERR_PRETEXT_NOT_INSTALLED with its error code once while keeping text rendered', async () => {
    const notInstalled = Object.assign(
      new Error('[what-text] @chenglou/pretext is not installed. Run: npm install @chenglou/pretext'),
      { code: 'ERR_PRETEXT_NOT_INSTALLED' },
    );
    _setPretextForTests({
      prepareWithSegments: () => { throw notInstalled; },
      layoutWithLines: () => ({ lines: [], lineCount: 0, height: 0 }),
    });
    configureText({ measure: true });
    const warned = [];
    const original = console.warn;
    console.warn = (...args) => warned.push(args);
    try {
      const el = createContainer();
      Object.defineProperty(el, 'clientWidth', { value: 320 });
      insert(el, () => 'hello world');
      assert.equal(el.textContent, 'hello world');
      await new Promise((r) => setTimeout(r, 30));
    } finally {
      console.warn = original;
    }
    assert.equal(warned.length, 1);
    assert.equal(warned[0][1].code, 'ERR_PRETEXT_NOT_INSTALLED');
  });
});
