/** what-react/reconciler/constants — `react-reconciler/constants`, with React's values. */

export const LegacyRoot: 0;
export const ConcurrentRoot: 1;

export const NoEventPriority: 0;
export const DiscreteEventPriority: 2;
export const ContinuousEventPriority: 8;
export const DefaultEventPriority: 32;
export const IdleEventPriority: 268435456;

/** A root's tag, for createContainer. */
export type RootTag = 0 | 1;
