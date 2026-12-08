import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  root: 'web',
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': 'http://localhost:4317', '/auth': 'http://localhost:4317', '/feed': 'http://localhost:4317' } },
});
