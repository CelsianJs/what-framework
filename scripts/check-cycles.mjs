#!/usr/bin/env node
// Static intra-package circular import gate for packages/*/src.
// Parses every JS/JSX/MJS module with @babel/core and runs Tarjan's SCC
// algorithm per package so import cycles fail fast before reaching bundlers
// or npm consumers.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@babel/core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function listSourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) listSourceFiles(full, out);
    else if (/\.(?:js|jsx|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

export function findPackageCycles(pkgDir) {
  const srcDir = join(pkgDir, 'src');
  if (!existsSync(srcDir)) return [];

  const files = listSourceFiles(srcDir).sort();
  const fileSet = new Set(files);
  const manifestPath = join(pkgDir, 'package.json');
  const importsMap = existsSync(manifestPath)
    ? (JSON.parse(readFileSync(manifestPath, 'utf8')).imports || {})
    : {};

  /** @type {Map<string, string[]>} */
  const adj = new Map();

  for (const file of files) {
    const code = readFileSync(file, 'utf8');
    const ast = parseSync(code, {
      filename: file,
      sourceType: 'module',
      parserOpts: { plugins: ['jsx'] },
      configFile: false,
      babelrc: false,
    });
    const deps = new Set();
    for (const node of ast.program.body) {
      const isStaticEdge = node.type === 'ImportDeclaration'
        || node.type === 'ExportAllDeclaration'
        || (node.type === 'ExportNamedDeclaration' && node.source != null);
      if (!isStaticEdge || !node.source) continue;
      const spec = node.source.value;
      let target = null;
      if (spec.startsWith('.')) {
        target = resolve(dirname(file), spec);
      } else if (spec.startsWith('#') && importsMap[spec]) {
        const mapped = typeof importsMap[spec] === 'string' ? importsMap[spec] : importsMap[spec].default;
        if (mapped) target = resolve(pkgDir, mapped);
      }
      if (target && fileSet.has(target)) deps.add(target);
    }
    adj.set(file, [...deps].sort());
  }

  // Tarjan's strongly connected components algorithm.
  let nextIndex = 0;
  const indices = new Map();
  const lowlink = new Map();
  const stack = [];
  const onStack = new Set();
  const sccs = [];

  function strongConnect(v) {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) || []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v), lowlink.get(w)));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v), indices.get(w)));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const comp = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        comp.push(w);
      } while (w !== v);
      if (comp.length > 1 || (adj.get(v) || []).includes(v)) {
        sccs.push(comp.sort().map((f) => relative(srcDir, f)));
      }
    }
  }

  for (const file of files) {
    if (!indices.has(file)) strongConnect(file);
  }
  return sccs;
}

export function scanAllPackages(repoRoot = root) {
  const packagesDir = join(repoRoot, 'packages');
  const results = [];
  let packagesScanned = 0;
  for (const name of readdirSync(packagesDir).sort()) {
    const pkgDir = join(packagesDir, name);
    if (!existsSync(join(pkgDir, 'src'))) continue;
    packagesScanned += 1;
    const cycles = findPackageCycles(pkgDir);
    if (cycles.length > 0) results.push({ pkg: name, cycles });
  }
  return { packagesScanned, results };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { packagesScanned, results } = scanAllPackages(root);
  if (results.length > 0) {
    console.error('[check-cycles] FAIL: circular imports found in packages/*/src:');
    for (const { pkg, cycles } of results) {
      for (const comp of cycles) {
        console.error(`  - packages/${pkg}/src: ${comp.join(' <-> ')}`);
      }
    }
    process.exit(1);
  }
  console.log(`[check-cycles] OK: ${packagesScanned} packages scanned, 0 circular import cycles.`);
}
