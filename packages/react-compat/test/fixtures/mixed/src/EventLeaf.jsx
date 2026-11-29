// A native What file inside a React card (EventCard.jsx): its handlers run
// before the card's, and the one that stops the click keeps the card shut.
const log = (s) => (globalThis.evLog ??= []).push(s);

export function EventLeaf() {
  return (
    <span id="ev-box" onClick={() => log('native box')}>
      <button id="ev-stop" onClick={(e) => { log('native stop'); e.stopPropagation(); }}>stop</button>
      <button id="ev-go" onClick={() => log('native go')}>go</button>
    </span>
  );
}
