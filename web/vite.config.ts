import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// In dev, /api and /verify go to the gateway (npm run dev while the platform runs).
export default defineConfig({ plugins: [react()], server: { proxy: { '/api': 'http://localhost:8080', '/verify': 'http://localhost:8080' } } });
