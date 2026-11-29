/**
 * what-react/concurrent — background renders: React's concurrent rendering
 * of transitions. Installed by startTransition, useTransition and
 * useDeferredValue (hooks.js), and by a class that takes a snapshot of the
 * page before an update (getSnapshotBeforeUpdate, index.js); an app that
 * uses none of them does not carry it.
 *
 * A transition's updates (hooks.js: each carries its transition's number)
 * render in a pass of their own, after the urgent work:
 *
 * - The pass calls the components the transition's updates are queued on,
 *   and those their output renders again, matched to the rendered tree as
 *   the reconciler matches them (runtime.js reconcile), against copies of
 *   their hook slots: nothing in the page or in the committed state
 *   changes. New components are made, not mounted.
 * - It runs in tasks of its own and yields to the browser every 5 ms (time
 *   slicing). An urgent render in between starts it over, as React's does,
 *   unless the transition has waited 5 seconds: it then runs to its end.
 * - A component that suspends where its <Suspense> shows content (or under
 *   no boundary) ends the pass: nothing commits, so the screen keeps what it
 *   shows, the transition's pending state included, and the pass starts
 *   again once the promise has settled. One that suspends under a boundary
 *   that shows nothing yet, or its fallback, or that throws, renders again
 *   in the commit, where its boundary takes it as in an urgent render.
 * - Once done, the commit reconciles what each component returned
 *   (runtime.js renderOutput takes it), its copies become its slots, and its
 *   effects run as an urgent render's do.
 *
 * Where a class takes a snapshot (getSnapshotBeforeUpdate), urgent renders
 * take the same path in one go: every component renders, then every
 * snapshot is taken of the page as it stands, then the commit changes it.
 */

import {
  _setConcurrent, _setRendering, _setCommitting, _setCurrentInstance, _getCurrentInstance, _setCommittedSeq, _setLane,
  renderTracked, renderBatch, runInCommit, flushUpdates, _flushPendingPassive, newInstance,
  flatten, flatIds, flatLists, kindOf, idOf, slotOf, canPatch, onlyText,
  dirtyQueue, committing, rendering, renderSeq, claim, RE_RENDER_LIMIT, tooManyReRenders,
  KIND_ELEMENT, KIND_COMPONENT, KIND_PORTAL, NO_RNODES, TEXTAREA_KIDS, nativeType,
} from './runtime.js';
import { __DEV__ } from 'what-core/internal';

const EMPTY_OBJ = {};
/** A pass's time slice, ms. */
const SLICE = 5;
/** How long a transition can be interrupted before it renders to its end, ms. */
const EXPIRE = 5000;
// What a pass's work comes to.
const DONE = 0;
const YIELD = 1;
const SUSPENDED = 2;
/** The marker after a component's children in a pass's stack: it has finished. */
const EXIT = {};

const now = typeof performance === 'object' && typeof performance.now === 'function' ? () => performance.now() : Date.now;

/** The instances with transition updates not committed yet. */
const transitionDirty = new Set();
/** The number of the last transition (an update's lane, hooks.js). */
let transitionSeq = 0;
/** @type {any} The transition pass in progress, between its tasks. */
let pass = null;
let posted = false;
/** @type {any} What the last pass suspended on: no pass starts until it settles or a new transition update comes. */
let waiting = null;
/** When the oldest transition update not committed came. */
let since = 0;
let passes = 0;
let epoch = 0;
/** Mounted classes that take a snapshot of the page before an update (index.js). */
let snapshotClasses = 0;
/** @type {(() => void) | null} */
let post = null;

let installed = false;

/** @internal hooks.js, index.js */
export function _installConcurrent() {
  if (installed) return;
  installed = true;
  _setConcurrent({ schedule, urgent, interrupt, take, adopt, drain, apply, inLane });
}

/** @internal hooks.js: the lane of a new transition. */
export function _nextLane() {
  return ++transitionSeq;
}

// Make `updates` (hooks.js) as one new transition's.
function inLane(updates) {
  if (updates.length === 0) return;
  _setLane(++transitionSeq);
  try {
    for (let i = 0; i < updates.length; i++) updates[i]();
  } finally {
    _setLane(0);
  }
}

