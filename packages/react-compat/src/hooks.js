/**
 * what-react/hooks — React hooks with REAL React semantics (value-returning).
 *
 * Unlike what-core's hooks (which return signal accessors for the run-once
 * model), these hooks return plain VALUES and trigger re-renders through the
 * compat runtime's scheduler:
 *
 *   const [count, setCount] = useState(0);   // count is a NUMBER
 *   const doubled = useMemo(() => count * 2, [count]); // doubled is a NUMBER
 *
 * They are only valid inside components rendered by the compat runtime
 * (anything created via what-react's createElement / jsx-runtime).
 */

import {
  _requireInstance,
  _getCurrentInstance,
  _getHookSlot,
  scheduleUpdate,
  _isStuck,
  _hostParent,
  _pushInsertion,
  _pushLayout,
  _pushPassive,
  _setFormActionRunner,
  _whatContext,
  claim,
  renderSeq,
  committedSeq,
  applyLanes,
  inLane,
  laneNow,
  _setLane,
  EFFECT_INSERTION,
  EFFECT_LAYOUT,
  EFFECT_PASSIVE,
  EFFECT_STORE,
} from './runtime.js';
import { _installConcurrent, _nextLane } from './concurrent.js';
import { __DEV__ } from 'what-core/internal';

function depsChanged(oldDeps, newDeps) {
  if (oldDeps === undefined || newDeps === undefined) return true;
  if (oldDeps === null || newDeps === null) return true;
  if (oldDeps.length !== newDeps.length) return true;
  for (let i = 0; i < oldDeps.length; i++) {
    if (!Object.is(oldDeps[i], newDeps[i])) return true;
  }
  return false;
}

// ---- State queues (useState, useReducer) ----
// A setter queues its action and the next render applies the queue in order,
// as React's update queue does. A reducer or an updater therefore runs while
// the component renders: what it throws reaches the error boundary, an
// updater queued behind another sees the result of the one before it, and
// one whose component unmounts first never runs.
//
// With nothing queued the action is tried at the call (React's eager state):
// a state that does not change schedules no render, and the result is kept
// for the render, so the updater runs once. What it throws there is dropped:
// the render runs it again, and throws where a boundary catches it.
// useReducer takes the same path with the reducer of the last render, as
// React 17 did (React 18 runs every action at render and discards a render
// whose state came out the same; a render is not discarded here).
//
// An update carries its lane (`t`): 0 when urgent, a transition's number
// otherwise, and a render applies those its lanes take (concurrent.js
// applies them, once a transition API installed it).

function basicStateReducer(state, action) {
  return typeof action === 'function' ? action(state) : action;
}

function enqueueAction(inst, slot, action, reducer) {
  // The update-loop guard stopped this component (runtime.js): the update is
  // refused, so the state stays what the screen shows.
  if (_isStuck(inst)) return;
  const update = { action, eager: false, value: undefined, t: laneNow };
  if (slot.queue.length === 0) {
    try {
      const next = reducer(slot.value, action);
      if (Object.is(next, slot.value)) return;
      update.eager = true;
      update.value = next;
    } catch { /* thrown again by the render */ }
  }
  queueUpdate(inst, slot, update);
}

function queueUpdate(inst, slot, update) {
  if (inst.unmounted) return;
  slot.queue.push(update);
  scheduleUpdate(inst, update.t);
}

// The state for this render: the queued actions applied to the last one. An
// action that throws takes the queue with it (the boundary above replaces
// the component).
function applyActions(slot, reducer) {
  if (applyLanes !== null) {
    applyLanes(slot, reducer);
    return;
  }
  const queue = slot.queue;
  if (queue.length === 0) return;
  slot.queue = [];
  // StrictMode calls a reducer or an updater twice, in development.
  const strict = __DEV__ && _getCurrentInstance()?._strict === true;
  let value = slot.value;
  for (let i = 0; i < queue.length; i++) {
    const update = queue[i];
    if (strict) reducer(value, update.action);
    value = update.eager ? update.value : reducer(value, update.action);
  }
  slot.value = value;
}

/**
 * @internal index.js: a class's state in `slot`, from `state`. Its updates
 * (setState, forceUpdate, an error it caught) carry lanes as a hook's do and
 * are applied only as it renders (never at the call: an updater reads the
 * new props). Returns the function that queues one.
 */
