import { defineConfig } from 'vite';
import tailwindcss from '@tailwindcss/vite';
import solid from '@solidjs/vite-plugin';
import { fileRoutes } from 'filesystem-routing/vite';
import mearie from 'mearie/vite';

export default defineConfig({
  plugins: [
    tailwindcss(),
    mearie(),
    // `extensions` also compiles the route modules of `fileRoutes`, whose ids end in a query string.
    solid({ start: true, ssr: true, extensions: ['.jsx', '.tsx'] }),
    fileRoutes(),
  ],
});
