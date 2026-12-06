// what_page_map's page side: maxElements bounds the whole answer, split
// evenly across landmarks, interactive elements, headings and components.

import { it } from 'node:test';
import assert from 'node:assert/strict';
import { installDOM } from '../../../test-utils/dom.js';

installDOM('<!DOCTYPE html><html><body></body></html>');
const { handleExtendedCommand } = await import('../src/client-commands.js');

// jsdom lays nothing out; every element gets a box so none is skipped as hidden.
window.Element.prototype.getBoundingClientRect = () => ({ x: 0, y: 0, width: 10, height: 10, top: 0, left: 0, right: 10, bottom: 10 });
document.body.innerHTML = Array.from({ length: 80 }, (_, i) => `<section><h2>Heading ${i}</h2><button>Button ${i}</button></section>`).join('');
const components = new Map(Array.from({ length: 80 }, (_, i) => [i + 1, { name: `Row${i}` }]));
const devtools = { _registries: { components, signals: new Map() } };
const pageMap = (args) => handleExtendedCommand('page-map', args, devtools);

it('maxElements bounds the total and gives each kind an equal share', async () => {
  const small = await pageMap({ maxElements: 8 });
  assert.equal(small.totalElements, 8);
  for (const kind of ['landmarks', 'interactives', 'headings', 'components']) assert.equal(small[kind].length, 2, kind);

  const big = await pageMap({ maxElements: 1000 });
  assert.equal(big.headings.length, 80, 'a large budget lists everything there is');

  const standard = await pageMap({});
  for (const kind of ['landmarks', 'interactives', 'headings', 'components']) assert.equal(standard[kind].length, 50, kind);
});
