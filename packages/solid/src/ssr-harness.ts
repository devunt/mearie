import { createViteServer } from 'vitest/node';
import { createComponent, hydrate } from '@solidjs/web';
import type { Client } from '@mearie/core';
import { afterAll } from 'vitest';
import { solidJsx } from '../solid-jsx.ts';
import { fixtures, type FixtureName, type RenderOptions, type ServerRender } from './ssr-fixtures.tsx';
import { tick } from './test-utils.tsx';

type ViteServer = Awaited<ReturnType<typeof createViteServer>>;

let server: Promise<ViteServer> | undefined;

afterAll(async () => {
  const started = await server;
  await started?.close();
});

/** The server build runs in a Vite of its own, since the one that runs the tests resolves everything for the browser. */
const startServer = (): Promise<ViteServer> =>
  createViteServer({
    configFile: false,
    root: import.meta.dirname,
    logLevel: 'error',
    appType: 'custom',
    server: { middlewareMode: true, ws: false, hmr: false, watch: null },
    plugins: [solidJsx('ssr')],
    optimizeDeps: { noDiscovery: true, include: [] },
    ssr: {
      noExternal: [/solid-js/, /@solidjs/, /@mearie/],
      resolve: { conditions: ['node', 'development'] },
    },
  });

/**
 * Renders a fixture with the server build of Solid and of this package.
 * @param fixture - The fixture.
 * @param options - How to render it.
 * @returns What the server sent, requested and reported.
 */
export const renderOnServer = async (fixture: FixtureName, options?: RenderOptions): Promise<ServerRender> => {
  server ??= startServer();
  const vite = await server;
  const { renderFixture } = (await vite.ssrLoadModule('/ssr-fixtures.tsx')) as typeof import('./ssr-fixtures.tsx');

  return renderFixture(fixture, options);
};

const SCRIPT = /<script[^>]*>([\s\S]*?)<\/script>/g;

/** Inserts the markup of a chunk, then runs its scripts, which `innerHTML` would not. */
const feed = (chunk: string, insert: (markup: string) => void): void => {
  insert(chunk.replaceAll(SCRIPT, ''));
  for (const [, script] of chunk.matchAll(SCRIPT)) {
    // Scripts of a page run in the global scope.
    (0, eval)(script!);
  }
};

type Page = {
  /** Hydrates the page. The fixture gets one client unless it says otherwise. */
  hydrate: (...clients: Client[]) => { root: HTMLElement; dispose: () => void };
  /** Adds the next chunk to the page and returns `false` if there was none. */
  feedNext: () => Promise<boolean>;
  feedAll: () => Promise<void>;
};

/**
 * Opens a page that has received the shell of a server render, and none of the chunks that follow it.
 * @param render - The server render.
 * @returns The page.
 */
export const openPage = (render: ServerRender): Page => {
  delete (globalThis as { _$HY?: unknown })._$HY;

  const root = document.createElement('div');
  document.body.replaceChildren(root);

  const [shell = '', ...chunks] = render.chunks;
  feed(render.head, () => {});
  feed(shell, (markup) => {
    root.innerHTML = markup;
  });

  const feedNext = async (): Promise<boolean> => {
    const chunk = chunks.shift();
    if (chunk === undefined) return false;

    feed(chunk, (markup) => {
      document.body.insertAdjacentHTML('beforeend', markup);
    });
    await tick();
    return true;
  };

  return {
    hydrate: (...clients) => ({
      root,
      dispose: hydrate(() => createComponent(fixtures[render.fixture].App, { clients }), root),
    }),
    feedNext,
    feedAll: async () => {
      while (await feedNext());
    },
  };
};
