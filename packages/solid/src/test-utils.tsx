import { flush } from 'solid-js';
import { render } from '@solidjs/web';
import { vi } from 'vitest';
import type { Artifact, Client, Exchange, Operation, OperationResult, QueryOptions } from '@mearie/core';
import { ExchangeError, GraphQLError, cacheExchange, createClient, stringify } from '@mearie/core';
import {
  filter,
  fromPromise,
  fromValue,
  makeSubject,
  map,
  merge,
  mergeMap,
  pipe,
  takeUntil,
} from '@mearie/core/stream';
import { ClientProvider } from './client-provider.ts';
import { scalars, schema } from './test-schema.ts';

type RequestOperation = Extract<Operation, { variant: 'request' }>;

export const createMockClient = () => {
  const subjects = {
    query: makeSubject<OperationResult>(),
    mutation: makeSubject<OperationResult>(),
    subscription: makeSubject<OperationResult>(),
    fragment: makeSubject<OperationResult>(),
  };

  const client = {
    // As with a real client, a result carries the metadata of the query it is for.
    executeQuery: vi.fn((_query: unknown, _variables: unknown, options?: QueryOptions) =>
      pipe(
        subjects.query.source,
        map((result) => ({ ...result, operation: { ...result.operation, metadata: options?.metadata ?? {} } })),
      ),
    ),
    executeMutation: vi.fn(() => subjects.mutation.source),
    executeSubscription: vi.fn(() => subjects.subscription.source),
    executeFragment: vi.fn(() => subjects.fragment.source),
    query: vi.fn(),
    maybeExtension: () => {},
  } as unknown as Client;

  return { client, subjects };
};

type CreateTestClientOptions = {
  resolve: (operation: RequestOperation) => OperationResult | Promise<OperationResult>;
  exchanges?: (http: Exchange) => Exchange[];
};

/**
 * Creates a real client whose network is `resolve`.
 * @param options - The options.
 * @param options.resolve - Answers a query or a mutation. As with `httpExchange`, a rejection becomes an error result,
 * and the answer is dropped when the operation is torn down or requested again first.
 * @param options.exchanges - Builds the exchanges around the one that calls `resolve`.
 * @returns The client, and the queries and mutations that reached the network, as `name:variables`.
 */
export const createTestClient = ({
  resolve,
  exchanges = (http) => [cacheExchange(), http],
}: CreateTestClientOptions): { client: Client; requests: string[] } => {
  const requests: string[] = [];

  const http: Exchange = ({ forward }) => ({
    name: 'http',
    io: (ops$) => {
      const isFetched = (op: Operation): op is RequestOperation =>
        op.variant === 'request' && (op.artifact.kind === 'query' || op.artifact.kind === 'mutation');

      const fetch$ = pipe(
        ops$,
        filter(isFetched),
        mergeMap((op) => {
          requests.push(`${op.artifact.name}:${stringify(op.variables)}`);

          const result = resolve(op);
          const answer$ =
            result instanceof Promise
              ? fromPromise(
                  result.catch(
                    (error: unknown): OperationResult => ({
                      operation: op,
                      errors: [
                        new ExchangeError(error instanceof Error ? error.message : 'Network error', {
                          exchangeName: 'http',
                          cause: error,
                        }),
                      ],
                    }),
                  ),
                )
              : fromValue(result);

          // The next operation with the same key is either its teardown or a new request for it.
          const superseded$ = pipe(
            ops$,
            filter((other) => other.key === op.key),
          );

          return pipe(answer$, takeUntil(superseded$));
        }),
      );

      const forward$ = pipe(
        ops$,
        filter((op) => !isFetched(op)),
        forward,
      );

      return merge(fetch$, forward$);
    },
  });

  const client = createClient({ schema, scalars, exchanges: exchanges(http) });

  return { client: client as Client, requests };
};

/** Runs every queued microtask, then applies the updates Solid has batched. */
export const tick = async (): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  flush();
};

export const renderPrimitive = <T,>(
  primitive: () => T,
  client: Client,
): { result: { current: T }; dispose: () => void } => {
  const result = { current: undefined as T };
  const container = document.createElement('div');

  const Host = () => {
    result.current = primitive();
    return null;
  };

  const dispose = render(
    () => (
      <ClientProvider client={client}>
        <Host />
      </ClientProvider>
    ),
    container,
  );

  return { result, dispose };
};

export const mockQuery: Artifact<'query', 'TestQuery', unknown, Record<string, never>> = {
  kind: 'query',
  name: 'TestQuery',
  body: 'query TestQuery { user { id name } }',
  selections: [],
};

export const mockMutation: Artifact<'mutation', 'TestMutation', unknown, Record<string, never>> = {
  kind: 'mutation',
  name: 'TestMutation',
  body: 'mutation TestMutation { updateUser { id } }',
  selections: [],
};

export const mockSubscription: Artifact<'subscription', 'TestSubscription', unknown, Record<string, never>> = {
  kind: 'subscription',
  name: 'TestSubscription',
  body: 'subscription TestSubscription { onUpdate { id } }',
  selections: [],
};

export const mockFragment: Artifact<'fragment', 'TestFragment', unknown, Record<string, never>> = {
  kind: 'fragment',
  name: 'TestFragment',
  body: 'fragment TestFragment on User { id name }',
  selections: [],
};

export const makeResult = (
  data: unknown,
  opts?: { errors?: { message: string }[]; metadata?: OperationResult['metadata'] },
): OperationResult => ({
  data,
  errors: opts?.errors?.map((e) => new GraphQLError(e.message)),
  metadata: opts?.metadata,
  operation: {} as OperationResult['operation'],
});
