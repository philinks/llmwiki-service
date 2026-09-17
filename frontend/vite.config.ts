import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// 开发态：/api 代理到本地后端（默认 http://localhost:8080）。
// 后端未启动时由 src/api.ts 的 mock 兜底，界面不会白屏。
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:8080',
        changeOrigin: true,
      },
    },
  },
  preview: {
    port: 4173,
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
  },
})