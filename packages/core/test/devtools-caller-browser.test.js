// Exercise real browser stacks. In particular, a capture wrapper can prefix
// native frames with a heading that would itself pass a location parser.
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { chromium, firefox, webkit } from 'playwright';

const core = await build({
  entryPoints: [fileURLToPath(new URL('../src/reactive.js', import.meta.url))],
  define: { __WHAT_DEV__: 'true' }, bundle: true, format: 'iife', globalName: 'WhatTest',
  write: false, logLevel: 'silent',
});
const script = [
  'const cart = {',
  '  get value() { return WhatTest.signal(17)._devLoc; },',
  "  'cart total'() { return WhatTest.signal(17)._devLoc; },",
  "  'cart()'() { return WhatTest.signal(17)._devLoc; }",
  '};',
  "window.readLocations = () => [cart.value, cart['cart total'](), cart['cart()']()];",
  'window.initialLocations = readLocations();',
].join('\n');

function checkLocations(locations) {
  assert.equal(locations.length, 3);
  for (const [index, loc] of locations.entries()) {
    assert.match(loc, new RegExp('^cart\\.js:' + (index + 2) + ':[1-9]\\d*$'));
  }
}

const requestedEngine = process.env.WHAT_BROWSER_ENGINE?.trim().toLowerCase();
const engines = [chromium, firefox, webkit].filter(
  (engine) => !requestedEngine || engine.name() === requestedEngine,
);

for (const engine of engines) {
  it(`locates callers under short and application-formatted stacks in ${engine.name()}`, async (t) => {
    let browser;
    try { browser = await engine.launch(); }
    catch (err) {
      const mustLaunch = process.env.WHAT_REQUIRE_BROWSER_TESTS === '1'
        && (Boolean(requestedEngine) || engine === chromium);
      if (mustLaunch) throw err;
      return t.skip(`${engine.name()} could not launch`);
    }
    try {
      const page = await browser.newPage();
      await page.route('https://fixture.test/**', route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/core.js') return route.fulfill({ contentType: 'text/javascript', body: core.outputFiles[0].text });
        if (path === '/cart.js') return route.fulfill({ contentType: 'text/javascript', body: script });
        return route.fulfill({ contentType: 'text/html', body: '<script src="/core.js"></script><script src="/cart.js"></script>' });
      });
      await page.addInitScript(({ v8 }) => {
        const config = new URL(location.href).searchParams;
        const limit = Number(config.get('limit') ?? 10);
        Error.stackTraceLimit = limit;
        window.seen = [];
        const mode = config.get('mode');
        const heading = config.get('heading');
        const capture = Error.captureStackTrace;
        const record = (error) => window.seen.push([
          // node-floor: browsers without Error.isError check the brand with Object.prototype.toString.
          Error.isError ? Error.isError(error) : Object.prototype.toString.call(error) === '[object Error]',
          Object.getPrototypeOf(error) === Error.prototype,
          Error.stackTraceLimit,
        ]);
        window.installStackHook = () => {
          if (v8) {
            Error.prepareStackTrace = (error, frames) => {
              record(error);
              const browserFrames = frames.map((frame) => mode === 'v8' ? '    at ' + frame :
                frame.getFunctionName() + '@' + frame.getFileName() + ':' + frame.getLineNumber() + ':' + frame.getColumnNumber());
              return [heading, ...browserFrames].join('\n');
            };
          } else {
            const wrap = (target, skip) => {
              record(target);
              capture(target, skip);
              if (mode === 'invalid') target.stack = heading + '\nno frames';
              else if (heading !== null) target.stack = heading + '\n' + target.stack;
              if (config.has('crlf')) target.stack = target.stack.replaceAll('\n', '\r\n');
            };
            Error.captureStackTrace = mode === 'proxy'
              ? new Proxy(capture, { apply: (_capture, _receiver, args) => wrap(...args) })
              : wrap;
          }
        };
        if (mode && !config.has('late')) window.installStackHook();
      }, { v8: engine === chromium });

      const lookingLikeFrame = 'Error@https://fixture.test/checkout:12:34';
      async function run(limit, mode, heading, late, crlf) {
        const query = new URLSearchParams({ limit });
        if (mode) query.set('mode', mode);
        if (heading !== undefined) query.set('heading', heading);
        if (crlf) query.set('crlf', '1');
        if (late) query.set('late', '1');
        await page.goto('https://fixture.test/?' + query);
        return page.evaluate((late) => {
          if (late) window.installStackHook();
          const locations = late ? window.readLocations() : window.initialLocations;
          return { locations, seen: window.seen, limit: Error.stackTraceLimit };
        }, late);
      }

      for (const limit of [0, 1, 2, 3, 10]) {
        const native = await run(limit);
        if (limit === 0) assert.deepEqual(native.locations, [null, null, null]);
        else checkLocations(native.locations);
        assert.deepEqual(native.seen, []);

        const cases = engine === chromium
          ? [['v8', lookingLikeFrame], ['webkit', lookingLikeFrame], ['v8', lookingLikeFrame, true], ['webkit', lookingLikeFrame, true]]
          : [['wrapper'], ['wrapper', 'Error'], ['wrapper', lookingLikeFrame], ['proxy'], ['proxy', 'Error'],
            ['proxy', lookingLikeFrame], ['proxy', 'Error', false, true], ['proxy', lookingLikeFrame, true, true],
            ['proxy', '    at https://fixture.test/checkout:12:34'], ['invalid', lookingLikeFrame]];
        for (const [mode, heading, late, crlf] of cases) {
          const actual = await run(limit, mode, heading, late, crlf);
          const label = JSON.stringify({ limit, mode, heading, late, crlf });
          assert.deepEqual(actual.locations, mode === 'invalid' ? [null, null, null] : native.locations, label);
          assert.deepEqual(actual.seen, Array.from({ length: 3 }, () => [true, true, limit]), label);
          assert.equal(actual.limit, limit, label);
        }
      }
    } finally {
      await browser.close();
    }
  });
}
