// This script runs only inside the sandboxed preview document.
(() => {
  const dataElement = document.getElementById('preview-data');
  const { code, hostOrigin } = JSON.parse(dataElement.textContent);
  dataElement.remove();

  const send = (message) => window.parent.postMessage({ __playground: true, ...message }, hostOrigin);

  function formatArgument(value) {
    if (typeof value === 'object' && value !== null) {
      try {
        return JSON.stringify(value, null, 2) ?? String(value);
      } catch {
        // Fall back to a string for objects that cannot be serialized as JSON.
      }
    }
    return String(value);
  }

  for (const level of ['log', 'warn', 'error', 'info']) {
    const original = console[level].bind(console);
    console[level] = (...args) => {
      original(...args);
      send({ type: 'console', level, args: args.map(formatArgument) });
    };
  }

  function showError(title, message, line = 0, col = 0) {
    const panel = document.createElement('div');
    panel.className = 'playground-error';
    const heading = document.createElement('div');
    heading.className = 'playground-error-title';
    heading.textContent = title;
    const detail = document.createElement('div');
    detail.textContent = message;
    panel.append(heading, detail);
    document.body.appendChild(panel);
    send({ type: 'error', message, line, col });
  }

  window.addEventListener('error', (event) => {
    showError('Runtime Error', event.message || 'Unknown error', event.lineno, event.colno);
  });
  window.addEventListener('unhandledrejection', (event) => {
    showError('Unhandled Promise Rejection', String(event.reason?.message ?? event.reason));
  });

  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  const script = document.createElement('script');
  script.type = 'module';
  script.src = url;
  script.addEventListener('load', () => URL.revokeObjectURL(url));
  script.addEventListener('error', () => {
    URL.revokeObjectURL(url);
    showError('Module Error', 'Failed to load module. Check your imports.');
  });
  document.head.appendChild(script);
})();
