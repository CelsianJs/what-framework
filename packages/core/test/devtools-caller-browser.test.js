// The signal location points inside the caller, including methods whose
// display names contain punctuation and getters whose names contain spaces.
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
  "window.locations = [cart.value, cart['cart total'](), cart['cart()']()];",
].join('\n');

for (const engine of [chromium, firefox, webkit]) {
  it(`locates a signal inside its getter or quoted method in ${engine.name()}`, async (t) => {
    let browser;
    try { browser = await engine.launch(); }
    catch (err) {
      if (process.env.WHAT_REQUIRE_BROWSER_TESTS === '1') throw err;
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
      async function checkLocations(query = '') {
        await page.goto('https://fixture.test/' + query);
        const locations = await page.evaluate(() => window.locations);
        assert.equal(locations.length, 3);
        for (const [index, loc] of locations.entries()) {
          assert.match(loc, new RegExp('^cart\\.js:' + (index + 2) + ':[1-9]\\d*$'));
        }
      }

      await checkLocations();
      if (engine !== chromium) {
        await page.addInitScript(() => {
          const heading = location.search ? 'Error@https://fixture.test/checkout:12:34' : 'Error';
          Error.captureStackTrace = new Proxy(Error.captureStackTrace, {
            apply(capture, receiver, [target, skip]) {
              Reflect.apply(capture, receiver, [target, skip]);
              target.stack = heading + '\n' + target.stack;
            },
          });
        });
        await checkLocations();
        await checkLocations('?framed-heading');
      }
    } finally {
      await browser.close();
    }
  });
}
