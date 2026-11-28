// A page with a react-three-fiber <Canvas> (WebGL) inside a DOM context
// provider whose value a DOM button changes: the value crosses into the
// renderer's own root (its-fine), a useFrame callback counts frames, and a
// click on the scene's mesh sets state in the scene. reconciler-packages.mjs
// builds it with React and with what-react and reads the canvas's pixels in
// Chromium.
import React, { createContext, useContext, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Canvas, useFrame, useThree } from '@react-three/fiber';

const h = React.createElement;
const Color = createContext('#0000ff');
window.frames = 0;

function Plane() {
  const color = useContext(Color);
  const [clicked, setClicked] = useState(false);
  const mesh = useRef(null);
  const camera = useThree((state) => state.camera);
  window.cameraZ = camera.position.z;
  useFrame(() => {
    window.frames++;
    window.meshIsObject = mesh.current != null && mesh.current.isMesh === true;
  });
  return h('mesh', { ref: mesh, onClick: () => setClicked(true) },
    h('planeGeometry', { args: [40, 40] }),
    h('meshBasicMaterial', { color: clicked ? '#ffffff' : color }));
}

function App() {
  const [color, setColor] = useState('#ff0000');
  return h(Color.Provider, { value: color },
    h('button', { id: 'green', onClick: () => setColor('#00ff00') }, 'green'),
    h('div', { id: 'scene', style: { width: '200px', height: '200px' } },
      h(Canvas, { gl: { preserveDrawingBuffer: true, antialias: false }, flat: true, linear: true }, h(Plane))));
}

createRoot(document.getElementById('app')).render(h(App));
