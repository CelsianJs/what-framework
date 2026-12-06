// Types for `what-framework-cli`. The package is the `what` command; importing
// its module runs no command and gives the helpers the commands are built
// from, the ones its tests check.

/** A request listener: `(req, res)` as Node's http server calls it. */
export type RequestListener = (req: any, res: any) => unknown;

/** A function that says whether a host name or a Host header is allowed. */
export type HostCheck = (host: string) => boolean;

/** The machine's network interfaces, as `os.networkInterfaces()` gives them. */
export type NetworkInterfaces = () => Record<string, Array<{ address: string; family: string | number }> | undefined>;

/** The `what.config.js` fields the host checks read. */
export interface HostConfig {
  /** Host names the dev and preview servers answer besides localhost, or true for any. */
  allowedHosts?: string[] | true;
}

/**
 * The real path of the URL pathname `userPath` inside `base`, or null when it
 * names a path outside it, a dotfile, or a symlink that leads out of it.
 */
export function safePath(base: string, userPath: string): string | null;

/** The path of a request target, or null for one that is not a plain path. */
export function targetPath(target: unknown): string | null;

/** The Host header check of `what dev` and `what preview` (DNS rebinding). */
export function hostAllowance(host: string, config: HostConfig, flag?: string): HostCheck;

/** The live-reload Origin host check of `what dev`. */
export function originAllowance(host: string, config: HostConfig, flag?: string, interfaces?: NetworkInterfaces): HostCheck;

/** Why a live-reload Origin is refused, or null when it is allowed. */
export function originRefusal(origin: string | undefined, originAllowed: HostCheck, port: number | string): string | null;

/** Whether a live-reload Origin is allowed. */
export function isAllowedOrigin(origin: string | undefined, originAllowed: HostCheck, port: number | string): boolean;

/** Warns once that live reload refused the page at `origin`. */
export function warnRefusedOrigin(origin: string | undefined, reason: string): void;

/** Rewrites framework package specifiers in imports and re-exports to the served URLs (`/@what/*.js`). */
export function transformImports(code: string): string;

/** The route a page file under the pages directory serves: `blog/[id].js` is `/blog/:id`. */
export function fileToRoute(filepath: string): string;

/**
 * The code of the runtime module served at `/@what/<name>`, or null for a name
 * that is no runtime module.
 */
export function resolveFrameworkModule(name: string, runtimeDirs: Record<string, string>): string | null;

/** `listener`, answering 500 for a request it throws or rejects on. */
export function guarded(listener: RequestListener): (req: any, res: any) => void;

/**
 * `what build`'s minifier: drops comments, each line's leading and trailing
 * whitespace and empty lines, and keeps strings, templates and regular
 * expressions as written. Keeps line terminators that affect parsing. With `templateText` false, a template literal keeps
 * only its delimiters and `${…}` code.
 */
export function minifyJS(code: string, templateText?: boolean): string;

/** The options and positional arguments of `argv` for a command, or the usage error. */
export function parseArgs(command: string, argv: string[]): {
  options?: Map<string, string | number | boolean>;
  positionals?: string[];
  error?: string;
};

/** Every command with its usage and options, as `what help --json` prints it. */
export function helpJson(): {
  version: string;
  exitCodes: Record<string, string>;
  commands: Record<string, {
    summary: string;
    usage: string;
    passthrough?: string;
    options: Record<string, { description: string; value?: string; boolean?: true; default?: string | number }>;
  }>;
};
