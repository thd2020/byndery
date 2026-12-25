import { resolve } from 'node:path'
import { defineConfig } from 'vite'

const packRoot = resolve(import.meta.dirname)

export default defineConfig({
  root: resolve(packRoot, 'overlay'),
  base: './',
  build: {
    outDir: resolve(packRoot, 'dist'),
    emptyOutDir: false,
    sourcemap: false,
    target: 'es2022',
    assetsInlineLimit: 0,
    rollupOptions: {
      input: resolve(packRoot, 'overlay', 'index.html'),
    },
  },
})
