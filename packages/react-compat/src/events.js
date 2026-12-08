// Matches KIND_ELEMENT in runtime.js (kept as a literal here to keep events.js a leaf).
const KIND_ELEMENT = 2;

/** @type {((form: any, action: Function, data: FormData) => void) | null} */
export let formActionRunner = null;

export function _setFormActionRunner(runner) {
  formActionRunner = runner;
}

/** @type {(field: any) => void} */
let _restore = () => {};

/** @internal runtime.js wires its controlled-field restorer once at load. */
export function _setFieldRestorer(restore) {
  _restore = restore;
}

export function changeEventFor(el) {
  const tag = el.tagName;
  if (tag === 'SELECT') return 'change';
  if (tag === 'TEXTAREA') return 'input';
  if (tag === 'INPUT') {
    const t = el.type;
    if (t === 'checkbox' || t === 'radio') return 'click';
    if (t === 'file') return 'change';
    return 'input';
  }
  return 'change';
}

function isCheckable(el) {
  return el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio');
}

/** @type {WeakMap<object, Record<string, { field: string, set: Function, own: PropertyDescriptor } | null>>} */
const fieldAccessors = new WeakMap();

function accessorFor(el, field) {
  const proto = Object.getPrototypeOf(el);
  let byField = fieldAccessors.get(proto);
  if (byField === undefined) fieldAccessors.set(proto, byField = {});
  let accessor = byField[field];
  if (accessor === undefined) {
    const native = Object.getOwnPropertyDescriptor(proto, field);
    if (native === undefined || typeof native.get !== 'function' || typeof native.set !== 'function') accessor = null;
    else {
      const { get, set } = native;
      accessor = {
        field,
        set,
        own: {
          configurable: true,
          enumerable: native.enumerable,
          /** @this {any} */
          get() { return get.call(this); },
          /** @this {any} */
          set(value) {
            this._compatSeen = '' + value;
            this._compatWritten = true;
            set.call(this, value);
          },
        },
      };
    }
    byField[field] = accessor;
  }
  return accessor;
}

let resetsListened = false;

export function trackField(el) {
  el._compatField = true;
  const field = isCheckable(el) ? 'checked' : 'value';
  if (Object.hasOwn(el, field)) return;
  const accessor = accessorFor(el, field);
  if (accessor === null) return;
  el._compatSeen = '' + el[field];
  el._compatWritten = false;
  el._compatTrack = accessor;
  Object.defineProperty(el, field, accessor.own);
  if (!resetsListened && typeof document !== 'undefined') {
    resetsListened = true;
    document.addEventListener('reset', (e) => {
      const fields = e.target && /** @type {any} */ (e.target).elements;
      if (fields == null) return;
      for (let i = 0; i < fields.length; i++) if (fields[i]._compatTrack !== undefined) fields[i]._compatWritten = true;
    }, true);
  }
}

export function writeField(el, field, value) {
  const accessor = el._compatTrack;
  if (accessor !== undefined && accessor.field === field) {
    el._compatSeen = '' + value;
    accessor.set.call(el, value);
  } else {
    el[field] = value;
  }
}

function fieldChanged(el, checkable) {
  if (el._compatTrack === undefined) return true;
  const now = checkable ? (el.checked ? 'true' : 'false') : el.value;
  if (el._compatWritten === true) el._compatWritten = false;
  else if (now === el._compatSeen) return false;
  el._compatSeen = now;
  if (checkable && el.type === 'radio' && el.checked) {
    const group = radioGroup(el);
    for (let i = 0; i < group.length; i++) {
      if (group[i] !== el && group[i]._compatTrack !== undefined) group[i]._compatSeen = group[i].checked ? 'true' : 'false';
    }
  }
  return true;
}

export function radioGroup(el) {
  const name = el.name;
  if (!name) return [el];
  let root = el;
  while (root.parentNode) root = root.parentNode;
  if (typeof root.querySelectorAll !== 'function') return [el];
  const group = [];
  const radios = root.querySelectorAll('input[type="radio"]');
  for (let i = 0; i < radios.length; i++) {
    if (radios[i].name === name && radios[i].form === el.form) group.push(radios[i]);
  }
  return group;
}

