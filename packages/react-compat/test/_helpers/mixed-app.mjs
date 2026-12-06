// A mixed app on disk, compiled as what-react's Vite plugin and what-compiler
// compile it: each .jsx file goes through the mixed plugin (which files and
// tags are React), then a native file through what-compiler. `packages` are
// React packages (they import 'react', which is what-react here) given as
// { name: source }; each depends on react, so the plugin takes it for React
// code. The modules are written as .mjs files and imported.
//
//   const app = await mixedApp({ 'src/App.jsx': '…' }, { packages: { 'ui-kit': '…' } });
//   const { App } = await app.load('src/App.jsx');
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mixedJsx, REACT_SOURCE_MARKER } from '../../src/mixed-plugin.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const pk = path.resolve(here, '../../..');
const babel = createRequire(createRequire(import.meta.url).resolve('what-compiler'))('@babel/core');
const compiler = (await import(path.join(pk, 'compiler/src/babel-plugin.js'))).default;

const SPECIFIERS = {
  'what-framework': path.join(pk, 'core/src/index.js'),
  'what-core': path.join(pk, 'core/src/index.js'),
  'what-framework/render': path.join(pk, 'core/src/render.js'),
  'what-core/render': path.join(pk, 'core/src/render.js'),
  'what-react/mixed': path.join(pk, 'react-compat/src/mixed.js'),
  'what-react/translated': path.join(pk, 'react-compat/src/translated.js'),
  'react': path.join(pk, 'react-compat/src/index.js'),
  'react/jsx-runtime': path.join(pk, 'react-compat/src/jsx-runtime.js'),
  'react-dom': path.join(pk, 'react-compat/src/dom.js'),
  'react-dom/client': path.join(pk, 'react-compat/src/dom.js'),
};

let apps = 0;

/**
 * @param {Record<string, string>} files app files, by path from the root
 * @param {{ packages?: Record<string, string>, compile?: object, plugin?: object }} [options]
 *   `compile`: what-compiler's options (`{ generate: 'ssr' }`, `{ hydratable: true }`);
 *   `plugin`: the mixed plugin's (`{ translate: true }`)
 */
export async function mixedApp(files, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `what-mixed-app-${apps++}-`));
  const packages = options.packages || {};
  for (const [name, source] of Object.entries(packages)) {
    const dir = path.join(root, 'node_modules', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name, peerDependencies: { react: '>=18' } }));
    fs.writeFileSync(path.join(dir, 'index.js'), source);
  }
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  const resolve = async (source, importer) => {
    if (source.startsWith('.')) {
      const base = path.resolve(path.dirname(importer), source);
      for (const ext of ['', '.jsx', '.js']) if (fs.existsSync(base + ext) && fs.statSync(base + ext).isFile()) return base + ext;
      return null;
    }
    const dir = path.join(root, 'node_modules', source);
    return fs.existsSync(path.join(dir, 'index.js')) ? path.join(dir, 'index.js') : null;
  };
  const plugin = mixedJsx(options.plugin);
  // A production build when what-compiler compiles for one (`compile: { production: true }`), as Vite's config gives both.
  plugin.configResolved({ root, command: 'build', isProduction: options.compile?.production === true });
  // Translate mode, as what-react's Vite plugin has it: what-react/mixed
  // installs how React code renders a translated component
  // (mixed-translate.js), and a React root loads it
  // (what-react-translated-roots), also the roots the tests make with dom.js.
  const specifiers = options.plugin?.translate ? { ...SPECIFIERS, 'what-react/mixed': path.join(pk, 'react-compat/src/mixed-translate.js') } : SPECIFIERS;
  if (options.plugin?.translate) await import(specifiers['what-react/mixed']);
  const ctx = { resolve: async (s, i) => ({ id: await resolve(s, i) }), environment: null, warn() {} };
  const rewrite = (code) => code.replace(/(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"]+)\2/g, (all, lead, q, spec) => {
    if (specifiers[spec]) return lead + JSON.stringify(specifiers[spec]);
    if (spec.startsWith('what-framework/')) return lead + JSON.stringify(path.join(pk, 'what/src', spec.slice(15) + '.js'));
    if (spec.startsWith('.')) return lead + JSON.stringify(spec.replace(/\.jsx?$/, '') + '.mjs');
    if (packages[spec] !== undefined) return lead + JSON.stringify(path.join(root, 'node_modules', spec, 'index.mjs'));
    return all;
  });
  for (const name of Object.keys(packages)) {
    const file = path.join(root, 'node_modules', name, 'index.js');
    fs.writeFileSync(file.replace(/\.js$/, '.mjs'), rewrite(fs.readFileSync(file, 'utf8')));
  }
  const kinds = {};
  for (const rel of Object.keys(files)) {
    const file = path.join(root, rel);
    let code = fs.readFileSync(file, 'utf8');
    const lowered = /\.jsx$/.test(rel) ? await plugin.transform.call(ctx, code, file) : null;
    if (lowered !== null) code = lowered.code;
    const react = code.endsWith(REACT_SOURCE_MARKER);
    kinds[rel] = react ? 'react' : 'native';
    if (!react && /\.jsx$/.test(rel)) {
      code = babel.transformSync(code, {
        filename: file, configFile: false, babelrc: false,
        plugins: [[compiler, { production: false, ...options.compile }]], parserOpts: { plugins: ['jsx'] },
      }).code;
    }
    fs.writeFileSync(file.replace(/\.jsx?$/, '.mjs'), rewrite(code));
  }
  return {
    root,
    kinds,
    /** The module compiled from `rel`. */
    load: (rel) => import(pathToFileURL(path.join(root, rel.replace(/\.jsx?$/, '.mjs'))).href),
    /** The compiled text of `rel`. */
    code: (rel) => fs.readFileSync(path.join(root, rel.replace(/\.jsx?$/, '.mjs')), 'utf8'),
    dispose: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