export function _classQueue(inst, slot, state) {
  slot.value = state;
  slot.queue = [];
  const enqueue = (update) => {
    if (currentTransition !== null) {
      currentTransition.updates.push(() => enqueue(update));
      return;
    }
    if (!_isStuck(inst)) queueUpdate(inst, slot, { action: update, eager: false, value: undefined, t: laneNow });
  };
  return enqueue;
}

/** @internal index.js: a class's updates this render applies (applyActions). */
export const _applyQueue = applyActions;

// ---- useState ----

export function useState(initial) {
  const inst = _requireInstance('useState');
  const slot = _getHookSlot(inst);
  if (!slot.init) {
    slot.init = true;
    slot.value = typeof initial === 'function' ? initial() : initial;
    // StrictMode calls an initializer twice, in development.
    if (__DEV__ && inst._strict === true && typeof initial === 'function') initial();
    slot.queue = [];
    slot.set = (next) => {
      // Inside a transition the update waits for the transition (below).
      if (currentTransition !== null) {
        currentTransition.updates.push(() => slot.set(next));
        return;
      }
      enqueueAction(inst, slot, next, basicStateReducer);
    };
  } else {
    applyActions(slot, basicStateReducer);
  }
  return [slot.value, slot.set];
}

// ---- useReducer ----

export function useReducer(reducer, initialArg, init) {
  const inst = _requireInstance('useReducer');
  const slot = _getHookSlot(inst);
  if (!slot.init) {
    slot.init = true;
    slot.value = init ? init(initialArg) : initialArg;
    if (__DEV__ && inst._strict === true && init) init(initialArg);
    slot.queue = [];
    slot.dispatch = (action) => {
      if (currentTransition !== null) {
        currentTransition.updates.push(() => slot.dispatch(action));
        return;
      }
      enqueueAction(inst, slot, action, slot.reducer);
    };
  } else {
    // Queued actions run with this render's reducer (it may close over props).
    applyActions(slot, reducer);
  }
  slot.reducer = reducer;
  return [slot.value, slot.dispatch];
}

// ---- useMemo / useCallback ----

export function useMemo(factory, deps) {
  const inst = _requireInstance('useMemo');
  const slot = _getHookSlot(inst);
  if (!slot.init || depsChanged(slot.deps, deps)) {
    slot.init = true;
    slot.deps = deps;
    if (__DEV__ && inst._strict === true) factory();
    slot.value = factory();
  }
  return slot.value;
}

export function useCallback(callback, deps) {
  const inst = _requireInstance('useCallback');
  const slot = _getHookSlot(inst);
  if (!slot.init || depsChanged(slot.deps, deps)) {
    slot.init = true;
    slot.deps = deps;
    slot.value = callback;
  }
  return slot.value;
}

// ---- useRef ----

export function useRef(initial) {
  const inst = _requireInstance('useRef');
  const slot = _getHookSlot(inst);
  if (!slot.init) {
    slot.init = true;
    slot.value = { current: initial };
  }
  return slot.value;
}

// ---- useEffect / useLayoutEffect / useInsertionEffect ----
// The hook queues its effect; the commit runs it (runtime.js): insertion
// effects first, then layout effects, then passive ones after the commit.

function useEffectImpl(hookName, kind, push, fn, deps) {
  const inst = _requireInstance(hookName);
  const slot = _getHookSlot(inst);
  if (!slot.init) {
    slot.init = true;
    slot._effect = kind;
    slot.cleanup = null;
    slot.deps = undefined;
    slot._pending = null;
  }
  if (depsChanged(slot.deps, deps)) {
    slot.deps = deps;
    push(inst, slot, fn);
  }
}

export function useEffect(fn, deps) {
  useEffectImpl('useEffect', EFFECT_PASSIVE, _pushPassive, fn, deps);
}

export function useLayoutEffect(fn, deps) {
  useEffectImpl('useLayoutEffect', EFFECT_LAYOUT, _pushLayout, fn, deps);
}

// In the commit, before refs attach and layout effects run, children before
// parents: where a CSS-in-JS library writes its rules.
export function useInsertionEffect(fn, deps) {
  useEffectImpl('useInsertionEffect', EFFECT_INSERTION, _pushInsertion, fn, deps);
}

// ---- useImperativeHandle ----

