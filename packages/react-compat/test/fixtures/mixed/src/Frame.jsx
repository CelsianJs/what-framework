// A native component that renders the <svg> its children draw in.
export function Frame(props) {
  return <svg id={props.id} width="40" height="40">{props.children}</svg>;
}
