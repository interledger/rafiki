import { reactRouter } from '@react-router/dev/vite'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [reactRouter()],
  resolve: {
    alias: {
      '~': fileURLToPath(new URL('./app', import.meta.url))
    }
  },
  ssr: {
    // @apollo/client v3 ships CommonJS without usable named ESM exports for Node.
    noExternal: ['@apollo/client']
  },
  server: {
    host: true,
    port: Number(process.env.PORT ?? 3010),
    strictPort: true
  }
})
