import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { writeFileSync } from 'node:fs'
import { relative } from 'node:path'

export default defineConfig({
  plugins: [react(), {
    name: 'zhimo-notices',
    generateBundle(_, bundle) {
      if (!process.env.ZHIMO_BUNDLE_INVENTORY) return
      const packages = new Set<string>()
      for (const item of Object.values(bundle)) {
        if (item.type !== 'chunk') continue
        for (const id of Object.keys(item.modules)) {
          const path = relative(process.cwd(), id.replace(/^\0/, '')).replaceAll('\\', '/')
          const pkg = path.match(/^(node_modules\/(?:.*\/node_modules\/)?(?:@[^/]+\/)?[^/?]+)/)?.[1]
          if (pkg) packages.add(pkg)
        }
      }
      writeFileSync(process.env.ZHIMO_BUNDLE_INVENTORY, JSON.stringify([...packages].sort()))
    },
  }],
  optimizeDeps: { include: ['@assistant-ui/react', '@xyflow/react', '@dagrejs/dagre', 'streamdown/core', 'diff'] },
  server: {
    host: '127.0.0.1',
    fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.local/**', '**/.runtime/**', '**/*.sqlite*'] },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:18769',
        changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReq', (upstream, request) => {
            if (request.headers.origin === 'http://127.0.0.1:5173') {
              upstream.setHeader('origin', 'http://127.0.0.1:18769')
            }
          })
        }
      }
    }
  }
})
