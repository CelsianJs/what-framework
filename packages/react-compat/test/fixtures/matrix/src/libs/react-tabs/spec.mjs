async function selected(t, index) {
  const tabs = t.page.getByRole('tab');
  await t.until(
    () => tabs.evaluateAll((elements) => elements.map((el) => el.getAttribute('aria-selected')).join(',')),
    (value) => value === (index === 0 ? 'true,false' : 'false,true'),
    'only the active tab is selected',
  );
  const tab = tabs.nth(index);
  const panel = t.page.getByRole('tabpanel').filter({ hasText: index === 0 ? 'First panel' : 'Second panel' });
  await t.until(async () => {
    const tabId = await tab.getAttribute('id');
    const panelId = await panel.getAttribute('id');
    return tabId !== null && panelId !== null && tabId !== 'tabnull'
      && await tab.getAttribute('aria-controls') === panelId
      && await panel.getAttribute('aria-labelledby') === tabId;
  }, Boolean, 'the selected tab and panel have matching ARIA ids');
}

export default {
  packages: ['react-tabs'],
  exercised: 'Default selection, click selection, ARIA selection and tab/panel linkage',
  async run(t) {
    await t.step('the first tab is selected and linked to its panel', () => selected(t, 0));
    await t.step('click selects the second tab and links its panel', async () => {
      await t.page.getByRole('tab', { name: 'Second tab' }).click();
      await selected(t, 1);
    });
  },
};
