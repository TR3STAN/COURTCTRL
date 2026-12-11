import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const root = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root,
  server: {
    host: 'localhost',
    port: 5173,
    strictPort: true,
    cors: true,
  },
  build: {
    outDir: path.resolve(root, 'assets/build'),
    emptyOutDir: true,
    rollupOptions: {
      input: path.resolve(root, 'frontend/main.js'),
      output: {
        entryFileNames: 'main.js',
        assetFileNames: (asset) => asset.name?.endsWith('.css') ? 'main.css' : '[name]-[hash][extname]',
      },
    },
  },
});
