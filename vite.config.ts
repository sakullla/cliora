import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  clearScreen: false,
  // Each Playwright run starts a dedicated preview of one fixed build. Reuse the
  // downloaded files across navigations without changing normal preview or dev.
  preview: mode === 'test' ? { headers: { 'Cache-Control': 'private, max-age=3600' } } : undefined,
  server: {
    port: 1420,
    strictPort: true,
    host: '127.0.0.1',
    watch: { ignored: ['**/src-tauri/target/**'] },
  },
  envPrefix: ['VITE_', 'TAURI_ENV_*'],
  build: {
    target: 'es2022',
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-react', test: /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: 'vendor-i18n', test: /[\\/]node_modules[\\/](i18next|react-i18next)[\\/]/, priority: 25 },
            { name: 'vendor-xterm', test: /[\\/]node_modules[\\/]@xterm[\\/]/, priority: 25 },
            { name: 'vendor-codemirror', test: /[\\/]node_modules[\\/](@codemirror|@lezer)[\\/]/, priority: 25 },
          ],
        },
      },
    },
  },
}));
