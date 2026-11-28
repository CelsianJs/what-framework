// A React file: components Libraries.jsx places.
import { useState } from 'react';
import { Frame } from './Frame.jsx';
import { LateCard } from './LateCard.jsx';

// Bare SVG, drawn in an <svg> written in another file.
export function Bars() {
  return <g id="bars"><rect id="bar" width="10" height="20" /></g>;
}

// React elements handed to a native component that renders the <svg>.
export function FramedBars() {
  return <Frame id="frame2"><g id="bars2"><path id="path2" d="M0 0h10v10z" /></g></Frame>;
}

// Rows with state, which a native component places itself.
function Row({ id, label }) {
  const [c, setC] = useState(0);
  return (
    <li data-row={id}>
      <button onClick={() => setC(c + 1)}>{c}</button>
      <input defaultValue={id} />
      <i>{label}</i>
    </li>
  );
}
export const keyedRows = (order) => order.map((id) => <Row key={id} id={id} label={id + order.length} />);

// A native component that gets props on a later render.
export function Later() {
  const [more, setMore] = useState(false);
  return (
    <div>
      <button id="late-more" onClick={() => setMore(true)}>more</button>
      {more ? <LateCard title="late" footer={<em id="late-foot">foot</em>} /> : <LateCard />}
    </div>
  );
}
