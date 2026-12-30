// @ts-expect-error -- the package ships no type declarations
import babelPlugin from '@solidjs/babel-plugin';
import { transformAsync } from '@babel/core';
import type { Plugin } from 'vitest/config';

/**
 * Compiles the JSX of the tests. `@solidjs/vite-plugin` requires a newer Vite than the one the workspace tests run on.
 * Types are left in place for esbuild to strip.
 * @param generate - Whether to compile for the browser or for server rendering.
 * @returns The Vite plugin.
 */
export const solidJsx = (generate: 'dom' | 'ssr'): Plugin => ({
  name: 'solid-jsx',
  enforce: 'pre',
  transform: async (code, id) => {
    const [filename] = id.split('?');
    if (!filename?.endsWith('.tsx')) return;

    const result = await transformAsync(code, {
      filename,
      babelrc: false,
      configFile: false,
      sourceMaps: true,
      parserOpts: { plugins: ['typescript', 'jsx'] },
      plugins: [[babelPlugin, { generate, hydratable: true }]],
    });
    if (!result?.code) return;

    return { code: result.code, map: result.map };
  },
});
