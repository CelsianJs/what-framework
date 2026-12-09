#!/usr/bin/env node

// create-what
// Canonical scaffold for What Framework projects.
// Usage:
//   npx create-what my-app
//   npx create-what my-app --yes   (skip prompts, use defaults)

import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { basename, isAbsolute, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { claudeMd, agentsMd } from './agent-instructions.js';

// ---------------------------------------------------------------------------
// CLI arguments
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
const positional = [];
// Options that take a value, as `--name value` or `--name=value`.
const VALUE_OPTIONS = ['--template', '--css'];
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (VALUE_OPTIONS.includes(arg)) {
    i += 1;
    continue;
  }
  if (!arg.startsWith('-')) positional.push(arg);
}
const flags = new Set(args.filter(a => a.startsWith('-')));
const skipPrompts = flags.has('--yes') || flags.has('-y');
const enableReact = flags.has('--react');
const showHelp = flags.has('--help') || flags.has('-h');
let templateFlag = flags.has('--fullstack') ? 'fullstack' : null;
for (const f of flags) { const m = f.match(/^--template=(.*)$/); if (m) templateFlag = m[1].trim(); }
const templateArgIndex = args.findIndex((a) => a === '--template');
if (templateArgIndex !== -1) {
  const value = args[templateArgIndex + 1];
  templateFlag = value && !value.startsWith('-') ? value.trim() : '';
}
// The value of a value option, '' when it is given without one, or null.
function optionValue(name) {
  let value = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i].startsWith(`${name}=`)) value = args[i].slice(name.length + 1).trim();
    else if (args[i] === name) value = args[i + 1] && !args[i + 1].startsWith('-') ? args[i + 1].trim() : '';
  }
  return value;
}
const cssFlag = optionValue('--css');
const validCss = new Set(['none', 'tailwind', 'stylex']);
const BOOLEAN_FLAGS = new Set(['--yes', '-y', '--react', '--fullstack', '--help', '-h']);
const unknownFlags = [...flags].filter((f) => !BOOLEAN_FLAGS.has(f) && !VALUE_OPTIONS.some((name) => f === name || f.startsWith(`${name}=`)));
const packageVersion = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
const whatVersionRange = `^${packageVersion}`;
const validTemplates = new Set(['spa', 'fullstack', 'islands']);
const templateList = '"spa", "fullstack" or "islands"';

