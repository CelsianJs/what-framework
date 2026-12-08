import * as core from 'what-core/internal';
import { signal, effect, computed, h, mount } from 'what-core';
import { installDevTools } from 'what-devtools';
import { connectDevToolsMCP } from '../../src/client.js';

// Install devtools first — pass core module for synchronous hook wiring
installDevTools(core);

// Connect to MCP bridge with auth token (injected by Vite define in e2e tests)
const bridgeToken = typeof __BRIDGE_AUTH_TOKEN__ !== 'undefined' ? __BRIDGE_AUTH_TOKEN__ : '';
connectDevToolsMCP({ port: typeof __BRIDGE_PORT__ !== 'undefined' ? __BRIDGE_PORT__ : 9428, token: bridgeToken });

// ============================================================
// Shared State (signals)
// ============================================================
const tasks = signal([], 'tasks');
const searchQuery = signal('', 'searchQuery');
const filterStatus = signal('all', 'filterStatus'); // all, active, completed
const sortBy = signal('date', 'sortBy'); // date, priority, status, name
const theme = signal('light', 'theme');
const formError = signal('', 'formError');

// ============================================================
// Derived State (computed)
// ============================================================
const filteredTasks = computed(() => {
  let list = tasks();
  const query = searchQuery().toLowerCase();
  const status = filterStatus();

  if (query) {
    list = list.filter(t => t.title.toLowerCase().includes(query));
  }
  if (status === 'active') {
    list = list.filter(t => !t.completed);
  } else if (status === 'completed') {
    list = list.filter(t => t.completed);
  }

  const sort = sortBy();
  if (sort === 'priority') {
    list = [...list].sort((a, b) => b.priority - a.priority);
  } else if (sort === 'status') {
    list = [...list].sort((a, b) => a.completed - b.completed);
  } else if (sort === 'name') {
    list = [...list].sort((a, b) => a.title.localeCompare(b.title));
  } else {
    list = [...list].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  return list;
}, 'filteredTasks');

const stats = computed(() => {
  const all = tasks();
  const active = all.filter(t => !t.completed).length;
  const completed = all.filter(t => t.completed).length;
  const overdue = all.filter(t => {
    if (t.completed) return false;
    if (!t.dueDate) return false;
    return new Date(t.dueDate) < new Date();
  }).length;
  return { total: all.length, active, completed, overdue };
}, 'stats');

// ============================================================
// Effects
// ============================================================

// Persist to localStorage
effect(() => {
  const current = tasks();
  if (current.length > 0) {
    try { localStorage.setItem('taskboard-tasks', JSON.stringify(current)); } catch { /* storage unavailable */ }
  }
}, 'persistTasks');

// Apply theme to document
effect(() => {
  const t = theme();
  document.documentElement.setAttribute('data-theme', t);
}, 'applyTheme');

// ============================================================
// Seed Data
// ============================================================
const seedData = [
  { id: 1, title: 'Design landing page', completed: false, priority: 3, createdAt: '2026-03-25', dueDate: '2026-03-28' },
  { id: 2, title: 'Write API documentation', completed: true, priority: 2, createdAt: '2026-03-24', dueDate: '2026-03-26' },
  { id: 3, title: 'Fix login bug', completed: false, priority: 5, createdAt: '2026-03-26', dueDate: '2026-03-27' },
  { id: 4, title: 'Deploy to production', completed: false, priority: 4, createdAt: '2026-03-26', dueDate: '2026-03-30' },
  { id: 5, title: 'Add dark mode support', completed: true, priority: 1, createdAt: '2026-03-23', dueDate: null },
  { id: 6, title: 'Review pull requests', completed: false, priority: 3, createdAt: '2026-03-27', dueDate: '2026-03-28' },
  { id: 7, title: 'Update dependencies', completed: false, priority: 2, createdAt: '2026-03-27', dueDate: null },
  { id: 8, title: 'Write unit tests', completed: false, priority: 4, createdAt: '2026-03-26', dueDate: '2026-03-29' },
];

// Initialize with localStorage or seed data
try {
  const stored = localStorage.getItem('taskboard-tasks');
  if (stored) tasks(JSON.parse(stored));
  else tasks(seedData);
} catch {
  tasks(seedData);
}

// ============================================================
// Board View State
// ============================================================
const viewMode = signal('list', 'viewMode'); // 'list' | 'board'
const dragState = signal(null, 'dragState'); // { taskId, sourcePriority }

// ============================================================
// Actions
// ============================================================
function addTask(title, priority = 3, dueDate = null) {
  if (!title.trim()) {
    formError('Task title cannot be empty');
    return;
  }
  formError('');
  const newTask = {
    id: Date.now(),
    title: title.trim(),
    completed: false,
    priority,
    createdAt: new Date().toISOString().split('T')[0],
    dueDate,
  };
  tasks(prev => [...prev, newTask]);
}

function toggleTask(id) {
  tasks(prev => prev.map(t => t.id === id ? { ...t, completed: !t.completed } : t));
}

function deleteTask(id) {
  tasks(prev => prev.filter(t => t.id !== id));
}

function setPriority(id, priority) {
  tasks(prev => prev.map(t => t.id === id ? { ...t, priority } : t));
}

function reorderTask(taskId, targetPriority, targetIndex) {
  tasks(prev => {
    const task = prev.find(t => t.id === taskId);
    if (!task) return prev;
    const updated = { ...task, priority: targetPriority };
    const without = prev.filter(t => t.id !== taskId);
    // Find insertion point among tasks with same priority
    const samePriority = without.filter(t => t.priority === targetPriority);
    const others = without.filter(t => t.priority !== targetPriority);
    const clampedIdx = Math.min(targetIndex, samePriority.length);
    samePriority.splice(clampedIdx, 0, updated);
    return [...others, ...samePriority].sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      return 0; // preserve insertion order within same priority
    });
  });
}

