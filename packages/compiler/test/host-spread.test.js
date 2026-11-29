// what-react's translate mode writes a spread on a host element as
// `{..._$hostProps(x)}` (react-compat translated.js), so the element gets the
// props by React's rules for a host element. The compiler compiles it as the
// spread of its argument (common.js unwrapHostSpreads): whether the spread is
// read again, the children it places and the props it keeps live are the
// argument's, and only the value the element is handed goes through the call.
// Each case compiles both spellings and compares them with the call taken out.
// Run: node --test packages/compiler/test/host-spread.test.js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transformSync } from '@babel/core';
import babelPlugin from '../src/babel-plugin.js';

const IMPORT = "import { _$hostProps as _hostProps } from 'what-react/translated';\n";

const babel = (code, plugins, parserPlugins = ['jsx']) => transformSync(code, {
  filename: '/app/App.jsx', configFile: false, babelrc: false, parserOpts: { plugins: parserPlugins }, plugins,
}).code;

// Each call `$(x)` (`$(x, true)` in SVG) as the spread of `x` (`wrap`
// false), or written through the call (`_hostProps(x)`).
const spell = (wrap) => ({ types: t }) => ({
  visitor: {
    CallExpression(p) {
      if (!t.isIdentifier(p.node.callee, { name: '$' })) return;
      if (wrap) p.node.callee = t.identifier('_hostProps');
      else p.replaceWith(p.node.arguments[0]);
    },
  },
});

// The compiled module with each `_hostProps(x, …)` call taken out (as `x`).
const unwrapped = ({ types: t }) => ({
  visitor: {
    CallExpression: {
      exit(p) {
        if (t.isIdentifier(p.node.callee, { name: '_hostProps' })) p.replaceWith(p.node.arguments[0]);
      },
    },
  },
});

const compile = (code, options) => babel(code, [[babelPlugin, { production: true, ...options }]]);

const SPREADS = [
  ['a rest of the props', 'function A({ x, ...rest }) { return <div {...$(rest)} />; }'],
  ['the props, with an attribute after', 'function A(props) { return <a {...$(props)} href="/x" />; }'],
  ['an attribute before: one merge', 'function A({ x, ...rest }) { return <button className={x} {...$(rest)} />; }'],
  ['two spreads', 'function A({ a, b }) { return <div {...$(a)} {...$(b)} />; }'],
  ['a member chain, read again', 'function A(props) { return <div {...$(props.attrs)} />; }'],
  ['a call that reads a prop', 'function A(props) { return <input {...$(pick(props.kind))} />; }'],
  ['a literal', 'function A() { return <div {...$({ style: { width: 20 } })} />; }'],
  ['a field', 'function A({ label, ...rest }) { return <label>{label}<input {...$(rest)} /></label>; }'],
  ['a row of a list', 'function A(props) { return <ul>{props.items.map((item) => <li key={item.id} {...$(item)} />)}</ul>; }'],
  ['an SVG element', 'function A(props) { return <svg><circle {...$(props, true)} /></svg>; }'],
];

for (const [name, source] of SPREADS) {
  for (const options of [{}, { hydratable: true }, { generate: 'ssr' }]) {
    test(`${name} compiles as its argument's spread (${JSON.stringify(options)})`, () => {
      const plain = compile(babel(IMPORT + source, [spell(false)]), options);
      const wrapped = compile(babel(IMPORT + source, [spell(true)]), options);
      assert.match(wrapped, /_hostProps\(/, 'the element is handed the call');
      assert.equal(babel(wrapped, [unwrapped], []), babel(plain, [], []));
    });
  }
}

test('only what-react/translated\'s _$hostProps is taken for it', () => {
  const other = "import { _$hostProps as _hostProps } from './mine.js';\nfunction A({ x, ...rest }) { return <div {..._hostProps(rest)} />; }\n";
  // A call of anything else is a call: read again, and its children not placed.
  assert.doesNotMatch(compile(other, {}), /_\$place\(rest/);
});