export function useImperativeHandle(ref, createHandle, deps) {
  useLayoutEffect(() => {
    if (typeof ref === 'function') {
      const handle = createHandle();
      const cleanup = ref(handle);
      return typeof cleanup === 'function' ? cleanup : () => ref(null);
    } else if (ref && typeof ref === 'object') {
      ref.current = createHandle();
      return () => { ref.current = null; };
    }
  }, deps == null ? deps : [...deps, ref]);
}

// ---- useContext / createContext ----

export function createContext(defaultValue) {
  const context = {
    $$typeof: Symbol.for('react.context'),
    _defaultValue: defaultValue,
    // React's fields: the value outside every provider. (React also keeps
    // the nearest provider's value here while it renders; this does not.)
    _currentValue: defaultValue,
    _currentValue2: defaultValue,
    displayName: 'Context',
  };

  function Provider(props) {
    const inst = _requireInstance('Context.Provider');
    if (!inst._ctxProvided) inst._ctxProvided = new Map();
    const had = inst._ctxProvided.has(context);
    const prev = inst._ctxProvided.get(context);
    inst._ctxProvided.set(context, props.value);
    // A translated component below reads it through a signal (translated.js _$context).
    inst._ctxSignals?.get(context)?.set(() => props.value);
    if (had && !Object.is(prev, props.value) && inst._ctxSubs) {
      // Context propagation: consumers re-render even if intermediate
      // components bailed out (identical-element / memo skip).
      const subs = inst._ctxSubs.get(context);
      if (subs) {
        for (const sub of subs) scheduleUpdate(sub);
      }
    }
    return props.children;
  }
  Provider.displayName = 'Context.Provider';
  Provider._context = context;
  // The brands React 18 gives them, which react-is 18 reads from an
  // element's type (isContextProvider, isContextConsumer).
  Provider.$$typeof = Symbol.for('react.provider');

  function Consumer(props) {
    const value = useContext(context);
    const children = props.children;
    return typeof children === 'function' ? children(value) : children;
  }
  Consumer.displayName = 'Context.Consumer';
  Consumer._context = context;
  Consumer.$$typeof = Symbol.for('react.context');

  context.Provider = Provider;
  context.Consumer = Consumer;
  // React 19: <Context value> is the provider (index.js renders the context
  // object as its Provider).
  return context;
}

export function useContext(context) {
  const inst = _requireInstance('useContext');
  // A What context (a function: what-core's createContext makes its own
  // provider) has its value in the native code around the island.
  if (typeof context === 'function') return _whatContext(inst, context, context._defaultValue);
  let p = inst.parent;
  while (p) {
    if (p._ctxProvided && p._ctxProvided.has(context)) {
      // Subscribe for direct propagation (needed when ancestors bail out).
      if (!p._ctxSubs) p._ctxSubs = new Map();
      let subs = p._ctxSubs.get(context);
      if (!subs) {
        subs = new Set();
        p._ctxSubs.set(context, subs);
      }
      if (!subs.has(inst)) {
        subs.add(inst);
        (inst._ctxDeps || (inst._ctxDeps = [])).push([p, context]);
      }
      return p._ctxProvided.get(context);
    }
    p = p.parent;
  }
  return context._defaultValue;
}

// ---- useSyncExternalStore ----
// Spec-compliant: returns the snapshot VALUE and re-renders on store change.

export function useSyncExternalStore(subscribe, getSnapshot, _getServerSnapshot) {
  const inst = _requireInstance('useSyncExternalStore');
  const slot = _getHookSlot(inst);
  if (!slot.init) {
    slot.init = true;
    slot._effect = EFFECT_STORE; // unmount runs slot.cleanup (the unsubscribe)
    slot.cleanup = null;
    slot.subscribe = undefined;
    slot._pending = null;
  }
  // On the server, and in the render that hydrates the server's HTML, React
  // reads getServerSnapshot; the subscription below then renders again with
  // the client's snapshot when it differs. On the server there has to be one
  // (React's error: the island renders in the browser instead, mixed.js).
  if (inst._server && typeof _getServerSnapshot !== 'function') {
    throw new Error('Missing getServerSnapshot, which is required for server-rendered content. Will revert to client rendering.');
  }
  const value = (inst._server || claim !== null) && typeof _getServerSnapshot === 'function' ? _getServerSnapshot() : getSnapshot();
  slot.value = value;
  slot.getSnapshot = getSnapshot;

  if (slot.subscribe !== subscribe) {
    slot.subscribe = subscribe;
    _pushLayout(inst, slot, () => {
      const handleChange = () => {
        const next = slot.getSnapshot();
        if (!Object.is(slot.value, next)) {
          slot.value = next;
          scheduleUpdate(inst);
        }
      };
      const unsubscribe = subscribe(handleChange);
      handleChange(); // catch changes between render and subscription
      return unsubscribe;
    });
  }

  return value;
}

