// Programs that use none of the React shapes the compiler lowers for React
// habits (a branch a component returns, a JSX helper handed props, a
// useEffect cleanup that reads props or state, a static XLink attribute):
// the krausest What apps, the compiler's fixture apps and a generated module
// of the reactivity oracle. unchanged-output.test.js compiles each one in
// every mode and compares the output, byte for byte, with what the compiler
// emitted before those lowerings existed (4c10ba18).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRandom, generateCase, moduleSource } from './reactivity-oracle.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

const FILES = [
  'benchmark/krausest/frameworks/what/main.jsx',
  'benchmark/krausest/frameworks/what-rows/main.jsx',
  'benchmark/krausest/submission/src/main.jsx',
  'benchmark/size/apps/what/hello.jsx',
  'benchmark/size/apps/what/todo.jsx',
  'benchmark/ssr/frameworks/whatc/app.jsx',
  'benchmark/ssr/frameworks/whatc/cards.jsx',
  'benchmark/ssr/frameworks/whatc/page.jsx',
  'packages/compiler/test/fixtures/inner-html-app.jsx',
];

export const MODES = {
  dom: {},
  production: { production: true },
  hydratable: { pluginOptions: { hydratable: true } },
  dev: { pluginOptions: { devMetadata: true, projectRoot: '/proj' } },
  ssr: { pluginOptions: { generate: 'ssr' } },
};

/** Every program of the corpus, as { name, filename, source }. */
export function corpus() {
  const programs = FILES.map((file) => ({ name: file, filename: `/proj/${file}`, source: readFileSync(path.join(ROOT, file), 'utf8') }));
  const g = makeRandom(1123);
  const cases = Array.from({ length: 40 }, (_, i) => generateCase(g, i));
  programs.push({ name: 'reactivity-oracle (seed 1123, 40 cases)', filename: '/proj/src/oracle.jsx', source: moduleSource(cases, false) });
  return programs;
}
