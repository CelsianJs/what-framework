# Contributing to What Framework

Thanks for your interest in contributing! Here's how to get started.

## Development Setup

Use Node 24 LTS for repository development and release verification. The public runtime packages retain their Node 20+ contract; Node 20 is a legacy compatibility lane, not the recommended development environment. Older Node 20 and 22 point releases may not satisfy the locked ESLint/JSDOM tooling engines.

On Node 24, `npm install` prints one `EBADENGINE` warning for `@celsian/vura-contract`, a devDependency the Vura adapter tests validate manifests with. Its 0.10.0 release declares `node >=20 <23`, though it has no dependencies and runs on Node 24, where the tests pass. The warning cannot be silenced from this repository without hiding every install warning; it goes away when Vura publishes `@celsian/vura-contract` 0.10.1 with `"engines": { "node": ">=20" }` and this repository's devDependency moves to `^0.10.1`.

```bash
git clone https://github.com/CelsianJs/what-framework.git
cd what-framework
npm install
npm test  # builds packages/*/dist, then runs every test
```

Some tests import the built `dist/` files, so `npm test` runs `npm run build`
first (the `pretest` script). Running `node scripts/run-all-tests.mjs` on its
own skips that step: build first after a fresh clone or a source change.

Two maps, and they answer different questions:

- **[ARCHITECTURE.md](ARCHITECTURE.md)** — where code lives. The package graph,
  what each directory is for, which gate protects what, which CI is
  authoritative. Read this before changing something.
- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — how the framework works.
  The mental model, the rendering pipeline, islands, the MCP bridge. Read this
  before changing something in core.

The repo is a monorepo with packages in `packages/`:

| Package | Description |
|---------|-------------|
| `what-core` | Signals, reactivity, components, hooks |
| `what-router` | Client-side routing with file-based routes |
| `what-server` | SSR, islands architecture, server actions |
| `what-isr` | Origin-first ISR cache engine |
| `what-compiler` | JSX compiler (Babel + Vite plugin, with optional Rust/OXC native backend in `packages/compiler-native`) |
| `what-framework` | Umbrella package re-exporting all of the above |
| `what-text` | Optional text engine (`@chenglou/pretext`) |
| `create-what` | Project scaffolder (`npx create-what`) |
| `what-react` | React compatibility layer |
| `what-framework-cli` | CLI tools |
| `eslint-plugin-what` | ESLint rules for What |
| `what-devtools` | Browser devtools |
| `what-devtools-mcp` | MCP-based AI debugging bridge |
| `what-mcp` | Deprecated and frozen at `0.12.4` (superseded by `what-devtools-mcp`) |

## Running Tests

```bash
npm test          # discovers package/example/script tests; Node's built-in runner
npm run test:stress   # adversarial cases outside the unit suite
```

Tests use Node's built-in test runner. No external test framework needed.

`npm run release:verify` runs every gate in order. Individually:

