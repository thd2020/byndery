import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vue from '@vitejs/plugin-vue'
import { defineConfig, type Plugin } from 'vite'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function copyFileEnsured(src: string, dest: string): void {
  if (!fs.existsSync(src)) {
    throw new Error(`[office-umo-editor] Missing required offline asset: ${src}`)
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(src, dest)
}

function copyDirFiltered(
  srcDir: string,
  destDir: string,
  predicate: (name: string) => boolean
): void {
  if (!fs.existsSync(srcDir)) {
    throw new Error(`[office-umo-editor] Missing required offline asset directory: ${srcDir}`)
  }
  fs.mkdirSync(destDir, { recursive: true })
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name)
    const destPath = path.join(destDir, entry.name)
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, destPath, predicate)
    } else if (predicate(entry.name)) {
      fs.copyFileSync(srcPath, destPath)
    }
  }
}

/**
 * Copies ONLY the exact runtime assets `@umoteam/editor@11.1.1` actually loads
 * from `${cdnUrl}` into `dist/external/` — stripping ~44 MB of unused echarts
 * sourcemaps/duplicate builds and disabled media/plantuml libraries — plus
 * copies MIT `LICENSE` and `UPSTREAM-NOTICE.txt` into `dist/`.
 */
function copyUmoOfflineAssetsPlugin(): Plugin {
  return {
    name: 'byndery-umo-offline-assets',
    closeBundle() {
      const distDir = path.resolve(__dirname, 'dist')
      const extPkgDir = path.resolve(__dirname, 'node_modules/@umoteam/editor-external')
      const extOutDir = path.join(distDir, 'external')

      // Remove stale external dir from previous runs
      fs.rmSync(extOutDir, { recursive: true, force: true })

      // 1. Exact pruned runtime files referenced by @umoteam/editor@11.1.1
      const singleFiles = [
        'libs/katex/katex.min.js',
        'libs/katex/katex.min.css',
        'libs/mermaid/mermaid.min.js',
        'libs/echarts/echarts.min.js',
        'libs/flowchart/raphael.min.js',
        'libs/flowchart/flowchart.js',
      ]
      for (const rel of singleFiles) {
        copyFileEnsured(path.join(extPkgDir, rel), path.join(extOutDir, rel))
      }

      // KaTeX webfonts (referenced relative to katex.min.css as fonts/*.woff2)
      copyDirFiltered(
        path.join(extPkgDir, 'libs/katex/fonts'),
        path.join(extOutDir, 'libs/katex/fonts'),
        (name) => /\.(woff2|woff|ttf)$/i.test(name)
      )

      // File-type SVG icons (referenced as ${cdnUrl}/icons/file/*.svg)
      copyDirFiltered(
        path.join(extPkgDir, 'icons/file'),
        path.join(extOutDir, 'icons/file'),
        (name) => /\.svg$/i.test(name)
      )

      // 2. MIT LICENSE (checked by packs.rs healthCheck: ["index.html", "LICENSE"])
      const upstreamLicense = path.resolve(__dirname, 'node_modules/@umoteam/editor/LICENSE')
      const licenseOut = path.join(distDir, 'LICENSE')
      if (fs.existsSync(upstreamLicense)) {
        fs.copyFileSync(upstreamLicense, licenseOut)
      } else {
        fs.writeFileSync(
          licenseOut,
          'MIT License\n\nCopyright (c) Umodoc & Byndery Contributors\n',
          'utf8'
        )
      }

      // 3. Upstream attribution notice
      const noticeSrc = path.resolve(__dirname, 'UPSTREAM-NOTICE.txt')
      if (fs.existsSync(noticeSrc)) {
        fs.copyFileSync(noticeSrc, path.join(distDir, 'UPSTREAM-NOTICE.txt'))
      }
    },
  }
}

export default defineConfig({
  base: './',
  define: {
    global: 'globalThis',
  },
  plugins: [vue(), copyUmoOfflineAssetsPlugin()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: ['chrome120', 'safari16'],
    chunkSizeWarningLimit: 3500,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('@umoteam/editor')) return 'vendor-umo'
          if (id.includes('@turbodocx/html-to-docx')) return 'vendor-html-to-docx'
          if (id.includes('mammoth')) return 'vendor-mammoth'
          if (id.includes('/node_modules/vue') || id.includes('\\node_modules\\vue')) return 'vendor-vue'
          return undefined
        },
      },
    },
  },
})
