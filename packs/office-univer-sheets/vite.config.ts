import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'

const rootDir = path.dirname(fileURLToPath(import.meta.url))

function findUniverLicense(): string {
  const candidates = [
    path.join(rootDir, 'node_modules', '@univerjs', 'presets', 'LICENSE'),
    path.join(rootDir, 'node_modules', '@univerjs', 'preset-sheets-core', 'LICENSE'),
    path.join(rootDir, 'node_modules', '@univerjs', 'core', 'LICENSE'),
    path.join(rootDir, 'LICENSE')
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  throw new Error(
    'Could not locate Apache-2.0 LICENSE file in node_modules/@univerjs/* or packs/office-univer-sheets/LICENSE'
  )
}

function packAssetsPlugin(): Plugin {
  return {
    name: 'byndery-univer-pack-assets',
    closeBundle() {
      const distDir = path.join(rootDir, 'dist')
      fs.mkdirSync(distDir, { recursive: true })

      // 1. Copy Apache-2.0 LICENSE required by packs.rs healthCheck: ["index.html", "LICENSE"]
      const licenseSrc = findUniverLicense()
      fs.copyFileSync(licenseSrc, path.join(distDir, 'LICENSE'))

      // 2. Copy UPSTREAM-NOTICE.txt
      const noticeSrc = path.join(rootDir, 'UPSTREAM-NOTICE.txt')
      if (fs.existsSync(noticeSrc)) {
        fs.copyFileSync(noticeSrc, path.join(distDir, 'UPSTREAM-NOTICE.txt'))
      }

      // 3. Enforce strict offline CSP hygiene: no inline <script> blocks in dist/index.html
      const indexPath = path.join(distDir, 'index.html')
      if (fs.existsSync(indexPath)) {
        const html = fs.readFileSync(indexPath, 'utf8')
        const inlineScript = /<script(?![^>]*\bsrc\s*=)[^>]*>[\s\S]*?<\/script>/i
        if (inlineScript.test(html)) {
          throw new Error('CSP violation: inline <script> detected in dist/index.html')
        }
      }
    }
  }
}

export default defineConfig({
  base: '',
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: ['chrome120', 'safari16'],
    sourcemap: false,
    cssCodeSplit: false,
    chunkSizeWarningLimit: 16000,
    rolldownOptions: {
      onwarn(warning, defaultHandler) {
        if (warning.code === 'MODULE_LEVEL_DIRECTIVE') return
        defaultHandler(warning)
      },
      output: {
        codeSplitting: {
          groups: [
            { name: 'vendor-react', test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/, priority: 30 },
            { name: 'vendor-rxjs', test: /node_modules[\\/]rxjs[\\/]/, priority: 25 },
            { name: 'vendor-univer', test: /node_modules[\\/]@univerjs[\\/]/, priority: 20 }
          ]
        }
      }
    }
  },
  plugins: [packAssetsPlugin()]
})
