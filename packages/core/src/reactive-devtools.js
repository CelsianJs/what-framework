// Development instrumentation for the reactive engine.

import { __DEV__ } from '#env';
import { report } from './diagnostics.js';

/** @typedef {{
 *   COMPUTED: number, EFFECT: number, DISPOSED: number, KEYED: number, NODE: symbol,
 *   signalPrototype: object | null, computedPrototype: object | null, asyncPrototype: object | null,
 *   signal: typeof import('./reactive.js').signal,
 *   actionTxs: ReadonlySet<{ writes: Set<WhatSignalNode> }>,
 *   txRoot: (tx: any) => { writes: Set<WhatSignalNode> },
 *   ownerNow: () => any,
 *   linkChild: (parent: WhatOwner, child: WhatOwner) => void,
 *   unlinkChild: (parent: WhatOwner, child: WhatOwner) => void,
 *   disposeOwner: (owner: WhatOwner) => void,
 * }} ReactiveEngine */
/** @type {ReactiveEngine} */
let engine;

// DevTools hooks — set by what-devtools when installed. Development only.
/** @type {WhatDevToolsHooks | null} */
export let __devtools = null;

// The hooks, kept once for every development tier of what-core the page
// loaded (dist/*.js and the source each hold a copy of this module): hooks
// installed through one reach the engine of each. Keyed by Symbol.for, so one
// realm has one.
const devtoolsSlot = __DEV__ ? /** @type {any} */ (globalThis)[Symbol.for('what.devtools.v1')] ??= { hooks: null, tiers: new Set() } : null;
if (__DEV__) {
  devtoolsSlot.tiers.add((hooks) => { __devtools = hooks; });
  __devtools = devtoolsSlot.hooks;
}

/** @internal Install devtools hooks. Called by what-devtools. */
export function __setDevToolsHooks(hooks) {
  if (__DEV__) {
    devtoolsSlot.hooks = hooks;
    for (const install of devtoolsSlot.tiers) install(hooks);
  }
}

// ---------------------------------------------------------------------------
// Development-only instrumentation. Guard exported helpers here as well as
// at their call sites so individually built production modules have no dev code.
// ---------------------------------------------------------------------------

// Late-install replay buffer. Devtools that install after signals, effects or
// components already exist (a module-scope store imported before the devtools
// entry) register them from here: __drainPreinstallBuffer() hands them over.
// Only creations are recorded, and only while no hooks are installed, so a
// write or a run costs nothing extra. Signals and effects are held as weak
// refs, components until they unmount. Capped, so an app that never installs
// devtools does not accumulate entries; `dropped` counts what the cap missed.
const PREINSTALL_CAP = 2000;
/** @type {{ signals: Set<WeakRef<any>>, effects: Set<WeakRef<any>>, components: Set<any>, dropped: { signals: number, effects: number, components: number } } | null} */
const preinstall = __DEV__ && typeof WeakRef !== 'undefined'
  ? { signals: new Set(), effects: new Set(), components: new Set(), dropped: { signals: 0, effects: 0, components: 0 } }
  : null;

/** Development: whether a creation of `kind` reaches a tool, now or on install. */
function devWatched(kind) {
  return __devtools !== null || (preinstall !== null && preinstall[kind].size < PREINSTALL_CAP);
}

/** Development: a signal, or an effect or computed (`effects`), was created. */
export function devCreated(kind, x) {
  if (!__DEV__) return;
  if (__devtools !== null) devHook(kind === 'signals' ? 'onSignalCreate' : 'onEffectCreate', x);
  else if (preinstall !== null) {
    if (preinstall[kind].size < PREINSTALL_CAP) preinstall[kind].add(new WeakRef(x));
    else preinstall.dropped[kind]++;
  }
}

/** @internal Development: a component mounted (render.js). Devtools hear of it, and of its unmount. */
export function _devMounted(owner) {
  if (!__DEV__) return;
  if (__devtools !== null) devHook('onComponentMount', owner);
  else if (preinstall !== null) {
    if (preinstall.components.size < PREINSTALL_CAP) preinstall.components.add(owner);
    else preinstall.dropped.components++;
  }
  owner.disposals.push(() => {
    if (__devtools !== null) devHook('onComponentUnmount', owner);
    preinstall?.components.delete(owner);
  });
}

