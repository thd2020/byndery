import { defineConfig } from 'vite'

// The renderer: plain TypeScript pages, served to Tauri's web view.
// Heavy editor, Markdown, math, diagram, diff and settings modules are
// code-split so Terminal-only windows boot immediately without loading them.
export default defineConfig({
  root: 'src/renderer',
  clearScreen: false,
  server: { port: 5173, strictPort: true, fs: { allow: ['../..'] } },
  build: {
    outDir: '../../out/renderer',
    emptyOutDir: true,
    target: ['chrome120', 'safari16'],
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/@xterm/')) return 'vendor-xterm'
          if (id.includes('node_modules/@codemirror/') || id.includes('node_modules/@lezer/') || id.includes('node_modules/codemirror')) return 'vendor-cm'
          if (id.includes('node_modules/mermaid') || id.includes('node_modules/d3') || id.includes('node_modules/cytoscape') || id.includes('node_modules/elkjs')) return 'vendor-mermaid'
          if (id.includes('node_modules/katex')) return 'vendor-katex'
          if (id.includes('node_modules/marked') || id.includes('node_modules/dompurify') || id.includes('node_modules/yaml')) return 'vendor-md-utils'
          if (id.includes('node_modules/@tiptap/') || id.includes('node_modules/prosemirror-')) return 'vendor-tiptap'
          if (id.includes('node_modules/@shbernal/ts-xlsx') || id.includes('node_modules/papaparse')) return 'vendor-workbook'
          if (id.includes('node_modules/pptxtojson') || id.includes('node_modules/jszip')) return 'vendor-pptx'
          if (id.includes('node_modules/pdfjs-dist')) return 'vendor-pdfjs'
          if (id.includes('node_modules/@cantoo/pdf-lib')) return 'vendor-pdflib'
          return undefined
        }
      }
    }
  }
})
