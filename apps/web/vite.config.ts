/**
 * Vite config for the TX-01 dashboard (P6).
 * Dev: `/api` is proxied to the twin server on :3000 so the app is same-origin (no CORS) and the
 * SSE stream passes through unbuffered (http-proxy streams; the server route has no compression).
 */
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const SERVER = process.env.TWIN_SERVER ?? 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: SERVER, changeOrigin: true },
    },
  },
  build: { outDir: 'dist', sourcemap: true, chunkSizeWarningLimit: 1200 },
  test: { include: ['test/**/*.test.ts'], environment: 'node' },
});
