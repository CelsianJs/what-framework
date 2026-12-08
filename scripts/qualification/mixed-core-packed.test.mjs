import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { installPacked, packPackages } from './pack.mjs';

const require = createRequire(import.meta.url);
const serverPkg = JSON.parse(readFileSync(new URL('../../packages/server/package.json', import.meta.url), 'utf8'));
const corePkg = JSON.parse(readFileSync(new URL('../../packages/core/package.json', import.meta.url), 'utf8'));
const floorMatch = String(serverPkg.peerDependencies?.['what-core'] || '').match(/(\d+\.\d+\.\d+)/);
const floor = floorMatch ? floorMatch[1] : corePkg.version;
const eslintVersion = require('eslint/package.json').version;
const consumer = new URL('./fixtures/mixed-core-consumer.mjs', import.meta.url);

function isVersionPublishedOnNpm(name, version) {
  try {
    const out = execFileSync('npm', ['view', `${name}@${version}`, 'version', '--prefer-offline'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 30_000,
    }).trim();
    return out === version;
  } catch {
    return false;
  }
}

test('packed server and lint plugin work with released minimum and matching core', async (t) => {
  const work = mkdtempSync(join(tmpdir(), 'what-mixed-core-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const current = mkdirSync(join(work, 'current'), { recursive: true });
  const released = mkdirSync(join(work, 'released'), { recursive: true });
  const packs = packPackages(current, ['core', 'router', 'server', 'eslint-plugin']);

  const coreSets = {};
  const floorPublished = floor !== corePkg.version || isVersionPublishedOnNpm('what-core', floor);
  if (floorPublished) {
    execFileSync('npm', [
      'pack', `what-core@${floor}`, `what-router@${floor}`, '--pack-destination', released,
      '--ignore-scripts', '--prefer-offline', '--silent',
    ], { timeout: 60_000, stdio: 'inherit' });
    coreSets['released minimum'] = {
      'what-core': `file:${join(released, `what-core-${floor}.tgz`)}`,
      'what-router': `file:${join(released, `what-router-${floor}.tgz`)}`,
    };
  }
  coreSets['matching workspace'] = {
    'what-core': packs['what-core'],
    'what-router': packs['what-router'],
  };

  for (const [label, cores] of Object.entries(coreSets)) {
    await t.test(label, () => {
      const app = mkdtempSync(join(work, 'consumer-'));
      writeFileSync(join(app, 'package.json'), JSON.stringify({
        private: true, type: 'module',
        dependencies: {
          'what-server': packs['what-server'],
          'eslint-plugin-what': packs['eslint-plugin-what'],
          ...cores,
          eslint: eslintVersion,
        },
      }));
      installPacked(app, { offline: false, timeout: 120_000 });
      // The fixture must resolve packages from the consumer's installation.
      const entry = join(app, 'consumer.mjs');
      writeFileSync(entry, readFileSync(consumer));
      const env = { ...process.env };
      // The child is a standalone test run, with its own reporter and exit status.
      delete env.NODE_TEST_CONTEXT;
      for (const args of [[], ['--conditions=production']]) {
        execFileSync(process.execPath, [...args, '--test', entry], { cwd: app, env, stdio: 'inherit', timeout: 15_000 });
      }
    });
  }
});
