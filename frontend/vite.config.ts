import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api/identity': 'http://localhost:3001',
      '/api/allocation': 'http://localhost:3002',
      '/api/scoring': 'http://localhost:3003',
      '/api/notify': 'http://localhost:3004',
      '/ws': { target: 'ws://localhost:3004', ws: true },
      '/api/read': 'http://localhost:3005',
      '/sim': 'http://localhost:3006'
    }
  }
});
