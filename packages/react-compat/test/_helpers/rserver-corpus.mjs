export function idsScene(R) {
  const h = R.createElement;
  function Field() {
    return h('input', { 'aria-describedby': R.useId(), id: R.useId() });
  }
  function Nested() {
    return h('section', { id: R.useId() }, h(Field));
  }
  return h('main', null, [h(Nested, { key: 'nested' }), null, [h(Field, { key: 'a' }), h(Field, { key: 'b' })]]);
}

export function markupScene(R) {
  const h = R.createElement;
  return h('article', null, h('p', { className: 'x', title: "\"<&'", style: { marginTop: 4 } }, 'a', 2, '&'),
    h('select', { defaultValue: 'two' }, h('option', { value: 'one' }, 'One'), h('option', { value: 'two' }, 'Two')),
    h(R.Suspense, { fallback: 'wait' }, idsScene(R)));
}

export function resourceScene(R, hints) {
  const h = R.createElement;
  hints.preconnect('https://origin.test');
  hints.prefetchDNS('https://other.test');
  hints.preload('/font.woff2', { as: 'font' });
  hints.preloadModule('/module.js');
  hints.preinit('/preinit.css', { as: 'style' });
  hints.preinitModule('/module-init.js');
  return h('main', null,
    h('title', null, 'Example'), h('meta', { name: 'description', content: 'info' }),
    h('style', { href: '/inline', precedence: 'component' }, 'a{color:red}'),
    h('link', { rel: 'stylesheet', href: '/theme.css', precedence: 'component' }),
    h('script', { async: true, src: '/widget.js' }), h('img', { src: '/image.png', alt: 'photo' }));
}

// React 19.2's <Activity>: a server render leaves hidden content out (the
// browser renders it, hidden) and a hydratable one marks the shown content.
export function activityScene(R) {
  const h = R.createElement;
  function Tab({ name }) {
    return h('b', { id: R.useId() }, name);
  }
  return h('div', null, 'x', h(R.Activity, { mode: 'hidden' }, h(Tab, { name: 'secret' })), 'y',
    h(R.Activity, { mode: 'visible' }, h(Tab, { name: 'shown' }), 'text'), h(Tab, { name: 'after' }));
}

// A whole document: only a stream writes its doctype.
export function documentScene(R) {
  return R.createElement('html', null, R.createElement('body', null, 'hi'));
}
