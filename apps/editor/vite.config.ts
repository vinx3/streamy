import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// `vite dev` proxies the API to the daemon; the token comes from VITE_STREAMY_TOKEN when the
// daemon has not injected the meta tag (it only does so for the built app it serves).
const target = process.env['STREAMY_API'] ?? 'http://127.0.0.1:47800';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: false,
    proxy: { '/api': { target, changeOrigin: true } },
  },
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: true, target: 'es2022' },
});
