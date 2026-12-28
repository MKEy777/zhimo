import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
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