// ============================================================
// Components
// ============================================================

function Header() {
  return h('header', { style: 'display:flex;justify-content:space-between;align-items:center;padding:16px 24px;border-bottom:1px solid var(--border);' },
    h('div', { style: 'display:flex;align-items:center;gap:16px;' },
      h('div', {},
        h('h1', { style: 'margin:0;font-size:24px;' }, 'TaskBoard'),
        h('p', { style: 'margin:4px 0 0;opacity:0.6;font-size:14px;' }, () => `${stats().active} active tasks`),
      ),
      h(ViewToggle, {}),
    ),
    h('div', { style: 'display:flex;gap:12px;align-items:center;' },
      h('input', {
        type: 'search',
        placeholder: 'Search tasks...',
        value: () => searchQuery(),
        oninput: (e) => searchQuery(e.target.value),
        style: 'padding:8px 12px;border:1px solid var(--border);border-radius:6px;background:var(--bg-input);color:var(--text);',
      }),
      h('button', {
        onclick: () => theme(t => t === 'light' ? 'dark' : 'light'),
        style: 'padding:8px 12px;border:1px solid var(--border);border-radius:6px;background:var(--bg-input);color:var(--text);cursor:pointer;',
        'aria-label': 'Toggle theme',
      }, () => theme() === 'light' ? '\u{1F319}' : '\u{2600}\u{FE0F}'),
    ),
  );
}

