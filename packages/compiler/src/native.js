/**
 * Optional native Rust/OXC compiler backend loader for `what-compiler`.
 *
 * Returns null when `WHAT_COMPILER_JS=1`, when the platform binary is absent,
 * or when loading fails, so callers fall back transparently to Babel.
 */

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** @type {{ compile: Function, compileBatch?: Function } | null | undefined} */
let cachedAddon;

function platformTriple() {
  return `${process.platform}-${process.arch}`;
}

/**
 * Loads the native compiler addon once per process, or returns null.
 * @returns {{ compile: Function, compileBatch?: Function } | null}
 */
export function loadNativeCompiler() {
  if (cachedAddon !== undefined) return cachedAddon;
  const triple = platformTriple();
  const pkgRoot = path.resolve(HERE, '..');
  const candidates = [
    path.join(pkgRoot, 'native', `what-compiler.${triple}.node`),
    path.join(pkgRoot, '..', 'compiler-native', `what-compiler-native.${triple}.node`),
    path.join(pkgRoot, '..', 'compiler-native', 'target', 'release', 'libwhat_compiler_native.so'),
    path.join(pkgRoot, '..', 'compiler-native', 'target', 'release', 'libwhat_compiler_native.dylib'),
    path.join(pkgRoot, '..', 'compiler-native', 'target', 'release', 'what_compiler_native.dll'),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const addon = require(candidate);
      if (addon && typeof addon.compile === 'function') {
        cachedAddon = addon;
        return addon;
      }
    } catch {
      // Incompatible Node ABI or platform binary; try next candidate or fall back to JS.
    }
  }
  try {
    const optionalPkg = 'what-compiler-native';
    const pkg = require(optionalPkg);
    if (pkg && typeof pkg.compile === 'function') {
      cachedAddon = pkg;
      return pkg;
    }
  } catch {
    // Optional package not installed.
  }
  cachedAddon = null;
  return null;
}

/**
 * Compiles one module natively when available and supported, or returns null
 * to signal Babel fallback.
 *
 * @param {string} code
 * @param {{
 *   filename: string,
 *   generate: 'dom' | 'ssr',
 *   hydratable: boolean,
 *   production: boolean,
 *   devMetadata: boolean,
 *   autoSelector: boolean,
 *   sourceMaps: boolean,
 *   frameworkFile: boolean,
 * }} options
 * @returns {{ code: string, map: any, metadata: { whatBuildsDom: boolean, whatAutoSelectors: any[] } } | null}
 */
export function compileNative(code, options) {
  if (process.env.WHAT_COMPILER_JS === '1') return null;
  const addon = loadNativeCompiler();
  if (!addon) return null;
  const result = addon.compile(code, options);
  if (!result || !result.handled || typeof result.code !== 'string') {
    return null;
  }
  let map = null;
  if (options.sourceMaps && typeof result.map === 'string') {
    map = JSON.parse(result.map);
  }
  return {
    code: result.code,
    map,
    metadata: {
      whatBuildsDom: Boolean(result.whatBuildsDom),
      whatAutoSelectors: Array.isArray(result.autoSelectors) ? result.autoSelectors : [],
    },
  };
}
