import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import { reactCompat } from 'what-react/vite';

export default defineConfig({
  root: 'src',
  plugins: [tailwindcss(), reactCompat()],
  server: {
    port: 4580,
  },
});