function Stats() {
  return h('div', { style: 'display:grid;grid-template-columns:repeat(4,1fr);gap:12px;padding:16px 24px;' },
    h('div', { style: 'padding:16px;border-radius:8px;background:var(--bg-card);border:1px solid var(--border);' },
      h('div', { style: 'font-size:24px;font-weight:700;' }, () => `${stats().total}`),
      h('div', { style: 'font-size:12px;opacity:0.6;' }, 'Total'),
    ),
    h('div', { style: 'padding:16px;border-radius:8px;background:var(--bg-card);border:1px solid var(--border);' },
      h('div', { style: 'font-size:24px;font-weight:700;color:#3b82f6;' }, () => `${stats().active}`),
      h('div', { style: 'font-size:12px;opacity:0.6;' }, 'Active'),
    ),
    h('div', { style: 'padding:16px;border-radius:8px;background:var(--bg-card);border:1px solid var(--border);' },
      h('div', { style: 'font-size:24px;font-weight:700;color:#22c55e;' }, () => `${stats().completed}`),
      h('div', { style: 'font-size:12px;opacity:0.6;' }, 'Completed'),
    ),
    h('div', { style: 'padding:16px;border-radius:8px;background:var(--bg-card);border:1px solid var(--border);' },
      h('div', { style: 'font-size:24px;font-weight:700;color:#ef4444;' }, () => `${stats().overdue}`),
      h('div', { style: 'font-size:12px;opacity:0.6;' }, 'Overdue'),
    ),
  );
}

function FilterBar() {
  return h('div', { style: 'display:flex;gap:8px;padding:0 24px;align-items:center;' },
    h('div', { style: 'display:flex;gap:4px;' },
      ...['all', 'active', 'completed'].map(status =>
        h('button', {
          onclick: () => filterStatus(status),
          style: () => `padding:6px 14px;border-radius:6px;border:1px solid var(--border);cursor:pointer;font-size:13px;${
            filterStatus() === status ? 'background:var(--accent);color:white;border-color:var(--accent);' : 'background:var(--bg-input);color:var(--text);'
          }`,
        }, status.charAt(0).toUpperCase() + status.slice(1)),
      ),
    ),
    h('div', { style: 'margin-left:auto;' },
      h('select', {
        onchange: (e) => sortBy(e.target.value),
        style: 'padding:6px 10px;border:1px solid var(--border);border-radius:6px;background:var(--bg-input);color:var(--text);',
      },
        h('option', { value: 'date' }, 'Sort by Date'),
        h('option', { value: 'priority' }, 'Sort by Priority'),
        h('option', { value: 'status' }, 'Sort by Status'),
        h('option', { value: 'name' }, 'Sort by Name'),
      ),
    ),
  );
}

// ============================================================
// Star Rating Component (interactive)
// ============================================================
function StarRating({ taskId, priority, size = 14 }) {
  const hoverIdx = signal(-1, `starHover_${taskId}`);

  return h('div', {
    style: `display:inline-flex;gap:1px;cursor:pointer;`,
    onmouseleave: () => hoverIdx(-1),
  },
    ...[1, 2, 3, 4, 5].map(star =>
      h('span', {
        onmouseenter: () => hoverIdx(star),
        onclick: (e) => {
          e.stopPropagation();
          setPriority(taskId, star);
        },
        style: () => {
          const hover = hoverIdx();
          const filled = hover >= 0 ? star <= hover : star <= priority;
          return `font-size:${size}px;transition:transform 0.1s,color 0.1s;color:${filled ? '#f59e0b' : 'var(--border)'};transform:scale(${hover === star ? 1.3 : 1});user-select:none;`;
        },
        'aria-label': `Set priority ${star}`,
      }, '\u2605'),
    ),
  );
}

function TaskItem({ task }) {
  const isOverdue = !task.completed && task.dueDate && new Date(task.dueDate) < new Date();

  return h('div', {
    style: () => `display:flex;align-items:center;padding:12px 24px;border-bottom:1px solid var(--border);${task.completed ? 'opacity:0.5;' : ''}`,
  },
    h('input', {
      type: 'checkbox',
      checked: task.completed,
      onchange: () => toggleTask(task.id),
      style: 'margin-right:12px;cursor:pointer;width:18px;height:18px;',
    }),
    h('div', { style: 'flex:1;' },
      h('div', { style: `font-weight:500;${task.completed ? 'text-decoration:line-through;' : ''}` }, task.title),
      h('div', { style: 'display:flex;align-items:center;gap:6px;margin-top:4px;' },
        h(StarRating, { taskId: task.id, priority: task.priority }),
        task.dueDate ? h('span', { style: 'font-size:12px;opacity:0.5;' }, ` \u00B7 Due: ${task.dueDate}`) : null,
        isOverdue ? h('span', { style: 'font-size:12px;color:#ef4444;font-weight:600;' }, ' \u00B7 OVERDUE') : null,
      ),
    ),
    h('button', {
      onclick: () => deleteTask(task.id),
      style: 'padding:4px 8px;border:none;background:transparent;color:#ef4444;cursor:pointer;font-size:16px;',
      'aria-label': `Delete ${task.title}`,
    }, '\u00D7'),
  );
}

