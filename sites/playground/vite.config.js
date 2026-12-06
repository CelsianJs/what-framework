import { defineConfig } from 'vite';

const vendorModule = /^vendor\/(?:what-framework(?:-render)?|chunk-[A-Za-z0-9_-]+)\.js(?:[?]|$)/;

function publicVendorCORS(server) {
  server.middlewares.use((req, res, next) => {
    const base = req.url.startsWith(server.config.base) ? server.config.base : '/';
    if (vendorModule.test(req.url.slice(base.length))) {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }
    next();
  });
}

export default defineConfig({
  root: '.',
  plugins: [{
    name: 'playground-public-vendor-cors',
    configureServer: publicVendorCORS,
    configurePreviewServer: publicVendorCORS,
  }],
  optimizeDeps: {
    // These imports first appear when the lazy compiler worker starts.
    include: ['@babel/standalone', 'what-compiler/babel'],
  },
  server: {
    port: 5177,
    open: false,
  },
  build: {
    outDir: 'dist',
  },
});
