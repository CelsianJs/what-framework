import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repo = fileURLToPath(new URL('../../', import.meta.url));

export function packPackages(tarDir, names) {
  return Object.fromEntries(names.map(name => {
    const dir = resolve(repo, 'packages', name);
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const output = execFileSync('npm', [
      'pack', dir, '--pack-destination', tarDir, '--ignore-scripts', '--silent',
    ], { encoding: 'utf8', timeout: 30000 });
    return [manifest.name, 'file:' + join(tarDir, output.trim())];
  }));
}

export function installPacked(app, { offline = true, timeout = 30000 } = {}) {
  execFileSync(
    'npm',
    ['install', offline ? '--offline' : '--prefer-offline', '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false'],
    { cwd: app, encoding: 'utf8', timeout },
  );
}