function TaskList() {
  return h('div', { style: 'margin-top:12px;' },
    () => {
      const items = filteredTasks();
      if (items.length === 0) {
        return h('div', { style: 'padding:40px;text-align:center;opacity:0.5;' }, 'No tasks found');
      }
      return h('div', {},
        ...items.map(task => h(TaskItem, { task, key: task.id })),
      );
    },
  );
}

// ============================================================
// Board View — Kanban by Priority with Drag & Drop
// ============================================================

const PRIORITY_LABELS = {
  5: { label: 'Critical', color: '#ef4444', bg: 'rgba(239,68,68,0.08)', border: 'rgba(239,68,68,0.2)' },
  4: { label: 'High', color: '#f59e0b', bg: 'rgba(245,158,11,0.08)', border: 'rgba(245,158,11,0.2)' },
  3: { label: 'Medium', color: '#3b82f6', bg: 'rgba(59,130,246,0.08)', border: 'rgba(59,130,246,0.2)' },
  2: { label: 'Low', color: '#22c55e', bg: 'rgba(34,197,94,0.08)', border: 'rgba(34,197,94,0.2)' },
  1: { label: 'Trivial', color: '#8b5cf6', bg: 'rgba(139,92,246,0.08)', border: 'rgba(139,92,246,0.2)' },
};

function BoardCard({ task, columnPriority }) {
  const isOverdue = !task.completed && task.dueDate && new Date(task.dueDate) < new Date();
  const dragging = signal(false, `cardDrag_${task.id}`);

  return h('div', {
    draggable: 'true',
    ondragstart: (e) => {
      dragging(true);
      dragState({ taskId: task.id, sourcePriority: columnPriority });
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(task.id));
    },
    ondragend: () => {
      dragging(false);
      dragState(null);
    },
    style: () => `
      padding:10px 12px;
      background:var(--bg);
      border:1px solid ${dragging() ? 'var(--accent)' : 'var(--border)'};
      border-radius:8px;
      cursor:grab;
      transition:transform 0.15s,box-shadow 0.15s,border-color 0.15s,opacity 0.15s;
      ${dragging() ? 'opacity:0.4;transform:scale(0.95);' : ''}
      ${task.completed ? 'opacity:0.5;' : ''}
    `,
    onmouseenter: (e) => { if (!dragging()) e.currentTarget.style.boxShadow = '0 2px 8px rgba(0,0,0,0.1)'; },
    onmouseleave: (e) => { e.currentTarget.style.boxShadow = 'none'; },
  },
    // Top row: checkbox + title + delete
    h('div', { style: 'display:flex;align-items:flex-start;gap:8px;' },
      h('input', {
        type: 'checkbox',
        checked: task.completed,
        onchange: (e) => { e.stopPropagation(); toggleTask(task.id); },
        style: 'margin-top:2px;cursor:pointer;width:16px;height:16px;flex-shrink:0;',
      }),
      h('div', { style: 'flex:1;min-width:0;' },
        h('div', {
          style: `font-size:13px;font-weight:500;word-break:break-word;${task.completed ? 'text-decoration:line-through;color:var(--text);opacity:0.6;' : ''}`,
        }, task.title),
      ),
      h('button', {
        onclick: (e) => { e.stopPropagation(); deleteTask(task.id); },
        style: 'padding:0;border:none;background:transparent;color:#ef4444;cursor:pointer;font-size:14px;opacity:0;transition:opacity 0.1s;flex-shrink:0;line-height:1;',
        onmouseenter: (e) => { e.currentTarget.style.opacity = '1'; },
        onmouseleave: (e) => { e.currentTarget.style.opacity = '0'; },
        'aria-label': `Delete ${task.title}`,
      }, '\u00D7'),
    ),
    // Bottom row: stars + due date
    h('div', { style: 'display:flex;align-items:center;justify-content:space-between;margin-top:8px;' },
      h(StarRating, { taskId: task.id, priority: task.priority, size: 12 }),
      h('div', { style: 'display:flex;gap:4px;align-items:center;' },
        task.dueDate ? h('span', {
          style: `font-size:11px;padding:2px 6px;border-radius:4px;${
            isOverdue ? 'background:rgba(239,68,68,0.1);color:#ef4444;font-weight:600;' : 'background:var(--bg-card);color:var(--text);opacity:0.5;'
          }`,
        }, isOverdue ? `\u26A0 ${task.dueDate}` : task.dueDate) : null,
      ),
    ),
  );
}

