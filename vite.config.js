import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiPort = Number(env.PORT) || 3003
  return {
    plugins: [react()],
    server: {
      host: true,
      port: 5173,
      proxy: { '/api': `http://127.0.0.1:${apiPort}` },
    },
  }
})
