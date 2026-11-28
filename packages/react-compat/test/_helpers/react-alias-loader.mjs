// Node module-customization hook: alias bare 'react' / 'react-dom' /
// 'react-reconciler' / 'use-sync-external-store' imports (from real React
// libraries under test) to what-react's source files, and give a package
// that bundles its own copy of React's reconciler what-react's instead (as
// what-react's Vite plugin does). Registered by test files via:
//   import { register } from 'node:module';
//   register('./_helpers/react-alias-loader.mjs', import.meta.url);
import { replaceBundledReconciler } from '../../src/reconciler-transform.js';

const src = new URL('../../src/', import.meta.url);

const map = {
  'react': new URL('index.js', src).href,
  'react/jsx-runtime': new URL('jsx-runtime.js', src).href,
  'react/jsx-dev-runtime': new URL('jsx-dev-runtime.js', src).href,
  'react-dom': new URL('dom.js', src).href,
  'react-dom/client': new URL('dom.js', src).href,
  'react-dom/server.edge': new URL('dom-server.js', src).href,
  'react-dom/server.node': new URL('dom-server.js', src).href,
  'react-dom/server.browser': new URL('dom-server.js', src).href,
  'react-dom/static': new URL('dom-static.js', src).href,
  'react-dom/server': new URL('dom-server.js', src).href,
  'react-reconciler': new URL('reconciler.js', src).href,
  'react-reconciler/constants': new URL('reconciler-constants.js', src).href,
  'react-reconciler/constants.js': new URL('reconciler-constants.js', src).href,
  'use-sync-external-store/with-selector': new URL('use-sync-external-store-with-selector.js', src).href,
  'use-sync-external-store/with-selector.js': new URL('use-sync-external-store-with-selector.js', src).href,
  'use-sync-external-store/shim/with-selector': new URL('use-sync-external-store-with-selector.js', src).href,
  'use-sync-external-store/shim/with-selector.js': new URL('use-sync-external-store-with-selector.js', src).href,
  'use-sync-external-store/shim': new URL('index.js', src).href,
  'use-sync-external-store/shim/index.js': new URL('index.js', src).href,
};

export function resolve(specifier, context, nextResolve) {
  const mapped = map[specifier];
  if (mapped) {
    return { url: mapped, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!url.includes('/node_modules/') || (result.format !== 'module' && result.format !== 'commonjs') || result.source == null) return result;
  const code = typeof result.source === 'string' ? result.source : Buffer.from(result.source).toString('utf8');
  const replaced = replaceBundledReconciler(code, result.format === 'module');
  return replaced === null ? result : { ...result, source: replaced };
}