// ---- Lanes (hooks.js applyActions) ----
// A render applies the updates its lanes take (numbered up to renderSeq) to
// the state they were queued on (`base`), in order, as React's lanes do: an
// urgent render leaves a transition's update queued, and the urgent ones
// queued after it stay queued too, to be applied again after it once the
// transition renders. A background render keeps what it applied in its copy
// of the slot (`_q`), and its commit takes it from the queue (take below).
function apply(slot, reducer) {
  const queue = slot.queue;
  const n = queue.length;
  if (n === 0) return;
  const seq = renderSeq;
  // StrictMode calls a reducer or an updater twice, in development.
  const strict = __DEV__ && _getCurrentInstance()?._strict === true;
  let value = 'base' in slot ? slot.base : slot.value;
  let base = value;
  let skipped = -1;
  for (let i = 0; i < n; i++) {
    const update = queue[i];
    if (update.t > seq) {
      if (skipped === -1) {
        skipped = i;
        base = value;
      }
      continue;
    }
    if (strict) reducer(value, update.action);
    value = update.eager ? update.value : reducer(value, update.action);
  }
  if (skipped === -1) base = value;
  slot.value = value;
  if (slot._orig !== undefined) slot._q = [n, skipped, base, seq];
  else takeQueue(slot, n, skipped, base, seq);
}

// Take the `n` updates a committed render applied from `slot`'s queue: those
// before the first it skipped go, the state before that one is the new base,
// and those applied after it stay, to be applied again (lane 0) on the base.
function takeQueue(slot, n, skipped, base, seq) {
  const queue = slot.queue;
  slot.base = base;
  if (skipped === -1) {
    if (n === queue.length) slot.queue = [];
    else queue.splice(0, n);
    return;
  }
  for (let i = skipped; i < n; i++) if (queue[i].t <= seq) queue[i].t = 0;
  queue.splice(0, skipped);
}

// A transition update was queued for `inst` (`t`, its lane), or an urgent
// one asked for as a component renders in a pass (a context the component
// provides changed): rendered in that pass (runtime.js scheduleUpdate).
function schedule(inst, t) {
  if (!(t > 0)) {
    rendering.pass.touch(inst);
    return;
  }
  if (inst._server === true) return;
  inst._tEpoch = ++epoch;
  if (transitionDirty.size === 0) since = now();
  transitionDirty.add(inst);
  // A new update may not suspend where the last one did.
  waiting = null;
  request();
}

function request() {
  if (posted) return;
  posted = true;
  if (post === null) {
    if (typeof MessageChannel === 'function') {
      const channel = new MessageChannel();
      channel.port1.onmessage = run;
      // Node: the port must not keep the process alive.
      const port = /** @type {any} */ (channel.port1);
      if (typeof port.unref === 'function') port.unref();
      post = () => channel.port2.postMessage(null);
    } else {
      post = () => { setTimeout(run, 0); };
    }
  }
  post();
}

// A pass's task: urgent work first, then the pass, for a slice.
function run() {
  posted = false;
  if (waiting !== null) return;
  if (pass === null) {
    if (transitionDirty.size === 0) return;
    // React renders what is urgent and runs the last commit's passive
    // effects before it renders a transition.
    flushUpdates();
    _flushPendingPassive();
    if (pass !== null || transitionDirty.size === 0) return;
    pass = begin(false, transitionDirty, [...transitionDirty]);
  }
  step(pass, now() - since > EXPIRE ? Infinity : now() + SLICE);
}

// Render `p` until it is done, suspended or out of time; commit it when done.
function step(p, deadline) {
  const state = work(p, deadline);
  if (state === YIELD) {
    request();
    return;
  }
  pass = null;
  if (state === SUSPENDED) {
    discard(p);
    wait(p.thenable);
    return;
  }
  commit(p);
  if (transitionDirty.size > 0) {
    since = now();
    request();
  }
}

function wait(thenable) {
  waiting = thenable;
  const ping = () => {
    if (waiting !== thenable) return;
    waiting = null;
    request();
  };
  thenable.then(ping, ping);
}

/**
 * A pass over `roots`, the instances with updates of their own (`due`): a
 * transition's (`sync` false) applies the transitions numbered up to the
 * last; an urgent one (where a class takes a snapshot) none.
 */