// Every hook call goes through here: a hook that throws is reported and
// ignored, so devtools can never leave the graph or the scheduler half-updated.
export function devHook(name, a, b, c) {
  if (!__DEV__) return;
  const hooks = __devtools;
  const fn = hooks !== null ? hooks[name] : undefined;
  if (typeof fn !== 'function') return;
  try {
    fn.call(hooks, a, b, c);
  } catch (err) {
    try { console.error(`[what] devtools hook ${name} threw:`, err); } catch { /* no console */ }
  }
}

// Development: errors already handed to the devtools onError hook, so an
// error seen at more than one site (an effect's first run, then the component
// it threw out of) is reported once.
const devReported = /* @__PURE__ */ new WeakSet();

/** @internal Development: hand a thrown error to the devtools onError hook, once. */
export function _devError(err, context) {
  if (!__DEV__) return;
  if (err !== null && (typeof err === 'object' || typeof err === 'function')) {
    if (devReported.has(err)) return;
    devReported.add(err);
  }
  devHook('onError', err, context);
}

export function devSignal(sig, node, debugName, locate) {
  if (!__DEV__) return;
  const where = engine.ownerNow();
  devMarkState(where);
  if (where !== null && typeof WeakRef !== 'undefined') node.devOwnerRef = new WeakRef(where);
  if (debugName) sig._debugName = debugName;
  if (devLocation(debugName) === null) {
    sig._devLoc = locate && devWatched('signals') ? _devStackLoc(engine.signal) : null;
  }
  devCreated('signals', sig);
}

export function devComputed(read, node) {
  if (!__DEV__) return;
  read[engine.NODE] = node;
  node.sig = read;
  if (node.owner === null) node.devOwner = engine.ownerNow();
  devCreated('effects', node);
}

// How a diagnostic names an effect or computed: the compiler's name for it,
// else its function's name, else the start of its source.
export function devName(node) {
  return __DEV__ ? devLabel(node) || String(devFn(node)).slice(0, 60) : '';
}

export function devAsyncState(c, status, run, error) {
  if (!__DEV__) return;
  c.devAsync = status;
  if (run !== undefined) {
    c.devFlight = { run, startedAt: Date.now() };
  } else {
    c.devFlight = null;
  }
  if (status === 'errored') {
    try { c.devLastError = String(error?.message ?? error).slice(0, 300); }
    catch { c.devLastError = 'Error could not be displayed'; }
  }
  if (__devtools?.onRecord) devHook('onRecord', `async:${run !== undefined ? 'start' : status}`, c);
}

// The compiler's name for a node, unless that is only the primitive's name
// ("effect", given to an effect assigned to nothing) and its function has a
// name of its own; else its function's name; else ''.
function devLabel(node) {
  const meta = node.devName ? devSplit(node.devName)[0] : '';
  const name = devFn(node).name;
  return meta && !(meta === (node.flags & engine.EFFECT ? 'effect' : 'computed') && name) ? meta : name;
}

// The user's function of a node, through a development or held wrapper
// around it (`inner`).
function devFn(node) {
  const fn = node.fn;
  return fn.inner !== undefined ? fn.inner : fn;
}

/** @internal Publish a browser action completion to devtools. */
export function _devAction(data) {
  if (__DEV__ && __devtools?.onRecord) devHook('onRecord', 'action', null, data);
}

/**
 * @internal Add the caller's location when the compiler supplied none, for a
 * creation of `kind` that a tool will see (devWatched). A stack trace costs
 * some thirty times the primitive it locates, so a page without devtools pays
 * for at most the pre-install buffer's worth, not for every signal, computed
 * and useEffect it makes.
 */
export function _devCallSite(name, primitive, kind = 'effects') {
  if (!__DEV__ || typeof window === 'undefined' || !devWatched(kind) || devLocation(name) !== null) return name;
  const loc = _devStackLoc(primitive);
  return loc === null ? name : `${name || ''}@${loc}`;
}