function BoardColumn({ priority }) {
  const meta = PRIORITY_LABELS[priority];
  const dropOver = signal(false, `dropOver_${priority}`);
  const dropIdx = signal(-1, `dropIdx_${priority}`);

  const columnTasks = computed(() => {
    let list = tasks().filter(t => t.priority === priority);
    const query = searchQuery().toLowerCase();
    const status = filterStatus();
    if (query) list = list.filter(t => t.title.toLowerCase().includes(query));
    if (status === 'active') list = list.filter(t => !t.completed);
    else if (status === 'completed') list = list.filter(t => t.completed);
    return list;
  }, `boardCol_${priority}`);

  const handleDragOver = (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    dropOver(true);
    // Calculate drop index from mouse Y relative to card positions
    const container = e.currentTarget.querySelector('[data-cards]');
    if (!container) return;
    const cards = [...container.children];
    let idx = cards.length;
    for (let i = 0; i < cards.length; i++) {
      const rect = cards[i].getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) {
        idx = i;
        break;
      }
    }
    dropIdx(idx);
  };

  const handleDrop = (e) => {
    e.preventDefault();
    dropOver(false);
    const state = dragState();
    if (!state) return;
    const idx = dropIdx();
    reorderTask(state.taskId, priority, idx >= 0 ? idx : columnTasks().length);
    dragState(null);
    dropIdx(-1);
  };

  const handleDragLeave = (e) => {
    // Only trigger if leaving the column entirely
    if (!e.currentTarget.contains(e.relatedTarget)) {
      dropOver(false);
      dropIdx(-1);
    }
  };

  return h('div', {
    ondragover: handleDragOver,
    ondrop: handleDrop,
    ondragleave: handleDragLeave,
    style: () => `
      flex:1;
      min-width:200px;
      max-width:280px;
      display:flex;
      flex-direction:column;
      border-radius:12px;
      background:${meta.bg};
      border:2px solid ${dropOver() ? meta.color : meta.border};
      transition:border-color 0.2s,box-shadow 0.2s;
      ${dropOver() ? `box-shadow:0 0 0 3px ${meta.border};` : ''}
      overflow:hidden;
    `,
  },
    // Column header
    h('div', {
      style: `
        padding:12px 14px;
        display:flex;
        align-items:center;
        justify-content:space-between;
        border-bottom:1px solid ${meta.border};
      `,
    },
      h('div', { style: 'display:flex;align-items:center;gap:8px;' },
        h('div', {
          style: `width:8px;height:8px;border-radius:50%;background:${meta.color};`,
        }),
        h('span', { style: 'font-size:13px;font-weight:600;' }, meta.label),
        h('span', {
          style: `font-size:11px;opacity:0.5;`,
        }, () => `${'\u2605'.repeat(priority)}`),
      ),
      h('span', {
        style: `
          font-size:11px;font-weight:600;
          padding:2px 8px;border-radius:10px;
          background:${meta.color};color:white;
          min-width:22px;text-align:center;
        `,
      }, () => `${columnTasks().length}`),
    ),
    // Cards area
    h('div', {
      'data-cards': true,
      style: `
        padding:8px;
        display:flex;
        flex-direction:column;
        gap:6px;
        min-height:60px;
        flex:1;
        overflow-y:auto;
        max-height:calc(100vh - 340px);
      `,
    },
      () => {
        const items = columnTasks();
        if (items.length === 0) {
          return h('div', {
            style: 'padding:16px 8px;text-align:center;font-size:12px;opacity:0.4;font-style:italic;',
          }, 'Drop tasks here');
        }
        return items.map(task => h(BoardCard, { task, columnPriority: priority, key: task.id }));
      },
    ),
  );
}

