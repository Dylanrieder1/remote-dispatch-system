import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

export default defineConfig({
  base: '/m/',
  plugins: [vue()],
  server: {
    port: 5174,
    host: true,
    proxy: {
      '/api': 'http://127.0.0.1:3001',
      '/ws': {
        target: 'ws://127.0.0.1:3001',
        ws: true,
      },
      '/rtc/v1': 'http://127.0.0.1:1985',
    },
  },
});
