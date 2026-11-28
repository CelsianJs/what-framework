/**
 * what-react/reconciler/constants — `react-reconciler/constants`: the root
 * tags createContainer takes and the event priorities a host config's
 * priority hooks use, with React's values (a renderer that bundles its own
 * copy of them compares the same numbers).
 */

export const LegacyRoot = 0;
export const ConcurrentRoot = 1;

export const NoEventPriority = 0;
export const DiscreteEventPriority = 2;
export const ContinuousEventPriority = 8;
export const DefaultEventPriority = 32;
export const IdleEventPriority = 268435456;
