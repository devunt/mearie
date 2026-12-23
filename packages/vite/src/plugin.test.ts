import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer, type HotPayload, type Plugin, type ViteDevServer } from 'vite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mearie } from './plugin.ts';

const page = (query: string, text = 'page') => `
import { graphql } from '$mearie';
export const text = '${text}';
export const document = graphql(\`${query}\`);
import.meta.hot?.accept();
`;

const entry = `
import './page.ts';
import { graphql } from '$mearie';
export const document = graphql(\`query Entry { name }\`);
`;

const schemaEntry = `
import './page.ts';
export { schema } from '$mearie/schema';
`;

describe('mearie', () => {
  let root: string;
  let server: ViteDevServer;

  const start = async (plugins: Plugin[] = []) => {
    server = await createServer({
      root,
      configFile: false,
      logLevel: 'silent',
      server: { middlewareMode: true, ws: false, watch: null },
      plugins: [mearie(), ...plugins],
    });

    for (const environment of [server.environments.client, server.environments.ssr]) {
      await environment.transformRequest('/entry.ts');
      await environment.transformRequest('/page.ts');
      await environment.transformRequest('$mearie');
      await environment.transformRequest('$mearie/schema');
    }
  };

  const generatedCode = async (environment: 'client' | 'ssr') => {
    const result = await server.environments[environment].transformRequest('$mearie');
    return result!.code;
  };

  // Changes the files, and gives each update sent to the browser with the generated code the browser would load then.
  const change = async (files: Record<string, string>, updateCount = 1) => {
    const updates: { payload: HotPayload; code: Promise<string> }[] = [];
    vi.spyOn(server.environments.client.hot, 'send').mockImplementation((payload: unknown) => {
      updates.push({ payload: payload as HotPayload, code: generatedCode('client') });
    });

    for (const [name, content] of Object.entries(files)) {
      await writeFile(path.join(root, name), content);
    }
    for (const name of Object.keys(files)) {
      server.watcher.emit('change', path.join(root, name));
    }

    await vi.waitFor(() => expect(updates.length).toBeGreaterThanOrEqual(updateCount), 5000);

    return Promise.all(updates.map(async ({ payload, code }) => ({ payload, code: await code })));
  };

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'mearie-vite-')));
    vi.spyOn(process, 'cwd').mockReturnValue(root);

    await writeFile(path.join(root, 'schema.graphql'), 'type Query { name: String age: Int }');
    await writeFile(path.join(root, 'entry.ts'), entry);
    await writeFile(path.join(root, 'page.ts'), page('query Page { name }'));
  });

  afterEach(async () => {
    await server.close();
    vi.restoreAllMocks();
    await rm(root, { recursive: true });
  });

  it('should send a changed document together with the code generated for it', async () => {
    await start();

    const [update] = await change({ 'page.ts': page('query Page { name age }') });

    expect(update!.code).toContain('query Page { name age }');
  });

  it('should reload the generated code in every environment', async () => {
    await start();

    await change({ 'page.ts': page('query Page { name age }') });

    await vi.waitFor(async () => expect(await generatedCode('ssr')).toContain('query Page { name age }'), 5000);
  });

  it('should keep the generated code when another plugin replaces the modules to update', async () => {
    await start([
      { name: 'own-modules', hotUpdate: ({ file, modules }) => modules.filter((module) => module.file === file) },
    ]);

    const [update] = await change({ 'page.ts': page('query Page { name age }') });

    expect(update!.code).toContain('query Page { name age }');
  });

  it('should not update the generated code when no document changes', async () => {
    await start();

    const [update] = await change({ 'page.ts': page('query Page { name }', 'changed') });

    expect(update!.payload).toMatchObject({ type: 'update', updates: [{ path: '/page.ts' }] });
  });

  it('should not update what imports only the schema when a document changes', async () => {
    await writeFile(path.join(root, 'entry.ts'), schemaEntry);
    await start();

    const [update] = await change({ 'page.ts': page('query Page { name age }') });

    expect(update!.payload).toMatchObject({ type: 'update', updates: [{ path: '/page.ts' }] });
  });

  it('should reload what imports the schema when the schema changes', async () => {
    await writeFile(path.join(root, 'entry.ts'), schemaEntry);
    await start();

    const [update] = await change({
      'schema.graphql': 'type Query { name: String age: Int user: User } type User { id: ID! }',
    });
    const schema = await server.environments.client.transformRequest('$mearie/schema');

    expect(update!.payload).toMatchObject({ type: 'full-reload' });
    expect(schema!.code).toContain('User');
  });

  it('should send the code generated for every file changed at once', async () => {
    await start();

    const updates = await change(
      { 'page.ts': page('query Page { name age }'), 'entry.ts': entry.replace('{ name }', '{ age }') },
      2,
    );

    expect(updates.at(-1)!.code).toContain('query Page { name age }');
    expect(updates.at(-1)!.code).toContain('query Entry { age }');
  });

  it('should send the generated code again after a document with an error is fixed', async () => {
    await start();
    await change({ 'page.ts': page('query Page { missing }') });

    const [update] = await change({ 'page.ts': page('query Page { age }') });

    expect(update!.code).toContain('query Page { age }');
  });
});
