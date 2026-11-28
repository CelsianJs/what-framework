// ink in Node through ink-testing-library: a counter driven by useInput, and
// a list that grows, reorders and shrinks.
import assert from 'node:assert/strict';
import React, { useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { render } from 'ink-testing-library';

const h = React.createElement;
const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

function Counter() {
  const [count, setCount] = useState(0);
  useInput((input, key) => {
    if (input === '+' || key.upArrow) setCount((c) => c + 1);
    if (input === '-') setCount((c) => c - 1);
  });
  return h(Box, { flexDirection: 'column' }, h(Text, null, 'Count: ', count), h(Text, { color: 'green' }, count > 1 ? 'big' : 'small'));
}

function List({ items }) {
  return h(Box, { flexDirection: 'column' }, items.map((item) => h(Text, { key: item }, '- ', item)));
}

export async function run(check) {
  await check('ink counter with useInput', async () => {
    const app = render(h(Counter));
    assert.match(app.lastFrame(), /Count: 0/);
    assert.match(app.lastFrame(), /small/);
    await tick();
    app.stdin.write('+');
    await tick();
    assert.match(app.lastFrame(), /Count: 1/);
    app.stdin.write('+');
    await tick();
    assert.match(app.lastFrame(), /Count: 2\n.*big/);
    app.stdin.write('-');
    await tick();
    assert.match(app.lastFrame(), /Count: 1\n.*small/);
    app.unmount();
  });

  await check('ink list grows, reorders and shrinks', async () => {
    const app = render(h(List, { items: ['a', 'b', 'c'] }));
    assert.equal(app.lastFrame(), '- a\n- b\n- c');
    app.rerender(h(List, { items: ['c', 'a', 'd', 'b'] }));
    await tick();
    assert.equal(app.lastFrame(), '- c\n- a\n- d\n- b');
    app.rerender(h(List, { items: ['d'] }));
    await tick();
    assert.equal(app.lastFrame(), '- d');
    app.unmount();
  });
}