function begin(sync, due, roots) {
  // Those that unmounted meanwhile leave.
  if (!sync) {
    roots = roots.filter((inst) => !inst.unmounted || !transitionDirty.delete(inst));
    due = roots;
  }
  const p = {
    id: ++passes,
    seq: sync ? 0 : transitionSeq,
    sync,
    due: sync ? due : new Set(due),
    roots: roots.sort(byDepth),
    at: 0,
    /** @type {any[]} props and instance pairs, EXIT after a component's children */
    stack: [],
    /** @type {any[]} every instance it rendered */
    rendered: [],
    /** @type {Map<any, any>} the instances it made, by their element */
    mounts: new Map(),
    /** @type {Array<() => void>} */
    snapshots: [],
    thenable: null,
    /** A context consumer the pass must render, its provider's value changed (hooks.js). */
    touch: (inst) => {
      if (p.due.has(inst)) return;
      p.due.add(inst);
      p.roots.push(inst);
    },
  };
  return p;
}

function byDepth(a, b) {
  return a.depth - b.depth;
}

function work(p, deadline) {
  const stack = p.stack;
  for (;;) {
    let inst;
    let props;
    if (stack.length > 0) {
      inst = stack.pop();
      props = stack.pop();
    } else {
      inst = nextRoot(p);
      if (inst === null) return DONE;
      props = inst.props;
    }
    if (props === EXIT) {
      const record = inst._wip;
      if (record !== undefined && record.pass === p && record.snapshot !== null) p.snapshots.push(record.snapshot);
      continue;
    }
    stack.push(EXIT, inst);
    if (!render(p, inst, props)) return SUSPENDED;
    if (deadline !== Infinity && now() >= deadline) return YIELD;
  }
}

// The next instance with updates of its own that no render of the pass
// reached, and that no render of it removes.
function nextRoot(p) {
  while (p.at < p.roots.length) {
    const inst = p.roots[p.at++];
    if (inst.unmounted || (inst._wip !== undefined && inst._wip.pass === p) || removed(p, inst)) continue;
    return inst;
  }
  return null;
}

function removed(p, inst) {
  for (let q = inst; q != null; q = q.parent) if (q._wipGone === p.id) return true;
  return false;
}

// Render `inst` with `props` in the pass, then find what its output renders.
// False when it suspended where the screen has to stay as it is.
//
// For the call, the instance has the props it renders with, and what its
// render writes is the render's own: copies of its hook slots (made from
// the slots, whose fields they read through), its effect queues and its
// signal tracker; the values it provides, for the whole pass, so the
// components below it read them (an urgent render undoes the pass before it
// reads one). The commit takes them (take below); a render that does not
// commit leaves the instance as it was, the updates it queued on itself
// gone too (React drops them). A component the pass made has nothing to
// keep.
function render(p, inst, props) {
  const fresh = inst._wipNew === p.id;
  const record = {
    pass: p, inst, props, out: undefined, ok: false,
    /** @type {any[] | null} copies of its slots */ slots: null,
    /** @type {any[]} */ insertion: [],
    /** @type {any[]} */ layout: [],
    /** @type {any[]} */ passive: [],
    /** @type {number[] | null} where each slot's queue ended before the render, and after it */ queued: null,
    track: null,
    /** @type {any} the values it provided before (ctx: those of the render) */ ctx0: null,
    /** @type {Map<any, any> | null} */ ctx: null,
    epoch: inst._tEpoch,
    /** @type {(() => void) | null} */ restore: null,
    /** @type {(() => void) | null} */ snapshot: null,
  };
  inst._wip = record;
  p.rendered.push(inst);
  const hooks = inst.hooks;
  const committedProps = inst.props;
  const track = inst._track;
  const ctx = inst._ctxProvided;
  const insertion = inst._pendingInsertion;
  const layout = inst._pendingLayout;
  const passive = inst._pendingPassive;
  /** @type {number[] | null} */
  let queued = null;
  if (!fresh) {
    if (hooks !== null) {
      inst.hooks = record.slots = hooks.map(copyOf);
      queued = record.queued = hooks.map(queueEnd);
    }
    inst._track = null;
    if (ctx) {
      record.ctx0 = ctx;
      inst._ctxProvided = record.ctx = new Map(ctx);
    }
  }
  inst._pendingInsertion = record.insertion;
  inst._pendingLayout = record.layout;
  inst._pendingPassive = record.passive;
  inst.props = props;
  _setRendering(record, p.seq);
  let out;
  let reRenders = 0;
  try {
    do {
      inst._renderPhaseUpdate = false;
      inst.hookIndex = 0;
      _setCurrentInstance(inst);
      if (reRenders > RE_RENDER_LIMIT) throw tooManyReRenders();
      out = renderTracked(inst);
      reRenders++;
    } while (inst._renderPhaseUpdate || (__DEV__ && reRenders === 1 && inst._strict === true && inst.type._strictSelf !== true));
    record.ok = true;
  } catch (err) {
    return thrown(p, inst, record, err);
  } finally {
    _setCurrentInstance(null);
    _setRendering(null, 0);
    record.track = inst._track;
    inst.props = committedProps;
    if (!fresh) {
      inst.hooks = hooks;
      inst._track = track;
      if (queued !== null) queued.push(...hooks.map(queueEnd));
    } else inst._track = null;
    inst._pendingInsertion = insertion;
    inst._pendingLayout = layout;
    inst._pendingPassive = passive;
  }
  record.out = out;
  walk(p, inst, out, fresh ? NO_RNODES : inst.rendered);
  return true;
}

