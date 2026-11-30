// react-three-fiber through @react-three/test-renderer: a scene graph with
// state, a useFrame callback, a ref to a three.js object, a list that
// changes, and Suspense content that hides and shows.
import assert from 'node:assert/strict';
import React, { useRef, useState, Suspense, createContext, useContext } from 'react';
import { useFrame, useThree } from '@react-three/fiber';
import ReactThreeTestRenderer from '@react-three/test-renderer';

const h = React.createElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

export async function run(check) {
  await check('react-three-fiber scene with state and useFrame', async () => {
    let setColor;
    let meshRef;
    let frames = 0;
    function Box({ position }) {
      const ref = useRef(null);
      meshRef = ref;
      const [hovered, setHovered] = useState(false);
      const [color, set] = useState('orange');
      setColor = set;
      useFrame((state, delta) => {
        frames++;
        ref.current.rotation.x += delta;
      });
      return h('mesh', { ref, position, scale: hovered ? 1.5 : 1, onPointerOver: () => setHovered(true), onPointerOut: () => setHovered(false) },
        h('boxGeometry', { args: [1, 1, 1] }),
        h('meshStandardMaterial', { color }));
    }
    const renderer = await ReactThreeTestRenderer.create(h('group', { name: 'root' }, h(Box, { position: [1, 2, 3] })));
    const group = renderer.scene.children[0];
    assert.equal(group.type, 'Group');
    const mesh = group.children[0];
    assert.equal(mesh.type, 'Mesh');
    assert.deepEqual(mesh.instance.position.toArray(), [1, 2, 3]);
    assert.equal(meshRef.current, mesh.instance, 'the ref is the three.js object');
    assert.equal(mesh.instance.geometry.type, 'BoxGeometry');
    assert.equal(mesh.instance.material.color.getHexString(), 'ffa500');

    await ReactThreeTestRenderer.act(async () => setColor('red'));
    assert.equal(mesh.instance.material.color.getHexString(), 'ff0000');

    await renderer.fireEvent(mesh, 'onPointerOver');
    assert.equal(mesh.instance.scale.x, 1.5);

    await ReactThreeTestRenderer.act(async () => renderer.advanceFrames(3, 0.5));
    assert.equal(frames, 3);
    assert.equal(mesh.instance.rotation.x, 1.5);

    await renderer.update(h('group', { name: 'root' }, h(Box, { position: [4, 5, 6] }), h('pointLight', { intensity: 2 })));
    assert.deepEqual(mesh.instance.position.toArray(), [4, 5, 6], 'the same object, updated');
    assert.equal(renderer.scene.children[0].children.length, 2);
    assert.equal(renderer.scene.children[0].children[1].type, 'PointLight');

    await renderer.unmount();
    assert.equal(renderer.scene.children.length, 0);
  });

  await check('react-three-fiber list, context and useThree', async () => {
    const Theme = createContext('none');
    let setItems;
    function Item({ name }) {
      const theme = useContext(Theme);
      const size = useThree((state) => state.size);
      return h('mesh', { name: `${name}:${theme}:${size.width}` });
    }
    function Scene() {
      const [items, set] = useState(['a', 'b', 'c']);
      setItems = set;
      return h(Theme.Provider, { value: 'dark' }, h('group', null, items.map((name) => h(Item, { key: name, name }))));
    }
    const renderer = await ReactThreeTestRenderer.create(h(Scene), { width: 300, height: 200 });
    const names = () => renderer.scene.children[0].children.map((c) => c.instance.name);
    assert.deepEqual(names(), ['a:dark:300', 'b:dark:300', 'c:dark:300']);
    await ReactThreeTestRenderer.act(async () => setItems(['c', 'a', 'd']));
    assert.deepEqual(names(), ['c:dark:300', 'a:dark:300', 'd:dark:300']);
    await renderer.unmount();
  });

  await check('react-three-fiber Suspense hides and shows', async () => {
    let resolve;
    let promise = new Promise((r) => { resolve = r; });
    let ready = false;
    let setLabel;
    function Model() {
      if (!ready) throw promise;
      return h('mesh', { name: 'model' });
    }
    function Scene() {
      const [label, set] = useState('one');
      setLabel = set;
      return h(Suspense, { fallback: h('mesh', { name: 'loading' }) }, h('mesh', { name: label }), h(Model));
    }
    const renderer = await ReactThreeTestRenderer.create(h(Scene));
    const visible = () => renderer.scene.children.filter((c) => c.instance.visible).map((c) => c.instance.name);
    assert.deepEqual(visible(), ['loading']);
    await ReactThreeTestRenderer.act(async () => { ready = true; resolve(); await promise; });
    assert.deepEqual(visible(), ['one', 'model']);
    ready = false;
    promise = new Promise((r) => { resolve = r; });
    await ReactThreeTestRenderer.act(async () => setLabel('two'));
    assert.deepEqual(visible(), ['loading'], 'content that was shown is hidden behind the fallback');
    // Kept, hidden. (React keeps it as it was, 'one'; what-react as the update rendered it, REACT-COMPAT.md.)
    assert.ok(renderer.scene.children.some((c) => /^(one|two)$/.test(c.instance.name) && !c.instance.visible), 'and kept');
    await ReactThreeTestRenderer.act(async () => { ready = true; resolve(); await promise; });
    assert.deepEqual(visible(), ['two', 'model']);
    await renderer.unmount();
  });
}
