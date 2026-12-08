/**
 * ESM loader for the native Rust/OXC `what-compiler-native` NAPI addon.
 * Returns null from loadNativeCompiler() if no binary is built for the current platform.
 */

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));

/** @type {any | null | undefined} */
let cached;

function platformBinaryName() {
  return `what-compiler-native.${process.platform}-${process.arch}.node`;
}

function loadAddonFile(file) {
  if (file.endsWith('.node')) {
    return require(file);
  }
  const mod = { exports: {} };
  process.dlopen(mod, file);
  return mod.exports;
}

/**
 * Loads the compiled NAPI binary for the current platform, or null if absent.
 * @returns {{ compile: Function, compileBatch: Function } | null}
 */
export function loadNativeCompiler() {
  if (cached !== undefined) return cached;
  const candidates = [
    path.join(HERE, platformBinaryName()),
    path.join(HERE, 'target', 'release', 'libwhat_compiler_native.so'),
    path.join(HERE, 'target', 'release', 'libwhat_compiler_native.dylib'),
    path.join(HERE, 'target', 'release', 'what_compiler_native.dll'),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const addon = loadAddonFile(file);
      if (addon && typeof addon.compile === 'function') {
        cached = addon;
        return cached;
      }
    } catch {
      // Incompatible ABI or architecture; try next candidate or fall back to JS.
    }
  }
  cached = null;
  return null;
}

/**
 * @param {string} code
 * @param {object} [options]
 */
export function compile(code, options) {
  const addon = loadNativeCompiler();
  if (!addon) {
    return {
      handled: false,
      reason: 'native_binary_unavailable',
      code: null,
      map: null,
      whatBuildsDom: false,
      autoSelectors: [],
    };
  }
  return addon.compile(code, options);
}

/**
 * @param {{ code: string, filename: string }[]} inputs
 * @param {object} [options]
 */
export function compileBatch(inputs, options) {
  const addon = loadNativeCompiler();
  if (!addon) {
    return inputs.map(() => ({
      handled: false,
      reason: 'native_binary_unavailable',
      code: null,
      map: null,
      whatBuildsDom: false,
      autoSelectors: [],
    }));
  }
  return addon.compileBatch(inputs, options);
}
