// `what build`'s minifier: its output must parse to the same program as its
// input, for the runtime files every build minifies and for code written to
// trip a scanner (a regular expression after `)`, comment-like text in strings,
// templates and regular expressions), and it must take time linear in the size
// of a file.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { parseSync } from '@babel/core';

import { minifyJS } from '../src/cli.js';

const repoRoot = resolve(import.meta.dirname, '../../..');

const POSITION_KEYS = new Set(['start', 'end', 'loc', 'range', 'extra', 'comments', 'leadingComments', 'trailingComments', 'innerComments']);

function program(code) {
  let error;
  for (const sourceType of ['module', 'script']) {
    try {
      const ast = parseSync(code, {
        configFile: false,
        babelrc: false,
        sourceType,
        parserOpts: { allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true },
      });
      return JSON.stringify(ast.program, (key, value) => (POSITION_KEYS.has(key) ? undefined : value));
    } catch (e) {
      error = e;
    }
  }
  throw error;
}

function assertSameProgram(code, label) {
  const out = minifyJS(code);
  let minified;
  try {
    minified = program(out);
  } catch (e) {
    assert.fail(`${label}: the minified code does not parse (${e.message})\n  in : ${JSON.stringify(code)}\n  out: ${JSON.stringify(out)}`);
  }
  assert.equal(minified, program(code), `${label}: the minified code is a different program\n  in : ${JSON.stringify(code)}\n  out: ${JSON.stringify(out)}`);
}

const ADVERSARIAL = {
  'regex after an if head, holding //': "if (ok) /^https?:\\/\\//.test(url) && go();\nconst after = 1;",
  'regex after an if head, holding a backtick, then a template with //': "if (ok) /`/.test(s);\nconst url = `http://example.com/${path}`;",
  'regex after while, for and with heads': 'while (a) /x\\/\\/y/.test(s);\nfor (let i = 0; i < 1; i++) /`/.test(s);\nconst u = `a // b`;',
  'regex after an else-less if inside a block': 'function f(s) { if (s) /'+"'"+'/.test(s); return `//`; }',
  'for-await, including a comment in the head': 'async function f(xs) { for /* head */ await (const x of xs) /[//]/.test(x); return 42; }',
  'regex after nested if and while heads': 'if (ok()) while (ready()) /[//]/.test(next());',
  'regex after with and a labelled statement': 'with (value) label: /[//]/.test(text);',
  'regex after case and default': 'switch (x) { case /[//]/.source: /[//]/.test(x); break; default: /[//]/.test(""); }',
  'regex in an arrow body and after typeof and void': 'const f = () => /[//]/; typeof /[//]/; void /[//]/;',
  'regex after yield and await': 'async function* f() { yield /[//]/; await /[//]/; }',
  'regex after a statement block, then division after an object': 'if (ok) {} /[//]/.test(x); const n = { valueOf: () => 8 } / 2 / 2;',
  'division after a keyword member, followed by a regex': 'const n = obj.await / /[//]/.source.length;',
  'division followed by regex after postfix increment': 'const n = i++ / /[//]/.source.length;',
  'division followed by regex after a function expression': 'const n = function () {} / /[//]/.source.length;',
  'division after a call closing paren': 'const d = f(a) / 2 / g(b); // tail',
  'division after a property named if': 'const p = obj.if(a) / 2 / 1;',
  'division after ++': 'let i = 4; const x = i++ / 2 / 1; // tail',
  'nested templates with comment-like text': 'const t = `a ${ `b ${ c } /* x */ d` } e // not a comment`;',
  'string with comment-like text': 'const s = "/* not */ // nor"; const q = \'//\' + "/*";',
  'regex char classes with slash and star': 'const r = /[/*]/g, q = /\\/*/, w = /[\\]/]/;',
  'return then comment then regex': 'function f(y) { return /* c */ /x/.test(y); }',
  'division around comments': 'const z = a /* a */ / b / /* b */ c;',
  'template expr with string braces': "const u = `${'}'}${\"{\"}`;",
  'template expr with object braces': 'const v = `${ { a: 1 }.a } and ${ ({ b: { c: 2 } }).b.c }`;',
  'template expr with regex holding a brace': 'const w = `${ /}/.source }`;',
  'regex after keywords': 'function g(a) { if (a) return /a/; else throw /b/; } const t = typeof /c/; for (const m of /d/g[Symbol.split]("x")) {}',
  'division after property named like a keyword': 'const k = obj.return / 2 / obj.in;',
  'division after a keyword-named property, then a quote': "const k2 = obj.return / 2; const s2 = '/';",
  'block comment with newline keeps ASI': 'function h() { return /*\n*/ 42; }\nlet a = b /*\n*/ ++c;',
  ...Object.fromEntries(
    ['\r', '\u2028', '\u2029', '\r\n'].map((newline) => [
      `ASI in a block comment with ${JSON.stringify(newline)}`,
      `function f() { return /*${newline}*/ 42; } let a = b /*${newline}*/ ++c;`,
    ]),
  ),
  'bare CR ends a line comment': 'let a = 1; // line comment\r a++;',
  'comment separates a decimal literal from a member access': 'const s = 42/**/.toString();',
  'comment separates division from a regex': 'const n = x // comment\n / /* block */ /[//]/.source.length;',
  'string line continuation': "const lc = 'abc\\\n   def';",
  'string line continuation, CRLF': "const lc = 'abc\\\r\n   def';\r\nconst n = 1;",
  'template with CRLF': 'const t = `line1\r\n    line2`;\r\n',
  'trailing whitespace before a newline and at the end': 'const a = 1;   \t\nconst b = 2;  \r\n  ',
  'hashbang': '#!/usr/bin/env node\nconsole.log(1 / 2);',
  'regex after }': 'function f() {}\n/foo/.test("foo");',
  'regex after =>': 'const re = () => /x/g;',
  'adjacent minus across comments': 'const neg = a/**/-/**/-b;',
  'adjacent plus across comments': 'const pos = a/**/+/**/+b;',
  'comment between word tokens': 'const typeofx = typeof/**/x;',
  'division then line comment with quote': "const r2 = a / b; // it's fine\nconst r3 = c;",
  'regex with quote after paren': "if (s) /'/.test(s);\nconst q2 = 'x'; // it's",
};

