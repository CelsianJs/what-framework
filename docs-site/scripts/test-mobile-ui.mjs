import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const dist = fileURLToPath(new URL('../dist/', import.meta.url));
const origin = 'https://docs.test';
const types = {
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
};

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const { origin: requestOrigin, pathname } = new URL(route.request().url());
    // The built pages load fonts and analytics from external origins.
    if (requestOrigin !== origin) return route.fulfill({ status: 204 });
    const extension = extname(pathname);
    const path = extension ? pathname : join(pathname, 'index.html');
    return route.fulfill({ body: await readFile(join(dist, path)), contentType: types[extname(path)] });
  });

  const goto = path => page.goto(origin + path);
  const focused = locator => locator.evaluate(el => el === document.activeElement);
  // The browser returns focus as the dialog closes, and the page does it again
  // on the close event a moment later. Wait for that, or it can take focus back
  // from what the next step has focused.
  async function closes(dialog, action) {
    await dialog.evaluate(el => {
      window.dialogClosed = new Promise(done => el.addEventListener('close', done, { once: true }));
    });
    await action();
    await page.evaluate(() => window.dialogClosed.then(() => {}));
    await dialog.waitFor({ state: 'hidden' });
  }
  async function fits(width, label) {
    const [client, scroll] = await page.evaluate(() => [
      document.documentElement.clientWidth,
      document.documentElement.scrollWidth,
    ]);
    assert.equal(client, width, label + ' viewport width');
    assert.equal(scroll, width, label + ' document scroll width');
  }

  for (const width of [390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await goto('/');
    await fits(width, 'Landing');
    assert.equal(await page.locator('#features .feature-card').evaluateAll(cards => cards.every(card => {
      const box = card.getBoundingClientRect();
      return box.left >= 0 && box.right <= document.documentElement.clientWidth;
    })), true, 'all feature cards fit');

    await goto('/docs/learn/signals');
    await fits(width, 'Signals');
    const header = page.getByRole('navigation', { name: 'Documentation' });
    const menu = header.getByText('Docs menu', { exact: true });
    const search = header.getByRole('button', { name: 'Search docs' });
    assert(await search.isVisible(), 'search is available at every width');

    if (width <= 768) {
      assert(await page.locator('main pre').evaluateAll(blocks => blocks.some(block => {
        block.scrollLeft = 40;
        return block.scrollLeft > 0 && getComputedStyle(block).overflowX === 'auto';
      })), 'long code scrolls inside its block');

      await menu.focus();
      await page.keyboard.press('Enter');
      await page.keyboard.press('Tab');
      const learn = header.getByRole('link', { name: 'Learn', exact: true });
      assert(await focused(learn), 'Tab enters the mobile disclosure');
      const components = header.getByRole('link', { name: 'Components', exact: true });
      assert(await components.isVisible(), 'section links are available on mobile');
      await components.focus();
      await page.keyboard.press('Escape');
      assert(await focused(menu), 'Escape closes the menu and returns focus');
      assert.equal(await components.isVisible(), false);
      await page.keyboard.press('Space');
      await components.press('Enter');
      assert.equal(new URL(page.url()).pathname, '/docs/learn/components');
      await goto('/docs/learn/signals');
    } else {
      assert.equal(await menu.isVisible(), false, 'desktop keeps the inline links');
      assert(await header.getByRole('link', { name: 'Reference', exact: true }).isVisible());
      assert(await page.locator('.sidebar').isVisible());
    }

    await search.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Search docs' });
    const input = dialog.getByRole('searchbox', { name: 'Search docs' });
    const close = dialog.getByRole('button', { name: 'Close search' });
    assert(await focused(input), 'the search field receives initial focus');
    await page.keyboard.press('Shift+Tab');
    assert(await focused(close), 'backward Tab wraps when there are no results');
    await page.keyboard.press('Tab');
    assert(await focused(input), 'forward Tab wraps when there are no results');

    await input.fill('signals');
    const results = dialog.getByRole('link');
    await results.first().waitFor();
    const last = results.last();
    await page.keyboard.press('Shift+Tab');
    assert(await focused(last), 'backward Tab wraps to the last result');
    await page.locator('nav .logo').evaluate(el => el.focus());
    assert(await focused(last), 'the background is inert while search is open');
    await page.keyboard.press('Tab');
    assert(await focused(input), 'forward Tab wraps from the last result');
    await closes(dialog, () => page.keyboard.press('Escape'));
    await page.waitForFunction(() => document.activeElement?.matches('.search-placeholder'));
    assert(await focused(search), 'Escape restores focus to the search button');

    const logo = header.getByRole('link', { name: /^What / });
    await logo.focus();
    await page.keyboard.press('/');
    assert(await focused(input), 'the slash shortcut still opens search');
    await closes(dialog, () => close.press('Enter'));
    await page.waitForFunction(() => document.activeElement?.matches('.logo'));
    assert(await focused(logo), 'the close button restores focus to the shortcut origin');
    console.log(`Mobile and keyboard contracts passed at ${width}px`);
  }

  await page.setViewportSize({ width: 390, height: 900 });
  await goto('/docs');
  const header = page.getByRole('navigation', { name: 'Documentation' });
  await header.getByText('Docs menu', { exact: true }).press('Enter');
  assert(await header.getByRole('link', { name: 'Reference', exact: true }).isVisible(),
    'the docs landing page also has a mobile menu');

  const search = header.getByRole('button', { name: 'Search docs' });
  await search.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Search docs' });
  const input = dialog.getByRole('searchbox');
  await input.fill('signals');
  const links = dialog.getByRole('link');
  await links.nth(1).waitFor();
  const target = await links.nth(1).getAttribute('href');
  await input.press('ArrowDown');
  await input.press('Enter');
  await page.waitForURL(url => url.pathname === target);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
