import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  worker: { format: 'es' },
  // Three.js alone is ~600 kB; one cached chunk is fine for a game
  build: { chunkSizeWarningLimit: 1200 },
  test: { environment: 'node' },
});
