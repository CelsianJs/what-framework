// Run one spec's checks: `node run-one.mjs [--what-react] ink.mjs`. Packages
// resolve as a bundler resolves them (resolve-module.mjs); with
// --what-react, react, react-dom and react-reconciler are what-react's
// (../../_helpers/react-alias-loader.mjs).
import { register } from 'node:module';

const whatReact = process.argv.includes('--what-react');
const file = process.argv.slice(2).find((arg) => !arg.startsWith('--'));
register('./resolve-module.mjs', import.meta.url);
if (whatReact) register('../../_helpers/react-alias-loader.mjs', import.meta.url);
const React = (await import('react')).default;
if ((React.version === '18.3.1') !== whatReact) throw new Error(`expected ${whatReact ? 'what-react' : 'React'}, got react ${React.version}`);
const { run } = await import(new URL(file, import.meta.url).href);
let failed = 0;
await run(async (name, fn) => {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}\n${String((error && error.stack) || error).split('\n').slice(0, 12).map((l) => '     ' + l).join('\n')}`);
  }
});
process.exit(failed > 0 ? 1 : 0);