/**
 * @internal Development: where the app called `primitive`, from a stack trace,
 * as "path:line:column": a page's URL is made relative to its origin, without
 * the dev server's query (`?t=…`), so it reads as the compiler's locations do
 * (`src/App.jsx:10:3`); a Vite `/@fs/` path is the file's absolute path. Null
 * outside a browser, and for a frame of What's own or of node_modules.
 */
export const _devStackLoc = __DEV__ ? /* @__PURE__ */ (() => {
  // V8 can trim while constructing the genuine Error, without first building
  // a stack that captureStackTrace would replace. Probe the actual frames:
  // other engines also provide captureStackTrace but use a different rule for
  // Error's new target.
  let checkedStackCapture;
  let checkedError;
  let trimsOnConstruction = false;
  const emptyArgs = [];
  const capturedV8Frame = /^ +at (?:.*? \()?((?:https?:|file:|\/).+?:\d+:\d+)\)?$/;
  const stackFrame = /(?:^at (?:.*? \()?|@)((?:https?:|file:|\/).+?:\d+:\d+)\)?$/;
  const frameworkPath = /\/(?:node_modules|packages\/(?:core|router|server)\/src)\//;

  // In engines that construct a headerless Error stack, find the frame after
  // the primitive even when a capture hook adds a heading that looks like it.
  function nativeCaller(stack, primitive) {
    if (typeof stack !== 'string') return undefined;
    const frames = stack.split(/\r?\n/);
    const index = frames.findIndex((line) => line.startsWith(primitive.name + '@'));
    return index === -1 ? undefined : frames[index + 1];
  }

  function browserCaller(error, capture, primitive) {
    // A native capture starts at the caller. A JS function or Proxy can
    // prepend any text, so corroborate its result with the constructor trace.
    const native = /^function captureStackTrace\(\) \{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(capture));
    let caller;
    if (!native) {
      try {
        caller = nativeCaller(error.stack, primitive);
        if (!caller) {
          const limit = Object.getOwnPropertyDescriptor(Error, 'stackTraceLimit');
          if (limit?.writable && typeof limit.value === 'number' && limit.value > 0 && limit.value < 8 &&
              /^function Error\(\) \{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(Error))) {
            // The untrimmed stack can run out before reaching the caller.
            // Take a deeper reference with the native constructor, restoring
            // the limit before reading the stack or calling any app hook.
            /** @type {ErrorConstructor & { stackTraceLimit: number }} */
            const ErrorType = Error;
            let reference;
            try {
              ErrorType.stackTraceLimit = 8;
              reference = new ErrorType();
            } finally {
              ErrorType.stackTraceLimit = limit.value;
            }
            caller = nativeCaller(reference.stack, primitive);
          }
        }
      } catch { /* A custom stack getter can fail. */ }
    }
    capture(error, primitive);
    const stack = error.stack;
    if (typeof stack !== 'string') return undefined;
    if (native) return stack.split('\n', 1)[0];
    return caller && stack.split(/\r?\n/).includes(caller) ? caller : undefined;
  }

  function constructStackError(ErrorType, skip) {
    return Object.setPrototypeOf(Reflect.construct(ErrorType, emptyArgs, skip), ErrorType.prototype);
  }

  function supportsSingleCapture(ErrorType, capture) {
    function stackProbe(ErrorType) {
      return constructStackError(ErrorType, stackProbe).stack;
    }

    try {
      if (Function.prototype.toString.call(ErrorType) !== 'function Error() { [native code] }' ||
          Function.prototype.toString.call(capture) !== 'function captureStackTrace() { [native code] }') return false;
      if (typeof process !== 'undefined' && process.versions?.node) {
        // Node has its own prepareStackTrace even by default. Probe in a fresh
        // realm with a private formatter so we never call the application's.
        const vm = process.getBuiltinModule?.('vm');
        if (!vm) return false;
        const ProbeError = vm.runInNewContext('Error');
        ProbeError.prepareStackTrace = (_, frames) => frames[0]?.getFunctionName();
        return stackProbe(ProbeError) === supportsSingleCapture.name;
      }
      if ('prepareStackTrace' in ErrorType) return false;
      const stack = stackProbe(ErrorType);
      return typeof stack === 'string' && stack.startsWith('Error\n') &&
        stack.split('\n', 2)[1]?.trimStart().startsWith(`at ${supportsSingleCapture.name} (`);
    } catch {
      return false;
    }
  }

  return function _devStackLoc(primitive) {
    if (typeof window === 'undefined') return null;
    const capture = /** @type {{ captureStackTrace?: (error: Error, skip: Function) => void }} */ (Error).captureStackTrace;
    if (checkedError !== Error || checkedStackCapture !== capture) {
      checkedError = Error;
      checkedStackCapture = capture;
      trimsOnConstruction = typeof capture === 'function' && supportsSingleCapture(Error, capture);
    }
    let error;
    if (trimsOnConstruction) {
      try { error = constructStackError(Error, primitive); }
      catch { /* A non-constructor can still be skipped by captureStackTrace. */ }
    }
    let caller;
    try {
      let stack;
      if (error !== undefined) {
        stack = error.stack;
      } else {
        error = new Error();
        if (typeof capture !== 'function') {
          caller = nativeCaller(error.stack, primitive);
        } else if (Object.hasOwn(error, 'lineNumber') || Object.hasOwn(error, 'line')) {
          caller = browserCaller(error, capture, primitive);
        } else {
          capture(error, primitive);
          stack = error.stack;
        }
      }
      // V8 includes a heading, whose text may itself look like a frame.
      if (typeof stack === 'string') {
        const first = stack.indexOf('\n');
        if (first !== -1) {
          const next = stack.indexOf('\n', first + 1);
          caller = next === -1 ? stack.slice(first + 1) : stack.slice(first + 1, next);
        }
      }
    } catch {
      // An application capture or formatter can throw.
      return null;
    }
    // Native V8 stacks start frames with spaces and "at". Accept custom
    // strings using the same fallback parser as the other engines.
    const loc = caller && (capturedV8Frame.exec(caller) ?? stackFrame.exec(caller.trim()))?.[1];
    if (!loc || frameworkPath.test(loc)) return null;
    if (!loc.startsWith('http')) return loc;
    const [, file, pos] = /** @type {RegExpMatchArray} */ (loc.match(/^(.*?)(:\d+:\d+)$/));
    const page = file.match(/^https?:\/\/[^/]+\/([^?#]*)/);
    if (page === null) return loc;
    return (page[1].startsWith('@fs/') ? page[1].slice(3) : page[1]) + pos;
  };
})() : (_primitive) => null;

// A runtime name given the compiler's location, unless it carries its own.
export function devNamed(name, meta) {
  if (!__DEV__) return name;
  if (!meta || !name || devLocation(name) !== null) return name || meta;
  return `${name}@${devLocation(meta)}`;
}

// The name never holds an "@"; the path may.
function devLocationStart(meta) {
  return /@(?=[^\n]+:\d+:\d+$)/.exec(meta)?.index ?? -1;
}

function devLocation(meta) {
  if (!meta || typeof meta !== 'string') return null;
  const at = devLocationStart(meta);
  return at === -1 ? null : meta.slice(at + 1);
}

/** @returns {[string, string | null]} */
function devSplit(meta) {
  if (typeof meta !== 'string') return ['', null];
  const at = devLocationStart(meta);
  return at === -1 ? [meta, null] : [meta.slice(0, at), meta.slice(at + 1)];
}

// A signal or computed coerced to a string or a number (`Total: ${count}`,
// count + 1, count > 5, obj[count]) stands where its value was meant. Every
// such coercion ends in toString(), because a function's valueOf() returns the
// function itself, so one override per prototype reports them all. It returns
// what production renders, the function's source text: a development page that
// showed the value would hide the bug from whoever checks the page. The report
// is where the coercion ran: the scope running now, at the line of the app's
// that coerced when the stack names one (_devStackLoc), else at that scope's
// location. Where the signal was created travels as `data.createdAt`.
/** @param {ReactiveEngine} graph */
export function installReactiveDevTools(graph) {
  if (!__DEV__) return;
  engine = graph;
  const readGuard = (kind) => ({
    configurable: true,
    writable: true,
    /** @this {any} */
    value: function toString() {
      const text = Function.prototype.toString.call(this);
      const node = this[engine.NODE];
      const rawName = this._debugName;
      const name = rawName ? devSplit(rawName)[0] : kind === 'computed' && node ? devName(node) : '(unnamed)';
      report('ERR_MISSING_SIGNAL_READ', {
        data: { signalName: name, createdAt: __ownerPath(this).loc },
        subject: { kind, id: (kind === 'computed' ? node : this)?._devId, name },
        loc: _devStackLoc(toString),
      });
      return text;
    },
  });
  Object.defineProperty(engine.signalPrototype, 'toString', readGuard('signal'));
  Object.defineProperty(engine.computedPrototype, 'toString', readGuard('computed'));
  Object.defineProperty(engine.asyncPrototype, 'toString', readGuard('computed'));
}

export function devWriteInComputed(sig, c) {
  if (!__DEV__) return;
  const computedName = devName(c);
  report('ERR_SIGNAL_WRITE_IN_COMPUTED', {
    data: { computedName, signalName: sig._debugName ? devSplit(sig._debugName)[0] : '(unnamed)' },
    subject: { kind: 'computed', id: c._devId, name: computedName },
  });
}

// The loop cap stops the phase that kept re-queueing itself. The effects still
// queued in it that wrote a signal during this flush are the loop; the others
// only read what it writes. Each is reported with the number of times it
// re-ran in this flush.
export function devReportLoop(stuck, devWrote, devRunsOf) {
  if (!__DEV__) return;
  const writers = stuck.filter((e) => devWrote.includes(e));
  for (const e of writers.length > 0 ? writers : stuck) {
    const effectName = devName(e);
    const where = __ownerPath(e);
    report('ERR_INFINITE_EFFECT', {
      data: { effectName, rounds: devRunsOf(e) },
      subject: { kind: 'effect', id: e._devId, name: effectName },
      owner: where,
      loc: where.loc,
    });
  }
}

// Development: pending() or isPending() read in a component body, untracked.
// The body runs once, so the answer never changes on screen. A server runs
// every binding once, untracked, in its component's frame once the
// component's function has returned (`_inBody` false, server-context.js): the
// same read on the client is a tracked binding, so it is not reported.
export function devUntrackedPending(call) {
  if (!__DEV__) return;
  const now = engine.ownerNow();
  if (now !== null && now.Component !== undefined && now._inBody !== false) report('ERR_PENDING_READ_UNTRACKED', { data: { call } });
}

// Development: an effect whose function is async. Only the reads before its
// first await are tracked, the promise it returns is not a cleanup, and an
// older run can finish after a newer one. The test lives here, not at the call,
// so that a production build drops all of it (a minifier keeps a `.then` read).
export function devAsyncEffect(e, result) {
  if (!__DEV__) return;
  if (result == null || typeof result.then !== 'function') return;
  const effectName = devName(e);
  report('ERR_ASYNC_EFFECT', {
    data: { effectName },
    subject: { kind: 'effect', id: e._devId, name: effectName },
  });
}

// Development: a write made outside every transition, from neither an effect
// nor an event handler, while a transition that wrote the same signal still
// waits for its async function. A heuristic: without an async context the
// engine cannot tell which code made the write, and almost always it is that
// function writing again after an await, which no longer counts as part of
// the transition (a timer of its own looks the same). A write inside a
// transition is recorded with what it wrote, read or not.
export function devWriteAfterAwait(sig, node, currentTx, runningEffect) {
  if (!__DEV__) return;
  if (currentTx !== null) {
    engine.txRoot(currentTx).writes.add(node);
    return;
  }
  if (engine.actionTxs.size === 0 || runningEffect !== null) return;
  const view = typeof window !== 'undefined' ? /** @type {any} */ (window) : null;
  if (view !== null && view.event !== undefined) return;
  for (const t of engine.actionTxs) {
    if (t.writes.has(node)) {
      report('ERR_WRITE_AFTER_AWAIT', { data: { signalName: sig._debugName || '(unnamed)' } });
      return;
    }
  }
}

export function devNestedFlush(activeSub, evalDepth, runningEffect) {
  if (!__DEV__) return;
  const context = activeSub !== null && (activeSub.flags & engine.COMPUTED) ? `computed "${devName(activeSub)}"`
    : evalDepth !== 0 ? 'a computed'
    : runningEffect !== null ? `effect "${devName(runningEffect)}"`
    : 'an effect flush';
  report('ERR_NESTED_FLUSH_SYNC', { data: { context } });
}

// A node as the devtools hooks hand it out: a signal as its function
// (onSignalCreate), a computed, an effect or a selector key as its node.
function devHandle(node) {
  return node.flags & (engine.COMPUTED | engine.EFFECT | engine.KEYED) ? node : node.sig;
}

export function devTracksCauses() {
  return __DEV__ && __devtools !== null && __devtools.trace !== false;
}

// "Why did this run": the dependencies whose value changed since the node's
// previous run (none for a first run). O(deps).
export function devCauses(sub) {
  const out = [];
  if (!__DEV__) return out;
  const seen = sub.devSeen;
  if (seen === undefined) return out;
  for (let l = sub.depHead; l !== null; l = l.nextDep) {
    if ((l.dep.devSeq ?? 0) > seen) out.push(devHandle(l.dep));
  }
  return out;
}

function devNodeOf(x) {
  return typeof x === 'function' ? /** @type {any} */ (x)[engine.NODE] : x;
}

/**
 * Dev API: the dependencies `x` read in its latest run. `x` is a computed or
 * signal function, or a computed or effect node. A signal has none.
 * Development tier only; production returns [].
 */
export function __depsOf(x) {
  const out = [];
  if (!__DEV__) return out;
  const node = devNodeOf(x);
  if (node == null || !(node.flags & (engine.COMPUTED | engine.EFFECT))) return out;
  for (let l = node.depHead; l !== null; l = l.nextDep) {
    const h = devHandle(l.dep);
    if (!out.includes(h)) out.push(h);
  }
  return out;
}

/**
 * Dev API: the computed and effect nodes subscribed to `x` (a signal or
 * computed function, or a computed node). Development tier only; production
 * returns [].
 */
export function __subsOf(x) {
  const out = [];
  if (!__DEV__) return out;
  const node = devNodeOf(x);
  if (node == null || node.subHead === undefined) return out;
  for (let l = node.subHead; l !== null; l = l.nextSub) {
    if (!out.includes(l.sub)) out.push(l.sub);
  }
  return out;
}

/**
 * Dev API: the owner of `x`. `x` is an effect or computed node (or a computed
 * function), an owner record, or a DOM node, whose owner is the component
 * whose output holds it. Development tier only; production returns null.
 */
export function __ownerOf(x) {
  if (!__DEV__ || x == null) return null;
  if (typeof x === 'object' && typeof x.nodeType === 'number') return devDomOwner(x);
  const node = devNodeOf(x);
  return node?.owner ?? node?.devOwner ?? node?.devOwnerRef?.deref() ?? null;
}

/**
 * Dev API: where `x` (an effect, computed or owner, or a DOM node) sits, as
 * the scopes holding it, root first: components as '<Name>', and effects and
 * computeds that the compiler or their function's name named as
 * 'effect "name"'; unnamed ones (the runtime's own bindings) are left out.
 * `loc` on the array is the source location of the innermost scope that has
 * one ("src/App.jsx:12:5"), else null. Development tier only; production
 * returns an empty path.
 * @returns {string[] & { loc: string | null }}
 */
export function __ownerPath(x) {
  const path = /** @type {string[] & { loc: string | null }} */ (Object.assign([], { loc: null }));
  if (!__DEV__ || x == null) return path;
  let o = typeof x === 'object' && typeof x.nodeType === 'number' ? devDomOwner(x) : devNodeOf(x);
  for (; o != null; o = o.owner ?? o.devOwner ?? o.devOwnerRef?.deref()) {
    /** @type {[string, string | null] | null} */
    let meta = null;
    if (o.Component !== undefined) {
      meta = o.devLoc ? devSplit(o.devLoc) : null;
      path.push(`<${(meta && meta[0]) || o.Component.displayName || o.Component.name || 'Anonymous'}>`);
    } else if (o.flags & (engine.EFFECT | engine.COMPUTED)) {
      meta = o.devName ? devSplit(o.devName) : null;
      const kind = o.devBinding ? 'binding' : o.flags & engine.EFFECT ? 'effect' : 'computed';
      const name = devLabel(o);
      if (name) path.push(name !== kind ? `${kind} "${name}"` : kind);
    } else if (o.sig?._debugName) {
      meta = devSplit(o.sig._debugName);
    } else if (o.devScope) {
      path.push(o.devScope);
    }
    if (path.loc === null && meta && meta[1]) path.loc = meta[1];
  }
  path.reverse();
  return path;
}

// Development: the node that opens each component's output (its start comment,
// the element that is all of its output, or, hydrated, the first node it
// adopted), for __ownerOf on a DOM node.
const devAnchors = /* @__PURE__ */ new WeakMap();

/**
 * @internal Development: record the DOM node that opens a component's output.
 * With `inner`, a node that already opens the output of a live component
 * stays that component's.
 */
export function _devAnchor(node, owner, inner) {
  if (!__DEV__ || !node) return;
  if (inner) {
    const held = devAnchors.get(node);
    if (held !== undefined && (held.flags & engine.DISPOSED) === 0) return;
  }
  devAnchors.set(node, owner);
}

// The component whose output holds `node`: the nearest component range that
// opens before it, at its own level or an ancestor's, and has not closed
// before it; or, for a component with no range markers (one whose output is
// one element, a hydrated one), the node that opens its output when that is
// `node` or an ancestor of it.
function devDomOwner(node) {
  let skip = 0;
  let enclosing = true;
  for (let n = node; n != null;) {
    const owner = devAnchors.get(n);
    if (n.nodeType === 8) {
      if (n.data === 'c:end' && n !== node) skip++;
      else if (owner !== undefined) {
        if (skip > 0) skip--;
        else if ((owner.flags & engine.DISPOSED) === 0) return owner;
      }
    } else if (owner !== undefined && enclosing && (owner.flags & engine.DISPOSED) === 0) {
      return owner;
    }
    if (n.previousSibling != null) {
      n = n.previousSibling;
      enclosing = false;
    } else {
      n = n.parentNode;
      enclosing = true;
      skip = 0;
    }
  }
  return null;
}

// Development: the owners of async onMount / useEffect callbacks still
// running, so an effect their code creates after an `await`, when no owner is
// current, is reported with the owner it was obviously meant for.
/** @type {Map<any, number> | null} */
let devAsyncOwners = null;

/** @internal Development: `promise` is async work started by a callback under `owner`. */
export function _devAsyncWork(owner, promise) {
  if (!__DEV__ || owner == null) return;
  if (devAsyncOwners === null) devAsyncOwners = new Map();
  const pending = devAsyncOwners;
  pending.set(owner, (pending.get(owner) || 0) + 1);
  const done = () => {
    const n = (pending.get(owner) || 1) - 1;
    if (n === 0) pending.delete(owner); else pending.set(owner, n);
  };
  // The rejection is passed on, so a failed callback is unhandled exactly as
  // it is in production.
  promise.then(done, (err) => { done(); throw err; });
}

// --- Rebuilt components (development) ---
//
// A component holds state when its body (or an effect it owns) creates a
// signal, or when it says so (_devHoldsState: what-react's islands, whose
// state lives in React). A reactive region that runs again builds what it
// returns anew, and a component of the same function it built last time
// starts over: the state is gone, which React's reconciler would have kept.
// The compiler keeps a component across runs for <Show> and for a JSX
// ternary (it memoizes the condition and passes live props), so the report
// names that rewrite.

function devMarkState(where) {
  for (let o = where; o != null; o = o.owner) {
    if (o.Component !== undefined) {
      o.devState = true;
      return;
    }
  }
}

/** @internal Development: the component running now holds state outside What's signals (what-react's islands). */
export function _devHoldsState() {
  if (__DEV__) devMarkState(engine.ownerNow());
}

/**
 * @internal Development: what hot replacement (render.js) does to owners and
 * signals; null in production, so none of it is there.
 * - `move(o, to)`: give the owner `o` and what it holds to `to`, which
 *   disposes it from then on, out of the owner that had it (_hotKeep);
 *   context, error boundaries and Suspense are found from `to` up after.
 * - `adopt(sig)`: the signal `sig`, made by an earlier version of the
 *   component running now, is its state from now on (_hotState): tools find
 *   it under this component.
 * @type {{ move(o: any, to: any): void, adopt(sig: any): void }}
 */
export const _devHot = /** @type {any} */ (__DEV__ ? { move: devMoveOwner, adopt: devAdoptState } : null);

function devMoveOwner(o, to) {
  const from = o.owner;
  if (from !== null && (o.prevSibling !== null || from.firstChild === o)) engine.unlinkChild(from, o);
  o.owner = to;
  if (to.flags & engine.DISPOSED) engine.disposeOwner(o);
  else engine.linkChild(to, o);
}

function devAdoptState(sig) {
  const node = devNodeOf(sig);
  const where = engine.ownerNow();
  if (node == null || where === null) return;
  devMarkState(where);
  if (typeof WeakRef !== 'undefined') node.devOwnerRef = new WeakRef(where);
}

/**
 * @internal Development: what made `sig` no longer holds it (the view
 * what-router replaced on a navigation), so devtools stop listing it and let
 * it go. A later write lists it again.
 */
export function _devDropped(sig) {
  if (__DEV__ && __devtools !== null) devHook('onSignalDrop', sig);
}

function devHeldState(o) {
  if (o.devState === true) return true;
  for (let c = o.firstChild; c !== null; c = c.nextSibling) if (devHeldState(c)) return true;
  return false;
}

export function devStatefulComponents(record) {
  if (!__DEV__) return null;
  /** @type {Function[] | null} */
  let list = null;
  for (let o = record.firstChild; o !== null; o = o.nextSibling) {
    if (o.Component !== undefined && devHeldState(o)) (list ??= []).push(o.Component);
  }
  return list;
}

export function devRebuilt(e, held) {
  if (!__DEV__) return;
  const record = e.owned;
  if (record === null) return;
  for (let o = record.firstChild; o !== null; o = o.nextSibling) {
    if (o.Component === undefined || !held.includes(o.Component)) continue;
    const component = o.Component.displayName || o.Component.name || 'Component';
    const region = devName(e);
    const where = __ownerPath(o);
    report('ERR_REBUILT_COMPONENT', {
      data: { component, region },
      subject: { kind: 'effect', name: region },
      owner: where,
      loc: e.devName ? devLocation(e.devName) : where.loc,
    });
    return;
  }
}

export function devOrphan(e) {
  if (!__DEV__ || devAsyncOwners === null || devAsyncOwners.size === 0) return;
  let meant = null;
  for (const owner of devAsyncOwners.keys()) meant = owner;
  const effectName = devName(e);
  const where = __ownerPath(meant);
  report('ERR_ORPHAN_EFFECT', {
    data: { effectName },
    subject: { kind: 'effect', name: effectName },
    owner: where,
    loc: e.devName ? devLocation(e.devName) : where.loc,
  });
}

/**
 * Drain the pre-install buffer (see devCreated). Called by devtools right after
 * __setDevToolsHooks. Returns the live entries (disposed effects and unmounted
 * components are left out), with `dropped` counting the creations the cap
 * turned away, and empties the buffer.
 */
export function __drainPreinstallBuffer() {
  /** @type {{ signals: any[], effects: any[], components: any[], dropped?: Record<string, number> }} */
  const out = { signals: [], effects: [], components: [] };
  if (!__DEV__ || preinstall === null) return out;
  for (const ref of preinstall.signals) { const v = ref.deref(); if (v) out.signals.push(v); }
  for (const ref of preinstall.effects) {
    const v = ref.deref();
    if (v && !(v.flags & engine.DISPOSED)) out.effects.push(v);
  }
  for (const ctx of preinstall.components) out.components.push(ctx);
  const { dropped } = preinstall;
  if (dropped.signals + dropped.effects + dropped.components > 0) {
    out.dropped = { ...dropped };
    dropped.signals = dropped.effects = dropped.components = 0;
  }
  preinstall.signals.clear();
  preinstall.effects.clear();
  preinstall.components.clear();
  return out;
}
