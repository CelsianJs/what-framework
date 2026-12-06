// What docs-site/llms-full.txt tells an agent about each diagnostic code must
// agree with the catalogue that ships (packages/what/diagnostics.json): a code
// it calls undetected that the runtime reports sends the agent looking for a
// cause it will never be shown, and a message it quotes that the runtime
// never prints cannot be searched for.

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const llms = readFileSync(new URL('../../../docs-site/llms-full.txt', import.meta.url), 'utf8');
const { codes } = JSON.parse(readFileSync(new URL('../../../packages/what/diagnostics.json', import.meta.url), 'utf8'));
const byCode = new Map((Array.isArray(codes) ? codes : Object.values(codes)).map((c) => [c.code, c]));

test('no code the runtime reports is called undetected', () => {
  const wrong = [];
  // Each `### ERR_X` section, and every sentence that names codes and says
  // they have no detector.
  for (const [, code, body] of llms.matchAll(/^### (ERR_[A-Z0-9_]+)[^\n]*\n([\s\S]*?)(?=^### |^## |^---)/gm)) {
    if (/NOT DETECTED|not detected|no detector/.test(body) && byCode.get(code)?.detects?.length) wrong.push(`${code}: its section says it is not detected`);
  }
  for (const [sentence] of llms.matchAll(/[^.]*\bno detector\b[^.]*\./g)) {
    for (const [code] of sentence.matchAll(/ERR_[A-Z0-9_]+/g)) {
      if (byCode.get(code)?.detects?.length) wrong.push(`${code}: "${sentence.trim().replace(/\s+/g, ' ')}"`);
    }
  }
  assert.deepEqual(wrong, []);
});

test('every message quoted as the runtime\'s own output is one the runtime prints', () => {
  // `[what] …` in backticks is presented as console output. Its text, up to
  // the first placeholder-like part, must be in a package's source or in a
  // catalogue template.
  const sources = readdirSync(new URL('../../../packages/', import.meta.url))
    .flatMap((pkg) => {
      const dir = new URL(`../../../packages/${pkg}/src/`, import.meta.url);
      try {
        return readdirSync(dir, { recursive: true }).filter((f) => /\.[cm]?jsx?$/.test(f)).map((f) => readFileSync(new URL(f, dir), 'utf8'));
      } catch {
        return [];
      }
    })
    .join('\n');
  const triggers = [...byCode.values()].map((c) => String(c.trigger ?? ''));
  const quoted = [...llms.matchAll(/`\[what\] ([^`]+)`/g)].map(([, text]) => text.split(/[<{…]|\.\.\./)[0].trim());
  assert.ok(quoted.length > 0, 'the guide quotes at least one runtime message');
  const unknown = quoted.filter((text) => !sources.includes(text) && !triggers.some((t) => t.includes(text)));
  assert.deepEqual(unknown, []);
});
