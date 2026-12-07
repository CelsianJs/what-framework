// what-react/jsx-dev-runtime — development JSX runtime type definitions.
// Mirrors jsx-runtime.d.ts; TS uses this under "jsx": "react-jsxdev".

import type { ReactElement, Key } from './index.js';

export { Fragment } from './index.js';
export { JSX } from './jsx-runtime.js';

export function jsx(type: unknown, props: unknown, key?: Key): ReactElement;
export function jsxs(type: unknown, props: unknown, key?: Key): ReactElement;
export function jsxDEV(
  type: any,
  props: any,
  key?: Key,
  isStaticChildren?: boolean,
  source?: unknown,
  self?: unknown,
): ReactElement;