function queueEnd(slot) {
  return slot !== undefined && slot.queue !== undefined ? slot.queue.length : 0;
}

// The copy of a slot a render in a pass writes: reads fall through to it.
function copyOf(slot) {
  if (slot === undefined) return undefined;
  const copy = Object.create(slot);
  copy._orig = slot;
  copy._pending = null;
  return copy;
}

function thrown(p, inst, record, err) {
  if (!p.sync && err !== null && typeof err === 'object' && typeof err.then === 'function' && holdsScreen(p, inst)) {
    p.thenable = err;
    return false;
  }
  // It renders again in the commit, which takes the error or the
  // suspension as an urgent render does (made anew, if the pass made it).
  if (inst._wipNew === p.id) p.mounts.delete(inst._wipVnode);
  return true;
}

// Whether `inst` suspending would hide what the screen shows: its nearest
// <Suspense> shows its content, or it has none.
function holdsScreen(p, inst) {
  for (let b = inst.parent; b != null; b = b.parent) {
    if (b._isSuspense !== true) continue;
    return b._wipNew !== p.id && b._primaryShown === true && !(b._suspendCount > 0);
  }
  return true;
}

// The components `out` (what `owner` returned) renders, matched to `old`,
// what it rendered last: queued in the pass's stack, first one on top.
function walk(p, owner, out, old) {
  const kids = flatten(out);
  /** @type {any[]} */
  const found = [];
  matchList(p, owner, kids, flatIds, flatLists, old, found);
  for (let i = found.length - 2; i >= 0; i -= 2) p.stack.push(found[i + 1], found[i]);
}

// Each child of the list `kids` with the rendered node it patches, found as
// reconcile finds it: in its place (its key or index in its own list), of a
// type it can be patched to, the first of a duplicate place. What no child
// takes leaves.
function matchList(p, owner, kids, ids, lists, old, found) {
  /** @type {Map<any, any> | null} */
  let byPlace = null;
  for (let i = 0; i < kids.length; i++) {
    const v = kids[i];
    const kind = kindOf(v);
    if (kind !== KIND_ELEMENT && kind !== KIND_COMPONENT && kind !== KIND_PORTAL) continue;
    const id = ids !== null ? ids[i] : idOf(v, kind, i);
    const list = lists !== null ? lists[i] : null;
    let rn = old[i];
    if (rn === undefined || rn.id !== id || rn.list !== list) {
      if (byPlace === null) byPlace = placesOf(old);
      rn = byPlace.get(slotOf(list, id));
    }
    if (rn !== undefined && (rn._wipSeen === p.id || !canPatch(rn, v, kind))) rn = undefined;
    if (rn !== undefined) rn._wipSeen = p.id;
    visit(p, owner, v, kind, rn, found);
  }
  for (let i = 0; i < old.length; i++) if (old[i]._wipSeen !== p.id) leave(p, old[i]);
}

