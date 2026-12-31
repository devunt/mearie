import { defineConfig } from 'tsdown';

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['esm', 'cjs'],
  clean: true,
  dts: true,
  external: ['solid-js', '@solidjs/web'],
  // It warns about CommonJS if all supported versions of Node.js can `require` ESM, and in CI a warning fails the build.
  checks: { legacyCjs: false },
});
