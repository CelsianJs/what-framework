// What docs search. The nav's "Search docs… /" button, `/` and Cmd/Ctrl+K open
// a modal; Esc closes, arrows and Enter move and open.
//
// It searches the docs on Headband (index `what-docs`, see
// ../search/config.mjs): titles, headings, prose and code, typo tolerant, down
// to the heading a match is under. The site's own /search-index.json is the
// fallback, and it answers at once while Headband's answer is on its way. The
// local results stay when this build has no search key, on an error, on a
// timeout (3.5 s, one retry) and on zero hits.
//
// The list only ever shows an answer for exactly what is in the box. Each
// Headband answer carries the query it was for, and it is dropped unless the
// box still holds that query, so hits for an earlier query never stay on
// screen while the reader keeps typing, and Enter never opens one.
//
// The build (../search/build-step.mjs) writes this file to /docs/search.js with
// its config inlined at the marker below. Plain script, no dependencies.
(function (root) {
  'use strict';

  var CONFIG = /*@what-docs-search-config*/null;

  /** One attempt's limit. Headband retries a search on its other box within about 3.1 s. */
  var TIMEOUT_MS = 3500;
  /** A pause in typing before a search is sent. */
  var DEBOUNCE_MS = 90;
  /** At most one warm per this window. */
  var WARM_WINDOW_MS = 10000;
  /** At most one retry per this window, so a failing Headband is not asked twice per keystroke. */
  var RETRY_WINDOW_MS = 1000;
  var LIMIT = 10;
  /** Markers around a matched word. Private-use characters, so no docs text holds them. */
  var HL_PRE = '\uE000';
  var HL_POST = '\uE001';
  var ANCHOR_RE = /^[A-Za-z0-9_-]*$/;

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  // --- Headband: no DOM, so tests run it in Node ----------------------------

  function createHeadband(config, deps) {
    config = config || {};
    deps = deps || {};
    var fetchFn = deps.fetch || (typeof fetch === 'function' ? fetch.bind(root) : null);
    var now = deps.now || function () { return Date.now(); };
    var sleep = deps.sleep || function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
    var random = deps.random || Math.random;
    var pages = config.pages && typeof config.pages === 'object' ? config.pages : {};
    var host = String(config.host || '').replace(/\/+$/, '');
    var key = typeof config.key === 'string' && /^hb_src_\S+$/.test(config.key) ? config.key : '';
    var enabled = !!(key && /^https?:\/\//.test(host) && fetchFn && config.index);
    var lastRetry = -Infinity;
    var lastWarm = -Infinity;

    /** Text with HL_PRE/HL_POST markers as escaped HTML with <mark>. */
    function marked(text) {
      var out = '';
      var hit = false;
      var buf = '';
      function flush() {
        if (buf) out += hit ? '<mark>' + esc(buf) + '</mark>' : esc(buf);
        buf = '';
      }
      for (var i = 0; i < text.length; i++) {
        var ch = text.charAt(i);
        if (ch === HL_PRE) { flush(); hit = true; }
        else if (ch === HL_POST) { flush(); hit = false; }
        else buf += ch;
      }
      flush();
      return out;
    }

    function str(v) {
      return typeof v === 'string' ? v : '';
    }

    /**
     * Headband's hits as results. A hit is used only when the build wrote its
     * page and its anchor is a plain id: the link and the page's label come
     * from the build, never from the index.
     */
    function results(hits) {
      var out = [];
      var seen = {};
      for (var i = 0; i < hits.length; i++) {
        var hit = hits[i] || {};
        var page = str(hit.page);
        var anchor = str(hit.anchor);
        var label = Object.prototype.hasOwnProperty.call(pages, page) ? pages[page] : null;
        var k = page + '#' + anchor;
        if (!label || !ANCHOR_RE.test(anchor) || seen[k]) continue;
        seen[k] = true;
        var formatted = hit._formatted || {};
        var title = str(formatted.title) || str(hit.title) || (anchor ? '' : label[0]);
        if (!title) continue;
        var body = str(formatted.body);
        out.push({
          href: page + (anchor ? '#' + anchor : ''),
          titleHtml: marked(title),
          // A heading names its page; a page names its section.
          label: anchor ? label[0] : label[1],
          snippetHtml: body.indexOf(HL_PRE) !== -1 ? marked(body) : '',
        });
      }
      return out;
    }

    function HeadbandError(message, status, retryAfter) {
      this.message = message;
      this.status = status;
      this.retryAfter = retryAfter;
    }

    function retryable(err) {
      if (!(err instanceof HeadbandError)) return false;
      if (err.status === 0) return true;
      if (err.status !== 502 && err.status !== 503 && err.status !== 504) return false;
      if (err.retryAfter === null || err.retryAfter === undefined) return true;
      var v = String(err.retryAfter).trim();
      return /^\d+$/.test(v) && Number(v) <= 2;
    }

    function attempt(body, retry) {
      var controller = typeof AbortController === 'function' ? new AbortController() : null;
      var timedOut = false;
      var timer = setTimeout(function () {
        timedOut = true;
        if (controller) controller.abort();
      }, TIMEOUT_MS);
      var headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key };
      if (retry) headers['x-hb-retry'] = '1';
      var request = Promise.resolve()
        .then(function () {
          return fetchFn(host + '/v1/search', {
            method: 'POST',
            headers: headers,
            body: JSON.stringify(body),
            signal: controller ? controller.signal : undefined,
          });
        })
        .then(
          function (res) {
            if (!res.ok) throw new HeadbandError('status ' + res.status, res.status, res.headers && res.headers.get ? res.headers.get('retry-after') : null);
            return res.json().catch(function () {
              throw new HeadbandError(timedOut ? 'timeout' : 'unreadable body', timedOut ? 0 : 200, null);
            });
          },
          function () {
            throw new HeadbandError(timedOut ? 'timeout' : 'network', 0, null);
          }
        );
      // A fetch that ignores the abort still loses to the timeout.
      var hardStop;
      var deadline = new Promise(function (_, reject) {
        hardStop = setTimeout(function () { reject(new HeadbandError('timeout', 0, null)); }, TIMEOUT_MS + 50);
      });
      return Promise.race([request, deadline]).then(
        function (v) { clearTimeout(timer); clearTimeout(hardStop); return v; },
        function (e) { clearTimeout(timer); clearTimeout(hardStop); throw e; }
      );
    }

    /** One attempt, and one retry after 100 to 300 ms on a network error, timeout or 502/503/504. */
    function request(body) {
      return attempt(body, false).catch(function (err) {
        var t = now();
        if (!retryable(err) || t - lastRetry < RETRY_WINDOW_MS) throw err;
        lastRetry = t;
        return sleep(100 + random() * 200).then(function () { return attempt(body, true); });
      });
    }

    /**
     * Headband's answer for a query: { query, results } with at least one
     * result, or { query, results: [], reason } when the local search should
     * stay. Resolves, never rejects.
     */
    function search(query) {
      var q = String(query).trim();
      if (!q) return Promise.resolve({ query: q, results: [], reason: 'empty-query' });
      if (!enabled) return Promise.resolve({ query: q, results: [], reason: 'no-client' });
      return request({
        index: config.index,
        q: q,
        limit: LIMIT,
        attributesToRetrieve: ['id', 'page', 'anchor', 'title'],
        attributesToHighlight: ['title', 'body'],
        attributesToCrop: ['body'],
        cropLength: 24,
        highlightPreTag: HL_PRE,
        highlightPostTag: HL_POST,
      }).then(
        function (response) {
          if (!response || !Array.isArray(response.hits)) return { query: q, results: [], reason: 'failed' };
          var out = results(response.hits);
          return out.length ? { query: q, results: out } : { query: q, results: [], reason: 'no-hits' };
        },
        function () {
          return { query: q, results: [], reason: 'failed' };
        }
      );
    }

    /** Wakes the engine behind the index when the box opens. A hint: never throws. */
    function warm() {
      if (!enabled) return;
      var t = now();
      if (t - lastWarm < WARM_WINDOW_MS) return;
      lastWarm = t;
      var auth = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key };
      Promise.resolve()
        .then(function () {
          return fetchFn(host + '/v1/warm', {
            method: 'POST',
            headers: auth,
            body: JSON.stringify({ indexes: [config.index], level: 'focus' }),
          });
        })
        .catch(function () {})
        .then(function () {
          // Caches the search's CORS preflight now, so the first search does not wait for it.
          return fetchFn(host + '/v1/search', { method: 'OPTIONS', headers: auth });
        })
        .catch(function () {});
    }

    return { enabled: enabled, search: search, warm: warm, results: results, marked: marked };
  }

  function resolveSearchScope(doc, loc) {
    var indexMeta = doc && doc.querySelector ? doc.querySelector('meta[name="what-search-index"]') : null;
    var versionMeta = doc && doc.querySelector ? doc.querySelector('meta[name="what-docs-version"]') : null;
    var statusMeta = doc && doc.querySelector ? doc.querySelector('meta[name="what-docs-status"]') : null;
    var explicitIndex = indexMeta ? String(indexMeta.getAttribute('content') || '').trim() : '';
    var pathname = loc && typeof loc.pathname === 'string' ? loc.pathname : '';
    var pathMatch = pathname.match(/^\/v\/(\d+\.\d+)(?:\/|$)/);
    var version = (versionMeta && String(versionMeta.getAttribute('content') || '').trim()) || (pathMatch ? pathMatch[1] : '');
    var status = (statusMeta && String(statusMeta.getAttribute('content') || '').trim()) || '';
    var indexUrl = explicitIndex || (pathMatch ? '/v/' + pathMatch[1] + '/search-index.json' : '/search-index.json');
    var scopedToVersion = indexUrl !== '/search-index.json' || status === 'archived';
    return {
      indexUrl: indexUrl,
      version: version,
      status: status,
      useHeadband: !scopedToVersion,
    };
  }

  if (typeof document === 'undefined') {
    // Node (tests): expose the Headband and scope-resolution helpers.
    root.__whatDocsSearch = { createHeadband: createHeadband, resolveSearchScope: resolveSearchScope, config: CONFIG };
    return;
  }
  if (root.__whatDocsSearch) return;
  root.__whatDocsSearch = true;

  var scope = resolveSearchScope(document, typeof location !== 'undefined' ? location : null);
  var headband = scope.useHeadband ? createHeadband(CONFIG) : createHeadband(null);

  // --- the site's own index: version-scoped local search / fallback ----------

  var INDEX_URL = scope.indexUrl;
  var index = null;
  var loading = null;

  function loadIndex() {
    if (!loading) {
      loading = fetch(INDEX_URL)
        .then(function (r) { return r.ok ? r.json() : []; })
        .catch(function () { return []; })
        .then(function (data) { index = data; return data; });
    }
    return loading;
  }

  // --- styles -------------------------------------------------------------
  var style = document.createElement('style');
  style.textContent = [
    '.ws-panel{position:fixed;inset:0 0 auto;width:calc(100% - 24px);max-width:640px;margin:10vh auto 0;padding:0;background:var(--bg-raised,#222220);color:var(--text,#f0efe8);border:1px solid var(--border,#2e2e2a);border-radius:12px;box-shadow:0 24px 64px rgba(0,0,0,.45);overflow:auto}',
    '.ws-panel::backdrop{background:rgba(0,0,0,.55);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px)}',
    '.ws-input-row{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid var(--border,#2e2e2a)}',
    '.ws-input-row svg{width:18px;height:18px;flex-shrink:0;color:var(--text-muted,#6b6b63)}',
    '.ws-input{flex:1;min-width:0;background:none;border:none;font:inherit;font-size:15px;color:var(--text,#f0efe8)}',
    '.ws-input::placeholder{color:var(--text-muted,#6b6b63)}',
    '.ws-close{font:inherit;font-size:13px;padding:6px 8px;background:transparent;border:1px solid var(--border,#2e2e2a);border-radius:4px;color:inherit;cursor:pointer}',
    '.ws-results{list-style:none;margin:0;padding:8px;max-height:55vh;overflow-y:auto}',
    '.ws-empty{padding:22px 16px;text-align:center;font-size:13.5px;color:var(--text-muted,#6b6b63)}',
    '.ws-item a{display:block;padding:10px 12px;border-radius:8px;text-decoration:none;color:var(--text,#f0efe8)}',
    '.ws-item.selected a,.ws-item a:hover{background:var(--accent-dim,rgba(62,207,142,.12))}',
    '.ws-item-top{display:flex;align-items:baseline;gap:8px}',
    '.ws-item-title{font-size:14px;font-weight:600}',
    '.ws-item-section{font-size:11px;font-weight:600;text-transform:uppercase;letter-spacing:.04em;color:var(--accent,#3ecf8e)}',
    '.ws-item-snippet{margin-top:3px;font-size:12.5px;line-height:1.5;color:var(--text-secondary,#9d9d93);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
    '.ws-item-snippet mark,.ws-item-title mark{background:none;color:var(--accent,#3ecf8e);font-weight:600}',
    '@media (max-width:700px){.ws-panel{margin-top:6vh}.ws-input{font-size:16px}}'
  ].join('\n');
  document.head.appendChild(style);

  // --- modal --------------------------------------------------------------
  var dialog, input, list, opener;
  var selected = 0;
  /** What the list shows: results for `shown.query`, from `shown.source`. */
  var results = [];
  var shown = { query: '', source: '' };
  /** Bumped on every keystroke, open and close. A Headband answer for an older one is dropped. */
  var seq = 0;
  var debounce = null;
  /** The reader moved the selection since the last keystroke: the list then stays as it is. */
  var moved = false;

  function ensureModal() {
    if (dialog) return;
    var placeholder = scope.status === 'archived' && scope.version
      ? 'Search v' + scope.version + ' docs...'
      : 'Search docs...';
    dialog = document.createElement('dialog');
    dialog.className = 'ws-panel';
    dialog.setAttribute('aria-label', 'Search docs');
    dialog.innerHTML =
      '<div class="ws-input-row">' +
      '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>' +
      '<input class="ws-input" type="search" placeholder="' + esc(placeholder) + '" aria-label="Search docs" autocomplete="off" spellcheck="false" autofocus>' +
      '<button type="button" class="ws-close" aria-label="Close search">Close</button>' +
      '</div>' +
      '<ul class="ws-results" aria-label="Search results"></ul>';
    document.body.appendChild(dialog);
    input = dialog.querySelector('.ws-input');
    list = dialog.querySelector('.ws-results');
    var closeButton = dialog.querySelector('.ws-close');

    dialog.addEventListener('click', function (e) {
      if (e.target === dialog || e.target === closeButton) dialog.close();
    });
    dialog.addEventListener('close', function () {
      // An answer still in flight is for a box that is no longer open.
      seq++;
      clearTimeout(debounce);
      if (!dialog.open) opener?.focus({ preventScroll: true });
    });
    dialog.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !e.isComposing) {
        // A search input can otherwise consume Escape to clear its value.
        e.preventDefault();
        dialog.close();
        return;
      }
      if (e.key !== 'Tab') return;
      var last = list.querySelector('.ws-item:last-child a') || closeButton;
      // The browser makes the background inert. Wrap both ways inside the
      // dialog so tabbing at an edge does not move focus to browser chrome.
      if (e.shiftKey && e.target === input) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && e.target === last) {
        e.preventDefault();
        input.focus();
      }
    });
    input.addEventListener('input', function () { run(input.value); });
    input.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
      else if (e.key === 'Enter') {
        // `results` is always for what the box holds now (see run()).
        var r = shown.query === input.value.trim() ? results[selected] : null;
        if (r) location.href = r.href;
      }
    });
  }

  function open(trigger) {
    ensureModal();
    if (dialog.open) return;
    opener = trigger || document.activeElement;
    seq++;
    clearTimeout(debounce);
    moved = false;
    input.value = '';
    renderEmpty('', 'Type to search the docs…');
    dialog.showModal();
    headband.warm();
    loadIndex().then(localArrived);
  }

  function isOpen() {
    return !!dialog?.open;
  }

  // --- local search ---------------------------------------------------------
  function rxEsc(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function score(page, terms) {
    var title = page.title.toLowerCase();
    var slug = page.route.toLowerCase().split('/').pop() || '';
    var headings = page.headings.join(' ').toLowerCase();
    var text = page.text.toLowerCase();
    var total = 0;
    for (var i = 0; i < terms.length; i++) {
      var t = terms[i];
      var s = 0;
      if (title === t) s += 120;
      else if (title.indexOf(t) === 0) s += 80;
      else if (title.indexOf(t) !== -1) s += 50;
      // the URL slug often carries the canonical shorthand ("ssr",
      // "caching-isr") even when the prose spells it out
      if (slug === t) s += 100;
      else if (slug.indexOf(t) !== -1) s += 60;
      if (headings.indexOf(t) !== -1) s += 25;
      var n = text.split(t).length - 1;
      if (n > 0) s += Math.min(n, 10) * 2;
      if (s === 0) return 0; // every term must match somewhere
      total += s;
    }
    return total;
  }

  function snippet(page, terms) {
    var text = page.text;
    var lower = text.toLowerCase();
    var pos = -1;
    for (var i = 0; i < terms.length && pos === -1; i++) pos = lower.indexOf(terms[i]);
    if (pos === -1) pos = 0;
    var start = Math.max(0, pos - 50);
    var raw = (start > 0 ? '…' : '') + text.slice(start, start + 170) + '…';
    return highlight(raw, terms);
  }

  function highlight(plain, terms) {
    var safe = esc(plain);
    try {
      var rx = new RegExp('(' + terms.map(function (t) { return rxEsc(esc(t)); }).join('|') + ')', 'gi');
      safe = safe.replace(rx, '<mark>$1</mark>');
    } catch (_e) { /* keep unhighlighted */ }
    return safe;
  }

  function localResults(q) {
    var terms = q.toLowerCase().split(/\s+/).filter(Boolean);
    return index
      .map(function (p) { return { page: p, s: score(p, terms) }; })
      .filter(function (r) { return r.s > 0; })
      .sort(function (a, b) { return b.s - a.s; })
      .slice(0, 10)
      .map(function (r) {
        return {
          href: r.page.route,
          titleHtml: highlight(r.page.title, terms),
          label: r.page.section,
          snippetHtml: snippet(r.page, terms),
        };
      });
  }

  // --- what the list shows ----------------------------------------------------

  function showLocal(q) {
    if (!index) {
      renderEmpty(q, headband.enabled ? 'Searching…' : 'Loading index…');
      return;
    }
    var local = localResults(q);
    if (!local.length) { renderEmpty(q, 'No results for “' + esc(q) + '”'); return; }
    render(q, 'local', local);
  }

  /** The local index loaded: show it, unless Headband already answered for this query. */
  function localArrived() {
    if (!isOpen()) return;
    var q = input.value.trim();
    if (!q) return;
    if (shown.query === q && shown.source === 'headband') return;
    showLocal(q);
  }

  function run(raw) {
    var q = raw.trim();
    var mine = ++seq;
    clearTimeout(debounce);
    moved = false;
    if (!q) { renderEmpty('', 'Type to search the docs…'); return; }
    // The local answer for this exact query, at once. Whatever was on screen
    // for an earlier query is gone now.
    showLocal(q);
    if (!index) loadIndex().then(localArrived);
    if (!headband.enabled) return;
    debounce = setTimeout(function () {
      headband.search(q).then(function (answer) {
        // Only an answer for exactly what the box holds now.
        if (mine !== seq || !isOpen() || answer.query !== q || input.value.trim() !== q) return;
        // A reader who arrowed to a local result keeps it: Enter opens what they picked.
        if (moved && results.length) return;
        if (answer.results.length) render(q, 'headband', answer.results);
        else if (!index) loadIndex().then(localArrived);
        // Otherwise the local results already on screen stay.
      });
    }, DEBOUNCE_MS);
  }

  function render(q, source, items) {
    results = items;
    selected = 0;
    shown = { query: q, source: source };
    list.setAttribute('data-source', source);
    list.innerHTML = items.map(function (r, i) {
      return '<li class="ws-item' + (i === selected ? ' selected' : '') + '">' +
        '<a href="' + esc(r.href) + '">' +
        '<div class="ws-item-top"><span class="ws-item-title">' + r.titleHtml + '</span>' +
        '<span class="ws-item-section">' + esc(r.label) + '</span></div>' +
        (r.snippetHtml ? '<div class="ws-item-snippet">' + r.snippetHtml + '</div>' : '') +
        '</a></li>';
    }).join('');
  }

  function renderEmpty(q, msg) {
    results = [];
    selected = 0;
    shown = { query: q, source: '' };
    list.setAttribute('data-source', '');
    list.innerHTML = '<li class="ws-empty">' + msg + '</li>';
  }

  function move(delta) {
    if (!results.length) return;
    moved = true;
    selected = (selected + delta + results.length) % results.length;
    var items = list.querySelectorAll('.ws-item');
    for (var i = 0; i < items.length; i++) items[i].classList.toggle('selected', i === selected);
    if (items[selected]) items[selected].scrollIntoView({ block: 'nearest' });
  }

  // --- global bindings ------------------------------------------------------
  function isTyping(el) {
    return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
  }

  document.addEventListener('keydown', function (e) {
    if (e.key === '/' && !e.metaKey && !e.ctrlKey && !e.altKey && !isTyping(e.target) && !isOpen()) {
      e.preventDefault();
      open();
    } else if (e.key === 'k' && (e.metaKey || e.ctrlKey) && !isOpen()) {
      e.preventDefault();
      open();
    }
  });

  function bind() {
    var buttons = document.querySelectorAll('.search-placeholder');
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].addEventListener('click', function (e) { open(e.currentTarget); });
    }
    var menu = document.querySelector('.docs-menu');
    menu?.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && menu.open) {
        menu.open = false;
        menu.querySelector('summary').focus();
      }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})(typeof window !== 'undefined' ? window : globalThis);
