import { _setProfiler, layoutQueue, KIND_COMPONENT } from './runtime.js';

const profilers = new WeakMap();
const durations = new WeakMap();
/** @type {{ nested: number } | null} */
let frame = null;
let installed = false;

function queue(inst, info, start) {
  if (info.pending) return;
  info.pending = true;
  info.start = start;
  info.duration = 0;
  layoutQueue.push({
    inst,
    slot: {},
    fn() {
      info.pending = false;
      const phase = info.mounted ? 'update' : 'mount';
      info.mounted = true;
      info.onRender?.(info.id, phase, info.duration, baseDuration(inst), info.start, performance.now());
    },
  });
}

function baseDuration(inst) {
  return (durations.get(inst) ?? 0) + childrenDuration(inst.rendered);
}

function childrenDuration(children) {
  let total = 0;
  for (const rn of children) {
    if (rn.kind === KIND_COMPONENT) total += baseDuration(rn.inst);
    else if (rn.children != null) total += childrenDuration(rn.children);
  }
  return total;
}

function profileRender(inst, render, parentDom, before, mounting) {
  let profile = inst;
  while (profile != null && !profilers.has(profile)) profile = profile.parent;
  if (profile == null) return render(inst, parentDom, before, mounting);
  const began = performance.now();
  const previous = frame;
  const timing = { nested: 0 };
  frame = timing;
  try {
    return render(inst, parentDom, before, mounting);
  } finally {
    const elapsed = performance.now() - began;
    frame = previous;
    if (previous !== null) previous.nested += elapsed;
    const own = Math.max(0, elapsed - timing.nested);
    durations.set(inst, own);
    for (let owner = profile; owner != null; owner = owner.parent) {
      const info = profilers.get(owner);
      if (info === undefined) continue;
      queue(owner, info, began);
      info.duration += own;
    }
  }
}

export function profile(inst, props) {
  if (inst == null || inst._server) return;
  let info = profilers.get(inst);
  if (info === undefined) {
    info = { id: props.id, onRender: props.onRender, pending: false, mounted: false, start: 0, duration: 0 };
    profilers.set(inst, info);
    if (!installed) {
      installed = true;
      _setProfiler((render) => (inst, parentDom, before, mounting) => profileRender(inst, render, parentDom, before, mounting));
    }
    queue(inst, info, performance.now());
  }
  info.id = props.id;
  info.onRender = props.onRender;
}
