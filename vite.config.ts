import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

// https://vite.dev/config/
export default defineConfig({
  // Rutas relativas: funciona en la raíz de un dominio y bajo una ruta del
  // proxy inverso de Oracle (p. ej. /aula-rec/) sin recompilar.
  base: './',
  plugins: [react()],
  server: {
    // En desarrollo, la API del historial vive en el servidor propio.
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.{test,spec}.{ts,tsx}'],
  },
});
