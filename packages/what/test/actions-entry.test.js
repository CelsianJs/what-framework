// what-framework/actions: the client-safe part of what-framework/server.
//
// 1. Its module graph is the action registry, <Form> and what they import: no
//    renderer, stream, adapter or Node builtin, in source and in the
//    production build. A page that imports it loads only those modules.
// 2. It is the same what-server instance as what-framework/server: an action
//    registered through one entry is found through the other, in source and
//    under --conditions=production (how the full-stack template's server runs).

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { build } from 'esbuild';

const repoRoot = resolve(import.meta.dirname, '../../..');
const built = existsSync(resolve(import.meta.dirname, '../dist/actions.min.js'));

// The what-server modules the entry may reach, by name without extension.
const CLIENT_SERVER_MODULES = ['actions', 'fields', 'form', 'revalidation-registry'];

describe('what-framework/actions module graph', () => {
  for (const { label, conditions } of [
    { label: 'source', conditions: ['browser'] },
    { label: 'production', conditions: ['browser', 'production'] },
  ]) it(`reaches only ${CLIENT_SERVER_MODULES.join(', ')} of what-server (${label})`, async (t) => {
    if (label === 'production' && !built) return t.skip('dist/ not built; run npm run build');
    const result = await build({
      stdin: {
        contents: "export { action, revalidatePath, Form, ACTION_ENDPOINT } from 'what-framework/actions';",
        resolveDir: repoRoot,
        sourcefile: 'client-page.js',
      },
      bundle: true,
      platform: 'browser',
      format: 'esm',
      conditions,
      metafile: true,
      write: false,
      logLevel: 'silent',
    });
    const inputs = Object.keys(result.metafile.inputs).map((input) => relative(repoRoot, resolve(repoRoot, input)));
    const server = inputs
      .filter((input) => input.startsWith('packages/server/'))
      .map((input) => input.replace(/^packages\/server\/(?:src|dist)\//, '').replace(/(?:\.min)?\.js$/, ''))
      .sort();
    assert.deepEqual(server, CLIENT_SERVER_MODULES, `what-server modules reached:\n${inputs.join('\n')}`);
    assert.equal(inputs.some((input) => input.startsWith('node:')), false, inputs.join('\n'));
  });
});

const SAME_INSTANCE = `
  const { action } = await import('what-framework/actions');
  const server = await import('what-framework/server');
  const save = action(async () => 'saved', { id: 'actions-entry-same-instance' });
  if (save._actionId !== 'actions-entry-same-instance') throw new Error('action() ignored its id: ' + save._actionId);
  process.stdout.write(JSON.stringify(server.getRegisteredActions().includes(save._actionId)));
`;

describe('what-framework/actions and what-framework/server share one action registry', () => {
  for (const { label, args } of [
    { label: 'source', args: [] },
    { label: 'production', args: ['--conditions=production'] },
  ]) it(`an action registered through it is found through what-framework/server (${label})`, (t) => {
    if (label === 'production' && !built) return t.skip('dist/ not built; run npm run build');
    const child = spawnSync(process.execPath, [...args, '--input-type=module', '-e', SAME_INSTANCE], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: { ...process.env, NODE_ENV: label === 'production' ? 'production' : 'development' },
    });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, 'true');
  });
});
