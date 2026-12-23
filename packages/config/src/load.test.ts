import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from './load.ts';

describe('loadConfig', () => {
  let current: string;
  let root: string;

  const writeConfig = async (folder: string, name: string) => {
    await mkdir(folder, { recursive: true });
    await writeFile(path.join(folder, 'mearie.config.mjs'), `export default { schema: '${name}.graphql' };`);
  };

  beforeEach(async () => {
    current = await realpath(await mkdtemp(path.join(tmpdir(), 'mearie-config-')));
    root = path.join(current, 'app');
    await mkdir(root);
    vi.spyOn(process, 'cwd').mockReturnValue(current);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(current, { recursive: true });
  });

  it('should load the config file of the root over the one of the current folder', async () => {
    await writeConfig(root, 'root');
    await writeConfig(current, 'current');

    const { config, cwd } = await loadConfig({ root });

    expect(config.schema).toBe('root.graphql');
    expect(cwd).toBe(root);
  });

  it('should load an .rc file of the root', async () => {
    await writeFile(path.join(root, '.mearierc'), 'schema=rc.graphql');
    await writeConfig(current, 'current');

    const { config, cwd } = await loadConfig({ root });

    expect(config.schema).toBe('rc.graphql');
    expect(cwd).toBe(root);
  });

  it('should load the config file of the current folder when the root has none', async () => {
    await writeConfig(current, 'current');

    const { config, cwd } = await loadConfig({ root });

    expect(config.schema).toBe('current.graphql');
    expect(cwd).toBe(current);
  });

  it('should use the current folder when there is no config file', async () => {
    const { config, cwd } = await loadConfig({ root });

    expect(config.schema).toBe('schema.graphql');
    expect(cwd).toBe(current);
  });

  it('should resolve a given file from the current folder', async () => {
    await writeConfig(root, 'root');
    await writeConfig(path.join(current, 'config'), 'given');

    const { config, cwd } = await loadConfig({ filename: 'config/mearie.config.mjs', root });

    expect(config.schema).toBe('given.graphql');
    expect(cwd).toBe(current);
  });
});