| Command | What it protects |
|---|---|
| `npm run lint` | The framework passes its own ESLint rules with zero warnings (`--max-warnings=0`) |
| `npm run typecheck` | The hand-written `.d.ts` files compile |
| `npm run typecheck:src` | `allowJs` + `checkJs` over every implementation file |
| `npm run hygiene:types` | Declarations and runtime exports match, both directions |
| `npm run hygiene:publish` | Export maps resolve, dependency floors meet overrides, tarballs are complete, packed types typecheck in a clean consumer |
| `npm run check:cycles` | No intra-package circular imports in `packages/*/src` |
| `npm run check:secrets` | Static secret scan across all git-tracked files |
| `npm run check:audit` | Zero production dependency advisories (`npm audit --omit=dev`) |
| `npm run check:node-floor` | No source or test uses a Node API newer than `engines.node` |
| `npm run check:error-codes` | Every thrown `ERR_*` is catalogued |
| `npm run check:error-docs` | Generated `docs/ERRORS.md` matches the catalogue |
| `npm run check:import-docs` | Generated upgrade/import tables match their sources |
| `npm run check:size` | Bundle budgets in `.size-budgets.json` |
| `npm run test:prod` | The production build renders its smoke fixture |
| `npm run test:prod:runtime` | After a build, compiled JSX behaves correctly using the production exports |
| `npm run test:gc` | Disposed owners, rows and components are collectable |
| `npm run --prefix benchmark/reactivity bench -- --check` | With the benchmark dependencies installed, What passes pinned graph workloads and callback-count checks |
| `npm run bench:gate` | Performance has not regressed |
| `npm run smoke:scaffold` | `create-what` produces something that runs |
| `npm run smoke:fresh-install` | A new project installs the packed packages by version range, with no lockfile, on the running npm (CI: npm 10 and npm 11) |
| `npm run smoke:apps` | Runs real apps in a browser and prints the app and check totals. See the `smoke-apps` artifact on the [CI run](https://github.com/CelsianJs/what-framework/actions/workflows/ci.yml) |

The default `npm test` suite includes the packed NodeNext SSR and bundler JSX consumer type checks. The runner discovers `*.gc.test.js` separately through `npm run test:gc` and supplies `--expose-gc`.

### Browser round trips and app budgets

`npm run test:browser:roundtrip` runs the same storefront used by the default
jsdom suite in Chromium. It exercises the JSX runtime and compiled SSR across
the string, buffered document, and stream entries.

`npm run smoke:workspace-apps` builds the Vite examples and scaffolds against
the installed workspace. It also checks the buildless blog and shop against
their request handlers. Build the workspace with `npm run build` and install
Chromium with `npx playwright install chromium` first. The smoke itself uses
local files and in-process HTTP responses. examples/compat-tests declares
dependencies the root install does not provide: install them with
`npm install --prefix examples/compat-tests --no-package-lock` (the React
compatibility playground has no lockfile), as CI does.

`npm run smoke:app-budgets` builds the instrumented examples in development
mode so `what-framework/testing` can capture diagnostics and effect runs during
interactions. Both smoke commands accept case names after `--`, for example
`npm run smoke:app-budgets -- todomvc`.

### Shared test helpers

`test-utils/` holds the setup that every test used to reinvent. Use them in new
tests rather than hand-rolling a JSDOM:

```js
import { installDOM } from '../../../test-utils/dom.js';

// Before importing framework modules: several of them read `typeof document`
// at module scope to decide whether they are on a server.
const { document, cleanup } = installDOM();
const { mount } = await import('../src/dom.js');
```

```js
import { compileJSX } from '../../../test-utils/compile.js';

const out = compileJSX('<div>{count()}</div>');
```

`installDOM()` installs one environment every time. That is the point: 68 test
files were wiring globals by hand and disagreeing about which ones, so a file
that omitted `SVGElement` and then rendered an `<svg>` was testing a different
environment from the one next to it. Two files keep their own setup on purpose
and say why in a comment.

**A bug fix needs a test that fails without the fix.** Say so in the PR, with
the count. A test written from the shape of the patch rather than the shape of
the bug passes either way, which is the same as having no test.

## Git & PR Workflow

### Branches

- `main` is the production branch. **Never push directly to main.** Use a PR and wait for the required CI correctness checks. Independent review must precede merge; this policy does not introduce a separate required human-approval count.
- Create branches from `main` with descriptive names:
  - `fix/issue-N-short-description` — bug fixes (reference the issue number)
  - `feat/short-description` — new features
  - `chore/short-description` — maintenance, refactoring, docs

### Commits

Use [conventional commits](https://www.conventionalcommits.org/):
- `fix(compiler): description` — bug fix
- `feat(core): description` — new feature
- `chore(benchmark): description` — maintenance
- `docs: description` — documentation only

Scope is the package name: `compiler`, `core`, `router`, `server`, `devtools`, `benchmark`, etc.

### Pull Requests

Every change goes through a PR. The process:

1. Create a branch from `main`
2. Make changes, add tests for new functionality
3. Run `npm test` — all tests must pass
4. Push the branch and open a PR
5. PR title uses the same conventional commit format
6. PR body must include:
   - **Summary** — what changed and why (bullet points)
   - **Test plan** — how the changes were verified (checkboxes)
7. **Connect to issues** — use `Closes #N` or `Fixes #N` in the PR body to auto-close issues on merge
8. Squash merge into `main`
9. Delete the branch after merge

### Issues

- File bugs with reproduction steps, expected vs actual behavior, and environment info
- Reference related issues when they share root causes
- Close issues via PR merge (`Closes #N`), not manually
- If multiple issues share a root cause, one PR can close all of them

### Publishing to npm

Publishing is normally done from the GitHub `Release And Deploy` workflow on
`main`, not from a contributor machine. After merging:

1. Bump versions in affected `package.json` files (core, compiler, what-framework are usually coupled)
2. `npm run release:verify` — run correctness, size, production, benchmark, and scaffold gates
3. Open/merge a release PR
4. Trigger the GitHub `Release And Deploy` workflow with `publish_packages=true`
5. Confirm `npm run verify:registry` passed in CI and all public package versions match npm

The publish script handles dependency ordering and skips already-published versions.
Local publish is emergency-only and still requires a fresh `npm run release:verify`,
`node scripts/publish-packages.mjs --dry-run`, and post-publish `npm run verify:registry`.

## Code Style

- Source is authored as ES modules. Some exports ship source; production-conditioned exports require generated `dist/` artifacts. Build before packing and run publish-surface hygiene rather than assuming a source checkout proves the npm artifact.
- Event handlers are lowercase: `onclick`, `oninput` (not camelCase)
- Signals use unified getter/setter: `sig()` reads, `sig.set(value)` writes
- Reactive children in JSX: `{() => count()}` for text, `{() => items().map(...)}` for lists

---

## Adding MCP Tools

New MCP tools belong in `packages/devtools-mcp/` (`what-devtools-mcp`). The legacy `packages/mcp-server/` (`what-mcp`) package is deprecated and frozen at `0.12.4`; do not add new tools there.

### DevTools MCP (`packages/devtools-mcp/`)

The DevTools server connects to a running browser app. Tools go in either `tools.js` (core) or `tools-extended.js` (extended).

Every tool response must include:
- A `summary` string (one-line description of what was found)
- Structured data for deeper inspection
- `nextSteps` array when errors occur (tells the agent what to do next)

```js
server.tool(
  'what_my_tool',
  'One-line description of what this tool does',
  {
    param: z.string().describe('What this parameter does'),
  },
  async ({ param }) => {
    if (!bridge.isConnected()) return noConnection('what_my_tool');
    const snapshot = await bridge.getOrRefreshSnapshot();
    if (!snapshot) return noSnapshot();

    // ... your logic ...

    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          summary: 'What was found',
          // ... structured data ...
        }, null, 2),
      }],
    };
  }
);
```

If the tool needs browser-side execution, add a command handler in `client-commands.js`.

---

## Adding Error Codes

Every error the framework raises carries a stable `ERR_*` code, and every code
is catalogued once in `packages/core/src/errors.js` with a severity, a
suggestion and a worked bad/good example. The `what_errors` MCP tool reads that
catalogue, so the audience is usually an agent.

**1. Add the entry to `ERROR_CODES`:**

```js
ISLAND_STORE_OUTSIDE_RENDER: {
  code: 'ERR_ISLAND_STORE_OUTSIDE_RENDER',   // ERR_UPPER_SNAKE, unique
  severity: 'error',                          // 'error' | 'warning'
  template: '[what-server] Island store "{{name}}" was accessed outside an active server render.',
  suggestion: 'A module-scoped island store resolves against the current request, so ...',
  codeExample: `// Bad - runs at import time, with no request in scope:
const count = cart.items.length;

// Good - read it inside a component the server is rendering:
function Cart() { return <span>{cart.items.length}</span>; }`,
},
```

**2. Throw it.** Inside what-core, `createWhatError('KEY', context)` builds the
message from the template. Everywhere else, attach **only the code**:

```js
// ERROR_CODES.ISLAND_STORE_OUTSIDE_RENDER
throw Object.assign(new Error(`[what-server] Island store "${name}" ...`), {
  code: 'ERR_ISLAND_STORE_OUTSIDE_RENDER',
});
```

That split is deliberate and it is a size decision. Importing
`createWhatError()` into a client-shipped module retains the whole catalogue
through the bundler — measured at 6 KB gzipped on what-server's action
surface. `classifyError(err)` resolves a code back to its suggestion and
example, so nothing is lost. It is also the only rule that works for the
packages that cannot import core at all: what-isr, the compiler, the MCP
server, and the CLI.

**3. `npm run check:error-codes`** asserts every `ERR_*` literal under
`packages/*/src` is catalogued, that codes are unique, and that every entry has
a suggestion. It runs in CI.

**4. `npm run docs:errors`** regenerates the published reference from the
catalogue: [docs/ERRORS.md](docs/ERRORS.md) and the site page at
`/docs/reference/errors`. Both are generated files, so edit the catalogue and
re-run rather than editing them. `check:error-docs` fails CI when they drift,
which is the only reason the two stay in step.

## Adding Guardrails

Guardrails are dev-mode checks that catch common mistakes. They run only when `process.env.NODE_ENV !== 'production'`.

Guardrail categories:
- **Signal misuse**: Reading without `()`, mutating in place
- **Missing reactive wrapper**: Passing signal reference instead of value
- **Stale closure**: Signal read outside reactive context
- **API misuse**: Using removed APIs (`show()`), wrong error accessor pattern

When adding a guardrail:

1. Add the check in the relevant source file (e.g. `reactive.js` for signal checks)
2. Wrap it in `if (__DEV__) { ... }` — the shared flag `reactive.js` reads
   through what-core's `#env` import and re-exports, not a raw `process.env`
   read. Production builds define it as `false`, which strips the branch; a
   development build (the `development` condition) reads `true`, and other
   unbuilt code resolves it from `globalThis.__WHAT_DEV__`, then
   `import.meta.env.DEV`, then a server runtime's `process.env`, so it works in
   a bundler, in a browser and in Node. A raw `process.env` read works in none
   of them reliably and is not stripped.
3. Give it a code from the catalogue above, so an agent can look up the fix
4. Add an ESLint rule in `eslint-plugin-what` if it can be caught statically
5. Document it in [docs/GOTCHAS.md](docs/GOTCHAS.md)

---

## Continuous Integration

**`.github/workflows/` is the only CI.** Every workflow (`ci`, `security`, `size`,
`benchmarks`, `release-and-deploy`) runs on GitHub-hosted runners. This is a
public repository, so those minutes are free, and it never uses self-hosted
runners, because a fork pull request could run code on them. CI ran on Depot CI
(`.depot/workflows/`) from 2026-07-11 to 2026-10-19; that copy is gone and a
contract test keeps it from coming back.

**`release-and-deploy` must stay on GitHub Actions.**
Publishing needs `secrets.NPM_TOKEN`, which is a GitHub repository secret, and
npm provenance, which is minted from GitHub's OIDC issuer. A copy on another CI
fails at the publish step with "Missing npm auth" after running every gate. Release with:

```bash
gh workflow run release-and-deploy.yml --repo CelsianJs/what-framework \
  --ref main -f publish_packages=true -f npm_tag=latest -f dry_run=false
```

## Code of Conduct

By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Reporting Issues

Open an issue at [github.com/CelsianJs/what-framework/issues](https://github.com/CelsianJs/what-framework/issues). Include:
- What you expected to happen
- What actually happened
- Steps to reproduce
- Your environment (Node version, OS, browser)

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
