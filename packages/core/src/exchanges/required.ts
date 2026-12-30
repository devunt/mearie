import type { Exchange, OperationResult, RequestOperation } from '../exchange.ts';
import { applyPatchesImmutable } from '../cache/patch.ts';
import { ExchangeError } from '../errors.ts';
import { hasRequired, validateRequired } from '../required.ts';
import { pipe } from '../stream/pipe.ts';
import { map } from '../stream/operators/map.ts';
import { tap } from '../stream/operators/tap.ts';

type Tracked = {
  /** The latest data before validation, which the patches of the cache apply to. */
  data: unknown;
  /** Whether the receiver holds the same data, so that it can apply the next patches itself. */
  synced: boolean;
};

const hasErrors = (result: OperationResult): boolean => !!result.errors && result.errors.length > 0;

const omitPatches = (metadata: OperationResult['metadata']): OperationResult['metadata'] => {
  return { ...metadata, cache: { ...metadata?.cache, patches: undefined } };
};

export const requiredExchange = (): Exchange => {
  return ({ forward }) => ({
    name: 'required',
    io: (ops$) => {
      const trackedMap = new Map<string, Tracked>();

      const validate = (operation: RequestOperation, result: OperationResult): OperationResult => {
        try {
          return { ...result, data: validateRequired(operation.artifact.selections, result.data) };
        } catch (error) {
          // The errors of the response usually tell why the field is null.
          if (hasErrors(result)) return result;

          return {
            ...result,
            errors: [
              new ExchangeError(error instanceof Error ? error.message : String(error), {
                exchangeName: 'required',
              }),
            ],
          };
        }
      };

      return pipe(
        ops$,
        tap((op) => {
          if (op.variant === 'teardown') trackedMap.delete(op.key);
        }),
        forward,
        map((result) => {
          const { operation } = result;
          if (operation.variant !== 'request') return result;

          if (result.data) {
            const validated = validate(operation, result);

            // The receiver keeps its previous data when a result has errors.
            if (!hasErrors(result) && hasRequired(operation.artifact.selections)) {
              trackedMap.set(operation.key, {
                data: result.data,
                synced: !hasErrors(validated) && validated.data === result.data,
              });
            }

            return validated;
          }

          const tracked = trackedMap.get(operation.key);
          const patches = result.metadata?.cache?.patches;
          if (!tracked || !patches || hasErrors(result)) return result;

          const wasSynced = tracked.synced;
          tracked.data = applyPatchesImmutable(tracked.data, patches);

          const metadata = omitPatches(result.metadata);
          const validated = validate(operation, { ...result, data: tracked.data, metadata });

          if (hasErrors(validated)) {
            tracked.synced = false;
            return { ...validated, data: undefined };
          }

          tracked.synced = validated.data === tracked.data;
          return wasSynced && tracked.synced ? result : validated;
        }),
      );
    },
  });
};
