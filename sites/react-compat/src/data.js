// Package compatibility data.
//
// HONESTY POLICY: `s: 'pass'` is reserved for a library the React package
// matrix drives on every pull request (packages/react-compat/test/fixtures/
// matrix/src/libs/<fixture>, run by the react-matrix jobs in CI): installed,
// built with Vite, and driven in headless Chromium on what-react, as a
// production build, on the dev server and server-rendered then hydrated, with
// real React as the control. `f` names the fixture or fixtures. Everything
// else is `'untested'`: no claim either way.
//
// packages/react-compat/test/site-claims.test.js holds this file to that: a
// `pass` without a fixture that installs the package fails, and so does a
// package a fixture installs that is still listed `untested`. REACT-COMPAT.md
// has the full table and what the matrix does not cover.
export const pkgs = [
  { n: 'Zustand', d: '19.1M', c: 'State Management', s: 'pass', f: 'zustand', t: 'Selectors, useShallow, a store action from a click and from outside React' },
  { n: 'TanStack React Query', d: '12.3M', c: 'Data Fetching', s: 'pass', f: 'tanstack-query', t: 'useQuery pending then data, an error state, a query key change with placeholder data' },
  { n: 'React Hook Form', d: '15.8M', c: 'Forms', s: 'pass', f: 'react-hook-form', t: 'register with uncontrolled inputs, validation on submit, focus on the first error' },
  { n: 'React Hot Toast', d: '1.6M', c: 'Notifications', s: 'pass', f: 'react-hot-toast', t: 'toast.success, toast.error with an id, a short toast that removes itself' },
  { n: 'Headless UI', d: '4.2M', c: 'UI Components', s: 'pass', f: 'headlessui', t: 'Menu (anchored portal, keyboard focus, item click closes), Switch, Listbox (keyboard pick)' },
  { n: 'Framer Motion', d: '9M', c: 'Animation', s: 'pass', f: 'framer-motion', t: 'motion.div mount and prop-driven animation, AnimatePresence exit before unmount' },

  { n: 'Jotai', d: '2.7M', c: 'State Management', s: 'pass', f: 'jotai', t: 'Primitive, derived and writable atoms, a controlled input bound to an atom, atomWithStorage' },
  { n: 'Redux Toolkit + react-redux', d: '15.8M', c: 'State Management', s: 'pass', f: 'redux', t: 'configureStore, createSlice, useSelector, useDispatch' },
  { n: 'Immer', d: '26.8M', c: 'State Management', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'valtio', d: '546K', c: 'State Management', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },

  { n: 'React Router', d: '20.8M', c: 'Routing', s: 'pass', f: 'react-router,react-router-declarative', t: 'React Router 7: the data router and declarative routing, Link and NavLink active state' },

  { n: 'Radix UI', d: '19M', c: 'UI Components', s: 'pass', f: 'radix-dialog,radix-menu', t: 'Dialog: asChild trigger on a forwardRef component, portal to <body>' },
  { n: 'MUI (Material UI)', d: '4.2M', c: 'UI Components', s: 'pass', f: 'mui', t: 'Emotion styles from a custom theme (ThemeProvider, styled), Button with ripple' },
  { n: 'Ant Design', d: '1.6M', c: 'UI Components', s: 'pass', f: 'antd', t: 'CSS-in-JS theme token on a Button, a controlled Input with clear, Select, Modal' },
  { n: 'cmdk', d: '8.4M', c: 'UI Components', s: 'pass', f: 'cmdk', t: 'Command with a controlled input: filtering and ranking as you type (items and groups hide)' },
  { n: 'vaul', d: '6.9M', c: 'UI Components', s: 'pass', f: 'vaul', t: 'A controlled Drawer (Radix dialog underneath)' },
  { n: 'react-day-picker', d: '9.8M', c: 'UI Components', s: 'pass', f: 'react-day-picker', t: 'A single-date DayPicker: a click selects, arrow keys move focus between days, Enter selects' },
  { n: 'embla-carousel-react', d: '6.5M', c: 'UI Components', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-colorful', d: '3.6M', c: 'UI Components', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: '@floating-ui/react', d: '10.7M', c: 'UI Components', s: 'pass', f: 'floating-ui', t: 'useFloating with offset, flip, shift, arrow and autoUpdate; useClick, useDismiss, useRole' },
  { n: 'react-popper', d: '4.7M', c: 'UI Components', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-tooltip', d: '1.6M', c: 'UI Components', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'downshift', d: '1.5M', c: 'UI Components', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-modal', d: '1.3M', c: 'UI Components', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-tabs', d: '900K', c: 'UI Components', s: 'pass', f: 'react-tabs', t: 'Default selection, click selection, ARIA selection and tab/panel linkage' },
  { n: 'react-paginate', d: '800K', c: 'UI Components', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-slick', d: '1.2M', c: 'UI Components', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-loading-skeleton', d: '1M', c: 'UI Components', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-spinners', d: '800K', c: 'UI Components', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-resizable-panels', d: '4.6M', c: 'UI Components', s: 'pass', f: 'react-resizable-panels', t: 'Two panels with a separator: the default layout measured into sizes' },
  { n: 'input-otp', d: '1.4M', c: 'UI Components', s: 'pass', f: 'input-otp', t: 'A controlled one-time-code input: a hidden real input driving rendered slots' },

  { n: 'SWR', d: '1.2M', c: 'Data Fetching', s: 'pass', f: 'swr', t: 'useSWR loading then data, three hooks on one key share a request, a key change' },

  { n: 'TanStack Table', d: '5.3M', c: 'Tables', s: 'pass', f: 'tanstack-table', t: 'useTable (v9) with sorting, column filtering and pagination' },
  { n: 'TanStack Virtual', d: '2.8M', c: 'Tables', s: 'pass', f: 'tanstack-virtual', t: 'useVirtualizer over 10,000 rows of two heights: only a window is in the DOM' },
  { n: 'AG Grid', d: '665K', c: 'Tables', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-virtuoso', d: '650K', c: 'Tables', s: 'pass', f: 'react-virtuoso', t: 'Virtuoso over 2,000 rows of varying, measured heights: a window in the DOM' },
  { n: 'react-window v2', d: '4.2M', c: 'Tables', s: 'pass', f: 'react-window', t: 'List (v2) over 5,000 rows: only a window is in the DOM' },

  { n: 'Formik', d: '3.4M', c: 'Forms', s: 'pass', f: 'formik', t: '<Formik> render prop, <Field> as input, select and checkbox (controlled)' },
  { n: 'react-dropzone', d: '7.2M', c: 'Forms', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-number-format', d: '2.9M', c: 'Forms', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'React Select', d: '5.1M', c: 'Forms', s: 'pass', f: 'react-select', t: 'A single Select (class component, Emotion styles): the menu in a portal, type to filter' },
  { n: 'React DatePicker', d: '2.7M', c: 'Forms', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-textarea-autosize', d: '1.5M', c: 'Forms', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: '@tanstack/react-form', d: '300K', c: 'Forms', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },

  { n: 'Recharts', d: '13.8M', c: 'Charts', s: 'pass', f: 'recharts', t: 'BarChart (two series, grid, axes, legend), a hover Tooltip, a click on a bar' },
  { n: 'react-chartjs-2', d: '2M', c: 'Charts', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'victory', d: '360K', c: 'Charts', s: 'untested', t: 'Never tested' },
  { n: 'react-apexcharts', d: '700K', c: 'Charts', s: 'untested', t: 'Never tested' },
  { n: 'nivo', d: '350K', c: 'Charts', s: 'untested', t: 'Never tested' },

  { n: 'React Spring', d: '2.5M', c: 'Animation', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-transition-group', d: '22M', c: 'Animation', s: 'pass', f: 'react-transition-group', t: 'CSSTransition enter and exit classes in order, with callbacks' },
  { n: 'react-countup', d: '350K', c: 'Animation', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-fast-marquee', d: '500K', c: 'Animation', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-type-animation', d: '400K', c: 'Animation', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-confetti', d: '300K', c: 'Animation', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-lottie-player', d: '300K', c: 'Animation', s: 'untested', t: 'Never tested' },

  { n: '@emotion/react', d: '13.4M', c: 'CSS-in-JS', s: 'pass', f: 'mui', t: 'Through MUI: Emotion styles from a custom theme (ThemeProvider, styled)' },
  { n: '@emotion/styled', d: '9.3M', c: 'CSS-in-JS', s: 'pass', f: 'mui', t: 'Through MUI: Emotion styles from a custom theme (ThemeProvider, styled)' },
  { n: 'styled-components', d: '7.8M', c: 'CSS-in-JS', s: 'pass', f: 'styled-components', t: 'Styles from props and from ThemeProvider' },
  { n: 'Tailwind CSS v4', d: '40M+', c: 'CSS-in-JS', s: 'untested', t: 'Build-time CSS; independent of the runtime but not re-verified' },

  { n: 'dnd-kit', d: '8.4M', c: 'Drag & Drop', s: 'pass', f: 'dnd-kit', t: 'A sortable list: a pointer drag with a DragOverlay, and the drop reorders' },
  { n: 'react-beautiful-dnd', d: '3M', c: 'Drag & Drop', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-dnd', d: '2.5M', c: 'Drag & Drop', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-draggable', d: '4M', c: 'Drag & Drop', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-resizable', d: '2.2M', c: 'Drag & Drop', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },

  { n: 'sonner', d: '9.9M', c: 'Notifications', s: 'pass', f: 'sonner', t: 'toast() from event handlers into <Toaster>: plain, success with description' },
  { n: 'React Toastify', d: '2.6M', c: 'Notifications', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'notistack', d: '1.2M', c: 'Notifications', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },

  { n: 'React Icons', d: '5M', c: 'Icons', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'lucide-react', d: '5.2M', c: 'Icons', s: 'pass', f: 'lucide-react', t: 'Icons as forwardRef components rendering SVG: size, color, stroke width and class' },
  { n: '@heroicons/react', d: '2.1M', c: 'Icons', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: '@radix-ui/react-icons', d: '2M', c: 'Icons', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: '@phosphor-icons/react', d: '500K', c: 'Icons', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: '@mui/icons-material', d: '3.5M', c: 'Icons', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },

  { n: 'clsx', d: '17.1M', c: 'Utilities', s: 'untested', t: 'Pure utility (no React runtime surface) but not re-verified' },
  { n: 'classnames', d: '13M', c: 'Utilities', s: 'untested', t: 'Pure utility (no React runtime surface) but not re-verified' },
  { n: 'React Markdown', d: '2.4M', c: 'Utilities', s: 'pass', f: 'react-markdown', t: 'CommonMark and GFM (table, strikethrough, task list) rendered to elements' },
  { n: 'react-i18next', d: '4.5M', c: 'Utilities', s: 'pass', f: 'react-i18next', t: 'useTranslation with interpolation, plurals and a namespace' },
  { n: 'React Helmet', d: '2.3M', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-syntax-highlighter', d: '4.3M', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-copy-to-clipboard', d: '1.8M', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-player', d: '1.5M', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'usehooks-ts', d: '2.6M', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-use', d: '2.8M', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: '@uidotdev/usehooks', d: '800K', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-error-boundary', d: '4.8M', c: 'Utilities', s: 'pass', f: 'react-error-boundary', t: 'A class error boundary (getDerivedStateFromError, componentDidCatch)' },
  { n: 'react-intersection-observer', d: '3.2M', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-hotkeys-hook', d: '1.7M', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'use-debounce', d: '1.5M', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-responsive', d: '1.2M', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-scroll', d: '800K', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-qr-code', d: '300K', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-json-view-lite', d: '200K', c: 'Utilities', s: 'untested', t: 'Not tested yet: no fixture in the package matrix' },
  { n: 'react-aria-components', d: '500K', c: 'UI Components', s: 'pass', f: 'react-aria', t: 'Button onPress, a controlled TextField, Select, ComboBox' },
];

// npm package name mapping
export const NPM = {
  'Zustand': 'zustand', 'Jotai': 'jotai', 'Immer': 'immer',
  'Redux Toolkit + react-redux': '@reduxjs/toolkit',
  'React Router': 'react-router', 'dnd-kit': '@dnd-kit/core', 'Radix UI': '@radix-ui/react-dialog',
  'MUI (Material UI)': '@mui/material',
  'Ant Design': 'antd', 'Headless UI': '@headlessui/react',
  'TanStack React Query': '@tanstack/react-query', 'SWR': 'swr',
  'TanStack Table': '@tanstack/react-table', 'TanStack Virtual': '@tanstack/react-virtual',
  'React Hook Form': 'react-hook-form', 'Formik': 'formik',
  'Framer Motion': 'framer-motion', 'React Spring': '@react-spring/web',
  'Tailwind CSS v4': 'tailwindcss', 'React Hot Toast': 'react-hot-toast',
  'React Toastify': 'react-toastify', 'React Icons': 'react-icons',
  'React Markdown': 'react-markdown', 'React Helmet': 'react-helmet',
  'React Select': 'react-select', 'React DatePicker': 'react-datepicker',
  'AG Grid': 'ag-grid-react', 'Recharts': 'recharts',
  'react-window v2': 'react-window', 'react-beautiful-dnd': 'react-beautiful-dnd',
  'nivo': '@nivo/core', '@mui/icons-material': '@mui/icons-material',
  'react-dnd': 'react-dnd',
};

// GitHub repo mapping
export const REPOS = {
  'zustand': 'pmndrs/zustand', 'jotai': 'pmndrs/jotai', 'immer': 'immerjs/immer',
  '@reduxjs/toolkit': 'reduxjs/redux-toolkit', 'react-router': 'remix-run/react-router',
  '@radix-ui/react-dialog': 'radix-ui/primitives', '@mui/material': 'mui/material-ui',
  'antd': 'ant-design/ant-design',
  '@headlessui/react': 'tailwindlabs/headlessui', 'cmdk': 'pacocoursey/cmdk',
  'vaul': 'emilkowalski/vaul', 'react-day-picker': 'gpbl/react-day-picker',
  'embla-carousel-react': 'davidjerleke/embla-carousel', 'react-colorful': 'omgovich/react-colorful',
  '@floating-ui/react': 'floating-ui/floating-ui', 'react-popper': 'popperjs/react-popper',
  'react-tooltip': 'ReactTooltip/react-tooltip', '@tanstack/react-query': 'TanStack/query',
  'swr': 'vercel/swr', '@tanstack/react-table': 'TanStack/table',
  '@tanstack/react-virtual': 'TanStack/virtual', 'react-hook-form': 'react-hook-form/react-hook-form',
  'formik': 'jaredpalmer/formik', 'react-dropzone': 'react-dropzone/react-dropzone',
  'react-number-format': 's-yadav/react-number-format', 'framer-motion': 'motiondivision/motion',
  '@react-spring/web': 'pmndrs/react-spring', 'react-transition-group': 'reactjs/react-transition-group',
  '@emotion/react': 'emotion-js/emotion', '@emotion/styled': 'emotion-js/emotion',
  'styled-components': 'styled-components/styled-components', 'tailwindcss': 'tailwindlabs/tailwindcss',
  '@dnd-kit/core': 'clauderic/dnd-kit', 'react-draggable': 'react-grid-layout/react-draggable',
  'react-resizable': 'react-grid-layout/react-resizable', 'sonner': 'emilkowalski/sonner',
  'react-hot-toast': 'timolins/react-hot-toast', 'react-toastify': 'fkhadra/react-toastify',
  'notistack': 'iamhosseindhv/notistack', 'react-icons': 'react-icons/react-icons',
  'react-markdown': 'remarkjs/react-markdown', 'react-i18next': 'i18next/react-i18next',
  'react-helmet': 'nfl/react-helmet', 'react-syntax-highlighter': 'react-syntax-highlighter/react-syntax-highlighter',
  'react-copy-to-clipboard': 'nkbt/react-copy-to-clipboard', 'react-player': 'cookpete/react-player',
  'usehooks-ts': 'juliencrn/usehooks-ts', 'react-use': 'streamich/react-use',
  'react-window': 'bvaughn/react-window', 'recharts': 'recharts/recharts',
  'react-select': 'JedWatson/react-select', 'react-datepicker': 'Hacker0x01/react-datepicker',
  'ag-grid-react': 'ag-grid/ag-grid', 'clsx': 'lukeed/clsx', 'classnames': 'JedWatson/classnames',
  'lucide-react': 'lucide-icons/lucide', 'react-error-boundary': 'bvaughn/react-error-boundary',
  'react-intersection-observer': 'thebuilder/react-intersection-observer',
  '@heroicons/react': 'tailwindlabs/heroicons', 'valtio': 'pmndrs/valtio',
  'react-chartjs-2': 'reactchartjs/react-chartjs-2', 'victory': 'FormidableLabs/victory',
  '@radix-ui/react-icons': 'radix-ui/icons', '@phosphor-icons/react': 'phosphor-icons/react',
  'react-apexcharts': 'apexcharts/react-apexcharts', '@nivo/core': 'plouc/nivo',
  'react-beautiful-dnd': 'atlassian/react-beautiful-dnd', 'downshift': 'downshift-js/downshift',
  'react-modal': 'reactjs/react-modal', 'react-tabs': 'reactjs/react-tabs',
  'react-paginate': 'AdeleD/react-paginate', 'react-slick': 'akiran/react-slick',
  'react-virtuoso': 'petyosi/react-virtuoso', 'react-pdf': 'wojtekmaj/react-pdf',
  '@tanstack/react-router': 'TanStack/router', '@tanstack/react-form': 'TanStack/form',
  'react-hotkeys-hook': 'JohannesKlawornn/react-hotkeys-hook',
  'use-debounce': 'xnimorz/use-debounce', 'react-responsive': 'yocontra/react-responsive',
  '@uidotdev/usehooks': 'uidotdev/usehooks', 'react-loading-skeleton': 'dvtng/react-loading-skeleton',
  'react-spinners': 'davidhu2000/react-spinners',
  'react-textarea-autosize': 'Andarist/react-textarea-autosize',
  'react-scroll': 'fisshy/react-scroll', 'react-countup': 'glennreyes/react-countup',
  'react-fast-marquee': 'justin-chu/react-fast-marquee',
  'react-type-animation': 'maxeth/react-type-animation',
  'react-confetti': 'alampros/react-confetti', 'react-lottie-player': 'mifi/react-lottie-player',
  'react-aria-components': 'adobe/react-spectrum', 'react-qr-code': 'rosskhanas/react-qr-code',
  'react-resizable-panels': 'bvaughn/react-resizable-panels',
  'input-otp': 'guilhermerodz/input-otp', 'react-json-view-lite': 'AnyRoad/react-json-view-lite',
  'react-dnd': 'react-dnd/react-dnd', '@mui/icons-material': 'mui/material-ui',
};

export function npmPkg(name) {
  if (NPM[name]) return NPM[name];
  if (name.startsWith('@') || name === name.toLowerCase()) return name;
  return name.toLowerCase().replace(/\s+/g, '-');
}

export const categories = ['All', ...new Set(pkgs.map(p => p.c))];

export const sortOrder = { pass: 0, partial: 1, untested: 2, expected: 3, investigating: 4 };
export const badgeMap = { pass: 'badge-pass', partial: 'badge-partial', investigating: 'badge-wip', expected: 'badge-expected', untested: 'badge-expected' };
export const labelMap = { pass: 'Verified', partial: 'Partial', investigating: 'Investigating', expected: 'Expected', untested: 'Untested' };
