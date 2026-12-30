import { defineConfig } from 'vitest/config';
import { solidJsx } from './solid-jsx.ts';

export default defineConfig({
  plugins: [solidJsx('dom')],
  resolve: {
    conditions: ['browser', 'development'],
  },
  ssr: {
    resolve: {
      conditions: ['browser', 'development'],
    },
  },
  test: {
    name: 'solid',
    globals: true,
    environment: 'happy-dom',
    setupFiles: ['./src/test-setup.ts'],
    typecheck: {
      enabled: true,
      include: ['src/**/*.test-d.ts'],
      tsconfig: './tsconfig.json',
    },
    server: {
      deps: {
        inline: [/solid-js/, /@solidjs/],
      },
    },
  },
});
