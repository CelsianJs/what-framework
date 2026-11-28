// A native What file that makes React components with React packages, and
// hands React packages its own components and JSX (MIXED.md): a styled
// component, Emotion's styled, a native component as react-markdown's <a> and
// as react-window's row, JSX for react-hot-toast from a native handler. It
// also places React elements a React file made (a keyed list) and React
// components that draw bare SVG in an <svg> another file renders.
import { signal, onMount } from 'what-framework';
import styled, { ThemeProvider } from 'styled-components';
import emotionStyled from '@emotion/styled';
import Markdown from 'react-markdown';
import { List } from 'react-window';
import toast, { Toaster } from 'react-hot-toast';
import { Frame } from './Frame.jsx';
import { Bars, FramedBars, keyedRows, Later } from './parts.jsx';

const Button = styled.button`padding: 2px; color: ${(p) => p.theme.main};`;
const Big = styled(Button)`font-size: 20px;`;
const Pill = emotionStyled('span')({ color: 'rgb(0, 0, 200)' });

const theme = signal('rgb(200, 0, 0)');
const presses = signal(0);
const source = signal('[one](#one) and [two](#two)');
const order = signal(['a', 'b']);
const count = signal(100);
const hooks = typeof window !== 'undefined' ? window : {};
hooks.libs = { theme, source, order, count };

// A native component with state of its own, as react-markdown's <a>.
function Link(props) {
  const hits = signal(0);
  return <a class="md-link" href={props.href} onClick={(e) => { e.preventDefault(); hits(hits() + 1); }}>{props.children}:{hits()}</a>;
}

// A native row for react-window.
function Row(props) {
  const marked = signal(false);
  return <div class="rw-row" data-index={props.index} onClick={() => marked(!marked())}>row {props.index}{marked() ? ' marked' : ''}</div>;
}

function Count() {
  const n = signal(0);
  return <button id="toast-count" onClick={() => n(n() + 1)}>count {n()}</button>;
}

export function Libraries() {
  // react-window reads the document while it renders: it renders in the
  // browser, once the page is there.
  const mounted = signal(false);
  onMount(() => mounted(true));
  return (
    <section id="libs">
      <ThemeProvider theme={{ main: theme() }}>
        <Button id="sc-btn" onClick={() => presses(presses() + 1)}>press {presses()}</Button>
        <Big id="sc-big">big</Big>
      </ThemeProvider>
      <Pill id="em-pill">pill</Pill>
      <div id="md"><Markdown components={{ a: Link }}>{source()}</Markdown></div>
      {mounted() ? <List id="rw" rowComponent={Row} rowCount={count()} rowHeight={20} rowProps={{}} style={{ height: 100, width: 200 }} /> : null}
      <Toaster />
      <button id="toast-show" onClick={() => toast.custom(() => <b id="toast-jsx">custom <Count /></b>, { duration: 60000 })}>toast</button>
      <Frame id="frame"><Bars /></Frame>
      <FramedBars />
      <ul id="rows">{keyedRows(order())}</ul>
      <Later />
    </section>
  );
}
