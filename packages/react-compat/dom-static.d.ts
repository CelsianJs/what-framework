import type { ReactNode } from './index.js';
import type { StreamOptions } from './dom-server.js';

export type PrerenderOptions = Omit<StreamOptions, 'onShellReady' | 'onShellError' | 'onAllReady'>;

export function prerender(
  children: ReactNode,
  options?: PrerenderOptions,
): Promise<{ prelude: ReadableStream<Uint8Array>; postponed: null }>;

declare const ReactDOMStatic: { prerender: typeof prerender };
export default ReactDOMStatic;
