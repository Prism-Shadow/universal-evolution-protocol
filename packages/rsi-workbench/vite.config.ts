import { defineConfig } from 'vite';

export default defineConfig({
  base: './',
  build: {
    target: 'es2022',
    modulePreload: false,
    cssCodeSplit: false,
    rollupOptions: { output: { entryFileNames: 'desktop.js', assetFileNames: 'desktop.[ext]' } },
  },
});