// ---- useTransition / useDeferredValue / startTransition ----
// A transition's updates render in the background (concurrent.js, which
// these three install): urgent updates render first, the screen keeps what
// it shows while the transition's render suspends in content already shown,
// and its updates commit together. Its async form (React 19 actions) holds
// its updates until the promise its callback returned has settled.

/**
 * The transition whose callback is running. State updates made while it runs
 * are its updates, and optimistic updates last as long as it does.
 * @type {{ settle: Array<() => void>, wait: Array<Promise<unknown>>, updates: Array<() => void> } | null}
 */
let currentTransition = null;
/** Async transitions (actions) still running, and the state updates held for them. */
let asyncTransitions = 0;
/** @type {Array<() => void>} */
const heldUpdates = [];

// Make `updates` (state updates, and the end of optimistic ones) as one
// transition's: they render, and commit, together (concurrent.js). Without
// concurrent.js (a form action in an app that uses no other transition API)
// they are urgent.
function applyUpdates(updates) {
  if (inLane !== null) inLane(updates);
  else for (let i = 0; i < updates.length; i++) updates[i]();
}

// Run `fn` as a transition; `done` runs when it has finished, also when it
// threw or its promise rejected. Returns a promise for an async one (its
// callback returned a promise, or dispatched an action that is still
// running), or null for a sync one.
//
// A sync transition's updates are queued at once. An async one's are held
// until it has finished, with those of every transition started meanwhile
// (a `startTransition` after an `await`), and then queued together with the
// end of its pending and optimistic state: React commits an action's
// updates in one go, so the screen never shows the new state next to the
// optimistic one.
function runTransition(fn, done) {
  const scope = { settle: /** @type {Array<() => void>} */ ([]), wait: /** @type {Array<Promise<unknown>>} */ ([]), updates: /** @type {Array<() => void>} */ ([]) };
  const prev = currentTransition;
  currentTransition = scope;
  let result;
  /** @type {{ error: unknown } | null} */
  let thrown = null;
  try {
    result = fn();
  } catch (error) {
    thrown = { error };
  }
  currentTransition = prev;
  const thenable = thrown === null && result !== null && typeof result === 'object' && typeof result.then === 'function';
  if (thenable || scope.wait.length > 0) {
    asyncTransitions++;
    for (const update of scope.updates) heldUpdates.push(update);
    const finish = () => {
      for (const settle of scope.settle) heldUpdates.push(settle);
      if (--asyncTransitions === 0) applyUpdates(heldUpdates.splice(0));
      if (done) done();
    };
    const all = Promise.all([result, ...scope.wait]);
    all.then(finish, finish);
    return all;
  }
  // A sync transition: its updates are queued now, unless an action is
  // running (they are part of what it commits).
  if (asyncTransitions > 0) {
    for (const update of scope.updates) heldUpdates.push(update);
    for (const settle of scope.settle) heldUpdates.push(settle);
  } else {
    applyUpdates([...scope.updates, ...scope.settle]);
  }
  if (done) queueMicrotask(done);
  if (thrown !== null) throw thrown.error;
  return null;
}

// Run `fn` with the updates it makes urgent, inside a transition too.
function urgently(fn) {
  const transition = currentTransition;
  const lane = laneNow;
  currentTransition = null;
  _setLane(0);
  try {
    fn();
  } finally {
    currentTransition = transition;
    _setLane(lane);
  }
}

export const useTransition = /* @__PURE__ */ (() => {
  _installConcurrent();
  return function useTransition() {
    const inst = _requireInstance('useTransition');
    // Pending is state: true at once (urgent), false with the transition's
    // own updates, so it stays true while the transition's render waits for
    // what it suspended on.
    const [isPending, setPending] = useState(false);
    const slot = _getHookSlot(inst);
    if (!slot.init) {
      slot.init = true;
      slot.start = (fn) => {
        urgently(() => setPending(true));
        const promise = runTransition(() => {
          setPending(false);
          return fn();
        }, null);
        // React reports a rejected action at the nearest error boundary.
        if (promise !== null) promise.then(undefined, (error) => { slot.error = { error }; scheduleUpdate(inst); });
      };
    }
    if (slot.error) {
      const { error } = slot.error;
      slot.error = null;
      throw error;
    }
    return [isPending, slot.start];
  };
})();