function shellQuotePath(value) {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function formatCdTarget(inputPath, absoluteRoot) {
  let target = inputPath && !isAbsolute(inputPath) ? inputPath : absoluteRoot;
  if (!isAbsolute(target) && target.startsWith('-')) target = `./${target}`;
  return shellQuotePath(target);
}

if (showHelp) {
  console.log(`
  create-what - scaffold a What Framework project

  Usage:
    create-what [project-name] [options]

  Options:
    --fullstack         Scaffold a full-stack SSR app (file routes, loaders,
                        actions, origin-first ISR) instead of an SPA
    --template=<name>   'spa' (default), 'fullstack', or 'islands' (JSX pages
                        prerendered to static HTML, with interactive islands)
    --react             Add React library support to the SPA template
    --css=<name>        SPA styling: 'none' (default), 'tailwind' (v4) or
                        'stylex'; skips the CSS prompt
    -y, --yes           Skip prompts and use defaults
    -h, --help          Show this help message
`);
  process.exit(0);
}

if (unknownFlags.length) {
  console.error(`\nError: unknown option ${unknownFlags.join(', ')}. Run create-what --help for the options.`);
  process.exit(1);
}
if (cssFlag !== null && !validCss.has(cssFlag)) {
  console.error(`\nError: ${cssFlag ? `unknown CSS approach "${cssFlag}"` : '--css requires a value'}. Expected "none", "tailwind" or "stylex".`);
  process.exit(1);
}
if (templateFlag && !validTemplates.has(templateFlag)) {
  console.error(`\nError: unknown template "${templateFlag}". Expected ${templateList}.`);
  process.exit(1);
}
if (templateFlag === '') {
  console.error(`\nError: --template requires a value: ${templateList}.`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Prompt helpers (zero-dependency, uses Node readline)
// ---------------------------------------------------------------------------

/**
 * Creates an async prompt interface that works with both TTY and piped stdin.
 * When stdin is piped, readline can close before all questions are asked.
 * We buffer all incoming lines to handle this gracefully.
 */
function createPrompter() {
  const lines = [];
  let lineResolve = null;
  let closed = false;

  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY ?? false });

  rl.on('line', (line) => {
    if (lineResolve) {
      const resolve = lineResolve;
      lineResolve = null;
      resolve(line);
    } else {
      lines.push(line);
    }
  });

  rl.on('close', () => {
    closed = true;
    if (lineResolve) {
      const resolve = lineResolve;
      lineResolve = null;
      resolve('');
    }
  });

  function ask(question) {
    process.stdout.write(question);
    if (lines.length > 0) return Promise.resolve(lines.shift());
    if (closed) return Promise.resolve('');
    return new Promise(resolve => { lineResolve = resolve; });
  }

  async function confirm(message, defaultYes = false) {
    const hint = defaultYes ? '[Y/n]' : '[y/N]';
    const answer = (await ask(`  ${message} ${hint} `)).trim().toLowerCase();
    if (answer === '') return defaultYes;
    return answer === 'y' || answer === 'yes';
  }

  async function select(message, choices) {
    console.log(`  ${message}`);
    choices.forEach((c, i) => console.log(`    ${i + 1}) ${c.label}`));
    const answer = (await ask(`  Choice [1]: `)).trim();
    const idx = answer === '' ? 0 : parseInt(answer, 10) - 1;
    if (idx >= 0 && idx < choices.length) return choices[idx].value;
    return choices[0].value;
  }

  function close() {
    rl.close();
  }

  return { ask, confirm, select, close };
}

// ---------------------------------------------------------------------------
// Gather options
// ---------------------------------------------------------------------------
async function gatherOptions() {
  let projectName = positional[0];
  let reactCompat = enableReact;
  let cssApproach = cssFlag || 'none'; // 'none' | 'tailwind' | 'stylex'

  if (skipPrompts) {
    projectName = projectName || 'my-what-app';
    return { projectName, reactCompat, cssApproach, template: templateFlag || 'spa' };
  }

  const prompter = createPrompter();

  console.log('\n  create-what - scaffold a What Framework project\n');

  if (!projectName) {
    projectName = (await prompter.ask('  Project name: ')).trim() || 'my-what-app';
  }

  const template = templateFlag || await prompter.select('Template:', [
    { label: 'SPA (client-side single-page app)', value: 'spa' },
    { label: 'Full-stack (SSR + file routes + loaders + actions + ISR)', value: 'fullstack' },
    { label: 'Static site + islands (JSX pages prerendered to HTML, interactive islands)', value: 'islands' },
  ]);

  // The React-compat and CSS options configure the SPA's compiler pipeline.
  // The full-stack template is buildless and the islands template renders
  // every page on the server, so neither applies to them.
  if (template === 'spa') {
    reactCompat ||= await prompter.confirm('Add React library support? (what-react)');

    if (cssFlag === null) cssApproach = await prompter.select('CSS approach:', [
      { label: 'None (vanilla CSS)', value: 'none' },
      { label: 'Tailwind CSS v4', value: 'tailwind' },
      { label: 'StyleX', value: 'stylex' },
    ]);
  }

  prompter.close();

  return { projectName, reactCompat, cssApproach, template };
}

// ---------------------------------------------------------------------------
// File generators
// ---------------------------------------------------------------------------

const APP_NODE_RANGE = '^20.19.0 || ^22.13.0 || >=24';
const APP_REQUIREMENTS = `The app's ESLint toolchain requires Node.js \`${APP_NODE_RANGE}\`.`;

function generatePackageJson(packageName, { reactCompat, cssApproach, template }) {
  const deps = {
    'what-framework': whatVersionRange,
  };

  // Full-stack apps are buildless: server.js does SSR + ISR and serves the
  // client entry as native ES modules, so there is no Vite/compiler toolchain.
  // `npm run dev` runs the real app with auto-restart on change. `npm run build`
  // is for deploying only: it writes Vura output (static files plus one
  // Function that esbuild bundles from function.js), hence esbuild.
  // `what-devtools` is the browser bridge: without it the MCP server has nothing
  // to talk to and every live tool reports no browser. In the SPA template the
  // what-devtools-mcp Vite plugin injects it. The full-stack template is
  // buildless and has no plugin to do the injecting, but it still needs the
  // package present: server.js serves it over the import map in dev, the same
  // way it already serves what-framework and what-core. Shipping the template
  // with .mcp.json, .cursor/mcp.json and an MCP-promising CLAUDE.md while
  // omitting the one package that makes any of it work is the worst combination,
  // because the agent is primed to call tools that cannot answer.
  // The islands template's JSX goes through What's automatic runtime (plain h()
  // calls, which Vite's own JSX transform emits) rather than what-compiler: an
  // island hydrates in place over its server-rendered markup, which takes an
  // unbuilt vnode tree, and compiled JSX builds its DOM directly.
  const devDeps = template === 'fullstack'
    ? {
        esbuild: '^0.28.2',
        'what-devtools': whatVersionRange,
        'what-devtools-mcp': whatVersionRange,
        eslint: '^10.0.0',
        'eslint-plugin-what': whatVersionRange,
        typescript: '^5.6.0',
        'typescript-eslint': '^8.56.0',
      }
    : template === 'islands'
      ? {
          vite: '^6.0.0',
          'what-devtools': whatVersionRange,
          'what-devtools-mcp': whatVersionRange,
          eslint: '^10.0.0',
          'eslint-plugin-what': whatVersionRange,
          typescript: '^5.6.0',
          'typescript-eslint': '^8.56.0',
        }
      : {
          vite: '^6.0.0',
          'what-compiler': whatVersionRange,
          'what-devtools': whatVersionRange,
          'what-devtools-mcp': whatVersionRange,
          '@babel/core': '^7.23.0',
          eslint: '^10.0.0',
          'eslint-plugin-what': whatVersionRange,
          typescript: '^5.6.0',
          'typescript-eslint': '^8.56.0',
        };

  const scripts = template === 'fullstack'
    ? { dev: 'node --watch server.js', build: 'node build.js', start: 'node server.js', lint: 'eslint .', typecheck: 'tsc --noEmit' }
    : template === 'islands'
      ? { dev: 'vite', build: 'node build.js', preview: 'vite preview', lint: 'eslint .', typecheck: 'tsc --noEmit' }
      : { dev: 'vite', build: 'vite build', preview: 'vite preview', lint: 'eslint .', typecheck: 'tsc --noEmit' };
  if (template === 'fullstack') {
    deps['what-isr'] = whatVersionRange;
  }

  if (reactCompat) {
    deps['what-react'] = whatVersionRange;
    deps['what-core'] = whatVersionRange;
    // Include zustand as a demo React library
    deps['zustand'] = '^5.0.0';
    // The referenced TypeScript project checks React JSX with React's types.
    scripts.typecheck = 'tsc --build';
    devDeps['@types/react'] = '^19.0.0';
    devDeps['@types/react-dom'] = '^19.0.0';
  }

  if (cssApproach === 'tailwind') {
    devDeps['tailwindcss'] = '^4.0.0';
    devDeps['@tailwindcss/vite'] = '^4.0.0';
  }

  if (cssApproach === 'stylex') {
    devDeps['@stylexjs/stylex'] = '^0.19.2';
    devDeps['@stylexjs/unplugin'] = '^0.19.2';
  }

  return JSON.stringify({
    name: packageName,
    private: true,
    version: '0.1.0',
    type: 'module',
    engines: { node: APP_NODE_RANGE },
    scripts,
    dependencies: deps,
    devDependencies: devDeps,
  }, null, 2) + '\n';
}

// The scaffold's eslint.config.js for `template`.
function generateEslintConfig(template) {
  const ignores = template === 'islands' ? "['dist', '.ssr', 'node_modules']" : "['dist', 'node_modules']";
  const preset = template === 'fullstack'
    ? `  what.configs.recommended,
  // This template authors pages with h() on purpose (buildless, no compiler).
  { rules: { 'what/no-h-in-user-code': 'off' } },`
    : template === 'islands'
      ? `  // 'recommended' preset: this project's JSX uses the automatic runtime, not
  // the What compiler, so reactive text has to be written as a function.
  what.configs.recommended,
  // Pages under src/pages/ run once at build/SSR time and ship static HTML,
  // so read-once rules do not apply there (src/islands/ keeps them enabled).
  {
    files: ['src/pages/**/*.{js,jsx,ts,tsx}'],
    rules: {
      'what/no-prop-read-once': 'off',
      'what/no-state-read-once': 'off',
      'what/no-cleanup-reads-live': 'off',
    },
  },`
      : `  // 'compiler' preset: this project uses the What compiler (via Vite), which
  // handles event casing and reactive JSX wrapping automatically.
  what.configs.compiler,`;
  return `import what from 'eslint-plugin-what';
import tseslint from 'typescript-eslint';

export default [
  { ignores: ${ignores} },
${preset}
  { rules: { 'no-unused-vars': ['warn', { args: 'none', varsIgnorePattern: '^_' }] } },
  // TypeScript: typescript-eslint's parser, and its unused-variable rule,
  // which counts a name used only as a type.
  {
    files: ['**/*.{ts,tsx,mts,cts}'],
    languageOptions: { parser: tseslint.parser },
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['warn', { args: 'none', varsIgnorePattern: '^_' }],
    },
  },
];
`;
}

function generateViteConfig({ reactCompat, cssApproach }) {
  const imports = [];
  const plugins = [];

  imports.push(`import { defineConfig } from 'vite';`);

  // The What compiler compiles the app's JSX. With React support, what-react's
  // plugin runs React libraries on what-react and lets native files and React
  // files share one app: a React component in a native file is a React island
  // (what-react's MIXED.md).
  imports.push(`import what from 'what-compiler/vite';`);
  plugins.push('what()');
  if (reactCompat) {
    imports.push(`import { reactCompat } from 'what-react/vite';`);
    plugins.push("reactCompat({ react: ['src/react/'] })");
  }

  // MCP DevTools — auto-injects devtools client in dev mode for AI agent debugging
  imports.push(`import whatDevTools from 'what-devtools-mcp/vite-plugin';`);
  plugins.push('whatDevTools()');

  if (cssApproach === 'tailwind') {
    imports.push(`import tailwindcss from '@tailwindcss/vite';`);
    plugins.push('tailwindcss()');
  }

  if (cssApproach === 'stylex') {
    imports.push(`import stylex from '@stylexjs/unplugin/vite';`);
    plugins.push('stylex()');
  }

  let config = `${imports.join('\n')}

export default defineConfig({
  plugins: [${plugins.join(', ')}],`;

  if (reactCompat) {
    config += `
  // reactCompat() points every \`react\` import at what-react, in the dev
  // server, in a production build and in a server build. A React library you
  // install (zustand, @tanstack/react-query, react-router, ...) needs no
  // configuration here.`;
  }

  config += '\n});\n';
  return config;
}

function generateIndexHtml(packageName) {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${packageName}</title>
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <link rel="stylesheet" href="/src/styles.css" />
  </head>
  <body>
    <div id="app"></div>
    <script type="module" src="/src/main.jsx"></script>
  </body>
</html>
`;
}

function generateStyles({ cssApproach }) {
  if (cssApproach === 'tailwind') {
    // Tailwind v4: just one import, utility classes handle the rest
    return `@import "tailwindcss";

/* Custom styles — use Tailwind utility classes in your JSX instead */
`;
  }

  // Vanilla CSS and StyleX both get a baseline stylesheet
  return `:root {
  color-scheme: light;
  font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  background: #f4f6fb;
  color: #0f172a;
}

.app-shell {
  width: min(560px, calc(100vw - 2rem));
  background: #ffffff;
  border: 1px solid #dbe2ee;
  border-radius: 16px;
  padding: 2rem;
  box-shadow: 0 16px 40px rgba(15, 23, 42, 0.06);
}

.counter {
  margin-top: 1rem;
  display: inline-flex;
  align-items: center;
  gap: 0.75rem;
}

button {
  border: 1px solid #9aa7bb;
  background: #ffffff;
  color: #0f172a;
  width: 2.25rem;
  height: 2.25rem;
  border-radius: 10px;
  cursor: pointer;
}

button:hover {
  border-color: #2563eb;
}

output {
  min-width: 2ch;
  text-align: center;
  font-weight: 700;
}
`;
}

function generateMainJsx({ reactCompat, cssApproach }) {
  if (reactCompat) {
    return generateMainWithReactCompat({ cssApproach });
  }
  if (cssApproach === 'stylex') {
    return generateMainWithStyleX();
  }
  if (cssApproach === 'tailwind') {
    return generateMainWithTailwind();
  }
  return generateMainDefault();
}

function generateMainDefault() {
  return `import { mount, signal } from 'what-framework';

function App() {
  const count = signal(0);

  return (
    <main className="app-shell">
      <h1>What Framework</h1>
      <p>Compiler-first JSX, fine-grained signals.</p>

      <section className="counter">
        <button type="button" aria-label="Decrease count" onClick={() => count(c => c - 1)}>-</button>
        <output aria-live="polite" aria-atomic="true">{count()}</output>
        <button type="button" aria-label="Increase count" onClick={() => count(c => c + 1)}>+</button>
      </section>
    </main>
  );
}

mount(<App />, '#app');
`;
}

function generateMainWithTailwind() {
  return `import { mount, signal } from 'what-framework';

function App() {
  const count = signal(0);

  return (
    <main className="min-h-screen flex items-center justify-center bg-slate-50">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl p-8 shadow-lg">
        <h1 className="text-2xl font-bold text-slate-900">What Framework</h1>
        <p className="mt-1 text-slate-500">Compiler-first JSX + Tailwind CSS.</p>

        <section className="mt-6 inline-flex items-center gap-3">
          <button
            className="w-9 h-9 rounded-lg border border-slate-300 bg-white text-slate-900 hover:border-blue-600 cursor-pointer"
            type="button"
            aria-label="Decrease count"
            onClick={() => count(c => c - 1)}
          >
            -
          </button>
          <output aria-live="polite" aria-atomic="true" className="min-w-[2ch] text-center font-bold">{count()}</output>
          <button
            className="w-9 h-9 rounded-lg border border-slate-300 bg-white text-slate-900 hover:border-blue-600 cursor-pointer"
            type="button"
            aria-label="Increase count"
            onClick={() => count(c => c + 1)}
          >
            +
          </button>
        </section>
      </div>
    </main>
  );
}

mount(<App />, '#app');
`;
}

function generateMainWithStyleX() {
  return `import { mount, signal } from 'what-framework';
import * as stylex from '@stylexjs/stylex';

const styles = stylex.create({
  page: {
    minHeight: '100vh',
    display: 'grid',
    placeItems: 'center',
    background: '#f4f6fb',
    fontFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif',
  },
  shell: {
    width: 'min(560px, calc(100vw - 2rem))',
    background: '#ffffff',
    border: '1px solid #dbe2ee',
    borderRadius: 16,
    padding: '2rem',
    boxShadow: '0 16px 40px rgba(15, 23, 42, 0.06)',
  },
  heading: {
    fontSize: '1.5rem',
    fontWeight: 700,
    color: '#0f172a',
  },
  subtitle: {
    marginTop: '0.25rem',
    color: '#64748b',
  },
  counter: {
    marginTop: '1rem',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.75rem',
  },
  button: {
    width: '2.25rem',
    height: '2.25rem',
    borderRadius: 10,
    border: '1px solid #9aa7bb',
    background: '#ffffff',
    color: '#0f172a',
    cursor: 'pointer',
    ':hover': {
      borderColor: '#2563eb',
    },
  },
  output: {
    minWidth: '2ch',
    textAlign: 'center',
    fontWeight: 700,
  },
});

function App() {
  const count = signal(0);

  return (
    <main {...stylex.props(styles.page)}>
      <div {...stylex.props(styles.shell)}>
        <h1 {...stylex.props(styles.heading)}>What Framework</h1>
        <p {...stylex.props(styles.subtitle)}>Compiler-first JSX + StyleX.</p>

        <section {...stylex.props(styles.counter)}>
          <button {...stylex.props(styles.button)} type="button" aria-label="Decrease count" onClick={() => count(c => c - 1)}>-</button>
          <output aria-live="polite" aria-atomic="true" {...stylex.props(styles.output)}>{count()}</output>
          <button {...stylex.props(styles.button)} type="button" aria-label="Increase count" onClick={() => count(c => c + 1)}>+</button>
        </section>
      </div>
    </main>
  );
}

mount(<App />, '#app');
`;
}

// The React template: a native What app (what-compiler) that uses a React
// library. main.jsx is native; react/BearCounter.tsx calls zustand's hook, so
// what-react's plugin makes it a React file, and <BearCounter /> in the
// native App becomes a React island (what-react's MIXED.md).
function generateMainWithReactCompat({ cssApproach }) {
  const header = `import { mount, signal } from 'what-framework';
import { SkipLink } from 'what-framework/a11y';
import { BearCounter } from './react/BearCounter';
`;
  const note = `// App is a native What component: it runs once, and {count()} updates only
// that text. BearCounter is a React component (its file calls zustand's
// hook), so it renders as a React island here: React rules inside it,
// native rules around it.`;

  if (cssApproach === 'tailwind') {
    return `${header}
${note}
function App() {
  const count = signal(0, 'count');

  return (
    <>
      <SkipLink />
      <main id="main" tabIndex={-1} className="min-h-screen flex items-center justify-center bg-slate-50">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl p-8 shadow-lg">
          <h1 className="text-2xl font-bold text-slate-900">What Framework</h1>
          <p className="mt-1 text-slate-500">Native What + a React library, with Tailwind CSS.</p>

          <section className="mt-6 inline-flex items-center gap-3">
            <button
              className="w-9 h-9 rounded-lg border border-slate-300 bg-white text-slate-900 hover:border-blue-600 cursor-pointer"
              type="button" aria-label="Decrease count" onClick={() => count(c => c - 1)}
            >
              -
            </button>
            <output aria-live="polite" aria-atomic="true" className="min-w-[2ch] text-center font-bold">{count()}</output>
            <button
              className="w-9 h-9 rounded-lg border border-slate-300 bg-white text-slate-900 hover:border-blue-600 cursor-pointer"
              type="button" aria-label="Increase count" onClick={() => count(c => c + 1)}
            >
              +
            </button>
          </section>

          <BearCounter />
        </div>
      </main>
    </>
  );
}

mount(<App />, '#app');
`;
  }

  if (cssApproach === 'stylex') {
    return `${header}import * as stylex from '@stylexjs/stylex';

const styles = stylex.create({
  page: {
    minHeight: '100vh',
    display: 'grid',
    placeItems: 'center',
    background: '#f4f6fb',
    fontFamily: 'ui-sans-serif, system-ui, -apple-system, sans-serif',
  },
  shell: {
    width: 'min(560px, calc(100vw - 2rem))',
    background: '#ffffff',
    border: '1px solid #dbe2ee',
    borderRadius: 16,
    padding: '2rem',
    boxShadow: '0 16px 40px rgba(15, 23, 42, 0.06)',
  },
  heading: { fontSize: '1.5rem', fontWeight: 700, color: '#0f172a' },
  subtitle: { marginTop: '0.25rem', color: '#64748b' },
  counter: {
    marginTop: '1rem',
    display: 'inline-flex',
    alignItems: 'center',
    gap: '0.75rem',
  },
  button: {
    width: '2.25rem',
    height: '2.25rem',
    borderRadius: 10,
    border: '1px solid #9aa7bb',
    background: '#ffffff',
    color: '#0f172a',
    cursor: 'pointer',
    ':hover': { borderColor: '#2563eb' },
  },
  output: { minWidth: '2ch', textAlign: 'center', fontWeight: 700 },
});

${note}
function App() {
  const count = signal(0, 'count');

  return (
    <>
      <SkipLink />
      <main id="main" tabIndex={-1} {...stylex.props(styles.page)}>
        <div {...stylex.props(styles.shell)}>
          <h1 {...stylex.props(styles.heading)}>What Framework</h1>
          <p {...stylex.props(styles.subtitle)}>Native What + a React library, with StyleX.</p>

          <section {...stylex.props(styles.counter)}>
            <button {...stylex.props(styles.button)} type="button" aria-label="Decrease count" onClick={() => count(c => c - 1)}>-</button>
            <output aria-live="polite" aria-atomic="true" {...stylex.props(styles.output)}>{count()}</output>
            <button {...stylex.props(styles.button)} type="button" aria-label="Increase count" onClick={() => count(c => c + 1)}>+</button>
          </section>

          <BearCounter />
        </div>
      </main>
    </>
  );
}

mount(<App />, '#app');
`;
  }

  return `${header}
${note}
function App() {
  const count = signal(0, 'count');

  return (
    <>
      <SkipLink />
      <main id="main" tabIndex={-1} className="app-shell">
        <h1>What Framework</h1>
        <p>Native What components, with a React library inside.</p>

        <section className="counter">
          <button type="button" aria-label="Decrease count" onClick={() => count(c => c - 1)}>-</button>
          <output aria-live="polite" aria-atomic="true">{count()}</output>
          <button type="button" aria-label="Increase count" onClick={() => count(c => c + 1)}>+</button>
        </section>

        <BearCounter />
      </main>
    </>
  );
}

mount(<App />, '#app');
`;
}

// src/react/BearCounter.tsx of the React template: a React file, written as any
// React component is.
function generateBearCounter({ cssApproach }) {
  const store = `import { create } from 'zustand';

type BearStore = {
  bears: number;
  increase: () => void;
  reset: () => void;
};

export const useStore = create<BearStore>()((set) => ({
  bears: 0,
  increase: () => set((state) => ({ bears: state.bears + 1 })),
  reset: () => set({ bears: 0 }),
}));
`;
  if (cssApproach === 'tailwind') {
    return `${store}
export function BearCounter() {
  const bears = useStore((state) => state.bears);
  const increase = useStore((state) => state.increase);
  const reset = useStore((state) => state.reset);

  return (
    <div className="mt-6 p-4 bg-amber-50 border border-amber-200 rounded-xl">
      <p className="text-sm text-amber-700 font-medium">Zustand store (React library)</p>
      <output aria-live="polite" aria-atomic="true" className="block mt-1 text-2xl font-bold text-amber-900">{bears} bears</output>
      <div className="mt-2 flex gap-2">
        <button
          className="px-3 py-1 rounded-lg border border-amber-300 bg-white text-amber-800 hover:border-amber-500 cursor-pointer text-sm"
          onClick={increase}
        >
          Add bear
        </button>
        <button
          className="px-3 py-1 rounded-lg border border-amber-300 bg-white text-amber-800 hover:border-amber-500 cursor-pointer text-sm"
          onClick={reset}
        >
          Reset
        </button>
      </div>
    </div>
  );
}
`;
  }
  if (cssApproach === 'stylex') {
    return `${store}import * as stylex from '@stylexjs/stylex';

const styles = stylex.create({
  box: {
    marginTop: '1.5rem',
    padding: '1rem',
    background: '#fffbeb',
    border: '1px solid #fde68a',
    borderRadius: 12,
  },
  label: { fontSize: '0.875rem', color: '#92400e', fontWeight: 500 },
  count: { display: 'block', marginTop: '0.25rem', fontSize: '1.5rem', fontWeight: 700, color: '#78350f' },
  buttons: { marginTop: '0.5rem', display: 'flex', gap: '0.5rem' },
  button: {
    padding: '0.25rem 0.75rem',
    borderRadius: 8,
    border: '1px solid #fbbf24',
    background: '#ffffff',
    color: '#78350f',
    cursor: 'pointer',
    fontSize: '0.875rem',
    ':hover': { borderColor: '#d97706' },
  },
});

export function BearCounter() {
  const bears = useStore((state) => state.bears);
  const increase = useStore((state) => state.increase);
  const reset = useStore((state) => state.reset);

  return (
    <div {...stylex.props(styles.box)}>
      <p {...stylex.props(styles.label)}>Zustand store (React library)</p>
      <output aria-live="polite" aria-atomic="true" {...stylex.props(styles.count)}>{bears} bears</output>
      <div {...stylex.props(styles.buttons)}>
        <button {...stylex.props(styles.button)} onClick={increase}>Add bear</button>
        <button {...stylex.props(styles.button)} onClick={reset}>Reset</button>
      </div>
    </div>
  );
}
`;
  }
  return `${store}
export function BearCounter() {
  const bears = useStore((state) => state.bears);
  const increase = useStore((state) => state.increase);
  const reset = useStore((state) => state.reset);

  return (
    <div className="zustand-demo">
      <p className="zustand-label">Zustand store (React library)</p>
      <output aria-live="polite" aria-atomic="true" className="zustand-count">{bears} bears</output>
      <div className="zustand-buttons">
        <button className="zustand-btn" onClick={increase}>Add bear</button>
        <button className="zustand-btn" onClick={reset}>Reset</button>
      </div>
    </div>
  );
}
`;
}

function generateStylesWithReactCompat() {
  return `:root {
  color-scheme: light;
  font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  display: grid;
  place-items: center;
  background: #f4f6fb;
  color: #0f172a;
}

.app-shell {
  width: min(560px, calc(100vw - 2rem));
  background: #ffffff;
  border: 1px solid #dbe2ee;
  border-radius: 16px;
  padding: 2rem;
  box-shadow: 0 16px 40px rgba(15, 23, 42, 0.06);
}

.counter {
  margin-top: 1rem;
  display: inline-flex;
  align-items: center;
  gap: 0.75rem;
}

button {
  border: 1px solid #9aa7bb;
  background: #ffffff;
  color: #0f172a;
  width: 2.25rem;
  height: 2.25rem;
  border-radius: 10px;
  cursor: pointer;
}

button:hover {
  border-color: #2563eb;
}

output {
  min-width: 2ch;
  text-align: center;
  font-weight: 700;
}

/* Zustand demo */
.zustand-demo {
  margin-top: 1.5rem;
  padding: 1rem;
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: 12px;
}

.zustand-label {
  font-size: 0.875rem;
  color: #92400e;
  font-weight: 500;
  margin: 0;
}

.zustand-count {
  display: block;
  text-align: left;
  margin: 0.25rem 0 0;
  font-size: 1.5rem;
  font-weight: 700;
  color: #78350f;
}

.zustand-buttons {
  margin-top: 0.5rem;
  display: flex;
  gap: 0.5rem;
}

.zustand-btn {
  width: auto;
  height: auto;
  padding: 0.25rem 0.75rem;
  border-radius: 8px;
  border: 1px solid #fbbf24;
  background: #ffffff;
  color: #78350f;
  cursor: pointer;
  font-size: 0.875rem;
}

.zustand-btn:hover {
  border-color: #d97706;
}
`;
}

function generateReadme(packageName, { reactCompat, cssApproach, template }) {
  let notes = template === 'fullstack'
    ? `- Canonical package name is \`what-framework\`.
- Pages are authored with \`h()\` in plain .js so they run isomorphically (Node
  SSR + browser hydration) with no compile step.
- Event handlers accept both \`onClick\` and \`onclick\`.
- Lint with \`npm run lint\` (eslint-plugin-what).`
    : `- Canonical package name is \`what-framework\`.
- Uses the What compiler for JSX transforms and automatic reactivity.
- Vite is preconfigured; use \`npm run dev/build/preview\`.
- Event handlers accept both \`onClick\` and \`onclick\`; docs and templates use \`onClick\`.
- Lint with \`npm run lint\` (eslint-plugin-what).
- Bun is also supported: \`bun create what@latest\`, \`bun run dev\`.`;

  if (reactCompat) {
    notes += `
- The compatibility runtime reports React version \`18.3.1\`. The included React 19 types check JSX and library APIs. Libraries that require a React 19 runtime version may reject the shim.
- React libraries work through \`what-react\`. Your files stay native What; a file that imports \`react\` or calls a React library's hook (like \`src/react/BearCounter.tsx\`) is a React file, and its components render as React islands inside native ones. See what-react's MIXED.md.
- The \`what-react/vite\` plugin points every \`react\` import at what-react, in \`vite\`, \`vite build\` and a server build. A React library needs no entry in \`vite.config.js\`.
- TypeScript: put React .tsx files under \`src/react/\` and run \`npm run typecheck\`. TypeScript checks that directory with React's JSX types and other files with What's.`;
  }

  if (cssApproach === 'tailwind') {
    notes += `
- Tailwind CSS v4 is configured via the \`@tailwindcss/vite\` plugin.`;
  }

  if (cssApproach === 'stylex') {
    notes += `
- StyleX is configured via \`@stylexjs/unplugin\`. Define styles with \`stylex.create()\` and apply with \`{...stylex.props()}\`.`;
  }

  if (template === 'islands') {
    return `# ${packageName}

A static What Framework site. Pages are JSX, rendered to plain HTML at build
time, and only the interactive parts (islands) ship JavaScript.

## Run

${APP_REQUIREMENTS}

\`\`\`bash
npm install
npm run dev       # renders each page on request -> http://localhost:5173
npm run build     # writes dist/<page>/index.html plus the island bundle
npm run preview   # serves dist/ the way a static host would
\`\`\`

\`dist/\` is plain files, so any static host can serve it.

## Structure

- \`src/pages/\`: one component per page. \`Home.jsx\` holds the island;
  \`About.jsx\` has none, so it runs no framework code in the browser.
- \`src/components/Layout.jsx\`: the shared header, footer and page title.
- \`src/islands/Counter.jsx\`: the interactive island. Its HTML is in the page
  before any script runs; the browser then hydrates it in place.
- \`src/entry-server.js\`: the route table and the document shell. The dev
  server renders from it on every request, and \`build.js\` renders every route
  from it once.
- \`src/entry-client.js\`: the one script every page loads. When the page has
  an island it registers each one and calls \`hydrateIslands()\`; each island
  is fetched when its trigger fires. A page without islands runs nothing.
- \`vite.config.js\`: the JSX setup and the dev-server page renderer.
- \`build.js\`: builds the client bundle, builds the server half, then writes
  every route with \`exportStatic()\`.

## Adding things

- **A page:** create \`src/pages/Pricing.jsx\` and add a row for it to \`routes\`
  in \`src/entry-server.js\`.
- **An island:** create it in \`src/islands/\`, register it by name in
  \`src/entry-client.js\`, and place it in a page inside
  \`<Island name="..." mode="...">\` with the component as its child, so its
  HTML is server-rendered.

## Notes

- JSX here uses What's automatic runtime (\`jsxImportSource: "what-framework"\`):
  an island hydrates over its server-rendered markup from an unbuilt vnode tree,
  which compiled JSX does not produce. There is no compiler auto-wrapping, so
  reactive text is written as a function: \`{() => count()}\`.
- An island's \`mode\` decides when it hydrates: \`load\`, \`idle\`, \`visible\`,
  \`action\` (first interaction), \`media\`, or \`static\` (never).
- Lint with \`npm run lint\` (eslint-plugin-what).
`;
  }

  if (template === 'fullstack') {
    return `# ${packageName}

A full-stack What Framework app: file-routed SSR, server loaders, server
actions, client hydration, and origin-first ISR (stale-while-revalidate,
on-demand revalidation and poll regeneration). It needs no CDN. Development is buildless: the server serves the client entry and
the framework as native ES modules.

## Run

${APP_REQUIREMENTS}

\`\`\`bash
npm install
npm run dev      # SSR server with auto-restart on change → http://localhost:3000
npm start        # same server, no watcher (production entry point)
npm run build    # Vura deploy output in dist/ (only needed to deploy to Vura)
\`\`\`

Set \`WHAT_REVALIDATE_SECRET\` in production to enable the on-demand
revalidation webhook (\`POST /__what_revalidate\`). Without it the app still
serves, logs one warning, and that path returns 404:

\`\`\`bash
WHAT_REVALIDATE_SECRET=$(node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))") \\
PUBLIC_ORIGIN=https://blog.example \\
NODE_ENV=production npm start
\`\`\`

The server listens on every interface in production and on \`127.0.0.1\` in
development, and prints the address it bound. Set \`HOST\` to pick another
(\`HOST=0.0.0.0 npm run dev\` to reach the dev server from a container or
another device). On SIGTERM or SIGINT it stops taking connections and gives
open requests \`SHUTDOWN_TIMEOUT_MS\` (default 5000) to finish before it
closes them and exits.

With \`NODE_ENV=production\` the page maps the framework's production modules
(\`dist/*.min.js\`, and what-core as a few bundled files) and lists every module the client entry imports as
\`<link rel="modulepreload">\`, so the browser fetches them all at once.
\`server.js\` sends static files through \`sendFile()\`: br or gzip for text,
an ETag with 304 on a repeat visit, and \`Cache-Control: no-cache\` (revalidate
each time; the URLs carry no content hash). Development serves the sources
with \`no-store\`. The HTML itself is never compressed.

Set \`PUBLIC_ORIGIN\` to the site's public origin (several, comma-separated).
Only its pages are cached: a request naming any other Host is rendered for
itself, never stored. Development defaults to \`http://localhost:PORT\` and
\`http://127.0.0.1:PORT\`; in production without it the app logs one warning and
caches a page for any Host a request names. A value that names no origin
(\`" , "\`), or an origin without its scheme (\`blog.example\`), stops the server
with an error naming the value. Behind a TLS proxy, have it send
\`X-Forwarded-Proto\`: the request's origin takes the scheme it reports.

## Deploy to Vura

\`npm run build\` writes Vura's build output to \`dist/\`:

- \`dist/static/\`: \`public/\`, the client files listed in \`client-files.js\` and
  the framework modules, served by the CDN at the same URL paths.
- \`dist/functions/_/index.js\`: \`function.js\` bundled by esbuild into one file. Vura
  runs it as one Cloudflare Worker (scale to zero, Node APIs through
  \`nodejs_compat\`) that renders pages, runs server actions and answers the
  revalidate webhook, using the same \`createHandler()\` as \`server.js\`. It has
  no \`node_modules\`, so the build first writes the page's import map to
  \`import-map.json\` and its module preloads to \`module-preloads.json\` (both
  gitignored) for it to bundle.
- \`dist/manifest.json\`: one catch-all serverless route, so the deploy fits the
  free tier (static files plus one Function, no dedicated server).

The deploy is a production build: the page loads the framework's production
modules (\`dist/*.min.js\`, no development code), and the Function runs in
production whatever its host sets \`NODE_ENV\` to. Build with
\`NODE_ENV=development npm run build\` for a development deploy.

The ISR cache is in memory, per Worker isolate: a new isolate begins with an
empty cache, and \`revalidatePath\` or the webhook purges only the isolate that
ran it (the others refresh when their copy goes stale). A stale page is served
at once and regenerated after the response, under the Worker's
\`ctx.waitUntil\`. Swap \`createMemoryStore()\` in \`server.js\` for a shared store
if you need one cache across isolates.

The Function reads the same environment as \`npm start\`: set \`PUBLIC_ORIGIN\` in
its environment to the deploy's public origin (\`https://\` and the domain it is
served on; several, comma-separated). Without it, every cold start logs the
warning above and the cache stores a page for any Host a request names; an
origin given without its scheme stops the Function with an error naming the
value. Set \`WHAT_REVALIDATE_SECRET\` there too to enable the webhook.

The poll scheduler in \`server.js\` does not run in the Function, which only runs
while it serves a request. Scheduled revalidation is a call to the webhook,
from Vura's scheduler or any cron: \`POST /__what_revalidate\` with the header
\`x-what-revalidate-secret: <WHAT_REVALIDATE_SECRET>\` and a JSON body such as
\`{"paths": ["/"]}\` or \`{"tags": ["posts"]}\`. Without the secret set, that path
answers 404; with a wrong or missing header, 401.

## Structure

- \`src/pages/*\` — pages. Each may export \`page\` (route config), \`loader\` (server
  data), \`getStaticPaths\` (pre-render), and a default component.
- \`src/actions/*\` — server-only mutations and helpers. To call an action from a
  hydrated page, put its declaration in a browser-served module such as
  \`src/components/post-actions.js\` and import any server-only helpers inside
  its callback. See the example in CLAUDE.md. A module the browser loads
  imports \`action\`, \`revalidatePath\` and \`<Form>\` from
  \`what-framework/actions\`; \`what-framework/server\` is for the files only
  the server runs (\`server.js\`, \`function.js\`, \`build.js\`, \`src/actions/\`).
- \`src/routes.js\` — the route table (loaders/getStaticPaths/page bound per route).
- \`src/entry-client.js\` — client hydration entry: re-renders the matched page
  with the server's loader data (\`#__what_data\`) and attaches interactivity.
- \`server.js\`: Node adapter + ISR engine + revalidate webhook + poll scheduler
  + static serving. Static serving is deny-by-default: only the client files
  listed in \`client-files.js\` (\`src/entry-client.js\`, \`src/styles.css\`,
  \`src/pages/\`, \`src/components/\`, the framework sources) and \`public/\` are
  served over HTTP. Server-only code (\`src/db.js\`, \`src/actions/\`,
  \`src/routes.js\`) returns 404.
- \`client-files.js\`: the one list of files the browser may load. \`server.js\`
  serves it and \`npm run build\` publishes it; add new client-side files here.
- \`function.js\` / \`build.js\`: the Vura Function entry and the build that
  bundles it (see Deploy to Vura).
- \`what.config.js\`: app config. Nothing in this template reads it; the
  comment in the file says what does.

## Adding a page

Create the page module in \`src/pages/\` (a default component written with
\`h()\`, plus \`page\` and \`loader\` exports as it needs), add its route to
\`src/routes.js\`, and add it to \`matchPage()\` in \`src/entry-client.js\`.
The server renders a page from the route table alone, but the browser hydrates
only what \`matchPage()\` returns: a page missing there shows, and its buttons
and other handlers do nothing.

The \`/new\` form works without JavaScript: it SSRs hidden \`_action\`,
\`what-csrf-token\` and \`_redirect\` fields, so a plain form-encoded POST to
\`/__what_action\` dispatches the action and redirects. With JavaScript,
\`src/entry-client.js\` upgrades it to a JSON fetch (no full-page reload),
and a call the server refuses (a body over its limit, an action that throws)
is shown in the form.

The \`/edit/:slug\` editor shows a server validation error next to what the
visitor typed, with and without JavaScript, and goes to the post once it is
saved: its \`<Form>\`'s action is the dispatch of
\`useActionState(savePostAction, null)\` (\`src/components/post-actions.js\`),
the title's \`defaultValue\` comes from the state, and the action redirects
with \`getResponse().redirect()\` when the save succeeds. Without JavaScript the
form posts to the editor's own URL, and the server renders it with the
action's result.
Unknown posts (\`/blog/nope\`) return a real 404 and are never ISR-cached.

### ISR cheat-sheet

- \`page = { mode: 'static', revalidate: 60 }\` → cached, regenerated in the
  background after 60s (stale-while-revalidate). Check the \`X-What-Cache\`
  response header: MISS on first hit, HIT after.
- \`page = { mode: 'server' }\` → always fresh, never cached.
- \`revalidatePath('/')\` / \`revalidateTag('posts')\` → on-demand purge.
- \`POST /__what_revalidate\` with \`WHAT_REVALIDATE_SECRET\` → CMS-triggered purge.

## Notes

${notes}
`;
  }

  return `# ${packageName}

## Run

${APP_REQUIREMENTS}

\`\`\`bash
npm install
npm run dev
\`\`\`

Open [http://localhost:5173](http://localhost:5173).

## Notes

${notes}
`;
}

// ---------------------------------------------------------------------------
// Full-stack template — file-routed SSR pages, server loaders, getStaticPaths,
// origin-first ISR, and a server action that revalidates the cache. Authored
// with h() in plain .js so it runs with `node server.js` (no build step) while
// `npm run dev` still serves the client. Mirrors examples/blog (proven by its
// e2e suite). The full loop: SSR → loader → ISR (MISS→HIT) → action → revalidate.
// ---------------------------------------------------------------------------
function generateFullstackFiles(root, packageName) {
  mkdirSync(resolve(root, 'src', 'pages'), { recursive: true });
  mkdirSync(resolve(root, 'src', 'actions'), { recursive: true });

  // Tiny in-memory "database". Swap for SQLite/Postgres — the loader/action
  // contract is identical.
  writeFileSync(resolve(root, 'src', 'db.js'), `// In-memory demo data. A real app would use SQLite/Postgres; the loader and
// action contracts are identical either way.

const posts = [
  { slug: 'hello-world', title: 'Hello, World', body: 'The first post.', createdAt: 1 },
  { slug: 'why-signals', title: 'Why Signals', body: 'Fine-grained reactivity, no virtual DOM, components run once.', createdAt: 2 },
];

export function listPosts() {
  return [...posts].sort((a, b) => b.createdAt - a.createdAt);
}

export function getPost(slug) {
  return posts.find((p) => p.slug === slug) || null;
}

export function createPost({ title, body }) {
  const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const post = { slug, title, body, createdAt: Date.now() };
  posts.push(post);
  return post;
}

export function updatePostTitle(slug, title) {
  const post = getPost(slug);
  if (post) post.title = title;
  return post;
}
`);

  // The editor's action, declared where the browser can load it: the page
  // calls it. Its callback runs on the server only, where it imports the
  // database.
  mkdirSync(resolve(root, 'src', 'components'), { recursive: true });
  writeFileSync(resolve(root, 'src', 'components', 'post-actions.js'), `// The post editor's server action. The browser loads this module (the edit
// page calls the action), so the database is imported inside the callback,
// which only ever runs on the server.
//
// It is called as savePostAction(previousState, fields), with and without
// JavaScript. A validation failure is a value it returns, not a throw: the
// edit page shows it next to what the visitor typed, exactly as typed (the
// trimmed title is what is checked and saved). A save redirects to the post:
// a 303 without JavaScript, a client navigation with it. Like createPost, it
// checks no caller: anyone can call it with any slug. In a real app, check the
// session here first (getRequest() is the caller's request).
//
// action and revalidatePath come from what-framework/actions, the part of
// what-framework/server a browser module needs: importing the full server
// entry here would make the browser load its renderer and adapters too.

import { getResponse } from 'what-framework';
import { action, revalidatePath } from 'what-framework/actions';

export const savePostAction = action(async (previous, fields) => {
  const typed = String(fields.title ?? '');
  const title = typed.trim();
  if (title.length < 3) return { error: 'Title needs three characters', fields: { title: typed } };
  const { updatePostTitle } = await import('../db.js');
  const post = updatePostTitle(String(fields.slug), title);
  if (!post) return { error: 'That post no longer exists', fields: { title: typed } };
  await revalidatePath(\`/blog/\${post.slug}\`);
  getResponse().redirect(\`/blog/\${post.slug}\`);
  return { saved: true };
}, { id: 'savePost', revalidate: ['/'] });
`);

  // Server action: mutate, then revalidate the cached pages it affects.
  writeFileSync(resolve(root, 'src', 'actions', 'posts.js'), `// Server action: create a post, then revalidate the cached home listing.
// \`revalidate: ['/']\` purges the origin ISR cache (and any CDN) when the
// action succeeds, so the new post appears on the next request; call
// revalidatePath() from what-framework/server for a path known only then.

import { action } from 'what-framework/server';
import { createPost } from '../db.js';

export const createPostAction = action(
  async ({ title, body }) => {
    const post = createPost({ title, body });
    return { ok: true, slug: post.slug };
  },
  { id: 'createPost', revalidate: ['/'] } // purge the home listing on success
);
`);

  // Home page — static + ISR, lists posts via a loader, plus a hydrated
  // counter that proves the client entry attaches interactivity.
  writeFileSync(resolve(root, 'src', 'pages', 'home.js'), `// Home page.
//   export const page   -> route config (JSON-safe: mode, revalidate, tags)
//   export const loader -> runs on the server before render; result -> loaderData
//   export default      -> the page component (runs once, no re-renders)
//
// This module is isomorphic: the server renders it to HTML, then
// src/entry-client.js hydrates the same component in the browser (reusing the
// server DOM and attaching the onclick handler + reactive text below).
// Server-only code (the database) is imported lazily INSIDE the loader, which
// only ever runs on the server — so the browser never requests /src/db.js
// (and server.js refuses to serve it anyway).

import { h, Head, signal, useLoaderData } from 'what-framework';

export const page = { mode: 'static', revalidate: 60, tags: ['posts'] };

export const loader = async () => {
  const { listPosts } = await import('../db.js'); // server-only
  return { posts: listPosts() };
};

export default function Home() {
  const { posts } = useLoaderData();
  const likes = signal(0, 'likes');
  return h('main', { class: 'container' },
    h(Head, {
      title: '${packageName}',
      meta: [{ name: 'description', content: 'A full-stack app built with What Framework' }],
    }),
    h('h1', {}, '${packageName}'),
    h('p', {}, 'Server-rendered, ISR-cached, hydrated on the client.'),
    h('section', { class: 'like-demo' },
      h('button', { onclick: () => likes(n => n + 1) }, 'Like'),
      h('output', {}, () => String(likes())),
      h('span', { class: 'hint' }, 'hydrated — this button works in the browser')
    ),
    h('ul', {}, posts.map((p) =>
      h('li', { key: p.slug }, h('a', { href: \`/blog/\${p.slug}\` }, p.title))
    )),
    h('p', {}, h('a', { href: '/new' }, '+ New post'))
  );
}
`);

  // Dynamic /blog/[slug] — loader + getStaticPaths + ISR + per-post <Head>.
  writeFileSync(resolve(root, 'src', 'pages', 'post.js'), `// Dynamic post page. getStaticPaths pre-renders known slugs at build; unknown
// slugs render on first hit (fallback: 'blocking') and are then cached.
// The database import lives inside the loader/getStaticPaths (server-only),
// keeping /src/db.js out of the browser. A missing post answers 404
// (response.setStatus), which the ISR cache never stores.

import { h, Head, useLoaderData } from 'what-framework';

export const page = { mode: 'static', revalidate: 60, tags: ['posts'] };

export const loader = async ({ params, response }) => {
  const { getPost } = await import('../db.js'); // server-only
  const post = getPost(params.slug);
  if (!post) response.setStatus(404);
  return { post };
};

export async function getStaticPaths() {
  const { listPosts } = await import('../db.js'); // server-only
  return {
    paths: listPosts().map((p) => ({ params: { slug: p.slug } })),
    fallback: 'blocking',
  };
}

export default function Post() {
  const { post } = useLoaderData();
  if (!post) return h('main', { class: 'container' }, h('h1', {}, 'Not found'));
  return h('main', { class: 'container' },
    h(Head, {
      title: \`\${post.title} — ${packageName}\`,
      meta: [{ property: 'og:title', content: post.title }],
    }),
    h('article', {}, h('h1', {}, post.title), h('p', {}, post.body)),
    h('p', {}, h('a', { href: '/' }, '← Back'), ' · ', h('a', { href: \`/edit/\${post.slug}\` }, 'Edit'))
  );
}
`);

  // /edit/:slug — server validation with and without JavaScript.
  writeFileSync(resolve(root, 'src', 'pages', 'edit.js'), `// Post editor: one form with server validation that works with and without
// JavaScript. Its action is the dispatch of useActionState(savePostAction):
//   - With JS: the action's result becomes \`state\`, then the form resets to
//     the defaults that state gives, so the typed title stays next to the
//     error.
//   - No JS: the form posts to this page's own URL with the state it holds;
//     the server runs the action and renders this page with its result.
//     Reloading that page, or going back to it, posts the form again, as
//     with any form POST: a save redirects, so only an error page does.
// A save redirects to the post in both modes (the action's
// getResponse().redirect()). mode:'server': an editor is one visitor's page.
// A call the server refuses (a body over its bodyLimit: ERR_PAYLOAD_TOO_LARGE,
// with \`limit\`) or an action that throws reaches the <ErrorBoundary> around
// the component whose useActionState dispatched it, which says so.
// <Form> comes from what-framework/actions, the client-safe part of
// what-framework/server, because the browser loads this page.

import { h, ErrorBoundary, Head, useActionState, useLoaderData } from 'what-framework';
import { Form } from 'what-framework/actions';
import { savePostAction } from '../components/post-actions.js';

export const page = { mode: 'server' };

export const loader = async ({ params, response }) => {
  const { getPost } = await import('../db.js'); // server-only
  const post = getPost(params.slug);
  if (!post) response.setStatus(404);
  return { post };
};

export default function EditPost() {
  const { post } = useLoaderData();
  if (!post) return h('main', { class: 'container' }, h('h1', {}, 'Not found'));
  return h('main', { class: 'container' },
    h(Head, { title: \`Edit \${post.title} — ${packageName}\` }),
    h('h1', {}, 'Edit post'),
    h(ErrorBoundary, { fallback: ({ error, reset }) => h('p', { role: 'alert' },
      error.code !== 'ERR_PAYLOAD_TOO_LARGE' ? \`Could not save: \${error.message}\` : error.limit !== undefined ? \`Too large: the limit is \${error.limit} bytes.\` : error.message,
      ' ', h('button', { type: 'button', onClick: reset }, 'Try again')) },
      h(PostForm, { post })),
    h('p', {}, h('a', { href: \`/blog/\${post.slug}\` }, '← Back'))
  );
}

function PostForm({ post }) {
  const [state, save] = useActionState(savePostAction, null);
  return h(Form, { action: save },
    h('input', { type: 'hidden', name: 'slug', value: post.slug }),
    h('label', {}, 'Title ', h('input', { name: 'title', defaultValue: () => state()?.fields?.title ?? post.title })),
    () => (state()?.error ? h('p', { role: 'alert' }, state().error) : null),
    h('button', { type: 'submit' }, 'Save')
  );
}
`);

  // /new — mode:'server' (never cached), posts to the createPost action.
  writeFileSync(resolve(root, 'src', 'pages', 'new.js'), `// New-post form. mode:'server' so it's always fresh — which also means the
// per-user CSRF token can be SSR'd into the form (never into shared cache).
//
// The form works two ways:
//   - No JS: a plain form-encoded POST to /__what_action. The hidden fields
//     carry the action id (_action), the double-submit CSRF token
//     (what-csrf-token) and the post-submit redirect (_redirect).
//   - With JS: src/entry-client.js intercepts submit and posts JSON with the
//     X-What-Action header (the action protocol), then navigates to the post,
//     or shows in the form why the server refused the call.

import { h, Head, useLoaderData } from 'what-framework';

export const page = { mode: 'server' };

// server.js passes the per-request CSRF token (the same one the framework
// Set-Cookies and embeds as the <meta> tag) into loaders; fall back to the
// visitor's existing cookie. Rendered into the hidden field below so the
// no-JS form post passes the double-submit check.
export const loader = ({ request, csrfToken }) => {
  if (csrfToken) return { csrfToken };
  const cookie = request && request.headers && typeof request.headers.get === 'function'
    ? request.headers.get('cookie')
    : '';
  const match = cookie ? cookie.match(/(?:^|;\\s*)what-csrf=([^;]+)/) : null;
  return { csrfToken: match ? decodeURIComponent(match[1]) : '' };
};

export default function NewPost() {
  const { csrfToken } = useLoaderData();
  return h('main', { class: 'container' },
    h(Head, { title: 'New post — ${packageName}' }),
    h('h1', {}, 'New post'),
    h('form', { method: 'post', action: '/__what_action', 'data-action': 'createPost', 'data-enhance': '' },
      h('input', { type: 'hidden', name: '_action', value: 'createPost' }),
      h('input', { type: 'hidden', name: 'what-csrf-token', value: csrfToken || '' }),
      h('input', { type: 'hidden', name: '_redirect', value: '/' }),
      h('input', { name: 'title', placeholder: 'Title', required: true }),
      h('textarea', { name: 'body', placeholder: 'Write something…', required: true }),
      h('button', { type: 'submit' }, 'Publish')
    ),
    h('p', {}, h('a', { href: '/' }, '← Back'))
  );
}
`);

  // Route table. In a JSX app the vite plugin generates this from src/pages/**;
  // here it's hand-written so the app runs with plain \`node server.js\`.
  writeFileSync(resolve(root, 'src', 'routes.js'), `// Each entry carries the page's default component plus its live
// loader/getStaticPaths/page bindings.

import Home, { loader as homeLoader, page as homePage } from './pages/home.js';
import Post, { loader as postLoader, getStaticPaths as postPaths, page as postPage } from './pages/post.js';
import NewPost, { loader as newLoader, page as newPage } from './pages/new.js';
import EditPost, { loader as editLoader, page as editPage } from './pages/edit.js';

// Importing the action registers it so /__what_action can dispatch it (the
// editor's comes with its page).
import './actions/posts.js';

export const routes = [
  { path: '/', component: Home, loader: homeLoader, page: homePage, mode: homePage.mode },
  { path: '/blog/:slug', component: Post, loader: postLoader, getStaticPaths: postPaths, page: postPage, mode: postPage.mode },
  { path: '/new', component: NewPost, loader: newLoader, page: newPage, mode: newPage.mode },
  { path: '/edit/:slug', component: EditPost, loader: editLoader, page: editPage, mode: editPage.mode },
];
`);

  // Client hydration entry — loaded by the SSR document (see server.js). Reuses
  // the server-rendered DOM and attaches interactivity. No bundler involved:
  // the browser resolves 'what-framework' through the import map server.js
  // injects, and ./pages/* are served as plain ES modules.
  writeFileSync(resolve(root, 'src', 'entry-client.js'), `// Client hydration entry.
// The SSR document loads this as a native ES module. It matches the current
// URL to a page component, re-runs it with the server's loader data (pages
// call useLoaderData(), which reads the #__what_data payload the server
// embedded), and hydrate() walks the existing server-rendered DOM — attaching
// event handlers and reactive bindings instead of recreating elements.
//
// NOTE: import page modules directly, never ./routes.js — the route table also
// imports the server actions, which pull in Node-only modules.

import { h, hydrate } from 'what-framework';
import Home from './pages/home.js';
import Post from './pages/post.js';
import NewPost from './pages/new.js';
import EditPost from './pages/edit.js';

function matchPage(pathname) {
  if (pathname === '/') return h(Home, {});
  const post = pathname.match(/^\\/blog\\/([^/]+)\\/?$/);
  if (post) return h(Post, { slug: decodeURIComponent(post[1]) });
  if (pathname === '/new') return h(NewPost, {});
  const edit = pathname.match(/^\\/edit\\/([^/]+)\\/?$/);
  if (edit) return h(EditPost, { slug: decodeURIComponent(edit[1]) });
  return null;
}

// Dev-only devtools bridge. This is what makes the \\\`what_*\\\` MCP tools in
// CLAUDE.md able to see this running app: without it every live tool reports
// "no browser connected". The SPA template gets this from the what-devtools-mcp
// Vite plugin; this template is buildless, so it does the same three steps by
// hand. server.js sets __WHAT_DEV__ and __WHAT_MCP__ in dev only, and the
// imports are dynamic, so a production page never fetches either module.
if (globalThis.__WHAT_DEV__) {
  try {
    const [core, devtools] = await Promise.all([
      import('what-core/internal'),
      import('what-devtools'),
    ]);
    // installDevTools alone makes the app inspectable in the browser. The MCP
    // bridge connection goes through server.js's discovery endpoint, which
    // answers quietly when no bridge runs.
    devtools.installDevTools(core);
    if (globalThis.__WHAT_MCP__) {
      const mcp = await import('what-devtools-mcp/client');
      mcp.connectDevToolsMCP(globalThis.__WHAT_MCP__);
    }
  } catch (err) {
    console.warn('[what] devtools unavailable:', err.message);
  }
}

const vnode = matchPage(location.pathname);
if (vnode) hydrate(vnode, document.body);

// Progressive enhancement for the blog publish form: submit as JSON to
// /__what_action with the X-What-Action header (the served-action protocol),
// then navigate to the new post. The CSRF token comes from the double-submit
// cookie the server sets on every HTML response (or the meta tag on
// uncached pages) — same lookup the framework's own action() client uses.
function csrfToken() {
  const meta = document.querySelector('meta[name="what-csrf-token"]');
  if (meta) return meta.getAttribute('content');
  const match = document.cookie.match(/(?:^|;\\s*)what-csrf=([^;]+)/);
  return match ? decodeURIComponent(match[1]) : null;
}

// A call the server refuses is said in the form, above its button, as the
// edit page's <ErrorBoundary> says it: a body over the server's bodyLimit is
// answered 413 with { code: 'ERR_PAYLOAD_TOO_LARGE', limit }, an action that
// throws 500 with { message }.
function showRefusal(form, { code, limit, message }) {
  let alert = form.querySelector('[role="alert"]');
  if (!alert) {
    alert = document.createElement('p');
    alert.setAttribute('role', 'alert');
    form.insertBefore(alert, form.querySelector('button[type="submit"]'));
  }
  alert.textContent = code === 'ERR_PAYLOAD_TOO_LARGE' && limit !== undefined
    ? \`Too large: the limit is \${limit} bytes.\`
    : \`Could not publish: \${message}\`;
}

for (const form of document.querySelectorAll('form[data-action="createPost"][data-enhance]')) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const args = Object.fromEntries(new FormData(form));
    // The hidden fields exist for the no-JS form-post fallback; the framework
    // consumes them server-side on that path. Strip them from the JSON args.
    for (const k of ['_action', '_csrf', '_redirect', 'what-csrf-token', 'data-action']) delete args[k];
    const headers = { 'content-type': 'application/json', 'x-what-action': form.dataset.action };
    const token = csrfToken();
    if (token) headers['x-csrf-token'] = token;
    let res;
    try {
      res = await fetch('/__what_action', {
        method: 'POST',
        headers,
        credentials: 'same-origin',
        body: JSON.stringify({ args: [args] }),
      });
    } catch (err) {
      showRefusal(form, { message: err.message });
      return;
    }
    const result = await res.json().catch(() => ({}));
    if (res.ok) {
      location.href = result.slug ? \`/blog/\${result.slug}\` : '/';
    } else {
      showRefusal(form, { ...result, message: result.message || \`the server answered \${res.status}\` });
    }
  });
}
`);

  // Stylesheet for the SSR pages (linked from the document head in server.js).
  writeFileSync(resolve(root, 'src', 'styles.css'), `:root {
  color-scheme: light;
  font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  background: #f4f6fb;
  color: #0f172a;
}

.container {
  max-width: 640px;
  margin: 0 auto;
  padding: 2.5rem 1.25rem;
}

a {
  color: #2563eb;
}

button {
  border: 1px solid #9aa7bb;
  background: #ffffff;
  color: #0f172a;
  padding: 0.4rem 0.9rem;
  border-radius: 10px;
  cursor: pointer;
}

button:hover {
  border-color: #2563eb;
}

.like-demo {
  display: inline-flex;
  align-items: center;
  gap: 0.75rem;
  margin: 0.5rem 0 1rem;
}

.like-demo output {
  min-width: 2ch;
  text-align: center;
  font-weight: 700;
}

.like-demo .hint {
  color: #64748b;
  font-size: 0.875rem;
}

form {
  display: grid;
  gap: 0.75rem;
  max-width: 420px;
}

input,
textarea {
  padding: 0.5rem 0.75rem;
  border: 1px solid #9aa7bb;
  border-radius: 10px;
  font: inherit;
}
`);

  // Full-stack server: Node adapter + origin-first ISR + revalidate webhook +
  // poll scheduler + static serving for the buildless client (native ESM).
  writeFileSync(resolve(root, 'server.js'), `// Full-stack server. \`npm run dev\` (auto-restart) or \`node server.js\`
// → http://localhost:3000. Wires the Node adapter + origin-first ISR engine +
// on-demand revalidation webhook + poll scheduler. No CDN — and no bundler —
// required: the client entry and the framework are served as native ES modules
// (see the import map below).

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createRequestHandler,
  createRouteRenderer,
  modulePreloads,
  modulePreloadTags,
  sendFile,
  toNodeListener,
} from 'what-framework/server';
import {
  createCacheEngine,
  createMemoryStore,
  createRevalidateWebhook,
  createScheduler,
} from 'what-isr';
import { routes } from './src/routes.js';
import { CLIENT_DIRS, CLIENT_FILES, clientPackages, importMapFor } from './client-files.js';

const ROOT = fileURLToPath(new URL('.', import.meta.url));
const isProd = process.env.NODE_ENV === 'production';

// Secret for the on-demand revalidation webhook (POST /__what_revalidate).
// Dev: auto-generated per run, so there is never a shared default secret.
// Production without one: the webhook is not mounted (that path 404s) and the
// app serves normally. Exiting instead would crash a serverless Function on
// every cold start. Generate one to let a CMS purge the cache:
//   node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))"
let REVALIDATE_SECRET = process.env.WHAT_REVALIDATE_SECRET || '';
if (!REVALIDATE_SECRET) {
  if (isProd) {
    console.warn('[${packageName}] WHAT_REVALIDATE_SECRET is not set, so POST /__what_revalidate is disabled. Set it to enable on-demand revalidation.');
  } else {
    // Not printed: a secret in the log is one anyone reading the log can use.
    REVALIDATE_SECRET = randomBytes(24).toString('hex');
    console.log('[dev] WHAT_REVALIDATE_SECRET is not set, so POST /__what_revalidate takes a random secret for this run. Set WHAT_REVALIDATE_SECRET to call it.');
  }
}

// The public origins this site serves, comma-separated
// (PUBLIC_ORIGIN=https://blog.example). Only their pages are cached: a request
// naming any other Host (one a sender planted) is rendered for itself, and a
// scheduled regeneration renders each of these. Development defaults to
// http://localhost:PORT and http://127.0.0.1:PORT. Left unset in production,
// every origin a request names is cached, and a tick refreshes at most 16 of
// them.
const DEV_PORT = Number(process.env.PORT) || 3000;
const PUBLIC_ORIGIN = (process.env.PUBLIC_ORIGIN || '').trim();
const PUBLIC_ORIGINS = PUBLIC_ORIGIN ? publicOrigins(PUBLIC_ORIGIN) : isProd ? [] : [\`http://localhost:\${DEV_PORT}\`, \`http://127.0.0.1:\${DEV_PORT}\`];
if (isProd && PUBLIC_ORIGINS.length === 0) {
  console.warn('[${packageName}] PUBLIC_ORIGIN is not set, so the ISR cache stores a page for any Host a request names. Set it to the public origin of the site.');
}

// PUBLIC_ORIGIN's origins: a value that names none, or one that is not an
// origin (no scheme), stops the server with the value it holds.
function publicOrigins(value) {
  const origins = value.split(',').map((origin) => origin.trim()).filter(Boolean);
  if (origins.length === 0) {
    throw new Error(\`[${packageName}] PUBLIC_ORIGIN is \${JSON.stringify(value)}, which names no origin. Set it to the site's public origin (https://blog.example; several, comma-separated), or leave it unset.\`);
  }
  for (const origin of origins) {
    if (!/^https?:\\/\\/[^/?#]+\\/?$/i.test(origin)) {
      throw new Error(\`[${packageName}] PUBLIC_ORIGIN holds \${JSON.stringify(origin)}, which is not an origin. Give its scheme and host, as in https://blog.example.\`);
    }
  }
  return origins;
}

// Origin ISR cache. Swap createMemoryStore() for createFilesystemStore({dir})
// to survive restarts, or createRedisStore({client}) for multi-instance.
// \`render\` powers scheduled regeneration: the framework's own renderer
// (renderRoute below; function declarations hoist), so a regenerated page is
// rendered exactly as a requested one.
const cache = createCacheEngine({
  store: createMemoryStore(),
  render: renderRoute,
  ...(PUBLIC_ORIGINS.length ? { origins: PUBLIC_ORIGINS } : {}),
});

// Non-200 renders (soft-404s like /blog/nonexistent) must never be ISR-cached —
// a cached "Not found" would shadow a post created later and poison SEO. The
// engine skips storing them; this wrapper also drops any stored non-200 entry
// and forces the response uncacheable (belt and suspenders).
const appCache = {
  ...cache,
  async handle(routeMatch, render) {
    let result = await cache.handle(routeMatch, render);
    if (result && result.status && result.status !== 200) {
      try { await cache.store.delete(cache.keyFor(routeMatch)); } catch { /* best effort */ }
      const headers = { ...(result.headers || {}) };
      delete headers['Cache-Control'];
      delete headers['cache-control'];
      headers['Cache-Control'] = 'private, no-store';
      result = { ...result, headers };
    }
    return result;
  },
};

// Keep the home listing warm every 5 minutes regardless of traffic. The
// scheduled render has no request: the ISR engine renders it from a GET of
// the path, so the entry it stores is the one the first visitor reads.
const home = routes.find((route) => route.path === '/');
const scheduler = createScheduler(cache);
scheduler.register(
  { path: '/', query: {}, params: {}, config: home.page, route: home },
  { intervalMs: 5 * 60 * 1000 }
);

// The browser loads /src/entry-client.js as a native ES module, and the page's
// import map resolves its bare imports: every subpath the client packages
// export (client-files.js), at the URLs this server serves them from. It is
// read from node_modules on first use. After the map, the page lists every
// module the entry imports statically as <link rel="modulepreload">, so the
// browser fetches the whole graph at once instead of one level of imports per
// round trip: computed once in production, per render in development (a
// rescan reads only files that changed). The Vura Function has no
// node_modules, so build.js writes the map to import-map.json and the preload
// list to module-preloads.json, and function.js passes both to createHandler().
//
// In development the map also carries the devtools bridge. This template is
// buildless, so there is no Vite plugin to inject it the way the SPA template
// gets it: entry-client.js imports it behind the __WHAT_DEV__ flag, and
// production never maps or serves it.
let importMap = null;
let preloads = null;
let preloadsFixed = false;

// Dev only: the page asks this server (same origin) for a bridge credential,
// and the server pairs with the MCP bridge Node-side, exactly as the Vite
// plugin does for the SPA template. The bridge only admits a page with a
// credential issued for its own origin; with no bridge running, discovery
// answers { bridge: false } and the page makes no other request.
const MCP_DISCOVERY_PATH = '/__what_mcp_discovery';
const mcpDiscovery = isProd ? null : await import('what-devtools-mcp/vite')
  .then((m) => m.createDiscoveryHandler({ root: ROOT }))
  .catch(() => null);

function devToolsHead() {
  if (isProd) return '';
  if (!mcpDiscovery) return '<script>globalThis.__WHAT_DEV__=true</script>';
  return \`<script>globalThis.__WHAT_DEV__=true;globalThis.__WHAT_MCP__=\${JSON.stringify({ discoveryUrl: MCP_DISCOVERY_PATH })}</script>\`;
}

const documentOptions = {
  clientEntry: '/src/entry-client.js',
  // A getter, so devToolsHead() re-reads the token on every render.
  get head() {
    importMap ??= importMapFor(clientPackages({ dev: !isProd, production: isProd }));
    if (!preloadsFixed && (preloads === null || !isProd)) {
      preloads = modulePreloadTags(modulePreloads('/src/entry-client.js', { importMap, resolveFile: resolveStaticFile }));
    }
    return \`<script type="importmap">\${JSON.stringify(importMap)}</script>\` +
      devToolsHead() +
      '<link rel="stylesheet" href="/src/styles.css">' +
      '<link rel="icon" type="image/svg+xml" href="/favicon.svg">' +
      preloads;
  },
};

// Render a matched route with the framework's renderer: the loader gets the
// request, its params and query, the per-visitor csrfToken on an uncached
// route (so /new can SSR the no-JS form token) and the \`response\`, whose
// status, headers and redirect (a loader's response.redirect(), a <Router>
// middleware's) the page is answered with. A non-200 render, such as a
// missing post's 404, is kept out of the ISR cache by appCache above.
const renderPage = createRouteRenderer(documentOptions);
function renderRoute(routeMatch, cacheCtx) {
  return renderPage(routeMatch, cacheCtx);
}

export function createHandler(options = {}) {
  if (options.importMap) importMap = options.importMap;
  if (options.preloads) {
    preloads = modulePreloadTags(options.preloads);
    preloadsFixed = true;
  }
  return createRequestHandler({
    routes,
    cache: appCache,
    render: renderRoute,
    // Only with a secret (see above). Without one, POST /__what_revalidate 404s.
    ...(REVALIDATE_SECRET ? { revalidateWebhook: createRevalidateWebhook(cache, { secret: REVALIDATE_SECRET }) } : {}),
    document: documentOptions,
  });
}

// --- Static files (client entry, page modules, framework sources, public/) ---

// Deny-by-default static serving: ONLY the client files listed in
// client-files.js are served from the project root (plus public/ at the root),
// and the client packages from the directories their exports point into (in
// production, only their production build's files).
// Server-only modules — src/db.js, src/actions/** and src/routes.js — are
// importable by Node but 404 over HTTP, so DB code and mutation logic never
// leak to the browser. \`npm run build\` publishes the same list, so a new
// client-side file goes in client-files.js and nowhere else.
const SERVED_FILES = new Set(CLIENT_FILES);
let packageDirs = null;

function resolveStaticFile(pathname) {
  if (pathname.includes('..') || pathname.includes('\\0')) return null;
  packageDirs ??= clientPackages({ dev: !isProd, production: isProd }).flatMap((pkg) => pkg.dirs);
  const pkgDir = packageDirs.find((d) => (d.url.endsWith('/') ? pathname.startsWith(d.url) : pathname === d.url));
  let file;
  if (pkgDir) {
    file = join(pkgDir.dir, pathname.slice(pkgDir.url.length));
  } else {
    const allowed = SERVED_FILES.has(pathname) || CLIENT_DIRS.some((p) => pathname.startsWith(p));
    file = resolve(join(ROOT, allowed ? '' : 'public', pathname));
    if (!file.startsWith(resolve(ROOT))) return null;
  }
  if (!existsSync(file) || !statSync(file).isFile()) return null;
  return file;
}

// A path only: \`//x\` is the path \`//x\`, and a target that is not a path
// (\`*\`, an absolute URL) or that does not parse is null.
function requestPathname(reqUrl) {
  if (typeof reqUrl !== 'string' || !reqUrl.startsWith('/')) return null;
  try {
    return decodeURIComponent(new URL('http://localhost' + reqUrl).pathname);
  } catch {
    return null;
  }
}

// --- Start (node server.js / npm run dev), not when imported by tests ---

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const app = toNodeListener(createHandler());

  const server = http.createServer((req, res) => {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const pathname = requestPathname(req.url);
      if (!pathname) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('Bad Request');
      }
      if (mcpDiscovery && pathname === MCP_DISCOVERY_PATH) return mcpDiscovery(req, res);
      // sendFile compresses text (br or gzip), answers If-None-Match with 304,
      // and sends Cache-Control: no-cache in production (revalidate every
      // time: these URLs carry no content hash), no-store in development.
      const file = resolveStaticFile(pathname);
      if (file) return sendFile(req, res, file, { production: isProd });
    }
    app(req, res);
  });

  scheduler.start();
  // SIGTERM or SIGINT: stop taking connections, give the requests in flight
  // SHUTDOWN_TIMEOUT_MS (default 5 s) to finish, then close the rest so the
  // process exits. A second signal exits at once.
  const shutdownTimeout = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 5000;
  let stopping = false;
  const stop = () => {
    if (stopping) process.exit(1);
    stopping = true;
    try {
      scheduler.stop();
    } catch (err) {
      console.error('[${packageName}] scheduler.stop() failed during shutdown:', err);
    }
    server.close();
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), shutdownTimeout).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);

  const port = Number(process.env.PORT) || 3000;
  // HOST: in production every interface (IPv6 and IPv4, as Node listens by
  // default), so a container's published port reaches the server; in
  // development loopback, so nothing else on the network can.
  const host = process.env.HOST || (isProd ? undefined : '127.0.0.1');
  // The mode decides what is served (the development build and the devtools,
  // or the production build only), so the first line says which this is.
  server.listen(port, host, () => {
    const { address, port: bound } = server.address();
    const origin = \`http://\${address.includes(':') ? \`[\${address}]\` : address}:\${bound}\`;
    console.log(\`${packageName} → \${origin} (\${isProd ? 'production' : 'development; NODE_ENV=production serves the production build'})\`);
  });
}
`);

  // The client allowlist: one list that server.js serves and build.js publishes.
  writeFileSync(resolve(root, 'client-files.js'), `// The files the browser may load, as URL paths. One list, two readers:
//   server.js  serves exactly these from the project root (everything else
//              under src/ 404s), plus public/ at the root
//   build.js   publishes exactly these, plus public/, to dist/static
// Server-only code (src/db.js, src/actions/, src/routes.js) is deliberately
// absent. A new client-side file or folder goes here, or neither the dev
// server nor a deploy will serve it.

import { fileURLToPath } from 'node:url';
import { clientPackages as packagesFrom } from 'what-framework/server';

export { importMapFor } from 'what-framework/server';

export const CLIENT_FILES = ['/src/entry-client.js', '/src/styles.css'];

export const CLIENT_DIRS = [
  '/src/pages/',      // page modules (hydrated by entry-client)
  '/src/components/', // client-shared UI (create as needed)
  '/src/stores/',     // client state (what_scaffold writes stores here)
];

const ROOT = fileURLToPath(new URL('.', import.meta.url));

// The packages the browser loads as ES modules: what-framework and the
// packages its entries re-export, with every subpath they export, plus, in
// development, the two devtools entries entry-client imports. Each is found
// the way Node finds it, wherever the package manager put it, and served at
// /node_modules/<name>/. For production (\`production: true\`) each export
// maps to the package's production build (what-core's dist/buildless/, the
// others' dist/*.min.js), and only that build's files are served and
// published.
export function clientPackages({ dev = false, production = false } = {}) {
  return packagesFrom({ root: ROOT, dev, production });
}
`);

  // The Vura Function: the same handler server.js runs, nothing re-wired.
  writeFileSync(resolve(root, 'function.js'), `// The Vura Function. \`npm run build\` bundles this file into
// dist/functions/_/index.js, which Vura runs as one Cloudflare Worker: it
// renders every page (SSR + ISR), runs server actions and answers the
// revalidate webhook. Static files never reach it; the CDN serves dist/static
// first.
//
// It reuses server.js's createHandler(), so it behaves exactly like
// \`npm start\`. createVuraHandler adds the Worker module shape (and the
// Worker's ctx.waitUntil, which finishes a stale page's regeneration) and
// makes the app see the public URL (https://your-app.vura.app/...).

import { createVuraHandler } from 'what-framework/server';
import { createHandler } from './server.js';
// Written by build.js: the Function has no node_modules to derive the page's
// import map and its module preloads from.
import importMap from './import-map.json';
import preloads from './module-preloads.json';

export default createVuraHandler(createHandler({ importMap, preloads }));
`);

  // \`npm run build\`: Vura deploy output.
  writeFileSync(resolve(root, 'build.js'), `// \`npm run build\`: Vura deploy output in dist/.
//   dist/static/**             public/, the files in client-files.js and the
//                              client packages, served by the CDN at the same
//                              URL paths
//   import-map.json            the page's import map and the URLs it
//   module-preloads.json       preloads, which function.js bundles (the
//                              Function has no node_modules)
//   dist/functions/_/index.js  function.js bundled into one Worker module
//                              (esbuild)
//   dist/manifest.json         one catch-all serverless route, nothing else
// \`npm start\` does not need this step; it is only for deploying.

import { existsSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildVuraOutput, modulePreloads } from 'what-framework/server';
import { CLIENT_DIRS, CLIENT_FILES, clientPackages, importMapFor } from './client-files.js';

const projectRoot = fileURLToPath(new URL('.', import.meta.url));
// A deploy is a production build unless this runs with NODE_ENV=development:
// the page maps the packages' production builds, and buildVuraOutput bakes
// the same mode into the Function.
const packages = clientPackages({ production: process.env.NODE_ENV !== 'development' });
const importMap = importMapFor(packages);
writeFileSync(join(projectRoot, 'import-map.json'), JSON.stringify(importMap, null, 2) + '\\n');

// The modules the entry imports statically, among the files published below.
const packageDirs = packages.flatMap((pkg) => pkg.dirs);
function publishedFile(url) {
  if (url.includes('..')) return null;
  const pkgDir = packageDirs.find((d) => (d.url.endsWith('/') ? url.startsWith(d.url) : url === d.url));
  const file = pkgDir
    ? join(pkgDir.dir, url.slice(pkgDir.url.length))
    : CLIENT_FILES.includes(url) || CLIENT_DIRS.some((dir) => url.startsWith(dir)) ? join(projectRoot, url) : null;
  return file && existsSync(file) && statSync(file).isFile() ? file : null;
}
const preloads = modulePreloads('/src/entry-client.js', { importMap, resolveFile: publishedFile });
writeFileSync(join(projectRoot, 'module-preloads.json'), JSON.stringify(preloads, null, 2) + '\\n');

const { copied } = await buildVuraOutput({
  projectRoot,
  entry: 'function.js',
  staticFiles: [
    { from: 'public', to: '/' },
    // A URL path in client-files.js is the project-relative path plus a leading '/'.
    ...[...CLIENT_FILES, ...CLIENT_DIRS].map((path) => path.slice(1)),
    // The client packages, at the URLs the import map names.
    ...packages.flatMap((pkg) => pkg.dirs).map(({ url, dir }) => ({ from: relative(projectRoot, dir), to: url })),
  ],
});

console.log(\`Built dist/ for Vura: \${copied.length} static entries + functions/_/index.js\`);
`);

  // App config. Kept honest: nothing in this template reads it.
  writeFileSync(resolve(root, 'what.config.js'), `// What Framework app config.
//
// Nothing in this project reads this file. If you install what-framework-cli,
// \`what start\` reads \`adapter\`, only to label its startup line. \`isr\` is not
// read by anything: server.js configures the ISR cache itself, so change the
// store there.
//
// Deploying: \`npm run build\` writes Vura output to dist/ (see build.js),
// whatever this file says. \`npm start\` runs server.js on any Node host.
export default {
  adapter: 'node',
  isr: {
    store: 'memory',
    defaultRevalidate: 60,
  },
};
`);
}

// ---------------------------------------------------------------------------
// Islands template: JSX pages prerendered to static HTML, with interactive
// islands hydrated by what-server's island registry. JSX goes through What's
// automatic runtime (h() calls), which renders with renderDocument() and
// hydrates in place in the browser.
// ---------------------------------------------------------------------------
function generateIslandsFiles(root, packageName) {
  for (const dir of ['pages', 'components', 'islands']) {
    mkdirSync(resolve(root, 'src', dir), { recursive: true });
  }

  writeFileSync(resolve(root, 'vite.config.js'), `import { existsSync } from 'node:fs';
import { extname, join, posix, resolve } from 'node:path';
import { defineConfig } from 'vite';
import whatDevTools from 'what-devtools-mcp/vite-plugin';

// Every page is rendered to HTML by the server half (src/entry-server.js), and
// each island then hydrates in place over that HTML. JSX uses What's automatic
// runtime: it lowers to h() calls, an unbuilt vnode tree that hydration can
// match against the server's markup. what-compiler's client output builds DOM
// directly, so it would replace that markup instead of adopting it.
export default defineConfig({
  appType: 'custom',
  esbuild: { jsx: 'automatic', jsxImportSource: 'what-framework' },
  plugins: [staticPages(), whatDevTools()],
  // One copy of the framework: served as ES modules rather than pre-bundled.
  optimizeDeps: {
    entries: ['src/entry-client.js'],
    exclude: ['what-framework', 'what-core', 'what-router', 'what-server'],
  },
  build: {
    manifest: true,
    rollupOptions: {
      input: { client: 'src/entry-client.js', styles: 'src/styles.css' },
    },
  },
});

// The path of a request target: \`//x\` is the path \`//x\`, and a target that
// is not a path, or that does not parse, is null (never a throw out of a
// middleware, which would end the dev server).
function pathOf(target) {
  if (typeof target !== 'string' || !target.startsWith('/')) return null;
  try {
    return new URL('http://localhost' + target).pathname;
  } catch {
    return null;
  }
}

function staticPages() {
  return {
    name: 'static-pages',
    apply: 'serve',

    // \`npm run dev\`: render each page on request through the same code build.js
    // uses, so the dev server shows exactly the HTML the build writes.
    configureServer(server) {
      // Pages only exist on the server, so an edit reloads the page.
      server.watcher.on('change', (file) => {
        if (/[\\\\/]src[\\\\/]/.test(file)) server.ws.send({ type: 'full-reload' });
      });
      server.middlewares.use(async (req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return next();
        const pathname = pathOf(req.url);
        // Files and Vite's own endpoints are never pages.
        if (pathname === null || extname(pathname) || pathname.startsWith('/@') || pathname.startsWith('/__')) return next();
        try {
          const { renderRoute } = await server.ssrLoadModule('/src/entry-server.js');
          const html = await renderRoute(pathname, {
            script: '/src/entry-client.js',
            stylesheet: '/src/styles.css',
          });
          if (html == null) return next();
          res.setHeader('content-type', 'text/html; charset=utf-8');
          res.end(await server.transformIndexHtml(req.url, html));
        } catch (error) {
          server.ssrFixStacktrace(error);
          next(error);
        }
      });
    },

    // \`npm run preview\`: serve dist/ the way a static host does, so /about
    // answers with dist/about/index.html.
    configurePreviewServer(server) {
      const outDir = resolve(server.config.root, server.config.build.outDir);
      server.middlewares.use((req, res, next) => {
        const pathname = pathOf(req.url);
        if (pathname !== null && !extname(pathname) && existsSync(join(outDir, pathname, 'index.html'))) {
          req.url = posix.join(pathname, 'index.html');
        }
        next();
      });
    },
  };
}
`);

  writeFileSync(resolve(root, 'build.js'), `// Static build: \`npm run build\`.
//
//   1. Client bundle: the island entry, each island as its own chunk, and the
//      stylesheet, with a manifest naming the hashed files.
//   2. Server bundle of src/entry-server.js (pages and layout).
//   3. exportStatic() renders every route to dist/<path>/index.html, linking
//      the hashed files from step 1.
//
// The output is plain files, so any static host can serve dist/.

import { readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'vite';
import { exportStatic } from 'what-framework/server';

const root = fileURLToPath(new URL('.', import.meta.url));
const outDir = resolve(root, 'dist');
const ssrDir = resolve(root, '.ssr');

await build({ root, logLevel: 'warn' });
await build({
  root,
  logLevel: 'warn',
  build: {
    ssr: 'src/entry-server.js',
    outDir: ssrDir,
    emptyOutDir: true,
    manifest: false,
    copyPublicDir: false,
    rollupOptions: { input: 'src/entry-server.js' },
  },
});

const manifest = JSON.parse(readFileSync(join(outDir, '.vite', 'manifest.json'), 'utf8'));
const assets = {
  script: '/' + manifest['src/entry-client.js'].file,
  stylesheet: '/' + manifest['src/styles.css'].file,
};

const { routes, documentOptions } = await import(pathToFileURL(join(ssrDir, 'entry-server.js')).href);
const { pages } = await exportStatic({ routes, outDir, documentOptions: documentOptions(assets) });

rmSync(ssrDir, { recursive: true, force: true });
rmSync(join(outDir, '.vite'), { recursive: true, force: true });

for (const page of pages) console.log(\`  \${page === '/' ? '/index.html' : page + '/index.html'}\`);
console.log(\`Built \${pages.length} pages into dist/\`);
`);

  writeFileSync(resolve(root, 'src', 'entry-server.js'), `// The server half of the site: the route table and the document every page is
// rendered into. The dev server (vite.config.js) renders from it on each
// request, and build.js renders every route from it once.

import { renderDocument } from 'what-framework/server';
import Home from './pages/Home.jsx';
import About from './pages/About.jsx';

// \`mode: 'static'\` is what exportStatic() writes to dist/.
export const routes = [
  { path: '/', component: Home, mode: 'static' },
  { path: '/about', component: About, mode: 'static' },
];

// \`assets\` names the client files: source paths in dev, hashed files in a build.
export function documentOptions({ script, stylesheet }) {
  return {
    clientEntry: script,
    head:
      \`<link rel="stylesheet" href="\${stylesheet}">\` +
      '<link rel="icon" type="image/svg+xml" href="/favicon.svg">',
  };
}

export function renderRoute(pathname, assets) {
  const path = pathname.length > 1 ? pathname.replace(/\\/+$/, '') : pathname;
  const route = routes.find((r) => r.path === path);
  if (!route) return null;
  return renderDocument({ default: route.component }, { params: {}, query: {} }, documentOptions(assets));
}
`);

  writeFileSync(resolve(root, 'src', 'entry-client.js'), `// The one script every page loads. Pages are static HTML, so a page without an
// island stops at the check below and runs no framework code at all. A page
// with islands loads the island runtime, which hydrates each island over its
// server-rendered markup. Each island is its own chunk, fetched when its
// \`mode\` says so.
//
// The island helpers live in what-framework/server next to the server-side
// <Island> marker, but they are browser code.

if (document.querySelector('[data-island]')) {
  import('what-framework/server').then(({ island, hydrateIslands }) => {
    island('counter', () => import('./islands/Counter.jsx'));
    hydrateIslands();
  });
}
`);

  writeFileSync(resolve(root, 'src', 'components', 'Layout.jsx'), `import { Head } from 'what-framework';

const SITE_NAME = ${JSON.stringify(packageName)};

// Shared by every page. <Head> sets the page's <title> in the rendered HTML.
export default function Layout({ title, children }) {
  return (
    <div class="site">
      <Head title={\`\${title} | \${SITE_NAME}\`} />
      <header class="site-header">
        <a class="brand" href="/">{SITE_NAME}</a>
        <nav>
          <a href="/">Home</a>
          <a href="/about">About</a>
        </nav>
      </header>
      <main>{children}</main>
      <footer class="site-footer">Static HTML, built with What Framework.</footer>
    </div>
  );
}
`);

  writeFileSync(resolve(root, 'src', 'pages', 'Home.jsx'), `import { Island } from 'what-framework/server';
import Layout from '../components/Layout.jsx';
import Counter from '../islands/Counter.jsx';

const counter = { start: 3 };

export default function Home() {
  return (
    <Layout title="Home">
      <h1>A static site with islands</h1>
      <p>
        This page is plain HTML, written at build time. The counter below is an
        island: its markup is in the HTML too, and it is the only part of the
        page that loads JavaScript.
      </p>
      {/* The child is the island's server render. The browser hydrates it in
          place, so the component and its props must match on both sides. */}
      <Island name="counter" mode="visible" props={counter}>
        <Counter {...counter} />
      </Island>
    </Layout>
  );
}
`);

  writeFileSync(resolve(root, 'src', 'pages', 'About.jsx'), `import Layout from '../components/Layout.jsx';

export default function About() {
  return (
    <Layout title="About">
      <h1>About</h1>
      <p>
        This page has no islands, so it runs no framework code in the browser.
      </p>
      <p>
        To add a page, create a component in <code>src/pages/</code> and add a
        row for it to <code>routes</code> in <code>src/entry-server.js</code>.
      </p>
      <p><a href="/">Back to the counter</a></p>
    </Layout>
  );
}
`);

  writeFileSync(resolve(root, 'src', 'islands', 'Counter.jsx'), `import { signal } from 'what-framework';

// An island. It renders on the server as part of the page, then hydrates in the
// browser (see src/entry-client.js). Reactive text is a function, \`{() => ...}\`:
// this template uses the automatic JSX runtime, which does not wrap reads for you.
export default function Counter({ start = 0 }) {
  const count = signal(start, 'count');

  return (
    <div class="counter">
      <button type="button" aria-label="Decrease" onclick={() => count((c) => c - 1)}>-</button>
      <output aria-live="polite">{() => count()}</output>
      <button type="button" aria-label="Increase" onclick={() => count((c) => c + 1)}>+</button>
    </div>
  );
}
`);

  writeFileSync(resolve(root, 'src', 'styles.css'), `:root {
  color-scheme: light;
  font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif;
  line-height: 1.5;
}

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  background: #f4f6fb;
  color: #0f172a;
}

.site {
  max-width: 640px;
  margin: 0 auto;
  padding: 1.5rem 1.25rem 3rem;
}

.site-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding-bottom: 1rem;
  border-bottom: 1px solid #dbe2ee;
}

.site-header nav {
  display: flex;
  gap: 1rem;
}

.brand {
  font-weight: 700;
  color: inherit;
  text-decoration: none;
}

a {
  color: #2563eb;
}

.site-footer {
  margin-top: 3rem;
  color: #64748b;
  font-size: 0.875rem;
}

.counter {
  display: inline-flex;
  align-items: center;
  gap: 0.75rem;
}

.counter button {
  border: 1px solid #9aa7bb;
  background: #ffffff;
  color: #0f172a;
  width: 2.25rem;
  height: 2.25rem;
  border-radius: 10px;
  cursor: pointer;
}

.counter button:hover {
  border-color: #2563eb;
}

.counter output {
  min-width: 2ch;
  text-align: center;
  font-weight: 700;
}
`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  const options = await gatherOptions();
  const { projectName, reactCompat, cssApproach } = options;
  if (reactCompat && options.template !== 'spa') {
    console.error('\nError: --react requires the SPA template (--template=spa).');
    process.exit(1);
  }
  if (cssFlag !== null && cssFlag !== 'none' && options.template !== 'spa') {
    console.error('\nError: --css requires the SPA template (--template=spa); the full-stack and islands templates write their own styles.');
    process.exit(1);
  }

  const root = resolve(process.cwd(), projectName);
  const packageName = basename(root);

  if (existsSync(root)) {
    console.error(`\nError: "${root}" already exists.`);
    process.exit(1);
  }

  mkdirSync(resolve(root, 'src'), { recursive: true });
  mkdirSync(resolve(root, 'public'), { recursive: true });
  // MCP DevTools config — lets AI agents (Claude Code, Cursor, etc.) connect to the running app
  writeFileSync(resolve(root, '.mcp.json'), JSON.stringify({
    mcpServers: {
      'what-devtools-mcp': {
        command: 'npx',
        args: ['what-devtools-mcp'],
      },
    },
  }, null, 2) + '\n');

  const isFullstack = options.template === 'fullstack';
  const isIslands = options.template === 'islands';

  // The templates have different authoring models: the SPA compiles JSX
  // through Vite + what-compiler (or what-react, with React compat), the
  // full-stack template is buildless and has neither, and the islands template
  // writes JSX for the automatic runtime.
  // An agent told the wrong one writes code that cannot run, or never updates.
  const authoringNotes = isFullstack
    ? `Components run ONCE. This is the buildless full-stack template: \`server.js\` renders
file routes and serves \`src/\` as native ES modules. There is **no compiler and no JSX**:
write views with \`h()\` and pass \`() => ...\` for anything reactive.

\`\`\`js
h('p', {}, () => \`Count: \${count()}\`)
\`\`\`

Pages live in \`src/pages/\` and export \`page\` (route config), \`loader\` (server data), and a
default component. \`src/db.js\`, \`src/routes.js\` and \`src/actions/\` are server-only: they are
importable by Node but never served to the browser. The files the browser may load are listed
once in \`client-files.js\`: \`server.js\` serves that list and \`npm run build\` publishes it, so a
new client-side file or folder goes there.

\`npm run build\` writes Vura deploy output to \`dist/\`: \`dist/static/\` for the CDN and one
Function bundled from \`function.js\`, which reuses \`createHandler()\` from \`server.js\`.`
    : isIslands
      ? `Components run ONCE. This is the islands template: every page in \`src/pages/\` is
rendered to static HTML (\`npm run build\` writes \`dist/<page>/index.html\`), and only the
islands in \`src/islands/\` run in the browser. JSX uses What's automatic runtime, NOT
\`what-compiler\`, so nothing is wrapped for you: reactive text must be a function.

\`\`\`jsx
<output>{() => count()}</output>
\`\`\`

To add an island: create it in \`src/islands/\`, register it by name in
\`src/entry-client.js\`, and place it in a page as
\`<Island name="..." mode="..." props={p}><Component {...p} /></Island>\` (the \`Island\` from
\`what-framework/server\`). The child is its server render and must match what the component
renders in the browser. Pages are listed in \`routes\` in \`src/entry-server.js\`.`
      : reactCompat
        ? `This is the SPA template with React libraries. Components run ONCE: Vite +
\`what-compiler\` compile the JSX of native files into fine-grained DOM operations.
\`what-react\` runs React libraries, and a file is a React file when it imports \`react\`
or calls a hook it imports from a React package (\`src/react/BearCounter.tsx\` calls zustand's
\`useStore\`). In a React file, components follow React's rules: hooks return values and
the component re-renders. A React component used as a tag in a native file renders as a
React island: its props are values, built again when a signal they read changes, and its
React state survives. A component a native file makes with a React package
(\`const Pill = styled('span')({ color: 'blue' })\`) is a React island too, a native component
handed to a React package as a prop (\`components={{ a: Link }}\`) renders natively, and JSX
passed to a React package's function (\`toast.custom(() => <b>…</b>)\`) is React elements.
Keep React hooks in React files; native files use \`signal()\`.
Put React TypeScript files in \`src/react/\` and run \`npm run typecheck\`.
TypeScript checks React JSX there and What JSX in the rest of the app.

\`\`\`jsx
// src/main.jsx (native)
import { BearCounter } from './react/BearCounter';
function App() {
  const count = signal(0, 'count');
  return <main><output>{count()}</output><BearCounter /></main>;
}
\`\`\`
`
        : `Components run ONCE. This is the SPA template: Vite + \`what-compiler\` compile JSX into
fine-grained DOM operations. An expression that reads state by calling it stays live, because
the compiler wraps it: \`{count()}\` updates by itself, with no \`() =>\` around it.

\`\`\`jsx
<p>Count: {count()}</p>
\`\`\`
`;

  const mcpIntro = isFullstack
    ? `This project includes MCP devtools that connect to the running app in the browser.
The SPA template gets the bridge from a Vite plugin; this template is buildless, so
\`src/entry-client.js\` imports it directly when \`server.js\` sets \`__WHAT_DEV__\` (dev only).
Run \`npm run dev\`, open the app, then use the live \`what_*\` tools below. \`what_lint\`,
\`what_scaffold\` and \`what_fix\` also work offline with no browser at all.`
    : `This project includes MCP devtools that connect to the running app in the browser.`;

  // CLAUDE.md for Claude Code and AGENTS.md for every other agent: one text,
  // shared with the skill what-framework ships (see agent-instructions.js).
  writeFileSync(resolve(root, 'CLAUDE.md'), claudeMd({ packageName, authoringNotes, mcpIntro, isFullstack }));
  writeFileSync(resolve(root, 'AGENTS.md'), agentsMd({ packageName, authoringNotes, mcpIntro, isFullstack }));

  // Also generate a .cursor/mcp.json for Cursor users
  mkdirSync(resolve(root, '.cursor'), { recursive: true });
  writeFileSync(resolve(root, '.cursor', 'mcp.json'), JSON.stringify({
    mcpServers: {
      'what-devtools-mcp': {
        command: 'npx',
        args: ['what-devtools-mcp'],
      },
    },
  }, null, 2) + '\n');

  // .gitignore (.ssr is the islands build's temporary server bundle)
  writeFileSync(resolve(root, '.gitignore'), `node_modules\ndist\n${isIslands ? '.ssr\n' : ''}${isFullstack ? 'import-map.json\nmodule-preloads.json\n' : ''}.DS_Store\n`);

  // package.json
  writeFileSync(resolve(root, 'package.json'), generatePackageJson(packageName, options));

  // index.html (SPA only — the other templates render their own documents)
  if (options.template === 'spa') {
    writeFileSync(resolve(root, 'index.html'), generateIndexHtml(packageName));
  }

  // favicon
  writeFileSync(resolve(root, 'public', 'favicon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <defs>
    <linearGradient id="g" x1="0" x2="1" y1="0" y2="1">
      <stop offset="0%" stop-color="#2563eb" />
      <stop offset="100%" stop-color="#1d4ed8" />
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="14" fill="url(#g)" />
  <path d="M17 20h10l5 20 5-20h10L36 49h-8z" fill="#fff" />
</svg>
`);

  // vite.config.js (SPA only here — the full-stack template is buildless and
  // the islands template writes its own)
  if (options.template === 'spa') {
    writeFileSync(resolve(root, 'vite.config.js'), generateViteConfig(options));
  }

  // eslint.config.js — eslint-plugin-what flat config.
  //   SPA: the What compiler handles event casing + reactive wrapping, so use
  //        the `compiler` preset (the compiler-covered rules are off).
  //   Fullstack: buildless h() authoring is the template's design, so use
  //        `recommended` with the JSX-only h() rule disabled.
  //   Islands: JSX without the compiler, which is exactly what `recommended`
  //        checks (reactive children, signal calls in JSX, event casing).
  // Every template parses .ts and .tsx with typescript-eslint's parser, so the
  // first TypeScript file lints as the .jsx ones do, and reports unused
  // variables (typescript-eslint's rule in TypeScript, which knows types).
  writeFileSync(resolve(root, 'eslint.config.js'), generateEslintConfig(options.template));

  // tsconfig.json
  writeFileSync(resolve(root, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      // The islands template compiles JSX with the automatic runtime, so the
      // typechecker is told the same thing the bundler does.
      jsx: isIslands ? 'react-jsx' : 'preserve',
      jsxImportSource: 'what-framework',
      allowJs: true,
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      esModuleInterop: true,
      resolveJsonModule: true,
      isolatedModules: true,
      ...(reactCompat ? { incremental: true, tsBuildInfoFile: 'node_modules/.cache/what-native.tsbuildinfo' } : {}),
      // what-react/mixed: React components type-check as tags in native files.
      ...(isFullstack ? {} : { types: reactCompat ? ['vite/client', 'what-react/mixed'] : ['vite/client'] }),
    },
    include: ['src'],
    ...(reactCompat ? { exclude: ['src/react'], references: [{ path: './src/react' }] } : {}),
  }, null, 2) + '\n');
  if (reactCompat) {
    const reactDir = resolve(root, 'src', 'react');
    mkdirSync(reactDir, { recursive: true });
    writeFileSync(resolve(reactDir, 'tsconfig.json'), JSON.stringify({
      extends: '../../tsconfig.json',
      compilerOptions: {
        jsx: 'react-jsx',
        jsxImportSource: 'react',
        types: ['vite/client', 'react'],
        composite: true,
        noEmit: false,
        emitDeclarationOnly: true,
        rootDir: '.',
        outDir: '../../node_modules/.cache/what-react-types',
        tsBuildInfoFile: '../../node_modules/.cache/what-react.tsbuildinfo',
      },
      include: ['**/*'],
      exclude: [],
    }, null, 2) + '\n');
  }

  // .vscode
  mkdirSync(resolve(root, '.vscode'), { recursive: true });

  writeFileSync(resolve(root, '.vscode', 'settings.json'), JSON.stringify({
    'typescript.tsdk': 'node_modules/typescript/lib',
    'editor.formatOnSave': true,
  }, null, 2) + '\n');

  // ESLint's extension shows eslint-plugin-what's warnings as you type.
  writeFileSync(resolve(root, '.vscode', 'extensions.json'), JSON.stringify({
    recommendations: ['dbaeumer.vscode-eslint'],
  }, null, 2) + '\n');

  // Full-stack scaffold: file-routed SSR pages + server + client entry + ISR
  // config (writes its own src/styles.css). Islands scaffold: pages, layout,
  // island, both entries, vite.config.js and build.js (also its own styles).
  // SPA scaffold: Vite entry + styles.
  if (options.template === 'fullstack') {
    generateFullstackFiles(root, packageName);
  } else if (isIslands) {
    generateIslandsFiles(root, packageName);
  } else {
    // src/main.jsx
    writeFileSync(resolve(root, 'src', 'main.jsx'), generateMainJsx(options));
    if (reactCompat) writeFileSync(resolve(root, 'src', 'react', 'BearCounter.tsx'), generateBearCounter(options));

    // src/styles.css
    if (reactCompat && cssApproach === 'none') {
      writeFileSync(resolve(root, 'src', 'styles.css'), generateStylesWithReactCompat());
    } else {
      writeFileSync(resolve(root, 'src', 'styles.css'), generateStyles(options));
    }
  }

  // README.md
  writeFileSync(resolve(root, 'README.md'), generateReadme(packageName, options));

  // Summary
  console.log(`\nCreated ${root}.`);

  const features = [];
  if (reactCompat) features.push('React libraries (what-react, zustand demo)');
  if (cssApproach === 'tailwind') features.push('Tailwind CSS v4');
  if (cssApproach === 'stylex') features.push('StyleX');
  if (features.length > 0) {
    console.log(`Features: ${features.join(', ')}`);
  }

  console.log('\nNext steps:');
  console.log(`  cd ${formatCdTarget(projectName, root)}`);
  console.log('  npm install');
  if (options.template === 'fullstack') {
    console.log('  npm run dev     # SSR + ISR server → http://localhost:3000');
    console.log('  npm run build   # Vura deploy output in dist/\n');
  } else if (isIslands) {
    console.log('  npm run dev     # pages rendered on request');
    console.log('  npm run build   # static HTML in dist/\n');
  } else {
    console.log('  npm run dev\n');
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