function placesOf(old) {
  const map = new Map();
  for (let i = 0; i < old.length; i++) {
    const place = slotOf(old[i].list, old[i].id);
    if (!map.has(place)) map.set(place, old[i]);
  }
  return map;
}

function visit(p, owner, v, kind, rn, found) {
  if (kind === KIND_COMPONENT) {
    const props = v.props || EMPTY_OBJ;
    const tag = v.tag;
    const type = typeof tag === 'function' && tag._compatType ? tag._compatType : tag;
    // A native component builds and updates its DOM as it renders (mixed.js):
    // the commit renders it, and what it places.
    if (nativeType(type) !== undefined) return;
    if (rn === undefined) {
      const inst = newInstance(type, props, v.key ?? null, owner, null, null, false);
      inst._wipNew = p.id;
      inst._wipVnode = v;
      p.mounts.set(v, inst);
      found.push(inst, props);
    } else if (renders(p, rn, v, props)) {
      found.push(rn.inst, props);
    }
    return;
  }
  if (kind === KIND_ELEMENT) {
    const tag = v.tag;
    const raw = v.children !== undefined ? v.children : (v.props || EMPTY_OBJ).children;
    if (tag === 'noscript' || onlyText(raw) !== null || (rn !== undefined && rn.children === TEXTAREA_KIDS)) {
      if (rn !== undefined) leaveAll(p, rn.children);
      return;
    }
    const kids = flatten(raw);
    matchList(p, owner, kids, flatIds, flatLists, rn !== undefined ? rn.children : NO_RNODES, found);
    return;
  }
  // A portal's children, in its container.
  const target = v.props && v.props.container;
  let old = NO_RNODES;
  if (rn !== undefined) {
    if (rn.container === target) old = rn.children;
    else leaveAll(p, rn.children);
  }
  const kids = flatten(v.children);
  matchList(p, owner, kids, flatIds, flatLists, old, found);
}

// Whether the component of `rn` renders again for `v`, as patchComponent
// decides it.
function renders(p, rn, v, props) {
  const inst = rn.inst;
  if (p.due.has(inst)) return true;
  if (rn.vnode === v && inst.props === props) return false;
  const compare = inst.type._memoCompare;
  return !(compare && compare(inst.props, props));
}

function leave(p, rn) {
  if (rn.kind === KIND_COMPONENT) rn.inst._wipGone = p.id;
  else if (rn.kind === KIND_ELEMENT || rn.kind === KIND_PORTAL) leaveAll(p, rn.children);
}

function leaveAll(p, rns) {
  for (let i = 0; i < rns.length; i++) leave(p, rns[i]);
}

// Commit what `p` rendered: snapshots first, of the page as it stands, then
// the reconciler, from each root, taking what each component returned.
function commit(p) {
  _flushPendingPassive();
  for (let i = 0; i < p.snapshots.length; i++) p.snapshots[i]();
  if (!p.sync) p.roots.sort(byDepth);
  _setCommitting(p, p.seq);
  try {
    runInCommit(() => renderBatch(p.roots, p.due));
  } finally {
    _setCommitting(null, 0);
  }
  // What the commit did not take (a component it rendered another way).
  discard(p);
  if (!p.sync) _setCommittedSeq(p.seq);
}

// runtime.js renderOutput, in the commit of `record`'s pass: what `inst`
// returned, its slot copies made its slots, its effects queued. False when
// it threw in the pass (it renders now).
function take(inst, record) {
  const p = record.pass;
  if (p !== committing) return false;
  inst._wip = undefined;
  if (!record.ok) {
    if (record.track !== null) record.track();
    return false;
  }
  inst.props = record.props;
  const copies = record.slots;
  if (copies !== null) {
    const hooks = inst.hooks !== null ? inst.hooks : (inst.hooks = []);
    for (let i = 0; i < copies.length; i++) {
      const copy = copies[i];
      if (copy === undefined) continue;
      const slot = copy._orig;
      if (slot === undefined) {
        hooks[i] = copy;
        continue;
      }
      for (const key of Object.keys(copy)) {
        if (key === '_orig' || key === '_q' || (key === '_pending' && copy._pending === null)) continue;
        slot[key] = copy[key];
      }
      const q = copy._q;
      if (q !== undefined) takeQueue(slot, q[0], q[1], q[2], q[3]);
    }
  }
  inst._pendingInsertion = queued(record.insertion, inst._pendingInsertion);
  inst._pendingLayout = queued(record.layout, inst._pendingLayout);
  inst._pendingPassive = queued(record.passive, inst._pendingPassive);
  if (inst._track != null) inst._track();
  inst._track = record.track;
  if (!p.sync && p.due.has(inst) && inst._tEpoch === record.epoch) transitionDirty.delete(inst);
  p.due.delete(inst);
  if (inst._wipNew === p.id) inst._wipNew = 0;
  return true;
}

