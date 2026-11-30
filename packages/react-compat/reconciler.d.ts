/**
 * what-react/reconciler — React's `react-reconciler` on what-react, which the
 * Vite plugin aliases `react-reconciler` to: a renderer hands its host config
 * to the default export and gets back what it calls. Mutation mode only.
 */
import type { ReactNode } from './index.js';
import type { RootTag } from './reconciler-constants.js';

/** What the host config gets with an instance (React passes its fiber): `ref`, `alternate` (null) and `refCleanup` are React's. */
export interface OpaqueHandle {
  readonly ref: unknown;
  readonly alternate: null;
  refCleanup: (() => void) | null;
}

/** A root (React's FiberRoot): `current` is its fiber, as its-fine reads it. */
export interface OpaqueRoot<Container = any> {
  readonly containerInfo: Container;
  readonly current: any;
}

export interface ErrorInfo {
  componentStack?: string;
  errorBoundary?: unknown;
}

/**
 * React 19's mutation-mode host config. The calls marked optional have
 * React's default when they are left out. A host config with
 * `prepareUpdate` gets React 18's commitUpdate(instance, payload, type,
 * oldProps, newProps, handle).
 */
export interface HostConfig<Type = any, Props = any, Container = any, Instance = any, TextInstance = any, PublicInstance = any, HostContext = any> {
  supportsMutation?: boolean;
  createInstance(type: Type, props: Props, rootContainer: Container, hostContext: HostContext, internalHandle: OpaqueHandle): Instance;
  createTextInstance(text: string, rootContainer: Container, hostContext: HostContext, internalHandle: OpaqueHandle): TextInstance;
  appendInitialChild(parentInstance: Instance, child: Instance | TextInstance): void;
  appendChild(parentInstance: Instance, child: Instance | TextInstance): void;
  appendChildToContainer(container: Container, child: Instance | TextInstance): void;
  insertBefore(parentInstance: Instance, child: Instance | TextInstance, beforeChild: Instance | TextInstance): void;
  insertInContainerBefore(container: Container, child: Instance | TextInstance, beforeChild: Instance | TextInstance): void;
  removeChild(parentInstance: Instance, child: Instance | TextInstance): void;
  removeChildFromContainer(container: Container, child: Instance | TextInstance): void;
  commitUpdate(instance: Instance, type: Type, oldProps: Props, newProps: Props, internalHandle: OpaqueHandle): void;
  commitTextUpdate(textInstance: TextInstance, oldText: string, newText: string): void;
  finalizeInitialChildren?(instance: Instance, type: Type, props: Props, rootContainer: Container, hostContext: HostContext): boolean;
  commitMount?(instance: Instance, type: Type, props: Props, internalHandle: OpaqueHandle): void;
  shouldSetTextContent?(type: Type, props: Props): boolean;
  resetTextContent?(instance: Instance): void;
  getRootHostContext?(rootContainer: Container): HostContext | null;
  getChildHostContext?(parentHostContext: HostContext, type: Type, rootContainer: Container): HostContext;
  getPublicInstance?(instance: Instance | TextInstance): PublicInstance;
  prepareForCommit?(container: Container): unknown;
  resetAfterCommit?(container: Container): void;
  preparePortalMount?(container: Container): void;
  clearContainer?(container: Container): void;
  hideInstance?(instance: Instance): void;
  unhideInstance?(instance: Instance, props: Props): void;
  hideTextInstance?(textInstance: TextInstance): void;
  unhideTextInstance?(textInstance: TextInstance, text: string): void;
  detachDeletedInstance?(instance: Instance): void;
  getCurrentUpdatePriority?(): number;
  setCurrentUpdatePriority?(priority: number): void;
  [name: string]: unknown;
}

export interface Reconciler<Container = any, PublicInstance = any> {
  /** The arguments after the tag are React's; isStrictMode and the error callbacks are used. */
  createContainer(
    containerInfo: Container,
    tag: RootTag,
    hydrationCallbacks?: null,
    isStrictMode?: boolean,
    concurrentUpdatesByDefaultOverride?: boolean | null,
    identifierPrefix?: string,
    onUncaughtError?: ((error: unknown, info: ErrorInfo) => void) | null,
    onCaughtError?: ((error: unknown, info: ErrorInfo) => void) | null,
    ...rest: unknown[]
  ): OpaqueRoot<Container>;
  /** A concurrent root renders with the page's updates; a legacy root now (React 18's legacy mode). */
  updateContainer(element: ReactNode, container: OpaqueRoot<Container>, parentComponent?: unknown, callback?: (() => void) | null): number;
  updateContainerSync(element: ReactNode, container: OpaqueRoot<Container>, parentComponent?: unknown, callback?: (() => void) | null): number;
  flushSyncWork(): void;
  flushSyncFromReconciler<R>(fn?: () => R): R;
  flushPassiveEffects(): boolean;
  batchedUpdates<A, R>(fn: (a: A) => R, a: A): R;
  discreteUpdates<A, B, C, D, R>(fn: (a: A, b: B, c: C, d: D) => R, a?: A, b?: B, c?: C, d?: D): R;
  getPublicRootInstance(container: OpaqueRoot<Container>): PublicInstance | null;
  createPortal(children: ReactNode, containerInfo: unknown, implementation?: unknown, key?: string | null): ReactNode;
  isAlreadyRendering(): boolean;
  /** There are no React DevTools to tell: always false. */
  injectIntoDevTools(devToolsConfig?: unknown): boolean;
}

export default function createReconciler<Type = any, Props = any, Container = any, Instance = any, TextInstance = any, PublicInstance = any, HostContext = any>(
  config: HostConfig<Type, Props, Container, Instance, TextInstance, PublicInstance, HostContext>,
): Reconciler<Container, PublicInstance>;