function BoardView() {
  return h('div', {
    style: `
      display:flex;
      gap:12px;
      padding:16px 24px;
      overflow-x:auto;
      align-items:flex-start;
    `,
  },
    ...[5, 4, 3, 2, 1].map(p => h(BoardColumn, { priority: p, key: p })),
  );
}

// ============================================================
// View Toggle
// ============================================================
function ViewToggle() {
  return h('div', {
    style: 'display:flex;gap:2px;padding:2px;background:var(--bg-card);border-radius:8px;border:1px solid var(--border);',
  },
    h('button', {
      onclick: () => viewMode('list'),
      style: () => `
        padding:6px 14px;border-radius:6px;border:none;cursor:pointer;font-size:13px;font-weight:500;
        transition:all 0.15s;
        ${viewMode() === 'list'
          ? 'background:var(--accent);color:white;'
          : 'background:transparent;color:var(--text);opacity:0.6;'}
      `,
    }, '\u2630 List'),
    h('button', {
      onclick: () => viewMode('board'),
      style: () => `
        padding:6px 14px;border-radius:6px;border:none;cursor:pointer;font-size:13px;font-weight:500;
        transition:all 0.15s;
        ${viewMode() === 'board'
          ? 'background:var(--accent);color:white;'
          : 'background:transparent;color:var(--text);opacity:0.6;'}
      `,
    }, '\u25A6 Board'),
  );
}

function TaskForm() {
  const inputRef = signal(null, 'formInputRef');

  function handleSubmit(e) {
    e.preventDefault();
    const input = inputRef();
    if (input) {
      addTask(input.value);
      input.value = '';
    }
  }

  return h('form', { onsubmit: handleSubmit, style: 'display:flex;gap:8px;padding:16px 24px;' },
    h('input', {
      type: 'text',
      placeholder: 'Add a new task...',
      ref: (el) => inputRef(el),
      style: 'flex:1;padding:10px 14px;border:1px solid var(--border);border-radius:8px;background:var(--bg-input);color:var(--text);font-size:14px;',
    }),
    h('button', {
      type: 'submit',
      style: 'padding:10px 20px;background:var(--accent);color:white;border:none;border-radius:8px;cursor:pointer;font-weight:600;',
    }, 'Add Task'),
    () => formError() ? h('div', { style: 'color:#ef4444;font-size:13px;padding:4px 0;' }, formError()) : null,
  );
}

function App() {
  return h('div', {
    id: 'app-root',
    style: () => `${viewMode() === 'board' ? 'max-width:1400px;' : 'max-width:720px;'}margin:0 auto;min-height:100vh;background:var(--bg);color:var(--text);font-family:system-ui,-apple-system,sans-serif;transition:max-width 0.3s;`,
  },
    h(Header, {}),
    h(Stats, {}),
    h(TaskForm, {}),
    h(FilterBar, {}),
    () => viewMode() === 'board'
      ? h(BoardView, {})
      : h(TaskList, {}),
  );
}

// Mount
mount(h(App, {}), '#app');
