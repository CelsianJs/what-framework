import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

import { transformImports, fileToRoute, minifyJS } from '../src/cli.js';

const repoRoot = resolve(import.meta.dirname, '../../..');
const cli = resolve(repoRoot, 'packages/cli/src/cli.js');
const cliMeta = JSON.parse(readFileSync(resolve(repoRoot, 'packages/cli/package.json'), 'utf8'));
const expectedRange = `^${cliMeta.version}`;

test('what build loads default config without TDZ crash', () => {
  const cwd = mkdtempDir('what-cli-build-');
  try {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src/main.js'), 'console.log("hello what");\n');
    const result = spawnSync(process.execPath, [cli, 'build'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /what build/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what init scaffolds current release dependency range', () => {
  const cwd = mkdtempDir('what-cli-init-');
  try {
    const result = spawnSync(process.execPath, [cli, 'init', 'demo-app'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const pkg = JSON.parse(readFileSync(join(cwd, 'demo-app/package.json'), 'utf8'));
    assert.equal(pkg.dependencies['what-framework'], expectedRange);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// Regression for the audit CRITICAL: init used to emit only package.json +
// what.config.js with scripts calling a `what` bin that nothing provides.
// It now delegates to create-what, so the scaffold must be the real app —
// runnable files and scripts that resolve to installed binaries (vite).
test('what init produces the full create-what scaffold with runnable scripts', () => {
  const cwd = mkdtempDir('what-cli-init-full-');
  try {
    const result = spawnSync(process.execPath, [cli, 'init', 'demo-app'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /npm install/, 'prints next steps');
    assert.match(result.stdout, /npm run dev/, 'prints next steps');

    const root = join(cwd, 'demo-app');
    for (const f of ['index.html', 'vite.config.js', 'eslint.config.js', 'src/main.jsx', 'src/styles.css']) {
      readFileSync(join(root, f), 'utf8'); // throws if missing
    }
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts.dev, 'vite', 'dev script uses vite, not a phantom `what` bin');
    for (const script of Object.values(pkg.scripts)) {
      assert.doesNotMatch(script, /^what(\s|$)/, `script "${script}" must not call the unshipped \`what\` bin`);
    }
    assert.ok(pkg.devDependencies.vite, 'vite is a devDependency so the scripts resolve');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what init forwards flags to create-what (--fullstack)', () => {
  const cwd = mkdtempDir('what-cli-init-fs-');
  try {
    const result = spawnSync(process.execPath, [cli, 'init', 'fs-app', '--fullstack'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const root = join(cwd, 'fs-app');
    readFileSync(join(root, 'server.js'), 'utf8');
    readFileSync(join(root, 'src/routes.js'), 'utf8');
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    assert.equal(pkg.scripts.start, 'node server.js');
    assert.equal(pkg.dependencies['what-isr'], expectedRange);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what init refuses to overwrite an existing directory', () => {
  const cwd = mkdtempDir('what-cli-init-exists-');
  try {
    mkdirSync(join(cwd, 'demo-app'));
    writeFileSync(join(cwd, 'demo-app/keep.txt'), 'precious\n');
    const result = spawnSync(process.execPath, [cli, 'init', 'demo-app'], { cwd, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /already exists/);
    assert.equal(readFileSync(join(cwd, 'demo-app/keep.txt'), 'utf8'), 'precious\n');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what start runs the project server.js (Node adapter)', () => {
  const cwd = mkdtempDir('what-cli-start-');
  try {
    writeFileSync(join(cwd, 'server.js'), 'console.log("SERVER UP"); process.exit(0);\n');
    const result = spawnSync(process.execPath, [cli, 'start'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /SERVER UP/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what start without a server.js fails with guidance', () => {
  const cwd = mkdtempDir('what-cli-start-missing-');
  try {
    const result = spawnSync(process.execPath, [cli, 'start'], { cwd, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /server\.js/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// Regression: the transform only knew the pre-0.11 package name ('what'), so an
// app importing the published name emitted the bare specifier verbatim into
// dist/, a module no browser can resolve.
test('transformImports rewrites the published package name and its subpaths', () => {
  const code = [
    "import { signal } from 'what-framework';",
    "import { Router } from 'what-framework/router';",
    "import { island } from 'what-framework/server';",
    "import { jsx } from 'what-framework/jsx-runtime';",
    "import { mount } from 'what';",
    "const lazy = await import('what-framework/router');",
  ].join('\n');

  const out = transformImports(code);
  assert.doesNotMatch(out, /'what(-framework)?(\/[\w-]+)?'/, 'no bare specifier may survive');
  assert.match(out, /from '\/@what\/core\.js'/);
  assert.match(out, /from '\/@what\/router\.js'/);
  assert.match(out, /from '\/@what\/server\.js'/);
  assert.match(out, /from '\/@what\/jsx-runtime\.js'/);
  assert.match(out, /import\('\/@what\/router\.js'\)/);
});

test('fileToRoute maps index files to their directory route', () => {
  assert.equal(fileToRoute('index.js'), '/');
  assert.equal(fileToRoute('about.js'), '/about');
  assert.equal(fileToRoute('blog/index.js'), '/blog');
  assert.equal(fileToRoute('blog/[id].js'), '/blog/:id');
});

test('what build emits a runnable artifact (runtime present, no bare imports)', () => {
  const cwd = mkdtempDir('what-cli-artifact-');
  try {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src/main.js'), "import { signal } from 'what-framework';\nexport const n = signal(0);\n");
    const result = spawnSync(process.execPath, [cli, 'build'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const manifest = JSON.parse(readFileSync(join(cwd, 'dist/manifest.json'), 'utf8'));
    const built = readFileSync(join(cwd, 'dist', manifest['main.js']), 'utf8');
    assert.match(built, /from '\/@what\/core\.js'/);

    // Runtime files keep their stable /@what/ names so app imports resolve.
    for (const f of ['dist/@what/core.js', 'dist/@what/core/index.js', 'dist/@what/router/index.js']) {
      assert.ok(existsSync(join(cwd, f)), `${f} must be emitted`);
    }
    // Cross-package runtime imports must be relative, not bare.
    const router = readFileSync(join(cwd, 'dist/@what/router/index.js'), 'utf8');
    assert.match(router, /from '\.\.\/core\/index\.js'/);
    // So is what-core's own #env import (package.json `imports`).
    const reactive = readFileSync(join(cwd, 'dist/@what/core/reactive.js'), 'utf8');
    assert.match(reactive, /from '\.\.\/core\/env\.js'/);
    // Minification must not eat URLs inside string literals.
    const dom = readFileSync(join(cwd, 'dist/@what/core/dom.js'), 'utf8');
    assert.match(dom, /http:\/\/www\.w3\.org\/2000\/svg/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what build hashes actual imports and leaves quoted examples unchanged', async () => {
  const cwd = mkdtempDir('what-cli-syntax-hash-');
  try {
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
    const example = "import './locale-en.mjs'; import(\"what-framework\")";
    const code = [
      "export { label } from /* re-export */ './locale-en.mjs';",
      "export * as all from './locale-en.mjs';",
      'export const load = () => import(`./locale-\\x65n.mjs?lang=en#ready`);',
      `export const example = ${JSON.stringify(example)};`,
    ].join('\n');
    const body = `const example = ${JSON.stringify(example)}; import(\`./locale-en.mjs\`);`;
    const inert = '<script type="text/plain">import "./locale-en.mjs"; <<<</script>';
    writeFileSync(join(cwd, 'src/entry.mjs'), code);
    writeFileSync(join(cwd, 'src/locale-en.mjs'), "export const label = 'hello';");
    writeFileSync(join(cwd, 'src/index.html'), `<script type="module">${body}</script>${inert}`);

    const result = spawnSync(process.execPath, [cli, 'build'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const manifest = JSON.parse(readFileSync(join(cwd, 'dist/manifest.json'), 'utf8'));
    const target = manifest['locale-en.mjs'];
    assert.match(target, /^locale-en\.[\da-f]{8}\.mjs$/);
    assert.ok(!existsSync(join(cwd, 'dist/locale-en.mjs')));
    const entry = join(cwd, 'dist', manifest['entry.mjs']);
    const built = await import(pathToFileURL(entry));
    assert.equal(built.label, 'hello');
    assert.equal(built.all.label, 'hello');
    assert.equal((await built.load()).label, 'hello');
    assert.equal(built.example, example);
    assert.ok(readFileSync(entry, 'utf8').includes(`import(\`./${target}?lang=en#ready\`)`));

    const html = readFileSync(join(cwd, 'dist/index.html'), 'utf8');
    assert.equal(html, `<script type="module">${body.replace('`./locale-en.mjs`', '`./' + target + '`')}</script>${inert}`);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what build tokenizes HTML and changes only executable script references', () => {
  const cwd = mkdtempDir('what-cli-script-html-');
  try {
    mkdirSync(join(cwd, 'src'));
    const invalid = '<script>not JavaScript at all</script>';
    const inert = [
      `<textarea>${invalid}</textarea>`,
      `<div data-example="${invalid}" title=' src="./leaf.js"'></div>`,
      `<!-- ${invalid} -->`,
      `<title>${invalid}</title>`,
      `<style>${invalid}</style>`,
      `<xmp>${invalid}</xmp>`,
      `<noscript>${invalid}</noscript>`,
      `<template><div>${invalid}</div></template>`,
      '<script type="text/template">{{ token }}</script>',
      '<SCRIPT TYPE="application/json">{"code":"<<<"}</SCRIPT>',
      '<script type="text/javascript; charset=utf-8">not JavaScript at all</script>',
      '<script type=" module ">not JavaScript at all</script>',
      '<script type=" 	">not JavaScript at all</script>',
      '<script language="vbscript">not JavaScript at all</script>',
      '<script nomodule>not JavaScript at all</script>',
    ].join('\n');
    const html = inert + '\n<SCRIPT TYPE="mOdUlE">import "./leaf.js";</SCRIPT>\n' +
      '<script type="text/javascript1.5">import("./leaf.js");</script>\n' +
      '<SCRIPT TYPE="modul&#101;" SRC=./leaf.js></SCRIPT>\n' +
      '<svg><script><![CDATA[window.example = 1 < 2]]></script></svg>';
    writeFileSync(join(cwd, 'src/leaf.js'), 'export const leaf = 1;');
    writeFileSync(join(cwd, 'src/index.html'), html);
    const result = spawnSync(process.execPath, [cli, 'build'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const manifest = JSON.parse(readFileSync(join(cwd, 'dist/manifest.json'), 'utf8'));
    assert.match(manifest['leaf.js'], /^leaf\.[\da-f]{8}\.js$/);
    assert.equal(readFileSync(join(cwd, 'dist/index.html'), 'utf8'),
      inert + html.slice(inert.length).replaceAll('leaf.js', manifest['leaf.js']));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what build reports an invalid executable inline script at its HTML location', () => {
  const cwd = mkdtempDir('what-cli-script-error-');
  try {
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'src/index.html'), '<!doctype html>\r\n<script type="module">\r\nconst = 0;\r\n</script>');
    const result = spawnSync(process.execPath, [cli, 'build'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /what build: src\/index\.html:3:7: invalid inline script\. Unexpected token/);
    assert.doesNotMatch(result.stderr, /@babel\/parser|at Parser/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what build hashes import.meta.url module targets in dependency order', async () => {
  const cwd = mkdtempDir('what-cli-url-hash-');
  try {
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
    writeFileSync(join(cwd, 'src/main.js'), [
      'export const worker = () => new Worker(new URL("worker.js?mode=dedicated#start", import.meta.url), { type: "module" });',
      'export const shared = () => new SharedWorker(new URL("./worker.js", import.meta.url), { type: "module" });',
      'export const service = () => navigator.serviceWorker.register(new URL("/worker.js", import.meta.url));',
      'export const load = () => import(new URL(`./worker.js`, import.meta.url));',
      'export const asset = new URL("icon.txt", import.meta.url);',
      'export const external = new URL("https://example.invalid/worker.js", import.meta.url);',
      'export const otherBase = new URL("worker.js", "https://example.invalid/");',
    ].join('\n'));
    writeFileSync(join(cwd, 'src/index.html'), '<script type="module">new URL("worker.js", import.meta.url);</script>');
    writeFileSync(join(cwd, 'src/icon.txt'), 'icon');
    const buildWithWorker = (value) => {
      writeFileSync(join(cwd, 'src/worker.js'), `export default ${value};`);
      const result = spawnSync(process.execPath, [cli, 'build'], { cwd, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      return JSON.parse(readFileSync(join(cwd, 'dist/manifest.json'), 'utf8'));
    };
    const first = buildWithWorker(1);
    const manifest = buildWithWorker(2);
    const target = manifest['worker.js'];
    assert.match(target, /^worker\.[\da-f]{8}\.js$/);
    assert.notEqual(target, first['worker.js']);
    assert.notEqual(manifest['main.js'], first['main.js']);
    const entry = join(cwd, 'dist', manifest['main.js']);
    const code = readFileSync(entry, 'utf8');
    assert.ok(code.includes(`"${target}?mode=dedicated#start"`));
    assert.ok(code.includes(`"./${target}"`));
    assert.ok(code.includes(`"/${target}"`));
    assert.equal(readFileSync(join(cwd, 'dist/index.html'), 'utf8'),
      `<script type="module">new URL("${target}", import.meta.url);</script>`);
    const built = await import(pathToFileURL(entry));
    assert.equal((await built.load()).default, 2);
    assert.equal(readFileSync(built.asset, 'utf8'), 'icon');
    assert.equal(built.external.href, 'https://example.invalid/worker.js');
    assert.equal(built.otherBase.href, 'https://example.invalid/worker.js');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what build keeps one stable module instance when an import is computed', async () => {
  const cwd = mkdtempDir('what-cli-computed-import-');
  try {
    mkdirSync(join(cwd, 'src'));
    writeFileSync(join(cwd, 'package.json'), '{"type":"module"}');
    writeFileSync(join(cwd, 'src/locale-en.js'), 'export const locale = {};');
    writeFileSync(join(cwd, 'src/main.js'), 'export { locale } from "./locale-en.js";');
    const runBuild = () => spawnSync(process.execPath, [cli, 'build'], { cwd, encoding: 'utf8' });
    const first = runBuild();
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const manifestFile = join(cwd, 'dist/manifest.json');
    assert.ok(JSON.parse(readFileSync(manifestFile, 'utf8'))['locale-en.js']);

    const computed = 'export const load = (lang) => import(`./locale-${lang}.js`);';
    writeFileSync(join(cwd, 'src/main.js'), 'export { locale } from "./locale-en.js";\n' + computed);
    const next = runBuild();
    assert.equal(next.status, 0, next.stderr || next.stdout);
    assert.match(next.stdout, /Skipped for app modules \(computed import\(\) in main\.js\)/);
    assert.deepEqual(JSON.parse(readFileSync(manifestFile, 'utf8')), {});
    const built = await import(pathToFileURL(join(cwd, 'dist/main.js')));
    assert.equal((await built.load('en')).locale, built.locale);

    writeFileSync(join(cwd, 'src/main.js'), 'export { locale } from "./locale-en.js";');
    writeFileSync(join(cwd, 'src/index.html'), '<script>const load = path => import(path);</script>');
    const inline = runBuild();
    assert.equal(inline.status, 0, inline.stderr || inline.stdout);
    assert.match(inline.stdout, /Skipped for app modules \(computed import\(\) in index\.html\)/);
    assert.deepEqual(JSON.parse(readFileSync(manifestFile, 'utf8')), {});
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

// Regression: the runtime used to be resolved as `../../what/src` relative to
// this file. Inside the monorepo that works; from node_modules/what-framework-cli
// it points at a package that does not exist, and the build silently exited 0
// with zero framework code in dist/.
test('what build fails loudly when the runtime cannot be resolved', () => {
  const root = mkdtempDir('what-cli-nopkg-');
  try {
    const cliDir = join(root, 'node_modules/what-framework-cli/src');
    mkdirSync(cliDir, { recursive: true });
    // The published package's src/, as npm installs it.
    for (const file of readdirSync(resolve(repoRoot, 'packages/cli/src'))) {
      copyFileSync(resolve(repoRoot, 'packages/cli/src', file), join(cliDir, file));
    }
    copyFileSync(resolve(repoRoot, 'packages/cli/package.json'), join(root, 'node_modules/what-framework-cli/package.json'));

    const cwd = join(root, 'app');
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src/main.js'), "import { signal } from 'what-framework';\n");

    const result = spawnSync(process.execPath, [join(cliDir, 'cli.js'), 'build'], { cwd, encoding: 'utf8' });
    assert.notEqual(result.status, 0, 'a build without a runtime must not exit 0');
    assert.match(result.stdout + result.stderr, /what-core/);
    assert.match(result.stdout + result.stderr, /npm install what-framework/);
    assert.ok(!existsSync(join(cwd, 'dist/@what')), 'no half-built runtime directory');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('what build in an empty directory fails with guidance', () => {
  const cwd = mkdtempDir('what-cli-empty-');
  try {
    const result = spawnSync(process.execPath, [cli, 'build'], { cwd, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /no app found/);
    assert.doesNotMatch(result.stdout, /Files:\s+0/, 'must not report a successful empty build');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what generate pre-renders pages to HTML', () => {
  const cwd = mkdtempDir('what-cli-generate-');
  try {
    mkdirSync(join(cwd, 'src/pages/blog'), { recursive: true });
    // A page renders vnodes made by the framework's h(): an object shaped like
    // one renders as text. The project has the framework installed, as an app
    // does (the monorepo's copy, the one the CLI's server renders with).
    mkdirSync(join(cwd, 'node_modules'));
    symlinkSync(resolve(repoRoot, 'packages/what'), join(cwd, 'node_modules/what-framework'), 'dir');
    writeFileSync(
      join(cwd, 'src/pages/index.js'),
      "import { h } from 'what-framework';\nexport default function Home() {\n  return h('h1', null, 'Hello SSG');\n}\n"
    );
    writeFileSync(
      join(cwd, 'src/pages/blog/[id].js'),
      "import { h } from 'what-framework';\nexport default function Post() {\n  return h('p', null, 'Post');\n}\n"
    );

    const result = spawnSync(process.execPath, [cli, 'generate'], { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);

    const html = readFileSync(join(cwd, 'dist/index.html'), 'utf8');
    assert.match(html, /<h1>Hello SSG<\/h1>/, 'the page must actually be rendered, not just logged');
    assert.match(result.stdout, /Pre-rendered:\s+\//);
    assert.match(result.stdout, /Skipped:\s+\/blog\/:id/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what generate without a pages directory fails with guidance', () => {
  const cwd = mkdtempDir('what-cli-generate-empty-');
  try {
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src/main.js'), 'export const n = 1;\n');
    const result = spawnSync(process.execPath, [cli, 'generate'], { cwd, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /no pages directory/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('what --version prints the version and unknown commands fail', () => {
  const version = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8' });
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), cliMeta.version);

  const help = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: what <command>/);
  assert.notEqual(help.stdout, version.stdout, '--version must not just print help');

  const unknown = spawnSync(process.execPath, [cli, 'bogus-command'], { encoding: 'utf8' });
  assert.equal(unknown.status, 1);
  assert.match(unknown.stderr, /Unknown command: bogus-command/);
});

function mkdtempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('minifyJS drops comments and indentation only outside strings, templates and regular expressions', () => {
  assert.equal(minifyJS("const g = '/api/*'; // tail\nconst h = 'x */ y';"), "const g = '/api/*';\nconst h = 'x */ y';");
  assert.equal(
    minifyJS('const t = `a\n    indented\n\n  done ${ {a:1}.a } /* kept */`;\n   foo();'),
    'const t = `a\n    indented\n\n  done ${ {a:1}.a } /* kept */`;\nfoo();',
  );
  assert.equal(minifyJS('const r = /[/*]+\\//g.test(s); const d = a / b / c;'), 'const r = /[/*]+\\//g.test(s); const d = a / b / c;');
  assert.equal(minifyJS('  /* block\n comment */\n  return /ab*c/.test(x)\n'), 'return /ab*c/.test(x)');
  assert.equal(minifyJS('const u = "http://x.y/*z"; let n = `${`inner ${1}`} end`;'), 'const u = "http://x.y/*z"; let n = `${`inner ${1}`} end`;');
  assert.equal(minifyJS('a/* c */b; x /* y */ + z'), 'a b; x  + z');
});
