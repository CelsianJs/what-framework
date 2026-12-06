// Run against a local production preview after npm run build.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

const base = process.argv[2] || 'http://127.0.0.1:4173';
const browser = await chromium.launch();

try {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);

  const header = page.getByRole('banner');
  const example = header.getByRole('combobox', { name: 'Example' });
  const actions = [
    header.getByRole('button', { name: 'Run', exact: true }),
    header.getByRole('button', { name: 'Reset', exact: true }),
    header.getByRole('button', { name: 'Share', exact: true }),
    header.getByRole('link', { name: 'Documentation' }),
    header.getByRole('link', { name: 'GitHub Repository' }),
    header.getByRole('button', { name: 'Toggle theme' }),
  ];
  const [run, reset, share, , , theme] = actions;
  const editor = page.getByRole('textbox', { name: 'Code editor' });
  const compiled = page.getByRole('button', { name: 'Compiled output' });
  const focused = locator => locator.evaluate(el => el === document.activeElement);

  for (const width of [320, 375, 768, 1280]) {
    await page.setViewportSize({ width, height: 760 });
    await page.goto(base);
    await editor.waitFor();
    await page.evaluate(() => document.fonts.ready);
    assert.equal(await page.locator('header').evaluate(el => el.scrollWidth), width);

    for (const control of [example, ...actions]) {
      const box = await control.boundingBox();
      assert(box && box.x >= 0 && box.x + box.width <= width,
        `header control fits at ${width}px`);
      await page.keyboard.press('Tab');
      assert(await focused(control), `header tab order at ${width}px`);
    }

    await compiled.focus();
    await page.keyboard.press('Tab');
    assert(await focused(editor), 'Tab enters the editor');

    const before = await editor.textContent();
    await page.keyboard.press('Tab');
    assert.equal(await focused(editor), false, 'Tab leaves the editor');
    assert.equal(await editor.textContent(), before, 'Tab does not indent the code');

    await editor.focus();
    await page.keyboard.press('Shift+Tab');
    assert(await focused(compiled), 'Shift+Tab leaves the editor in reverse');
    assert.equal(await editor.textContent(), before, 'Shift+Tab does not outdent the code');

    console.log(`Header layout and keyboard traversal passed at ${width}px`);
  }

  await page.setViewportSize({ width: 320, height: 760 });
  await page.goto(base);
  const preview = page.locator('#preview-container iframe');
  await preview.waitFor();
  const firstFrame = await preview.elementHandle();
  await run.press('Enter');
  await firstFrame.waitForElementState('hidden');

  await editor.press('Control+Home');
  await page.keyboard.insertText('// keyboard edit\n');
  await page.waitForFunction(() => document.querySelector('.cm-content')?.textContent.includes('// keyboard edit'));
  await reset.press('Space');
  await page.waitForFunction(() => !document.querySelector('.cm-content')?.textContent.includes('// keyboard edit'));

  await share.press('Enter');
  await header.getByRole('button', { name: 'Copied!' }).waitFor();
  assert.match(await page.evaluate(() => navigator.clipboard.readText()), /^http/);

  const previousTheme = await page.locator('html').getAttribute('data-theme');
  await theme.press('Space');
  assert.notEqual(await page.locator('html').getAttribute('data-theme'), previousTheme);
  await editor.focus();
  await page.keyboard.press('Shift+Tab');
  assert(await focused(compiled), 'the recreated editor still allows keyboard exit');
  console.log('Run, Reset, Share, and theme actions passed with keyboard activation');
} finally {
  await browser.close();
}
