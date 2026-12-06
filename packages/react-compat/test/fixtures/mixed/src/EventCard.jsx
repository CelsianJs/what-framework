// A React file: a clickable card around native content, as a React
// package's card or list row would be (EventLeaf.jsx is native).
import { useState } from 'react';
import { EventLeaf } from './EventLeaf.jsx';

export function EventCard() {
  const [opened, setOpened] = useState(0);
  return (
    <div id="ev-card" onClick={() => { (globalThis.evLog ??= []).push('react card'); setOpened(opened + 1); }}>
      <EventLeaf />
      <i id="ev-opened">{opened}</i>
    </div>
  );
}