export const startTransition = /* @__PURE__ */ (() => {
  _installConcurrent();
  return function startTransition(fn) {
    const promise = runTransition(fn, null);
    if (promise !== null) promise.then(undefined, (error) => { console.error('[what-react] a transition rejected:', error); });
  };
})();

// An urgent render returns the value the last commit showed, and a
// background render with the new one follows; a transition's render returns
// the new one. React 19's second argument is the value of the first render,
// committed before a background render with `value`.
export const useDeferredValue = /* @__PURE__ */ (() => {
  _installConcurrent();
  return function useDeferredValue(value, initialValue) {
    const inst = _requireInstance('useDeferredValue');
    const slot = _getHookSlot(inst);
    if (!slot.init) {
      slot.init = true;
      if (initialValue !== undefined && !Object.is(initialValue, value)) {
        slot.value = initialValue;
        defer(inst);
        return initialValue;
      }
      slot.value = value;
      return value;
    }
    if (Object.is(value, slot.value)) return value;
    if (renderSeq !== 0) {
      slot.value = value;
      return value;
    }
    defer(inst);
    return slot.value;
  };
})();

// Render `inst` again in a transition of its own.
function defer(inst) {
  scheduleUpdate(inst, _nextLane());
}

// ---- useOptimistic ----
// The value with the optimistic updates applied, for as long as the
// transition (action) that added them is running; then `passthrough` again.
// An update's end belongs to that transition (`revert`, its lane): a render
// that applies the transition, or one after it committed, leaves it out, so
// the new state and the optimistic one never show together.

export function useOptimistic(passthrough, reducer) {
  const inst = _requireInstance('useOptimistic');
  const slot = _getHookSlot(inst);
  if (!slot.init) {
    slot.init = true;
    slot.actions = [];
    slot.add = (action) => {
      slot.actions = slot.actions.filter(live);
      const entry = { action, revert: 0 };
      slot.actions.push(entry);
      scheduleUpdate(inst);
      const drop = () => {
        const at = slot.actions.indexOf(entry);
        if (at !== -1) slot.actions.splice(at, 1);
        scheduleUpdate(inst);
      };
      // With the transition's updates: it ends as they commit. (Urgent
      // updates, without concurrent.js: after they have rendered.)
      const revert = () => {
        if (laneNow === 0) {
          queueMicrotask(drop);
          return;
        }
        entry.revert = laneNow;
        scheduleUpdate(inst, laneNow);
      };
      // Outside a transition React drops the update at once.
      if (currentTransition !== null) currentTransition.settle.push(revert);
      else queueMicrotask(drop);
    };
  }
  slot.reducer = reducer;
  let value = passthrough;
  for (const entry of slot.actions) {
    if (!live(entry) || (entry.revert !== 0 && entry.revert <= renderSeq)) continue;
    value = typeof slot.reducer === 'function' ? slot.reducer(value, entry.action) : entry.action;
  }
  return [value, slot.add];
}

// An optimistic update whose transition has not committed.
function live(entry) {
  return entry.revert === 0 || entry.revert > committedSeq;
}

// ---- useActionState ----
// [state, dispatch, isPending]: dispatch(payload) runs action(state, payload)
// in a transition, one call after the other, each with the last one's result.

export function useActionState(action, initialState) {
  const inst = _requireInstance('useActionState');
  const slot = _getHookSlot(inst);
  if (!slot.init) {
    slot.init = true;
    slot.state = initialState;
    slot.pending = 0;
    slot.queue = Promise.resolve();
    slot.dispatch = (payload) => {
      if (slot.pending++ === 0) scheduleUpdate(inst);
      const run = () => {
        const result = runTransition(() => slot.action(slot.state, payload), null);
        return result === null ? slot.lastSync : result.then((values) => values[0]);
      };
      const done = slot.queue.then(run).then(
        (next) => { slot.state = next; },
        (error) => { slot.error = { error }; },
      ).then(() => {
        slot.pending--;
        scheduleUpdate(inst);
      });
      slot.queue = done;
      // The transition that dispatched (a form action) lasts as long as the action.
      if (currentTransition !== null) currentTransition.wait.push(done);
    };
  }
  // The latest action, wrapped so a sync result is kept for the queue.
  slot.action = (state, payload) => {
    const result = action(state, payload);
    slot.lastSync = result;
    return result;
  };
  if (slot.error) {
    const { error } = slot.error;
    slot.error = null;
    throw error;
  }
  return [slot.state, slot.dispatch, slot.pending > 0];
}

