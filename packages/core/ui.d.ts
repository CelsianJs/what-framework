// what-core/ui (what-framework/ui): skeletons and loading placeholders.
import type { VNode } from './index.js';

// --- Skeleton ---

export interface SkeletonProps {
  width?: string | number;
  height?: string | number;
  radius?: string | number;
  class?: string;
  className?: string;
  style?: string | Record<string, string | number>;
  [key: string]: unknown;
}

export function Skeleton(props?: SkeletonProps): VNode;
export function SkeletonText(props?: SkeletonProps & { lines?: number }): VNode;
export function SkeletonAvatar(props?: SkeletonProps & { size?: number | string }): VNode;
export function SkeletonCard(props?: SkeletonProps): VNode;
export function SkeletonTable(props?: SkeletonProps & { rows?: number; cols?: number }): VNode;
export function IslandSkeleton(props?: SkeletonProps): VNode;
export function useSkeleton<T>(asyncFn: () => Promise<T> | T, deps?: unknown[]): {
  isLoading: () => boolean;
  data: () => T | null;
  error: () => unknown;
  Skeleton: (props?: SkeletonProps) => VNode;
};
export function Placeholder(props?: SkeletonProps): VNode;
export function LoadingDots(props?: SkeletonProps): VNode;
export function Spinner(props?: SkeletonProps & { size?: number | string }): VNode;
