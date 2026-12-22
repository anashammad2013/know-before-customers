import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Everything is served from one origin, so neither the API nor the Collector needs CORS.
const proxy = {
  '/api': `http://127.0.0.1:${process.env.API_PORT ?? 4000}`,
  '/otlp': { target: 'http://127.0.0.1:4319', rewrite: (path: string) => path.replace(/^\/otlp/, '') },
};

export default defineConfig({
  plugins: [react()],
  server: { host: '127.0.0.1', port: 5173, strictPort: true, proxy },
  preview: { host: '127.0.0.1', port: 5173, strictPort: true, proxy },
});
