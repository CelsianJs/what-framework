// Standalone SSR carries the leading marker with the path. Common JSX
// depths use a number, without creating a path object per array child.
export function pushId(id, count, index) {
  const width = 32 - Math.clz32(count);
  if (typeof id === 'number') {
    const length = 31 - Math.clz32(id);
    const marker = 1 << length;
    if (length + width <= 30) return (id ^ marker) | ((index + 1) << length) | (marker << width);
  }
  const bits = BigInt(id);
  const length = BigInt(bits.toString(2).length - 1);
  const marker = 1n << length;
  return (bits ^ marker) | (BigInt(index + 1) << length) | (marker << BigInt(width));
}

function treeBits(id) {
  return typeof id === 'number' ? id ^ (1 << (31 - Math.clz32(id))) : id ^ (1n << BigInt(id.toString(2).length - 1));
}

// Switch from the standalone renderer's compact counter to the mixed
// renderer's cursor without changing the ids of React slots.
export function mixedTreeId(path, prefix) {
  const length = typeof path === 'number' ? 31 - Math.clz32(path) : path.toString(2).length - 1;
  return { prefix, length: BigInt(length), bits: BigInt(treeBits(path)) };
}

const componentIds = new WeakMap();

export function serverId(inst) {
  const path = inst._treeId;
  if (path === undefined) return '';
  const local = componentIds.get(inst) ?? 0;
  componentIds.set(inst, local + 1);
  return '_' + inst._idPrefix + 'R_' + treeBits(path).toString(32) + (local === 0 ? '' : 'H' + local.toString(32)) + '_';
}

export function afterServerComponent(id, inst) {
  return componentIds.has(inst) ? pushId(id, 1, 0) : id;
}
