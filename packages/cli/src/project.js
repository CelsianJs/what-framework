// What a project is and whether it is set up right: the facts behind
// `what info` and the checks behind `what doctor`. Reads files only; runs no
// project code and touches no network.

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

// The packages released together. Compiled output runs only on the runtime of
// its own release, and the server and the client must run the same release, so
// every one an app installs must share one major.minor line (0.15.x).
export const RELEASE_PACKAGES = [
  'what-framework',
  'what-core',
  'what-router',
  'what-server',
  'what-isr',
  'what-compiler',
  'what-react',
  'what-text',
  'what-devtools',
  'what-devtools-mcp',
  'eslint-plugin-what',
  'what-framework-cli',
];

const DEPRECATED_PACKAGES = { 'what-mcp': 'what-devtools-mcp', what: 'what-framework' };
const VITE_CONFIGS = ['vite.config.js', 'vite.config.mjs', 'vite.config.ts', 'vite.config.mts', 'vite.config.cjs'];
const MCP_CONFIGS = ['.mcp.json', join('.cursor', 'mcp.json'), join('.vscode', 'mcp.json')];
const BRIDGE_FILE = join('node_modules', '.cache', 'what-devtools-mcp', 'bridge.json');

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readText(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** [major, minor, patch] of a version, or null. */
export function versionNumbers(version) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version));
  return match ? match.slice(1, 4).map(Number) : null;
}

/** The release line a version belongs to: `0.15` for 0.15.1, `1` for 1.2.3. */
export function releaseLine(version) {
  const n = versionNumbers(version);
  if (!n) return null;
  return n[0] === 0 ? `0.${n[1]}` : String(n[0]);
}

