/**
 * What Framework Babel Plugin
 *
 * One front end, two back ends, chosen with the `generate` option:
 *
 *   generate: 'dom' (default)  JSX -> cloned templates + fine-grained bindings
 *     const _tmpl$0 = _$template('<div class="container"><h1>Title</h1><p></p></div>');
 *     function App() {
 *       const _el$0 = _tmpl$0();
 *       _$insert(_el$0.firstChild.nextSibling, () => desc());
 *       return _el$0;
 *     }
 *
 *   generate: 'ssr'            JSX -> pre-joined server strings, holes as h() gets them
 *     const _tmpl$0 = ['<div class="container"><h1>Title</h1><p>', '</p></div>'];
 *     function App() {
 *       return _$ssr(_tmpl$0, () => desc());
 *     }
 *
 * Both back ends read the same element classification, attribute aliases,
 * child layout, list detection and component lowering decisions, so server
 * markup and client templates cannot drift apart. Modules:
 *
 *   babel/common.js         shared front end: names, attributes, namespaces, child slots
 *   babel/reactivity.js     which expressions read signals
 *   babel/lists.js          `.map()` detection and key analysis
 *   babel/nesting.js        compile-time HTML nesting rules
 *   babel/dom.js            DOM back end (what-framework/render)
 *   babel/auto-selector.js  DOM-only `sel() === row.id` rewrite
 *   babel/ssr.js            server back end (what-framework/ssr-runtime)
 *   babel/dev-metadata.js   development names and source locations
 *   babel/server-actions.js stable server action ids
 *
 * Options:
 *   generate      'dom' | 'ssr'   which back end lowers JSX (default 'dom')
 *   hydratable    boolean         DOM back end: output that hydrate() can adopt
 *                                 server-rendered markup with (default false)
 *   production    boolean         production build: no development warnings or metadata
 *   devMetadata   boolean         development builds only: component, signal and
 *                                 binding names with source locations
 *   projectRoot   string          root that source locations and action ids are relative to
 *   autoSelector  boolean         DOM back end: rewrite `sel() === row.key` (default true)
 *   onActionId    (meta) => void  called for every server action id
 *   appSource     boolean         compile a file of one of What's own packages
 *                                 (framework-files.js) as the app's source:
 *                                 development names, server action ids and
 *                                 components without JSX (default false)
 */

import { t, setTypes } from './babel/types.js';
import { deferPlacedProps, keepCleanupValues, liveHelperArgs, lowerLiveReturns, markHookResults, memoBranchValues, memoLiveLets, markPropFieldReads, readPropFields, warnDerivedPropOnce, warnLiveCleanup, warnStateReadOnce, initFileState, isComponentElement, isWhatModuleSource, recordName, spreadChildren, unwrapHostSpreads } from './babel/common.js';
import { initDomState, finishDomProgram, transformJsxRoot, mayBuildTag } from './babel/dom.js';
import { initSsrState, finishSsrProgram, transformSsrRoot } from './babel/ssr.js';
import { SERVER_ACTION_SOURCES, normalizeActionFilename, transformServerAction } from './babel/server-actions.js';
import { annotatePrimitive } from './babel/dev-metadata.js';
import { resolveCallees } from './babel/reactivity.js';
import { markRowKey } from './babel/lists.js';
import { fileRuntimeMismatch } from './release.js';
import { isFrameworkModule } from './framework-files.js';

// A function what-react's translate mode leaves React code in a file it
// otherwise made native (react-compat translate.js): its JSX is lowered to
// what-react already, and it re-renders by React's rules, so none of the
// compiler's passes for components applies to it.
const REACT_DIRECTIVE = 'what-react';
// The calls of what-react/translated that mark a component translate mode
// made native and hand it over when React code renders it: they leave it a
// plain function (dom.js isPlainFunctionComponent).
const TRANSLATED_MARKS = new Set(['_$translated', '_$inReact', '_$renderNative']);
function isReactFunction(fnPath) {
  const body = fnPath.node.body;
  return t.isBlockStatement(body) && body.directives.some((d) => d.value.value === REACT_DIRECTIVE);
}

// The element a component-cased JSX tag names when its binding is a constant
// holding an element's name (`const Tag = 'select'`), else null.
function constantTag(elPath) {
  const name = elPath.node.openingElement.name;
  if (!t.isJSXIdentifier(name) || !/^[A-Z]/.test(name.name)) return null;
  const binding = elPath.scope.getBinding(name.name);
  if (!binding || binding.constantViolations.length > 0 || !t.isVariableDeclarator(binding.path.node)) return null;
  const init = binding.path.node.init;
  return t.isStringLiteral(init) && /^[a-z][a-zA-Z0-9]*(-[a-zA-Z0-9]+)*$/.test(init.value) ? init.value : null;
}

