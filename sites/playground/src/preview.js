// Compiles editor JSX in a worker, then runs it in an opaque-origin iframe.
import { compile } from './compiler.js';
import frameScript from './preview-frame.js?raw';

// Public vendor modules use anonymous CORS, including their split chunks.
const base = new URL(import.meta.env.BASE_URL || '/', window.location.href);
const frameworkURL = new URL('vendor/what-framework.js', base).href;
const renderURL = new URL('vendor/what-framework-render.js', base).href;
const importMap = {
  imports: {
    'what-framework': frameworkURL,
    'what-framework/render': renderURL,
    'what-compiler/runtime': frameworkURL,
    'what-core': frameworkURL,
    'what-core/render': renderURL,
  },
};
const consoleLevels = new Set(['log', 'warn', 'error', 'info']);

function scriptJSON(value) {
  // JSON script elements and import maps are still parsed as HTML raw text.
  return JSON.stringify(value).replace(/</g, '\\u003c');
}

function escapeHTML(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function frameDocument(body) {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta name="referrer" content="no-referrer">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
*, *::before, *::after { margin: 0; padding: 0; box-sizing: border-box; }
html, body { font-family: Inter, -apple-system, system-ui, sans-serif; background: #0a0a0f; color: #ececef; line-height: 1.6; -webkit-font-smoothing: antialiased; }
#app { padding: 24px; min-height: 100vh; }
@keyframes spin { to { transform: rotate(360deg); } }
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-track { background: transparent; }
::-webkit-scrollbar-thumb { background: #333; border-radius: 3px; }
::-webkit-scrollbar-thumb:hover { background: #555; }
.playground-error { position: fixed; bottom: 16px; left: 16px; right: 16px; background: #2a1215; border: 1px solid #ef4444; border-radius: 10px; padding: 16px 20px; font-family: 'JetBrains Mono', monospace; font-size: 13px; color: #fca5a5; z-index: 9999; max-height: 40vh; overflow-y: auto; box-shadow: 0 8px 32px rgba(0,0,0,0.5); white-space: pre-wrap; }
.playground-error-title { color: #ef4444; font-weight: 600; margin-bottom: 6px; font-size: 14px; }
</style>
</head><body><div id="app"></div>${body}</body></html>`;
}

function executionDocument(code) {
  return frameDocument(`
<script type="importmap">${scriptJSON(importMap)}</script>
<script type="application/json" id="preview-data">${scriptJSON({ code, hostOrigin: window.location.origin })}</script>
<script>${frameScript}</script>`);
}

export function createPreview(container, onConsole, onError, onCompile) {
  let iframe = null;
  let debounceTimer = null;
  let runSeq = 0;

  function showFrame(body) {
    const frame = document.createElement('iframe');
    frame.title = 'Playground preview';
    // Allow submit events for local handlers. The document policy blocks form requests.
    frame.setAttribute('sandbox', 'allow-scripts allow-forms');
    frame.referrerPolicy = 'no-referrer';
    frame.style.cssText = 'width: 100%; height: 100%; border: none; background: #0a0a0f;';
    frame.srcdoc = body;
    iframe = frame;
    container.replaceChildren(frame);
  }

  function receiveMessage(event) {
    if (!iframe || event.source !== iframe.contentWindow || event.origin !== 'null') return;
    const data = event.data;
    if (!data || data.__playground !== true) return;

    if (data.type === 'console' && consoleLevels.has(data.level) &&
        Array.isArray(data.args) && data.args.every((arg) => typeof arg === 'string')) {
      onConsole({ type: data.level, args: data.args, timestamp: Date.now() });
    } else if (data.type === 'error' && typeof data.message === 'string' &&
        Number.isInteger(data.line) && Number.isInteger(data.col)) {
      onError({ message: data.message, line: data.line, col: data.col });
    }
  }

  async function compileAndExecute(code, seq) {
    const result = await compile(code);
    if (seq !== runSeq) return;

    onCompile?.(result);
    if (result.ok) {
      showFrame(executionDocument(result.code));
      return;
    }

    const { message, line, col } = result.error;
    onError({ message: `Compile error: ${message}`, line, col });
    const location = line ? ` — playground.jsx:${line}${col ? `:${col}` : ''}` : '';
    showFrame(frameDocument(`
<div class="playground-error">
  <div class="playground-error-title">Compile Error${escapeHTML(location)}</div>
  <div>${escapeHTML(message)}</div>
</div>`));
  }

  function run(code) {
    clearTimeout(debounceTimer);
    const seq = ++runSeq;
    debounceTimer = setTimeout(() => compileAndExecute(code, seq), 400);
  }

  function pause() {
    clearTimeout(debounceTimer);
    runSeq++;
    iframe?.remove();
    iframe = null;
  }

  function destroy() {
    pause();
    window.removeEventListener('message', receiveMessage);
  }

  window.addEventListener('message', receiveMessage);
  return { run, pause, destroy };
}