export function isReactChange(native, ownTarget) {
  const target = native.target;
  if (target == null || target.nodeType !== 1) return false;
  const tag = target.tagName;
  const type = native.type;
  if ((tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') && (!ownTarget || target._compatField !== true)) return false;
  if (tag === 'INPUT' || tag === 'TEXTAREA') {
    if (target.type === 'file') return type === 'change';
    if (isCheckable(target)) return type === 'click' && fieldChanged(target, true);
    return (type === 'input' || type === 'change') && fieldChanged(target, false);
  }
  return type === 'change';
}

// What a React handler is handed: a synthetic event, a plain object with the
// native event's fields as its own properties and React's methods. Libraries
// treat it as one: they copy it (`{ ...event }`, which takes own properties
// only and would leave a DOM event's `key`, `target` and `clientX` behind),
// call `isPropagationStopped()` and `persist()`, and read `nativeEvent`. One
// object per native event and React type, as in React: onInput and onChange
// on one `input` event each get their own, and a handler that keeps its
// event still reads the type it was called with.
//
// The fields are copied when the event is made, except the four the browser
// can only answer by laying the page out (`offsetX`, `offsetY`, `layerX`,
// `layerY`): those are read from the native event when a handler asks, so an
// event whose handlers never ask forces no layout. React's synthetic event
// has no such fields at all (`e.nativeEvent.offsetX` is the React idiom), so
// they are getters on the prototype and a copy leaves them out, as it leaves
// out React's methods.
/** @this {any} */
function SyntheticEvent(native, type) {
  this.nativeEvent = native;
  this.type = type;
  this.currentTarget = null;
  this._stopped = false;
  this.defaultPrevented = native.defaultPrevented;
}

SyntheticEvent.prototype = {
  constructor: SyntheticEvent,
  preventDefault() { this.defaultPrevented = true; this.nativeEvent.preventDefault(); },
  stopPropagation() { this._stopped = true; this.nativeEvent.stopPropagation(); },
  isDefaultPrevented() { return this.defaultPrevented; },
  isPropagationStopped() { return this._stopped; },
  persist() {},
  isPersistent() { return true; },
  getModifierState(key) {
    const native = this.nativeEvent;
    return typeof native.getModifierState === 'function' ? native.getModifierState(key) : false;
  },
};

for (const field of ['offsetX', 'offsetY', 'layerX', 'layerY']) {
  Object.defineProperty(SyntheticEvent.prototype, field, {
    configurable: true,
    /** @this {any} */
    get() { return this.nativeEvent[field]; },
    /** @this {any} */
    set(value) { Object.defineProperty(this, field, { value, writable: true, enumerable: true, configurable: true }); },
  });
}

// What a synthetic event sets itself, or reads late (above).
const NOT_COPIED = new Set(['_stopped', 'type', 'currentTarget', 'defaultPrevented', 'nativeEvent', 'offsetX', 'offsetY', 'layerX', 'layerY']);

/**
 * The fields a native event's prototypes declare (enumerable accessors and
 * constants: for-in sees them), once per prototype. Firefox's vendor fields
 * (`mozPressure`, `mozInputSource`) are left out: they are deprecated, and
 * Firefox logs a warning when one is read. React's event has neither.
 * @type {WeakMap<object, string[]>}
 */
const eventFields = new WeakMap();

function fieldsOf(native) {
  const proto = Object.getPrototypeOf(native);
  let fields = eventFields.get(proto);
  if (fields === undefined) {
    fields = [];
    for (const key in native) {
      if (NOT_COPIED.has(key) || key.startsWith('moz') || Object.hasOwn(native, key)) continue;
      if (typeof native[key] !== 'function') fields.push(key);
    }
    eventFields.set(proto, fields);
  }
  return fields;
}

function syntheticEvent(native, type) {
  const event = new SyntheticEvent(native, type);
  const fields = fieldsOf(native);
  for (let i = 0; i < fields.length; i++) event[fields[i]] = native[fields[i]];
  const own = Object.keys(native);
  for (let i = 0; i < own.length; i++) {
    const key = own[i];
    if (NOT_COPIED.has(key)) continue;
    const value = native[key];
    if (typeof value !== 'function') event[key] = value;
  }
  return event;
}

function runFormAction(e) {
  const form = /** @type {any} */ (e.target);
  if (form == null || form.tagName !== 'FORM') return;
  if (e.defaultPrevented) return;
  const submitter = /** @type {any} */ (e).submitter;
  const override = submitter && (submitter._compatAction || submitter.hasAttribute('formaction'));
  const action = (override ? submitter : form)._compatAction;
  if (typeof action !== 'function' || formActionRunner === null) return;
  e.preventDefault();
  let data;
  try { data = new FormData(form, override ? null : submitter); } catch { data = new FormData(form); }
  formActionRunner(form, action, data);
}


// Each host points into its rendered list. Those links follow the React
// tree, including when the next host is in a different DOM container.
export const hostKey = Symbol('what-react.events');
const installed = new WeakMap();
const registrations = new Map();
const eventProps = new Map();
const passive = new Set(['touchstart', 'touchmove', 'wheel']);
const targetOnly = new Set(('beforetoggle cancel close error invalid load scroll scrollend toggle ' +
  'abort canplay canplaythrough durationchange emptied encrypted ended loadeddata loadedmetadata loadstart pause play playing progress ratechange resize seeked seeking stalled suspend timeupdate volumechange waiting').split(' '));
const mouseMove = ['onMouseLeave', 'onMouseEnter', 'mouseleave', 'mouseenter'];
const pointerMove = ['onPointerLeave', 'onPointerEnter', 'pointerleave', 'pointerenter'];
const movement = {
  __proto__: null,
  mouseout: mouseMove,
  mouseover: mouseMove,
  pointerout: pointerMove,
  pointerover: pointerMove,
};
const aliases = { __proto__: null, doubleclick: 'dblclick', focus: 'focusin', blur: 'focusout' };
const syntheticTypes = { __proto__: null, focusin: 'focus', focusout: 'blur' };

function scopeOf(root) {
  return root._eventScope ?? (root._eventScope = { containers: new Map(), types: new Set() });
}

// Resolve lazily for ordinary hosts, so a subtree with no events only marks
// ownership. A portal starts another route in the same logical scope.
function routeOf(node) {
  if (node._eventRoute !== undefined) return node._eventRoute;
  if (node._in != null) {
    const parent = routeOf(node._in);
    if (parent.container !== null || node.kind !== KIND_ELEMENT) return node._eventRoute = parent;
    return node._eventRoute = hostBoundary(node, parent);
  }
  const scope = scopeOf(node);
  const endParent = node.end?.parentNode;
  const container = node.container ?? (endParent?.nodeType === 11 && !endParent.host ? null : endParent) ?? null;
  const route = node._eventRoute = { container, scope, parent: null };
  if (node.kind === KIND_ELEMENT) return node._eventRoute = hostBoundary(node, route);
  if (container !== null) addContainer(scope, container);
  return route;
}

function hostBoundary(node, parent) {
  addContainer(parent.scope, node.dom);
  return { container: node.dom, scope: parent.scope, parent };
}

export function registerEventHost(node) {
  node.dom[hostKey] = node;
  // Markerless islands are built in a fragment that will be emptied into the
  // native page. Their top-level hosts delegate for their respective branches.
  if (node._in == null || node._in._top === true) routeOf(node);
}

export function forgetHost(el) {
  const node = el[hostKey];
  if (node === undefined) return;
  const route = node._eventRoute;
  if (route?.container === el) removeContainer(route.scope, el);
  el[hostKey] = undefined;
  const direct = el._compatDirectEvents;
  if (direct !== undefined) {
    for (const type of direct) el.removeEventListener(type, dispatchDirect);
    el._compatDirectEvents = undefined;
  }
}

export function registerPortal(node) {
  const parent = node._in == null ? { scope: scopeOf(node), parent: null, container: null } : routeOf(node._in);
  node._eventRoute = { container: node.container, scope: parent.scope, parent };
  addContainer(parent.scope, node.container);
}

export function unregisterPortal(node) {
  const route = node._eventRoute;
  if (route === undefined) return;
  removeContainer(route.scope, route.container);
  node._eventRoute = undefined;
}

function addContainer(scope, container) {
  const count = scope.containers.get(container) ?? 0;
  scope.containers.set(container, count + 1);
  if (count === 0) for (const type of scope.types) install(container, type);
}

function removeContainer(scope, container) {
  const count = scope.containers.get(container);
  if (count === 1) scope.containers.delete(container);
  else scope.containers.set(container, count - 1);
}

function listen(scope, type) {
  if (scope.types.has(type)) return;
  scope.types.add(type);
  for (const container of scope.containers.keys()) install(container, type);
}

function install(container, type) {
  let types = installed.get(container);
  if (types === undefined) installed.set(container, types = new Set());
  if (types.has(type)) return;
  types.add(type);
  const isPassive = passive.has(type);
  container.addEventListener(type, dispatchCapture, { capture: true, passive: isPassive });
  if (!targetOnly.has(type)) container.addEventListener(type, dispatchBubble, { passive: isPassive });
}

const changeTypes = ['input', 'change', 'click'];

export function listenForChange(el) {
  const node = el[hostKey];
  if (node === undefined) return;
  const { scope } = routeOf(node);
  for (const type of changeTypes) listen(scope, type);
}

export function listenForSubmit(el) {
  const node = el[hostKey];
  if (node !== undefined) listen(routeOf(node).scope, 'submit');
}

function registrationOf(name) {
  let reg = registrations.get(name);
  if (reg !== undefined) return reg;
  const capture = name.endsWith('Capture') && name !== 'onGotPointerCapture' && name !== 'onLostPointerCapture';
  const prop = capture ? name.slice(0, -7) : name;
  const type = prop.slice(2).toLowerCase();
  const move = /^(mouse|pointer)(enter|leave)$/.exec(type);
  if (move !== null) reg = { types: [move[1] + 'out', move[1] + 'over'], direct: null };
  else if (type === 'change') reg = { types: changeTypes, direct: null };
  else {
    const nativeType = aliases[type] ?? type;
    let props = eventProps.get(nativeType);
    if (props === undefined) eventProps.set(nativeType, props = new Set());
    props.add(prop);
    reg = { types: [nativeType], direct: !capture && targetOnly.has(nativeType) ? nativeType : null };
  }
  registrations.set(name, reg);
  return reg;
}

export function setEvent(el, name, value) {
  const node = el[hostKey];
  if (node === undefined || typeof value !== 'function') return;
  const { types, direct } = registrationOf(name);
  const { scope } = routeOf(node);
  for (let i = 0; i < types.length; i++) listen(scope, types[i]);
  if (direct !== null) {
    const events = el._compatDirectEvents ?? (el._compatDirectEvents = new Set());
    if (events.has(direct)) return;
    events.add(direct);
    el.addEventListener(direct, dispatchDirect);
  }
}

// An inner root can stand in an outer root's host. Continue up the native
// path to that host for the outer root. A portal already visits the hosts
// of its own tree, so ancestor containers in that tree skip this dispatch.
function targetAt(target, container) {
  for (let el = target; el != null; el = el.parentNode) {
    const host = el[hostKey];
    if (host !== undefined) {
      const route = routeOf(host);
      if (route.container === container) return host;
      for (let parent = route.parent; parent !== null; parent = parent.parent) {
        if (parent.container === container) return null;
      }
    }
    if (el === container) break;
  }
  return null;
}

function hostPath(node) {
  const path = [];
  for (let host = node; host != null; host = host._in) if (host.kind === KIND_ELEMENT) path.push(host);
  return path;
}

function collect(queue, path, name, reverse, count = path.length) {
  for (let i = 0; i < count; i++) {
    const host = path[reverse ? count - i - 1 : i];
    const handler = host.vnode.props?.[name];
    if (typeof handler === 'function') queue.push({ handler, el: host.dom, down: reverse });
  }
}

// Native What's delegated handlers on the path of an event a root's listener
// dispatches, once mixed.js installs what-core's _delegatedWalk: they run
// where they stand on the path, between React's (run), so a native element
// inside a React component runs before it and can stop it, as one around a
// React component runs after it. Null in a page with no native code.
/** @type {((e: Event, container: EventTarget, change: boolean) => NativeWalk | null) | null} */
let nativeWalk = null;

/** @internal mixed.js */
export function _setNativeWalk(fn) {
  nativeWalk = fn;
}

function reportHandlerError(error, el) {
  const win = el.ownerDocument?.defaultView;
  if (typeof win?.reportError === 'function') win.reportError(error);
  else if (win == null || win.dispatchEvent(new win.ErrorEvent('error', {
    error, message: String(error?.message ?? error), cancelable: true,
  }))) console.error(error);
}

/** @typedef {(node: EventTarget | null) => boolean} NativeWalk */

// `natives` (nativeWalk): the native handlers on the event's path, which run
// before a bubbling handler of an element above them.
/** @param {any[]} queue @param {any} event @param {NativeWalk | null} [natives] */
function run(queue, event, natives = null) {
  let last = null;
  for (const { handler, el, down } of queue) {
    // Between onChangeCapture and onChange on the same target, React lets
    // the second handler run even if the first stopped propagation.
    if ((el !== last && event.isPropagationStopped()) || (natives !== null && !down && natives(el))) break;
    event.currentTarget = el;
    try { handler(event); }
    catch (error) { reportHandlerError(error, el); }
    finally { event.currentTarget = null; }
    last = el;
  }
}

/** @param {any} e @param {any[]} path @param {boolean} capture @param {NativeWalk | null} [natives] */
function dispatchSimple(e, path, capture, natives = null) {
  const props = eventProps.get(e.type);
  if (props === undefined || (e.type === 'click' && e.button === 2)) return;
  const count = !capture && targetOnly.has(e.type) ? 1 : path.length;
  const queue = [];
  for (const prop of props) collect(queue, path, capture ? prop + 'Capture' : prop, capture, count);
  if (queue.length > 0) run(queue, syntheticEvent(e, syntheticTypes[e.type] ?? e.type), natives);
}

// Native onChange hears `input` and `change` both: its handlers run here only
// where this container hears both (React's onChange listens for them together).
function nativeChanges(e, container) {
  return nativeWalk === null || (e.type !== 'input' && e.type !== 'change') || !installed.get(container)?.has('change') ? null : nativeWalk(e, container, true);
}

function relatedHost(target, scope) {
  for (let el = target; el != null; el = el.parentNode) {
    const host = el[hostKey];
    if (host !== undefined) return routeOf(host).scope === scope ? host : null;
  }
  return null;
}

function prepareMovement(e, path) {
  const movementProps = movement[e.type];
  if (movementProps === undefined) return null;
  const scope = routeOf(path[0]).scope;
  const other = relatedHost(e.relatedTarget, scope);
  const exiting = e.type.endsWith('out');
  // An out/leave already describes both sides of a move within this tree.
  if (!exiting && other !== null) return null;
  const leavePath = exiting ? path : [];
  const enterPath = exiting ? hostPath(other) : path;
  let leaves = leavePath.length;
  let enters = enterPath.length;
  while (leaves > 0 && enters > 0 && leavePath[leaves - 1] === enterPath[enters - 1]) {
    leaves--;
    enters--;
  }
  const [leaveProp, enterProp, leaveType, enterType] = movementProps;
  const leave = [];
  const enter = [];
  collect(leave, leavePath, leaveProp, false, leaves);
  collect(enter, enterPath, enterProp, true, enters);
  const win = path[0].dom.ownerDocument.defaultView;
  const from = leavePath[0]?.dom ?? win;
  const to = enterPath[0]?.dom ?? win;
  return () => {
    if (leave.length > 0) run(leave, Object.assign(syntheticEvent(e, leaveType), { target: from, relatedTarget: to }));
    if (enter.length > 0) run(enter, Object.assign(syntheticEvent(e, enterType), { target: to, relatedTarget: from }));
  };
}

const restorePending = new WeakSet();

function restoreAfterNativeStop(e, field) {
  restorePending.add(e);
  queueMicrotask(() => {
    if (!restorePending.has(e)) return;
    const restore = () => {
      if (!restorePending.delete(e)) return;
      _restore(field);
    };
    if (e.eventPhase === 0 || e.cancelBubble) restore();
    else setTimeout(restore, 0);
  });
}

function controlledTarget(e, host) {
  const el = host.dom;
  if (e.target !== el || el._compatControlled !== true) return null;
  const expected = changeEventFor(el);
  return e.type === expected || (expected === 'input' && e.type === 'change') ? el : null;
}

/** @this {Node} */
function dispatchCapture(e) {
  const host = targetAt(e.target, this);
  if (host === null) return;
  const field = controlledTarget(e, host);
  if (field !== null) restoreAfterNativeStop(e, field);
  dispatchSimple(e, hostPath(host), true);
  if (e.cancelBubble && e.type === 'submit' && e.target === host.dom) runFormAction(e);
}

/** @this {Node} */
function dispatchBubble(e) {
  const natives = nativeWalk === null ? null : nativeWalk(e, this, false);
  const host = targetAt(e.target, this);
  if (host === null) {
    if (natives !== null) natives(null);
    nativeChanges(e, this)?.(null);
    return;
  }
  const path = hostPath(host);
  const field = controlledTarget(e, host);
  const change = [];
  const ownTarget = e.target === host.dom;
  if (changeTypes.includes(e.type) && (ownTarget || e.target?.[hostKey] === undefined) && isReactChange(e, ownTarget)) {
    collect(change, path, 'onChangeCapture', true);
    collect(change, path, 'onChange', false);
  }
  const move = prepareMovement(e, path);
  try {
    dispatchSimple(e, path, false, natives);
    if (natives !== null) natives(null);
    const changes = nativeChanges(e, this);
    if (change.length > 0) run(change, syntheticEvent(e, 'change'), changes);
    if (changes !== null) changes(null);
    if (move !== null) move();
    if (e.type === 'submit' && e.target === host.dom) runFormAction(e);
  } finally {
    if (field !== null) {
      restorePending.delete(e);
      _restore(field);
    }
  }
}

/** @this {Node} */
function dispatchDirect(e) {
  if (e.target !== this) return;
  const host = this[hostKey];
  if (host !== undefined) dispatchSimple(e, [host], false);
}