// One walk of the program before any pass: every name it spells (so a
// generated name never collides with one), its <noscript> elements, and
// which nodes hold a JSX element or fragment, themselves included. Visits
// what t.traverseFast visits, in the same order.
function scanProgram(program, state, noscripts) {
  const holds = new WeakSet();
  const seen = new WeakSet();
  const keys = t.VISITOR_KEYS;
  const walk = (node) => {
    const nodeKeys = keys[node.type];
    if (!nodeKeys) return false;
    seen.add(node);
    const type = node.type;
    let has = false;
    if (type === 'Identifier' || type === 'JSXIdentifier') recordName(state, node.name);
    else if (type === 'JSXElement' || type === 'JSXFragment') {
      has = true;
      if (type === 'JSXElement' && t.isJSXIdentifier(node.openingElement.name, { name: 'noscript' })) noscripts.push(node);
    }
    for (const key of nodeKeys) {
      const sub = node[key];
      if (!sub) continue;
      if (Array.isArray(sub)) {
        for (const child of sub) if (child && walk(child)) has = true;
      } else if (walk(sub)) has = true;
    }
    if (has) holds.add(node);
    return has;
  };
  walk(program);
  return { holds, seen };
}

// For a pass that only visits JSX elements: skip a subtree the scan saw
// hold none. A node made since the scan is walked as before.
function skipWithoutJsx(p, spine) {
  if (spine.seen.has(p.node) && !spine.holds.has(p.node)) p.skip();
}

