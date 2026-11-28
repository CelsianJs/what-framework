// A standalone mixed build adopts islands when its native hydration walk
// reaches them. Vite selects mixed.js and installs only the tier it needs.
import { ReactIsland as Island, _hydrateIslands, _installIslandHydration } from './mixed.js';

export { createElement, Fragment, native, nativeRef, nativeValue, _hydrateIslands, _claimIslands } from './mixed.js';

export function ReactIsland(props) {
  _installIslandHydration(_hydrateIslands);
  return Island(props);
}