// ---- useEffectEvent ----
// A function that always calls the latest `fn`, for use inside effects.

export function useEffectEvent(fn) {
  const inst = _requireInstance('useEffectEvent');
  const slot = _getHookSlot(inst);
  slot.fn = fn;
  if (!slot.init) {
    slot.init = true;
    slot.call = (...args) => slot.fn(...args);
  }
  return slot.call;
}

// ---- Form actions and useFormStatus (react-dom) ----

const NOT_PENDING = Object.freeze({ pending: false, data: null, method: null, action: null });
const formStatusListeners = new Set();

// How a form's function action runs (runtime.js calls this on submit): in a
// transition, with the form's status published for useFormStatus, and the
// form's uncontrolled fields reset once it has succeeded.
_setFormActionRunner((form, action, data) => {
  const publish = (status) => {
    form._compatStatus = status;
    for (const listener of [...formStatusListeners]) listener();
  };
  publish({ pending: true, data, method: 'post', action });
  let failed = false;
  try {
    const promise = runTransition(() => action(data), () => {
      publish(NOT_PENDING);
      if (!failed && form.isConnected) form.reset();
    });
    if (promise !== null) promise.then(undefined, (error) => { failed = true; console.error('[what-react] a form action rejected:', error); });
  } catch (error) {
    failed = true;
    console.error('[what-react] a form action threw:', error);
  }
});

/** The status of the <form> this component is inside (react-dom's useFormStatus). */
export function useFormStatus() {
  const inst = _requireInstance('useFormStatus');
  return useSyncExternalStore(
    (notify) => { formStatusListeners.add(notify); return () => formStatusListeners.delete(notify); },
    () => {
      const parent = _hostParent(inst);
      const form = parent && typeof parent.closest === 'function' ? parent.closest('form') : null;
      return (form && form._compatStatus) || NOT_PENDING;
    },
    () => NOT_PENDING,
  );
}

// ---- useId ----

let idCounter = 0;

/** @type {(inst: any) => string} */
let newId = () => ':w' + (++idCounter).toString(36) + ':';

/**
 * @internal An island the server rendered names its components' ids itself,
 * the same on the server and in the render that hydrates it (server.js
 * islandId); any other component gets a client id.
 */
export function _islandIds(islandId) {
  if (islandId._names === true) return;
  islandId._names = true;
  const client = newId;
  newId = (inst) => islandId(inst) || client(inst);
}

export function useId() {
  const inst = _requireInstance('useId');
  const slot = _getHookSlot(inst);
  if (!slot.init) {
    slot.init = true;
    slot.value = newId(inst);
  }
  return slot.value;
}

// ---- useDebugValue ----

export function useDebugValue(_value, _format) {}

// ---- use (React 19-style, minimal) ----
// Context → useContext. Thenable → resolved value or throw for Suspense.

export function use(usable) {
  if (usable !== null && typeof usable === 'object') {
    if (typeof usable.then === 'function') {
      const thenable = usable;
      if (thenable._whatStatus === 'fulfilled') return thenable._whatValue;
      if (thenable._whatStatus === 'rejected') throw thenable._whatReason;
      if (thenable._whatStatus === undefined) {
        thenable._whatStatus = 'pending';
        thenable.then(
          (v) => { thenable._whatStatus = 'fulfilled'; thenable._whatValue = v; },
          (e) => { thenable._whatStatus = 'rejected'; thenable._whatReason = e; },
        );
      }
      throw thenable; // caught by the nearest Suspense boundary
    }
    if (usable.$$typeof === Symbol.for('react.context')) {
      return useContext(usable);
    }
  }
  // A What context (what-core's createContext: a function that is its own
  // provider), read as useContext reads it.
  if (typeof usable === 'function' && usable.Provider === usable) return useContext(usable);
  // ERROR_CODES.USE_INVALID_ARG
  throw Object.assign(
    new Error('[what-react] use() expects a promise or a context.'),
    { code: 'ERR_USE_INVALID_ARG' },
  );
}
