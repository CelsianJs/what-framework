// A list contributes a slot to the high end of the path. A component that
// calls useId reserves its own path before rendering its children.
/** @typedef {{ prefix: string, bits: bigint, length: bigint, island?: string }} TreeId */
/** @type {TreeId | null} */
export let tree = null;

/** @returns {TreeId} */
export function idRoot(prefix, /** @type {string | undefined} */ island = undefined) {
  return { prefix, bits: 0n, length: 0n, island };
}

export function idChild(parent, count, index) {
  return parent === null ? null : {
    prefix: parent.prefix,
    island: parent.island,
    bits: parent.bits | (BigInt(index + 1) << parent.length),
    length: parent.length + BigInt(32 - Math.clz32(count)),
  };
}

export function withTree(path, fn) {
  const previous = tree;
  tree = path;
  try {
    return fn();
  } finally {
    tree = previous;
  }
}

const componentIds = new WeakMap();

export function treeId(inst) {
  if (tree === null) return '';
  const local = componentIds.get(inst) ?? 0;
  componentIds.set(inst, local + 1);
  return '_' + tree.prefix + 'R_' + (tree.island === undefined ? '' : tree.island + '_') + tree.bits.toString(32) + (local === 0 ? '' : 'H' + local.toString(32)) + '_';
}

export function afterComponent(path, inst) {
  return componentIds.has(inst) ? idChild(path, 1, 0) : path;
}

/**
 * The path behind which the `index`th slot of a native component at `path`
 * (the React elements it was handed: server.js nativeComponent, mixed.js
 * createLeaf) numbers what it holds: apart from the component's other slots
 * and from what is around it, as a <noscript>'s content is (server.js).
 */
export function slotTree(path, index) {
  return path === null ? null : { ...path, prefix: path.prefix + 'S' + index.toString(32) + '-' };
}

const childPaths = new WeakMap();

export function recordList(value, flat) {
  if (tree === null || !Array.isArray(value)) return flat;
  const paths = [];
  for (let i = 0; i < value.length; i++) {
    if (Array.isArray(value[i])) collectPaths(value[i], [value.length, i], paths);
    else paths.push([value.length, i]);
  }
  childPaths.set(flat, paths);
  return flat;
}

function collectPaths(list, path, paths) {
  for (let i = 0; i < list.length; i++) {
    const child = path.concat(list.length, i);
    if (Array.isArray(list[i])) collectPaths(list[i], child, paths);
    else paths.push(child);
  }
}

export function listPath(path, flat, index) {
  const slots = childPaths.get(flat)?.[index];
  if (slots !== undefined) {
    for (let i = 0; i < slots.length; i += 2) path = idChild(path, slots[i], slots[i + 1]);
  }
  return path;
}
