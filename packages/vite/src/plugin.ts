import path from 'node:path';
import { readFile } from 'node:fs/promises';
import type { Plugin } from 'vite';
import { loadConfig, mergeConfig, type ResolvedMearieConfig } from '@mearie/config';
import { CodegenContext, createMatcher, findFiles, logger, report } from '@mearie/codegen';
import type { MearieOptions } from './types.ts';

const VIRTUAL_MODULE_ID = '$mearie';
const RESOLVED_VIRTUAL_MODULE_ID = '\0' + VIRTUAL_MODULE_ID;

/**
 * Vite plugin for Mearie GraphQL code generation.
 * @param options - Plugin options.
 * @returns Vite plugin.
 */
export const mearie = (options: MearieOptions = {}): Plugin => {
  let viteRoot: string;
  let projectRoot: string;
  let mearieConfig: ResolvedMearieConfig;

  let context: CodegenContext;
  let running: Promise<void> = Promise.resolve();
  let queued: Promise<void> | null = null;

  // The virtual module's code each environment loaded last.
  const loadedCodes = new Map<string, string>();

  const ensureInitialized = async () => {
    if (context) return;

    const { config, cwd } = await loadConfig({
      filename: options.config,
      root: viteRoot,
    });

    projectRoot = cwd;
    mearieConfig = mergeConfig(config, options);

    const { schema, document, exclude, scalars } = mearieConfig;

    context = new CodegenContext(projectRoot);
    context.setConfig({ scalars });

    const schemaFiles = await findFiles(projectRoot, {
      include: schema,
      exclude,
    });

    const documentFiles = await findFiles(projectRoot, {
      include: document,
      exclude,
    });

    await Promise.all([
      ...schemaFiles.map((file) => context!.addSchema(file)),
      ...documentFiles.map((file) => context!.addDocument(file)),
    ]);
  };

  // Runs one generation at a time. Changes that arrive while one runs share the next one.
  const generate = (): Promise<void> => {
    if (!queued) {
      queued = running
        .catch(() => {})
        .then(() => {
          queued = null;
          return context.generate();
        });
      running = queued;
    }

    return queued;
  };

  const readGeneratedCode = async (): Promise<string> => {
    await running.catch(() => {});

    try {
      return await readFile(path.join(projectRoot, '.mearie', 'graphql.js'), 'utf8');
    } catch {
      return 'export function graphql() { throw new Error("Mearie: graphql file not generated yet"); }';
    }
  };

  return {
    name: 'mearie',
    enforce: 'pre',

    async configResolved(config) {
      viteRoot = config.root;

      try {
        await ensureInitialized();
        await generate();
      } catch (error) {
        report(logger, error);

        if (config.command === 'build') {
          throw error;
        }
      }
    },

    async configureServer(server) {
      await ensureInitialized();

      const { schema, exclude } = mearieConfig;

      const schemaFiles = await findFiles(projectRoot, {
        include: schema,
        exclude,
      });

      for (const file of schemaFiles) {
        server.watcher.add(file);
      }
    },

    hotUpdate: {
      // Plugins such as Vue's replace the list of modules to update, so the virtual module is added after them.
      order: 'post',

      async handler({ file, type, modules }) {
        await ensureInitialized();

        const { schema, document, exclude } = mearieConfig;
        const relativePath = path.relative(projectRoot, file);

        const schemaMatcher = createMatcher({
          include: schema,
          exclude,
        });

        const documentMatcher = createMatcher({
          include: document,
          exclude,
        });

        const matchesSchema = schemaMatcher(relativePath);
        const matchesDocument = documentMatcher(relativePath);

        if (!matchesSchema && !matchesDocument) {
          return;
        }

        // Vite calls this hook once for each environment, the client first.
        if (this.environment.name === 'client') {
          try {
            if (type === 'delete') {
              if (matchesSchema) {
                context.removeSchema(file);
              }

              if (matchesDocument) {
                context.removeDocument(file);
              }
            } else {
              if (matchesSchema) {
                await context.addSchema(file);
              }

              if (matchesDocument) {
                await context.addDocument(file);
              }
            }

            await generate();
          } catch (error) {
            report(logger, error);
          }
        }

        // The changed file looks its documents up in the generated code, so both must reach the browser in one update.
        const virtualModule = this.environment.moduleGraph.getModuleById(RESOLVED_VIRTUAL_MODULE_ID);
        if (virtualModule && loadedCodes.get(this.environment.name) !== (await readGeneratedCode())) {
          return [...modules, virtualModule];
        }
      },
    },

    resolveId(id) {
      if (id === VIRTUAL_MODULE_ID) {
        return RESOLVED_VIRTUAL_MODULE_ID;
      }
    },

    async load(id) {
      if (id === RESOLVED_VIRTUAL_MODULE_ID) {
        const code = await readGeneratedCode();
        loadedCodes.set(this.environment.name, code);

        return code;
      }
    },
  };
};
