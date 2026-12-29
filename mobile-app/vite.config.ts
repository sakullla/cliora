import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

const rootDir = decodeURIComponent(new URL('.', import.meta.url).pathname);
const parentDir = decodeURIComponent(new URL('..', import.meta.url).pathname);
const repoSrcDir = decodeURIComponent(new URL('../src', import.meta.url).pathname);
const katexPkgDir = decodeURIComponent(new URL('../node_modules/katex', import.meta.url).pathname);
const mermaidPkgDir = decodeURIComponent(new URL('../node_modules/mermaid', import.meta.url).pathname);
const codemirrorLanguageDir = decodeURIComponent(new URL('../node_modules/@codemirror/language', import.meta.url).pathname);
const codemirrorLegacyModesDir = decodeURIComponent(new URL('../node_modules/@codemirror/legacy-modes', import.meta.url).pathname);
const codemirrorLangMarkdownDir = decodeURIComponent(new URL('../node_modules/@codemirror/lang-markdown', import.meta.url).pathname);
const codemirrorLangJsonDir = decodeURIComponent(new URL('../node_modules/@codemirror/lang-json', import.meta.url).pathname);
const lezerHighlightDir = decodeURIComponent(new URL('../node_modules/@lezer/highlight', import.meta.url).pathname);

/**
 * Strips legacy `.woff` and `.ttf` font sources from KaTeX CSS `@font-face` rules so Vite
 * only emits modern compact `.woff2` fonts (supported by 100% of ES2022/mobile browsers).
 */
function stripLegacyKatexFontsPlugin(): Plugin {
  return {
    name: 'cliora-strip-legacy-katex-fonts',
    enforce: 'pre',
    transform(code, id) {
      if (!id.includes('katex') || !id.endsWith('.css')) return null;
      const cleaned = code
        .replace(/,\s*url\([^)]+\.woff\)\s*format\(["']woff["']\)/g, '')
        .replace(/,\s*url\([^)]+\.ttf\)\s*format\(["']truetype["']\)/g, '');
      return cleaned === code ? null : { code: cleaned, map: null };
    },
  };
}

export default defineConfig({
  plugins: [stripLegacyKatexFontsPlugin(), react()],
  clearScreen: false,
  resolve: {
    alias: {
      '@cliora': repoSrcDir,
      katex: katexPkgDir,
      mermaid: mermaidPkgDir,
      '@codemirror/language': codemirrorLanguageDir,
      '@codemirror/legacy-modes': codemirrorLegacyModesDir,
      '@codemirror/lang-markdown': codemirrorLangMarkdownDir,
      '@codemirror/lang-json': codemirrorLangJsonDir,
      '@lezer/highlight': lezerHighlightDir,
    },
    dedupe: ['react', 'react-dom', 'katex', 'mermaid'],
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
            { name: 'vendor-tauri', test: /[\\/]node_modules[\\/]@tauri-apps[\\/]api[\\/]/, priority: 26 },
            { name: 'vendor-katex', test: /[\\/]node_modules[\\/]katex[\\/]/, priority: 24 },
          ],
        },
      },
    },
  },
});
