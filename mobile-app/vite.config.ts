import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const rootDir = decodeURIComponent(new URL('.', import.meta.url).pathname);
const parentDir = decodeURIComponent(new URL('..', import.meta.url).pathname);
const repoSrcDir = decodeURIComponent(new URL('../src', import.meta.url).pathname);

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  resolve: {
    alias: {
      '@cliora': repoSrcDir,
    },
    dedupe: ['react', 'react-dom'],
  },
  server: {
    port: 1421,
    strictPort: true,
    host: '127.0.0.1',
    fs: {
      allow: [rootDir, parentDir],
    },
    watch: {
      ignored: ['**/src-tauri/target/**'],
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 1421,
  },
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
  build: {
    target: 'es2022',
    outDir: 'dist',
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-react', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: 'vendor-crypto', test: /[\\/]node_modules[\\/]@noble[\\/]/, priority: 28 },
            { name: 'vendor-codemirror', test: /[\\/]node_modules[\\/](@codemirror|@lezer)[\\/]/, priority: 26 },
            { name: 'vendor-xterm', test: /[\\/]node_modules[\\/]@xterm[\\/]/, priority: 25 },
          ],
        },
      },
    },
  },
});
