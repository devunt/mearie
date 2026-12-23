import path from 'node:path';
import { loadConfig as c12LoadConfig } from 'c12';
import type { MearieConfig, ResolvedMearieConfig } from './types.ts';
import { mearieConfigSchema } from './schema.ts';
import { mergeConfig } from './merge.ts';
import { defaultResolvedMearieConfig } from './defaults.ts';

export type LoadConfigOptions = {
  filename?: string;

  /**
   * Folder to look for the config file in first. When it has none, or when `filename` is set, the config file is looked
   * for in the current folder.
   */
  root?: string;
};

const readConfig = (options: { cwd?: string; configFile?: string }) =>
  c12LoadConfig<MearieConfig>({ name: 'mearie', ...options });

const readRootConfig = async ({ filename, root }: LoadConfigOptions) => {
  if (filename !== undefined || root === undefined || path.resolve(root) === process.cwd()) return null;

  const loaded = await readConfig({ cwd: root });
  const found = loaded._configFile !== undefined || Object.keys(loaded.config ?? {}).length > 0;

  return found ? loaded : null;
};

export const loadConfig = async (
  options: LoadConfigOptions = {},
): Promise<{ config: ResolvedMearieConfig; cwd: string }> => {
  const { config, cwd } = (await readRootConfig(options)) ?? (await readConfig({ configFile: options.filename }));

  const parsed = mearieConfigSchema.parse(config ?? {});
  return {
    config: mergeConfig(defaultResolvedMearieConfig, parsed),
    cwd: cwd ?? process.cwd(),
  };
};