function compareVersions(a, b) {
  const x = versionNumbers(a) || [0, 0, 0];
  const y = versionNumbers(b) || [0, 0, 0];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

// The installed copy Node would load for `name` from `root`: the first
// node_modules/<name>/package.json at or above it.
function installedPackage(root, name) {
  for (let dir = root; ; ) {
    const file = join(dir, 'node_modules', name, 'package.json');
    const pkg = readJson(file);
    if (pkg) return { version: pkg.version ?? null, file };
    const parent = join(dir, '..');
    if (parent === dir) return null;
    dir = parent;
  }
}

function detectPackageManager(root, pkg) {
  const declared = typeof pkg?.packageManager === 'string' ? pkg.packageManager.split('@')[0] : null;
  if (declared) return declared;
  for (let dir = root; ; ) {
    if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
    if (existsSync(join(dir, 'yarn.lock'))) return 'yarn';
    if (existsSync(join(dir, 'bun.lockb')) || existsSync(join(dir, 'bun.lock'))) return 'bun';
    if (existsSync(join(dir, 'package-lock.json'))) return 'npm';
    const parent = join(dir, '..');
    if (parent === dir) return null;
    dir = parent;
  }
}

// Which kind of What app this is, from the files the scaffolds write. Each
// kind has its own dev and build commands: only the buildless kind is built
// by `what dev` and `what build`.
function detectKind(root, viteConfig) {
  const has = (file) => existsSync(join(root, file));
  if (has('server.js') && (has(join('src', 'routes.js')) || has(join('src', 'entry-client.js')))) return 'fullstack';
  if (viteConfig && has(join('src', 'entry-server.js'))) return 'islands';
  if (viteConfig) return 'spa';
  if (has(join('src', 'index.html')) || has(join('src', 'pages'))) return 'buildless';
  return 'unknown';
}

const KIND_DESCRIPTIONS = {
  spa: 'Vite SPA, JSX compiled by what-compiler/vite (create-what --template=spa)',
  islands: 'Vite static site with islands (create-what --template=islands)',
  fullstack: 'full-stack SSR + ISR app run by server.js (create-what --fullstack)',
  buildless: 'buildless app the what CLI serves and builds (src/index.html, src/pages)',
  unknown: 'no What app found here',
};

// The command that runs each step for this kind of project. A Vite or
// full-stack app has its own scripts; `what dev` cannot compile JSX.
function commandsFor(kind, scripts, runner) {
  const script = (name) => (scripts?.[name] ? (name === 'start' ? `${runner} start` : `${runner} run ${name}`) : null);
  if (kind === 'buildless') {
    return { dev: 'what dev', build: 'what build', preview: 'what preview', generate: 'what generate', lint: script('lint') };
  }
  if (kind === 'unknown') return {};
  return {
    dev: script('dev'),
    build: script('build'),
    preview: script('preview'),
    start: script('start'),
    lint: script('lint'),
    typecheck: script('typecheck'),
  };
}

function mcpServers(root) {
  const found = [];
  for (const file of MCP_CONFIGS) {
    const text = readText(join(root, file));
    if (text === null) continue;
    let config;
    try {
      config = JSON.parse(text);
    } catch (error) {
      found.push({ file, error: `not valid JSON: ${error.message}` });
      continue;
    }
    const servers = config?.mcpServers ?? config?.servers ?? {};
    for (const [name, server] of Object.entries(servers)) {
      const words = [server?.command, ...(Array.isArray(server?.args) ? server.args : [])].filter((w) => typeof w === 'string');
      const pkg = words.find((w) => /(^|[\\/])what-(devtools-)?mcp(@[^\s]*)?$/.test(w) || /what-devtools-mcp[\\/]src[\\/]index\.js$/.test(w));
      if (!pkg) continue;
      found.push({ file, name, command: words.join(' '), package: /devtools/.test(pkg) ? 'what-devtools-mcp' : 'what-mcp' });
    }
  }
  return found;
}

// The same check as what-devtools-mcp's bridge.js. The CLI does not depend on
// that package, and what-core is no place for a process helper.
function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function bridgeState(root) {
  const saved = readJson(join(root, BRIDGE_FILE));
  if (!saved) return null;
  return { port: saved.port ?? null, controlPort: saved.controlPort ?? null, pid: saved.pid ?? null, running: processAlive(saved.pid), file: BRIDGE_FILE };
}

/**
 * Everything `what info` reports about the project at `root`.
 * @param {string} root
 * @param {{ cliVersion: string, config?: object | null }} context
 */
export function inspectProject(root, { cliVersion, config = null }) {
  const pkg = readJson(join(root, 'package.json'));
  const viteConfig = VITE_CONFIGS.find((file) => existsSync(join(root, file))) ?? null;
  const kind = detectKind(root, viteConfig);
  const manager = detectPackageManager(root, pkg);
  const runner = manager === 'yarn' ? 'yarn' : manager === 'pnpm' ? 'pnpm' : manager === 'bun' ? 'bun' : 'npm';

  const declared = {};
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const [name, range] of Object.entries(pkg?.[field] ?? {})) declared[name] ??= { range, field };
  }
  const names = new Set([...RELEASE_PACKAGES, ...Object.keys(DEPRECATED_PACKAGES)].filter((name) => declared[name]));
  // The CLI running this command is part of the release too, wherever it is installed.
  /** @type {Array<{ name: string, declared: string | null, field: string | null, installed: string | null, running?: boolean }>} */
  const packages = [];
  for (const name of [...RELEASE_PACKAGES, ...Object.keys(DEPRECATED_PACKAGES)]) {
    const installed = installedPackage(root, name);
    // A release package installed as a dependency of another counts; a
    // deprecated one only when the app itself declares it.
    if (!names.has(name) && (!installed || !RELEASE_PACKAGES.includes(name))) continue;
    packages.push({
      name,
      declared: declared[name]?.range ?? null,
      field: declared[name]?.field ?? null,
      installed: installed?.version ?? null,
    });
  }
  if (!packages.some((p) => p.name === 'what-framework-cli')) {
    packages.push({ name: 'what-framework-cli', declared: null, field: null, installed: cliVersion, running: true });
  }

  const viteText = viteConfig ? readText(join(root, viteConfig)) ?? '' : '';
  const entryClient = readText(join(root, 'src', 'entry-client.js')) ?? '';

  return {
    root,
    name: pkg?.name ?? null,
    packageJson: pkg !== null,
    kind,
    description: KIND_DESCRIPTIONS[kind],
    commands: commandsFor(kind, pkg?.scripts, runner),
    scripts: pkg?.scripts ?? {},
    packageManager: manager,
    node: { version: process.version, required: pkg?.engines?.node ?? null },
    platform: `${process.platform} ${process.arch}`,
    cli: { version: cliVersion },
    config: existsSync(join(root, 'what.config.js')) ? { file: 'what.config.js', ...(config && typeof config === 'object' ? config : {}) } : null,
    viteConfig: viteConfig
      ? {
          file: viteConfig,
          whatCompiler: /['"]what-compiler\/vite['"]/.test(viteText),
          reactCompat: /['"]what-react\/vite['"]/.test(viteText),
          devtoolsPlugin: /['"]what-devtools-mcp\/vite(-plugin)?['"]/.test(viteText),
        }
      : null,
    packages,
    agents: {
      instructions: ['AGENTS.md', 'CLAUDE.md'].filter((file) => existsSync(join(root, file))),
      mcpServers: mcpServers(root),
      devtoolsClient: kind === 'fullstack' ? /what-devtools-mcp\/client/.test(entryClient) : undefined,
      bridge: bridgeState(root),
    },
  };
}

function check(id, status, message, fix) {
  return fix ? { id, status, message, fix } : { id, status, message };
}

function nodeSatisfies(version, range) {
  // The ranges What declares: ">=20" and "^20.19.0 || ^22.13.0 || >=24".
  const v = versionNumbers(version);
  if (!v || typeof range !== 'string') return null;
  const alternatives = range.split('||').map((s) => s.trim()).filter(Boolean);
  let understood = false;
  for (const alt of alternatives) {
    const m = /^(\^|>=)\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(alt);
    if (!m) continue;
    understood = true;
    const base = [Number(m[2]), Number(m[3] ?? 0), Number(m[4] ?? 0)];
    const atLeast = compareVersions(v.join('.'), base.join('.')) >= 0;
    if (m[1] === '>=' && atLeast) return true;
    if (m[1] === '^' && atLeast && v[0] === base[0]) return true;
  }
  return understood ? false : null;
}

/**
 * The checks `what doctor` runs over inspectProject()'s answer. Each is
 * { id, status: 'pass' | 'warn' | 'fail', message, fix? }; a fail means the
 * app cannot build, run or connect as it is.
 */
export function runChecks(info) {
  const checks = [];
  const runner = info.packageManager === 'yarn' ? 'yarn add' : info.packageManager === 'pnpm' ? 'pnpm add' : info.packageManager === 'bun' ? 'bun add' : 'npm install';

  if (!info.packageJson) {
    checks.push(check('package-json', 'fail', `No package.json in ${info.root}.`, 'Run what doctor from the project root, or create an app with `npm create what@latest`.'));
  }

  const cliNode = nodeSatisfies(process.version, '>=20');
  if (cliNode === false) {
    checks.push(check('node', 'fail', `Node.js ${process.version} is older than the What packages support (>=20).`, 'Install Node.js 24 LTS (or 22.13+, 20.19+).'));
  } else if (info.node.required && nodeSatisfies(process.version, info.node.required) === false) {
    checks.push(check('node', 'warn', `Node.js ${process.version} does not satisfy this app's engines.node (${info.node.required}).`, 'Install Node.js 24 LTS, or a version the range allows.'));
  } else {
    checks.push(check('node', 'pass', `Node.js ${process.version}.`));
  }

  if (info.kind === 'unknown' && info.packageJson) {
    checks.push(check('app', 'warn', 'No What app layout found (no vite.config.js, server.js, src/index.html or src/pages).', 'Run what doctor from the app root, or scaffold one with `npm create what@latest`.'));
  } else if (info.kind !== 'unknown') {
    checks.push(check('app', 'pass', `App: ${info.description}.`));
  }

  const ours = info.packages.filter((p) => RELEASE_PACKAGES.includes(p.name));
  const declaredOnly = ours.filter((p) => p.declared && !p.installed);
  if (declaredOnly.length) {
    checks.push(check('installed', 'fail', `Declared but not installed: ${declaredOnly.map((p) => p.name).join(', ')}.`, `Run \`${info.packageManager ?? 'npm'} install\`.`));
  } else if (ours.some((p) => p.declared)) {
    checks.push(check('installed', 'pass', 'Every declared What package is installed.'));
  } else if (info.packageJson) {
    checks.push(check('installed', 'fail', 'This package.json declares no What package.', `Run \`${runner} what-framework\`.`));
  }

  const versions = ours.filter((p) => p.installed && !p.running);
  const lines = new Map();
  for (const p of versions) {
    const line = releaseLine(p.installed);
    if (!lines.has(line)) lines.set(line, []);
    lines.get(line).push(p);
  }
  if (lines.size > 1) {
    const latest = versions.map((p) => p.installed).sort(compareVersions).at(-1);
    const detail = [...lines.entries()].map(([line, list]) => `${line}.x: ${list.map((p) => `${p.name}@${p.installed}`).join(', ')}`).join('; ');
    checks.push(check('release', 'fail', `What packages from different releases are installed (${detail}). Compiled output runs only on the runtime of its own release, and the server and client must match.`,
      `Upgrade them together in one install: \`${runner} ${versions.map((p) => `${p.name}@${latest}`).join(' ')}\`, then rebuild.`));
  } else if (versions.length) {
    checks.push(check('release', 'pass', `What packages are on one release line (${[...lines.keys()][0]}.x).`));
  }

  const cli = ours.find((p) => p.name === 'what-framework-cli');
  const framework = ours.find((p) => p.name === 'what-framework' && p.installed);
  if (cli?.running && framework && releaseLine(cli.installed) !== releaseLine(framework.installed)) {
    checks.push(check('cli-release', 'warn', `This what CLI is ${cli.installed}, but the app has what-framework@${framework.installed}.`, `Run the app's own copy (\`npx what\`), or \`${runner} -D what-framework-cli@${framework.installed}\`.`));
  }

  for (const [old, replacement] of Object.entries(DEPRECATED_PACKAGES)) {
    const p = info.packages.find((x) => x.name === old && x.declared);
    if (p) {
      checks.push(check(`deprecated-${old}`, 'warn', `${old} is deprecated.`, `Replace it with ${replacement}: \`${runner} ${replacement}\` and remove ${old} from package.json.`));
    }
  }

  if (info.viteConfig && info.kind === 'spa') {
    const { file, whatCompiler, reactCompat } = info.viteConfig;
    if (!whatCompiler && !reactCompat) {
      checks.push(check('vite-compiler', 'fail', `${file} does not use what-compiler/vite, so JSX is not compiled for What.`, `Add \`import what from 'what-compiler/vite'\` and put \`what()\` in plugins.`));
    } else {
      checks.push(check('vite-compiler', 'pass', `${file} compiles JSX with ${whatCompiler ? 'what-compiler/vite' : 'what-react/vite'}.`));
    }
  }

  // MCP: the agent's client starts what-devtools-mcp from the config; the page
  // reaches it through the Vite plugin (or the full-stack entry's import).
  const devtoolsMcp = info.packages.find((p) => p.name === 'what-devtools-mcp');
  const servers = info.agents.mcpServers;
  const broken = servers.filter((s) => s.error);
  for (const s of broken) checks.push(check('mcp-config', 'fail', `${s.file} is ${s.error}.`, 'Fix the JSON; MCP clients skip a config they cannot parse.'));
  const configured = servers.filter((s) => s.package === 'what-devtools-mcp');
  if (servers.some((s) => s.package === 'what-mcp')) {
    checks.push(check('mcp-deprecated', 'warn', `${servers.filter((s) => s.package === 'what-mcp').map((s) => s.file).join(', ')} starts the deprecated what-mcp server.`, 'Point it at what-devtools-mcp: "command": "npx", "args": ["what-devtools-mcp"].'));
  }
  if (!broken.length && !configured.length && info.kind !== 'unknown') {
    checks.push(check('mcp-config', 'warn', 'No MCP client config starts what-devtools-mcp (.mcp.json, .cursor/mcp.json or .vscode/mcp.json).',
      'Add .mcp.json: {"mcpServers": {"what-devtools-mcp": {"command": "npx", "args": ["what-devtools-mcp"]}}}'));
  } else if (configured.length) {
    checks.push(check('mcp-config', 'pass', `${configured.map((s) => s.file).join(', ')} starts what-devtools-mcp.`));
  }
  if ((configured.length || info.viteConfig?.devtoolsPlugin) && !devtoolsMcp?.installed) {
    checks.push(check('mcp-package', 'fail', 'what-devtools-mcp is configured but not installed, so npx fetches it on every start and the Vite plugin cannot load.', `\`${runner} -D what-devtools-mcp what-devtools\``));
  } else if (devtoolsMcp?.installed && !info.packages.find((p) => p.name === 'what-devtools')?.installed) {
    checks.push(check('mcp-package', 'fail', 'what-devtools-mcp is installed without what-devtools, the browser side it reads state from.', `\`${runner} -D what-devtools\``));
  }
  if (info.viteConfig && devtoolsMcp?.installed && !info.viteConfig.devtoolsPlugin) {
    checks.push(check('mcp-plugin', 'warn', `${info.viteConfig.file} does not use the what-devtools-mcp Vite plugin, so the live what_* tools never see a page.`,
      `Add \`import whatDevTools from 'what-devtools-mcp/vite-plugin'\` and put \`whatDevTools()\` in plugins.`));
  }
  if (info.kind === 'fullstack' && devtoolsMcp?.installed && info.agents.devtoolsClient === false) {
    checks.push(check('mcp-plugin', 'warn', 'src/entry-client.js does not import what-devtools-mcp/client, so the live what_* tools never see a page.', 'Connect it in development as the full-stack template does (connectDevToolsMCP from what-devtools-mcp/client).'));
  }
  const bridge = info.agents.bridge;
  if (bridge && !bridge.running) {
    checks.push(check('mcp-bridge', 'warn', `${bridge.file} names a bridge (PID ${bridge.pid}, port ${bridge.port}) that is no longer running.`, `Delete ${bridge.file}; the next what-devtools-mcp writes a new one.`));
  }

  if (info.kind !== 'unknown') {
    if (info.agents.instructions.length) {
      checks.push(check('agent-instructions', 'pass', `${info.agents.instructions.join(' and ')} present.`));
    } else {
      checks.push(check('agent-instructions', 'warn', 'No AGENTS.md or CLAUDE.md: coding agents get no What-specific instructions.',
        'Copy them from a fresh scaffold (`npm create what@latest tmp -- --yes`), or point your agent at node_modules/what-framework/skills/what/SKILL.md.'));
    }
  }

  return checks;
}
