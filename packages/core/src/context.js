// What Framework - Context reading (leaf module)
//
// Read from the nearest Provider above the current owner, or the default
// value. Extracted so async.js (use(context)) and hooks.js (createContext)
// can both reach useContext without a circular import.

import { _contextOf, _currentComponent, __DEV__ } from './reactive.js';
import { report } from './diagnostics.js';

export function useContext(context) {
  const map = _contextOf(context);
  if (map !== null) {
    const val = map.get(context);
    return (val && val._signal) ? val() : val;
  }
  if (__DEV__) {
    if (!_currentComponent()) {
      report('ERR_HOOK_OUTSIDE_COMPONENT', { data: { hookName: 'useContext', context: context?.displayName || 'Context' } });
    } else if (!context._hasDefault) {
      // createContext() with no argument means the value must come from a provider.
      report('ERR_CONTEXT_NOT_PROVIDED', { data: { context: context.displayName || 'Context' } });
    }
  }
  return context._defaultValue;
}
