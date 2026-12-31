import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Optional: set VITE_BACKEND_TARGET=https://your-domain.com to develop UI locally against cloud backend
const target = process.env.VITE_BACKEND_TARGET || 'http://127.0.0.1:3001';
const wsTarget = target.replace(/^http/i, 'ws');
const rtcTarget = process.env.VITE_BACKEND_TARGET || 'http://127.0.0.1:1985';

export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      // Load external /ort/*.wasm at runtime instead of emitting a duplicate 15 MB copy in /assets/
      'onnxruntime-web/wasm': path.resolve(__dirname, 'node_modules/onnxruntime-web/dist/ort.wasm.min.mjs'),
    },
  },
  server: {
    port: 5173,
    host: true,
    proxy: {
      '/api': { target, changeOrigin: true, secure: false },
      '/ws': {
        target: wsTarget,
        ws: true,
        changeOrigin: true,
        secure: false,
      },
      '/rtc/v1': { target: rtcTarget, changeOrigin: true, secure: false },
    },
  },
});