export default function whatBabelPlugin({ types }) {
  setTypes(types);

  return {
    name: 'what-jsx-transform',

    visitor: {
      Program: {
        enter(path, state) {
          const mismatch = fileRuntimeMismatch(state.file?.opts?.filename);
          if (mismatch) throw mismatch;
          const generate = state.opts?.generate ?? 'dom';
          if (generate !== 'dom' && generate !== 'ssr') {
            throw new Error(`[what-compiler] Unknown "generate" option ${JSON.stringify(generate)}: use "dom" or "ssr".`);
          }
          state.ssr = generate === 'ssr';
          initFileState(state);
          // A file one of What's own packages publishes is the framework, not
          // the app (framework-files.js): only its JSX is compiled. No
          // development names on its signal() and h() calls, no server action
          // ids, and a function of it with no JSX is never a component
          // (common.js "Which functions are components").
          state.frameworkFile = state.opts?.appSource !== true && isFrameworkModule(state.file?.opts?.filename);
          if (state.ssr) initSsrState(state);
          else initDomState(state);

          state.serverActionBindings = new Set();
          state.serverActionNamespaces = new Set();
          state.serverActionIds = new Map();
          state.serverActionFilename = normalizeActionFilename(
            state.file?.opts?.filename,
            state.opts?.projectRoot || state.file?.opts?.cwd
          );

          // --- Imported Signal Tracking ---
          // Only mark imports as potentially reactive if they come from known
          // reactive sources: what-framework, what-framework/*, relative paths
          // (user stores), or functions matching use*/create* naming conventions.
          // This prevents over-wrapping of utility imports (lodash, etc.).
          state.importedIdentifiers = new Set();
          // <Switch>, <Show>, <For> and <Match> are dispatched on the bare tag
          // name, and Ant Design, Headless UI and MUI all ship a <Switch>.
          // Recording which package a tag was imported from tells What's own
          // control flow apart from a third party's by provenance instead.
          state.whatImports = new Set();
          state.foreignImports = new Set();
          // what-react translate mode's spread through React's host rules
          // (common.js unwrapHostSpreads), by its local names.
          const hostProps = new Set();
          // And the calls that mark and hand over a component it made native
          // (dom.js isPlainFunctionComponent), by their local names.
          state.translatedMarks = new Set();
          for (const node of path.node.body) {
            if (t.isImportDeclaration(node)) {
              const source = node.source.value;
              const isWhatSource = isWhatModuleSource(source);
              const isReactiveSource =
                isWhatSource ||
                source.startsWith('./') ||
                source.startsWith('../');

              for (const spec of node.specifiers) {
                let localName = null;
                if (t.isImportSpecifier(spec) && t.isIdentifier(spec.local)) {
                  localName = spec.local.name;
                } else if (t.isImportDefaultSpecifier(spec) && t.isIdentifier(spec.local)) {
                  localName = spec.local.name;
                } else if (t.isImportNamespaceSpecifier(spec) && t.isIdentifier(spec.local)) {
                  localName = spec.local.name;
                }

                if (localName && source === 'what-react/translated' && t.isImportSpecifier(spec)) {
                  const imported = spec.imported.name ?? spec.imported.value;
                  if (imported === '_$hostProps') hostProps.add(localName);
                  else if (TRANSLATED_MARKS.has(imported)) state.translatedMarks.add(localName);
                }
                if (localName) {
                  // Mark as reactive if from a reactive source, or if the name
                  // matches use*/create* conventions (hooks/signal creators)
                  if (isReactiveSource || /^(use|create)[A-Z]/.test(localName)) {
                    state.importedIdentifiers.add(localName);
                  }
                  // A relative import can be a re-export of What's own control
                  // flow, so only a bare package specifier counts as foreign.
                  if (isWhatSource) state.whatImports.add(localName);
                  else if (!source.startsWith('.')) state.foreignImports.add(localName);
                }

                if (SERVER_ACTION_SOURCES.has(source)) {
                  if (
                    t.isImportSpecifier(spec)
                    && t.isIdentifier(spec.imported, { name: 'action' })
                    && t.isIdentifier(spec.local)
                  ) {
                    state.serverActionBindings.add(spec.local.name);
                  } else if (t.isImportNamespaceSpecifier(spec) && t.isIdentifier(spec.local)) {
                    state.serverActionNamespaces.add(spec.local.name);
                  }
                }
              }
            }
          }

          unwrapHostSpreads(path, hostProps);

          // Every name the file already spells, so a generated name never
          // collides with one. And whether it has JSX: a module without any
          // (one compiled for its server actions or development names) gets
          // none from the passes below, so the passes that only visit JSX,
          // and the reading of its calls for the JSX lowering, are skipped.
          // The same walk keeps which nodes hold JSX (jsxSpine), so the
          // passes below that only visit JSX elements skip the rest.
          const noscripts = [];
          const jsxSpine = scanProgram(path.node, state, noscripts);
          const hasJsx = jsxSpine.holds.has(path.node);
          // A client never builds a <noscript>'s content: with scripts on, the
          // browser parses it as text, so there is nothing of it to create or
          // to hydrate (React's rule). The server writes it.
          if (!state.ssr) for (const node of noscripts) node.children = [];
          // A tag held in a constant the file spells (`const Tag = 'select'`)
          // is that element, as React renders it: written as the element, it
          // is lowered as one on both targets (its namespace, a select's code,
          // hydration). A tag the compiler cannot read is a component call,
          // which what-core renders as the element at run time.
          if (hasJsx) path.traverse({
            enter(p) { skipWithoutJsx(p, jsxSpine); },
            JSXElement(elPath) {
              markRowKey(elPath, state);
              const tag = constantTag(elPath);
              // Whether a component call can build a tag held in a binding,
              // which SVG and MathML places are told of (dom.js _$inNs).
              if (tag === null && !state.ssr && isComponentElement(elPath.node)) elPath.node._whatMayBuildTag = mayBuildTag(elPath.scope, elPath.node.openingElement.name);
              if (tag === null) return;
              elPath.node.openingElement.name = t.jsxIdentifier(tag);
              if (elPath.node.closingElement) elPath.node.closingElement.name = t.jsxIdentifier(tag);
            },
          });
          // Before any JSX is lowered: placed props, server action ids,
          // development names and what each call's callee reads, all read
          // against the original source.
          const calls = [];
          path.traverse({
            Function(fnPath) {
              if (isReactFunction(fnPath)) {
                fnPath.node.body.directives = fnPath.node.body.directives.filter((d) => d.value.value !== REACT_DIRECTIVE);
                fnPath.skip();
                return;
              }
              // Before deferPlacedProps rewrites destructured props as
              // `props.<key>` reads, so it names them as they are written.
              markHookResults(fnPath, state);
              warnLiveCleanup(fnPath, state);
              memoLiveLets(fnPath, state);
              memoBranchValues(fnPath, state);
              warnDerivedPropOnce(fnPath, state);
              lowerLiveReturns(fnPath, state);
              deferPlacedProps(fnPath, state);
              liveHelperArgs(fnPath, state);
              keepCleanupValues(fnPath, state);
              warnStateReadOnce(fnPath, state);
              markPropFieldReads(fnPath, state);
            },
            CallExpression(callPath) {
              if (!state.frameworkFile) {
                transformServerAction(callPath, state);
                annotatePrimitive(callPath, state);
              }
              calls.push(callPath);
            },
            OptionalCallExpression(callPath) {
              calls.push(callPath);
            },
          });
          // A spread's children, read where they render, once the props
          // they come from are read where they are used. It rewrites only
          // the element's own children, which the walk that records what
          // each name refers to reaches after it, so the two share it.
          resolveCallees(path, hasJsx ? calls : null, state.importedIdentifiers, (elPath) => spreadChildren(elPath, state));
        },

        exit(path, state) {
          if (state.ssr) finishSsrProgram(path, state);
          else {
            readPropFields(path, state);
            finishDomProgram(path, state);
          }
        },
      },

      JSXElement(path, state) {
        if (state.ssr) transformSsrRoot(path, state);
        else transformJsxRoot(path, state);
      },

      JSXFragment(path, state) {
        // Fragments share the element driver: their element children push
        // `const _el$N = ...` setup into _pendingSetup, which MUST be drained
        // here (hoisted or IIFE-wrapped) or the emitted `_el$N` references
        // are never declared (ReferenceError at runtime).
        if (state.ssr) transformSsrRoot(path, state);
        else transformJsxRoot(path, state);
      },
    },
  };
}
