/**
 * what-react/mixed in translate mode (vite-plugin.js resolves it here): the
 * module, and how React code renders a component translate mode made native
 * installed (translated.js _$inReact). A mixed app that translates nothing
 * does not carry the native leaf a translated component needs.
 */

import { _setReactRender } from './translated.js';
import { _rendersTranslated, _renderTranslated } from './mixed.js';

export * from './mixed.js';

_setReactRender(_rendersTranslated, _renderTranslated);