// A pass's effect entries, pointed at the slots, added to what is queued.
function queued(entries, into) {
  if (entries.length === 0) return into;
  for (let i = 0; i < entries.length; i++) {
    const slot = entries[i].slot;
    if (slot._orig !== undefined) entries[i].slot = slot._orig;
  }
  if (into === null) return entries;
  for (let i = 0; i < entries.length; i++) into.push(entries[i]);
  return into;
}

// runtime.js mountComponent, in a pass's commit: the instance the pass made
// for the element `v`, or null.
function adopt(v, svg) {
  const p = committing;
  const inst = p.mounts.get(v);
  if (inst === undefined) return null;
  p.mounts.delete(v);
  inst.svg = svg;
  return inst;
}

// Undo what `p` rendered and the commit did not take.
function discard(p) {
  const rendered = p.rendered;
  for (let i = 0; i < rendered.length; i++) {
    const inst = rendered[i];
    const record = inst._wip;
    if (record !== undefined && record.pass === p) drop(p, inst, record);
  }
  p.rendered = [];
  p.mounts.clear();
}

function drop(p, inst, record) {
  inst._wip = undefined;
  if (record.track !== null) record.track();
  if (record.ctx !== null) inst._ctxProvided = record.ctx0;
  if (record.restore !== null) record.restore();
  // What its render queued on itself goes with the render (React drops it):
  // nothing takes from a queue while a pass is pending (an urgent render
  // undoes the pass first).
  const queued = record.queued;
  if (queued !== null) {
    const hooks = inst.hooks;
    const n = hooks.length;
    for (let i = 0; i < n; i++) {
      const from = queued[i];
      const to = queued[n + i];
      if (to > from) hooks[i].queue.splice(from, to - from);
    }
  }
  if (inst._wipNew === p.id) {
    // Made by the pass and never mounted.
    inst.unmounted = true;
    const deps = inst._ctxDeps;
    if (deps) {
      for (const [provider, context] of deps) provider._ctxSubs?.get(context)?.delete(inst);
      inst._ctxDeps = null;
    }
  }
}

// An urgent render starts (runtime.js renderOutput): the pass in progress
// is undone, to start again after it.
function interrupt() {
  if (pass === null || committing !== null) return;
  discard(pass);
  pass = null;
  request();
}

// flushUpdates: an urgent `batch`. Where a class takes a snapshot of the
// page, rendered here in one go, snapshots taken, then committed (true);
// otherwise, and while an island hydrates (`claim`), left to the urgent path
// (false).
function urgent(batch) {
  interrupt();
  if (snapshotClasses === 0 || claim !== null) return false;
  const p = begin(true, dirtyQueue, batch);
  work(p, Infinity);
  commit(p);
  return true;
}

// act(): render and commit the transition pending, to its end. False when
// there is none, or it waits for what it suspended on.
function drain() {
  if (waiting !== null) return false;
  if (pass === null) {
    if (transitionDirty.size === 0) return false;
    flushUpdates();
    _flushPendingPassive();
    if (pass !== null || transitionDirty.size === 0) return false;
    pass = begin(false, transitionDirty, [...transitionDirty]);
  }
  step(pass, Infinity);
  return true;
}

/**
 * @internal index.js: run `fn`, a class's getSnapshotBeforeUpdate, before
 * the commit of the render in progress changes the page: after every
 * component of a pass has rendered, children first; at once outside one.
 */
export function _beforeMutation(fn) {
  if (rendering !== null) rendering.snapshot = fn;
  else fn();
}

/** @internal index.js: a class that takes snapshots mounted (1) or unmounted (-1). */
export function _snapshotClass(delta) {
  snapshotClasses += delta;
}
