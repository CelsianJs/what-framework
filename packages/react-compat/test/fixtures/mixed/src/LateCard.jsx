// A native component whose React parent passes it props on a later render.
import { signal } from 'what-framework';

export function LateCard(props) {
  const clicks = signal(0);
  return (
    <article id="late-card" title={props.title} onClick={() => clicks(clicks() + 1)}>
      <h3 id="late-title">{props.title}</h3>
      <span id="late-clicks">{clicks()}</span>
      {props.footer}
    </article>
  );
}
