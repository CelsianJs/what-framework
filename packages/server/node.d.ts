// what-server/node — declarations for the package's `node` export condition
// (src/node.js). These entry points import node:http and node:fs, so they exist
// only under Node. Declaring them in index.d.ts instead would promise every
// browser and edge consumer six functions their runtime does not have.

export * from './index.js';
import type { RequestHandlerOptions, RenderRequestContext, DocumentOptions, DocumentOptionsResolver, RouteDefinition, NodeIncomingLike, NodeResponseLike } from './index.js';


/**
 * Convert a Web-Fetch handler into a Node (req, res) listener. It reads each
 * request body before the handler, up to `options.bodyLimit`, else the
 * handler's own (createRequestHandler sets it), else 1 MB: pass the limit here
 * when you wrap the handler in a function of yours.
 *
 * When wrapping a fetched body in a new Response, pass headers that match
 * the new body. The listener can normalize native Fetch responses directly.
 */
export function toNodeListener(
  handler: ((request: Request) => Promise<Response> | Response) & { bodyLimit?: number },
  options?: { bodyLimit?: number },
): (req: NodeIncomingLike, res: NodeResponseLike) => Promise<void>;

/** connect/express middleware. Calls next() on a 404 so other routes can answer. */
export function whatMiddleware(options?: RequestHandlerOptions): (req: NodeIncomingLike, res: NodeResponseLike, next?: () => void) => Promise<void>;

/**
 * A ready-to-listen node:http server. Starts `scheduler` and stops it on
 * SIGTERM/SIGINT. With `shutdownTimeout` (ms), those signals also stop the
 * server: no new connections, idle ones closed, requests in flight closed
 * when the deadline passes.
 */
// Structural, not `import('node:http').Server`. Referencing a Node builtin here
// would make @types/node a hard requirement for every consumer of what-server,
// including the browser and edge ones that never touch this entry point. The
// runtime value IS an http.Server; this types what callers actually do with it.
export interface NodeHttpServer {
  listen(...args: unknown[]): NodeHttpServer;
  close(callback?: (err?: Error) => void): NodeHttpServer;
  address(): string | { address: string; family: string; port: number } | null;
  on(event: string, listener: (...args: unknown[]) => void): NodeHttpServer;
}

export function createServer(options?: RequestHandlerOptions & {
  scheduler?: { start(): void; stop(): void };
  /** Milliseconds the requests in flight get after SIGTERM or SIGINT before their connections are closed. Installs the signal handlers even without a scheduler. */
  shutdownTimeout?: number;
}): NodeHttpServer;

/** Vercel Functions entry: a Web-Fetch handler. */
export function createVercelHandler(options?: RequestHandlerOptions): (request: Request) => Promise<Response>;

export interface VercelOutputOptions {
  outDir?: string;
  functionName?: string;
  runtime?: string;
  files?: Record<string, string> | null;
  handler?: string;
  staticDir?: string | null;
}

/** Write a Vercel Build Output API v3 directory. */
export function buildVercelOutput(options?: VercelOutputOptions): Promise<{ outDir: string; written: string[] }>;

/** A Vura Function module: what `export default` of the Function entry must be. A Cloudflare Worker's module shape. */
export interface VuraFunction {
  fetch(request: Request, env?: unknown, ctx?: unknown): Promise<Response>;
}

/**
 * Vura Function entry: the Cloudflare adapter's Worker entry. Takes
 * createRequestHandler options or an existing Web-Fetch handler, and rebuilds
 * request.url from x-forwarded-host/proto so the app sees the public origin.
 * `env` and `ctx` reach the app as `request.__env` and `request.__ctx`; the
 * ISR engine finishes a stale page's background regeneration under
 * `ctx.waitUntil`.
 */
export function createVuraHandler(
  optionsOrHandler?: RequestHandlerOptions | ((request: Request) => Response | Promise<Response>),
): VuraFunction;

/** A file or directory to publish under dist/static: 'src/pages' or { from: 'public', to: '/' }. */
export type VuraStaticFile = string | { from: string; to: string };

export interface VuraOutputOptions {
  /** Default process.cwd(). Every other path is relative to it. */
  projectRoot?: string;
  /** Default 'dist'. Deleted and rewritten on every build; must be inside projectRoot. */
  outDir?: string;
  /** The Function module, bundled into functions/_/index.js. */
  entry: string;
  staticFiles?: VuraStaticFile[];
  /** Function memory, written to the manifest. Default '1gb'. Workers for Platforms does not read it: a Worker has Cloudflare's fixed memory limit. */
  memory?: '1gb' | '4gb' | '6gb' | '8gb' | '12gb';
  /**
   * 'kv' asks Vura for a Workers KV namespace for this project and
   * environment, bound as WHAT_ISR_KV, for what-isr's createKvStore.
   * Default 'memory': no binding. Needs a Vura release that binds it, and
   * a team Vura has turned KV on for; without the binding the store serves
   * pages uncached.
   */
  isrStore?: 'memory' | 'kv';
  /**
   * Scheduled revalidation: Vura calls POST /__what_revalidate on each
   * five-field cron schedule. Needs a Vura release that runs manifest jobs.
   */
  revalidate?: VuraRevalidateJob[];
}

export interface VuraRevalidateJob {
  /** Letters, digits, "_" and "-", in segments joined by ".". */
  name: string;
  schedule: string;
  paths?: string[];
  tags?: string[];
}

export interface VuraManifestJob {
  name: string;
  call: 'what-revalidate';
  schedule: string;
  paths?: string[];
  tags?: string[];
}

export interface VuraApiRoute {
  filePath: string;
  urlPattern: string;
  methods: string[];
  kind: 'serverless';
  hasWebsocket: false;
  config: { kind: 'serverless'; compute: { class: 'function'; memory: string } };
}

