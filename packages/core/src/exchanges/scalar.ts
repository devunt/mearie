import type { Exchange, OperationResult, RequestOperation } from '../exchange.ts';
import type { SchemaMeta } from '@mearie/shared';
import type { ScalarsConfig } from '../scalars.ts';
import { parse, parsePatches, serialize, serializeData } from '../scalars.ts';
import { pipe } from '../stream/pipe.ts';
import { map } from '../stream/operators/map.ts';

const serializeOptimisticResponse = <TMeta extends SchemaMeta>(
  operation: RequestOperation,
  scalars: ScalarsConfig<TMeta>,
): RequestOperation => {
  const optimisticResponse = operation.metadata.cache?.optimisticResponse;
  if (!optimisticResponse) return operation;

  return {
    ...operation,
    metadata: {
      ...operation.metadata,
      cache: {
        ...operation.metadata.cache,
        optimisticResponse: serializeData(operation.artifact.selections, scalars, optimisticResponse) as never,
      },
    },
  };
};

// The data of a fragment on an object that is not an entity is the reference itself, a part of the data of its parent,
// which is parsed already.
const isParsed = (operation: RequestOperation, data: unknown): boolean => data === operation.metadata.fragment?.ref;

const parseResult = <TMeta extends SchemaMeta>(
  operation: RequestOperation,
  result: OperationResult,
  scalars: ScalarsConfig<TMeta>,
): OperationResult => {
  const { selections } = operation.artifact;

  if (result.data) {
    return isParsed(operation, result.data) ? result : { ...result, data: parse(selections, scalars, result.data) };
  }

  const patches = result.metadata?.cache?.patches;
  if (!patches) return result;

  return {
    ...result,
    metadata: {
      ...result.metadata,
      cache: { ...result.metadata?.cache, patches: parsePatches(selections, scalars, patches) },
    },
  };
};

export const scalarExchange = (): Exchange => {
  return ({ forward, client }) => ({
    name: 'scalar',
    io: (ops$) => {
      return pipe(
        ops$,
        map((op) => {
          if (op.variant !== 'request' || !client.scalars) {
            return op;
          }

          const operation = serializeOptimisticResponse(op, client.scalars);
          if (!operation.artifact.variableDefs) {
            return operation;
          }

          return {
            ...operation,
            variables: serialize(client.schema, operation.artifact.variableDefs, client.scalars, operation.variables),
          };
        }),
        forward,
        map((result) => {
          if (result.operation.variant !== 'request' || !client.scalars) {
            return result;
          }

          return parseResult(result.operation, result, client.scalars);
        }),
      );
    },
  });
};
