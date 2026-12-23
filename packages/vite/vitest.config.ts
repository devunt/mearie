import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'vite',
    globals: true,
    environment: 'node',
  },
});