for (const [name, code] of Object.entries(ADVERSARIAL)) {
  test(`minifyJS keeps the program: ${name}`, () => assertSameProgram(code, name));
}

test('minifyJS keeps a regular expression after a statement head as written', () => {
  assert.equal(
    minifyJS("if (ok) /^https?:\\/\\//.test(url) && go();\nconst after = 1;"),
    "if (ok) /^https?:\\/\\//.test(url) && go();\nconst after = 1;",
  );
  assert.equal(
    minifyJS('if (ok) /`/.test(s); // c\nconst url = `http://example.com/${path}`;'),
    'if (ok) /`/.test(s);\nconst url = `http://example.com/${path}`;',
  );
});

test('minifyJS drops each line\'s trailing whitespace', () => {
  assert.equal(minifyJS('a(); \t\n  b();  // c\r\n\n c(); '), 'a();\nb();\nc();');
});

function jsFiles(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    if (statSync(file).isDirectory()) jsFiles(file, out);
    else if (name.endsWith('.js')) out.push(file);
  }
  return out;
}

// The files `what build` copies into dist/@what/ and minifies.
test('minifyJS keeps the program of every runtime file a build minifies', () => {
  const files = ['core', 'router', 'server'].flatMap((pkg) => jsFiles(join(repoRoot, 'packages', pkg, 'src')));
  assert.ok(files.length > 40, `found only ${files.length} runtime files`);
  for (const file of files) assertSameProgram(readFileSync(file, 'utf8'), file.slice(repoRoot.length + 1));
});

// A scan that rescans its output at each line takes over half a minute here.
// Use a valid program and measure CPU time so unrelated load does not affect the bound.
test('minifyJS takes time linear in the size of a file', () => {
  const code = '  {let val = compute(items[index], options.scale) / total;} // a comment\n'.repeat(42_000);
  assert.ok(code.length >= 3e6);
  const start = process.cpuUsage();
  const out = minifyJS(code);
  const { user, system } = process.cpuUsage(start);
  const ms = (user + system) / 1000;
  assert.equal(out.split('\n').length, 42_000);
  assert.ok(ms < 3000, `minifying 3 MB took ${ms.toFixed(0)} ms`);
});