export interface VuraManifest {
  schemaVersion: 1;
  requiredFeatures: string[];
  api: VuraApiRoute[];
  pages: unknown[];
  layouts: unknown[];
  /** Always true: the edge serves files in dist/static before the catch-all Function. */
  filesystemFirst: true;
  /** Present with isrStore: 'kv'. */
  kvNamespaces?: Array<{ binding: 'WHAT_ISR_KV' }>;
  /** Present with revalidate. */
  jobs?: VuraManifestJob[];
  timestamp: string;
}

export interface VuraOutputResult {
  outDir: string;
  staticDir: string;
  functionFile: string;
  manifest: VuraManifest;
  copied: Array<{ from: string; to: string }>;
  /** staticFiles sources that did not exist. */
  skipped: string[];
  /** Defined in the bundle as process.env.WHAT_BUILD_ID: createKvStore's key scope when Vura gives no VURA_DEPLOYMENT_ID. */
  buildId: string;
}

/** Write a Vura deploy directory: manifest.json, static/**, and functions/_/index.js bundled as one Cloudflare Worker (nodejs_compat). Needs esbuild in the project. */
export function buildVuraOutput(options: VuraOutputOptions): Promise<VuraOutputResult>;

export interface ExportStaticOptions {
  routes?: RouteDefinition[];
  outDir: string;
  render?: (pageModule: RouteDefinition | Record<string, unknown>, reqCtx: RenderRequestContext) => Promise<string> | string;
  documentOptions?: DocumentOptionsResolver;
  /**
   * The path the site is served below (`'/app'`, or `'/app/'` as Vite writes
   * it): each page is rendered for its URL below it, so a `<Router>` with the
   * same base (what-router `setBase`, or Vite's `base`) shows the page and
   * links below the base. Files are still written to `outDir/<path>/`.
   */
  basePath?: string;
}

export interface ExportStaticResult {
  /** URL paths written as pages. */
  pages: string[];
  /** Pages whose loader or components redirected, written as redirect stubs. */
  redirects: Array<{ path: string; location: string; status: number }>;
  /** Pages that set a status other than 200; nothing was written for them. */
  skipped: Array<{ path: string; status: number }>;
}

/**
 * Pre-render every `static` and `hybrid` route to files under `outDir`. Each
 * page gets a `request` (a GET of its URL, so a `<Router>` in it shows its
 * route) and a `response` as on a server: a redirect is written as a redirect
 * stub, any other status but 200 skips the page.
 */
export function exportStatic(options?: ExportStaticOptions): Promise<ExportStaticResult>;

export interface SendFileOptions {
  /** Cache-Control `no-cache` (revalidate every time) when true, `no-store` when false. Default: `NODE_ENV === 'production'`. */
  production?: boolean;
  /** Replaces the Cache-Control value, for example `public, max-age=31536000, immutable` for content-hashed URLs. */
  cacheControl?: string;
  /** Replaces the content type read from the file's extension. */
  contentType?: string;
  /** The most bytes of file and compressed copies kept in memory across files. Default: 64 MiB. */
  maxCacheBytes?: number;
}

/**
 * Answer a GET or HEAD with one file the caller has already resolved and
 * allowed (its allowlist and path checks stay the caller's). Text of 1 KB to
 * 4 MB is sent br or gzip as `Accept-Encoding` allows, compressed once per
 * file version and kept in memory; other files are streamed. Sends a strong
 * ETag per encoding, `Vary: Accept-Encoding`, and 304 on a matching
 * If-None-Match. Other methods get 405, a missing file 404, a file that
 * cannot be read 500 (logged with `console.error`). Range requests are not
 * supported: the whole file is sent.
 */
export function sendFile(req: NodeIncomingLike, res: NodeResponseLike, file: string, options?: SendFileOptions): void;

export interface ClientPackage {
  name: string;
  /** Where Node found the package. */
  dir: string;
  /** The URL it is served at: `/node_modules/<name>/`. */
  url: string;
  /** Import map entries: `[specifier, url]`. */
  imports: Array<[string, string]>;
  /** The package's own `#` imports, mapped in its URL's scope. */
  scope: Array<[string, string]>;
  /** The URLs the browser may load and the files behind them. A URL ending in `/` is a directory. */
  dirs: Array<{ url: string; dir: string }>;
}

export interface ClientImportMap {
  imports: Record<string, string>;
  scopes: Record<string, Record<string, string>>;
}

/**
 * The framework packages a buildless page loads as native ES modules
 * (what-framework, what-core, what-router, what-server, and in development
 * the devtools entries when installed), found from `root` the way Node finds
 * them. `production: true` maps each export to its production build
 * (`dist/*.min.js`) and lists only those files in `dirs`.
 */
export function clientPackages(options: { root: string; dev?: boolean; production?: boolean }): ClientPackage[];

/** The import map for clientPackages(). */
export function importMapFor(packages: ClientPackage[]): ClientImportMap;

/**
 * The URLs of every module `entry` imports statically, directly or through
 * other modules (re-exports included, `import()` not), resolved through
 * `importMap`. A URL `resolveFile` refuses (returns a falsy value for) is
 * neither listed nor followed. The entry itself is not listed.
 */
export function modulePreloads(
  entry: string,
  options: {
    importMap: { imports?: Record<string, string>; scopes?: Record<string, Record<string, string>> };
    resolveFile: (url: string) => string | null | undefined | false;
  },
): string[];

/** `<link rel="modulepreload">` tags for `urls`. Place them after the page's import map and its stylesheets. */
export function modulePreloadTags(urls: string[]): string;
