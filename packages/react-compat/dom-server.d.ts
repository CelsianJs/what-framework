import type { ReactNode } from './index.js';

export interface ServerOptions {
  identifierPrefix?: string;
}

export interface BootstrapScript {
  src: string;
  integrity?: string;
  crossOrigin?: string;
}

export interface StreamOptions extends ServerOptions {
  bootstrapScripts?: ReadonlyArray<string | BootstrapScript>;
  bootstrapModules?: ReadonlyArray<string | BootstrapScript>;
  bootstrapScriptContent?: string;
  nonce?: string;
  signal?: AbortSignal;
  onShellReady?: () => void;
  onShellError?: (error: unknown) => void;
  onAllReady?: () => void;
  onError?: (error: unknown) => void;
}

export interface RenderStream extends ReadableStream<Uint8Array> {
  allReady: Promise<void>;
}

export interface PipeableDestination {
  readonly destroyed?: boolean;
  write(chunk: Uint8Array): boolean;
  end(): unknown;
  destroy(error?: Error): unknown;
  once(event: string, listener: () => void): unknown;
  off(event: string, listener: () => void): unknown;
}

export interface PipeableStream {
  pipe<T extends PipeableDestination>(destination: T): T;
  abort(reason?: unknown): void;
}

export function renderToString(children: ReactNode, options?: ServerOptions): string;
export function renderToStaticMarkup(children: ReactNode, options?: ServerOptions): string;
export function renderToReadableStream(children: ReactNode, options?: StreamOptions): Promise<RenderStream>;
export function renderToPipeableStream(children: ReactNode, options?: StreamOptions): PipeableStream;
export const version: string;

declare const ReactDOMServer: {
  renderToString: typeof renderToString;
  renderToStaticMarkup: typeof renderToStaticMarkup;
  renderToReadableStream: typeof renderToReadableStream;
  renderToPipeableStream: typeof renderToPipeableStream;
  version: typeof version;
};
export default ReactDOMServer;
