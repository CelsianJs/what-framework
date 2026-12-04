// Kept out of the latency fixture. The client asks for the same keyed rows
// in reverse order, as the runtime's hydration-keyed-matrix tests do.
import { signal, Suspense } from 'what-framework';

export function Drafts(props) {
  const rows = signal(props.rows);
  const selected = signal('');
  return <Suspense fallback={<p>Loading drafts</p>}>
    <ul>{() => rows().map((row) => <li key={row.id} data-row={row.id}>
      <label>{row.label}<input /></label>
      <button type="button" aria-pressed={selected() === row.id} onClick={() => selected(row.id)}>Select</button>
    </li>)}</ul>
  </Suspense>;
}
