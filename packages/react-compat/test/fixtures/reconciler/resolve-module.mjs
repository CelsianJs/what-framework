// Node module-customization hook: a package with no `exports` map resolves
// to its `module` build, as a bundler resolves it (Vite, in an app). Node
// alone takes `main`, a CommonJS build whose require() calls no hook sees.
import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(specifier, context);
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:') || !result.url.startsWith('file:')) return result;
  const file = fileURLToPath(result.url);
  const name = specifier.startsWith('@') ? specifier.split('/').slice(0, 2).join('/') : specifier.split('/')[0];
  if (name !== specifier) return result;
  const marker = `${path.sep}node_modules${path.sep}${name.split('/').join(path.sep)}${path.sep}`;
  const at = file.lastIndexOf(marker);
  if (at === -1) return result;
  const dir = file.slice(0, at + marker.length);
  let pkg;
  try { pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')); } catch { return result; }
  if (pkg.exports !== undefined || typeof pkg.module !== 'string') return result;
  return { url: pathToFileURL(path.join(dir, pkg.module)).href, format: 'module', shortCircuit: true };
}
