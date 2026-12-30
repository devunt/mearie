import { describe, it, expect, vi } from 'vitest';
import { requiredExchange } from './required.ts';
import { cacheExchange } from './cache.ts';
import { makeTestOperation, makeTestForward, testExchange } from './test-utils.ts';
import { applyPatchesImmutable } from '../cache/patch.ts';
import { createClient } from '../client.ts';
import { type AggregatedError, GraphQLError, isExchangeError } from '../errors.ts';
import { initObserverState, reduceObserverResult } from '../observer.ts';
import { pipe } from '../stream/pipe.ts';
import { filter } from '../stream/operators/filter.ts';
import { map } from '../stream/operators/map.ts';
import { mergeMap } from '../stream/operators/merge-map.ts';
import { subscribe } from '../stream/sinks/subscribe.ts';
import { fromPromise } from '../stream/sources/from-promise.ts';
import { makeSubject } from '../stream/sources/make-subject.ts';
import type { Artifact, Selection } from '@mearie/shared';
import type { Patch } from '../cache/types.ts';
import type { Operation, OperationResult } from '../exchange.ts';

describe('requiredExchange', () => {
  describe('passthrough', () => {
    it('should forward operations unchanged', async () => {
      const exchange = requiredExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { data: { name: 'Alice' } };
      });
      const operation = makeTestOperation({ kind: 'query' });

      await testExchange(exchange, forward, [operation]);

      expect(forwardedOps).toHaveLength(1);
    });

    it('should pass through teardown operations', async () => {
      const exchange = requiredExchange();
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return {};
      });
      const operation = makeTestOperation({ variant: 'teardown' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(forwardedOps).toHaveLength(1);
      expect(results[0]!.data).toBeUndefined();
      expect(results[0]!.errors).toBeUndefined();
    });

    it('should pass through results without data', async () => {
      const exchange = requiredExchange();
      const forward = makeTestForward(() => ({ data: undefined }));
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results).toHaveLength(1);
      expect(results[0]!.data).toBeUndefined();
    });

    it('should pass through when no selections have directives', async () => {
      const exchange = requiredExchange();
      const selections: Selection[] = [{ kind: 'Field', name: 'name', type: 'String' }];
      const forward = makeTestForward(() => ({
        data: { name: null },
      }));
      const operation = makeTestOperation({ kind: 'query', selections });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results).toHaveLength(1);
      expect(results[0]!.data).toEqual({ name: null });
    });
  });

  describe('THROW action', () => {
    it('should set errors when @required field is null', async () => {
      const exchange = requiredExchange();
      const selections: Selection[] = [
        {
          kind: 'Field',
          name: 'name',
          type: 'String',
          directives: [{ name: 'required' }],
        },
      ];
      const forward = makeTestForward(() => ({
        data: { name: null },
      }));
      const operation = makeTestOperation({ kind: 'query', selections });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results).toHaveLength(1);
      expect(results[0]!.errors).toBeDefined();
      expect(results[0]!.errors).toHaveLength(1);
    });

    it('should create ExchangeError with required exchangeName', async () => {
      const exchange = requiredExchange();
      const selections: Selection[] = [
        {
          kind: 'Field',
          name: 'name',
          type: 'String',
          directives: [{ name: 'required' }],
        },
      ];
      const forward = makeTestForward(() => ({
        data: { name: null },
      }));
      const operation = makeTestOperation({ kind: 'query', selections });

      const results = await testExchange(exchange, forward, [operation]);

      expect(isExchangeError(results[0]!.errors![0]!, 'required')).toBe(true);
    });

    it('should include field path in error message', async () => {
      const exchange = requiredExchange();
      const selections: Selection[] = [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            {
              kind: 'Field',
              name: 'name',
              type: 'String',
              directives: [{ name: 'required' }],
            },
          ],
        },
      ];
      const forward = makeTestForward(() => ({
        data: { user: { name: null } },
      }));
      const operation = makeTestOperation({ kind: 'query', selections });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.errors![0]!.message).toBe("Required field 'user.name' is null");
    });

    it('should not set errors when @required field has a value', async () => {
      const exchange = requiredExchange();
      const selections: Selection[] = [
        {
          kind: 'Field',
          name: 'name',
          type: 'String',
          directives: [{ name: 'required' }],
        },
      ];
      const forward = makeTestForward(() => ({
        data: { name: 'Alice' },
      }));
      const operation = makeTestOperation({ kind: 'query', selections });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results).toHaveLength(1);
      expect(results[0]!.data).toEqual({ name: 'Alice' });
      expect(results[0]!.errors).toBeUndefined();
    });
  });

  describe('results with errors', () => {
    const query: Artifact<'query'> = {
      kind: 'query',
      name: 'Viewer',
      body: '',
      selections: [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          directives: [{ name: 'required', args: { action: 'THROW' } }],
          selections: [{ kind: 'Field', name: 'name', type: 'String' }],
        },
      ],
    };

    const setup = (...responses: Partial<OperationResult>[]) =>
      createClient({
        schema: { entities: {}, inputs: {}, scalars: {} },
        exchanges: [
          () => ({
            name: 'server',
            io: (ops$) =>
              pipe(
                ops$,
                filter((op) => op.variant === 'request'),
                map((operation) => ({ operation, ...responses.shift() })),
              ),
          }),
        ],
      });

    it('should report why the server left a @required field null', async () => {
      const notAllowed = new GraphQLError('Not allowed', { path: ['user'] });
      const client = setup({ data: { user: null }, errors: [notAllowed] });

      const error = await client.query(query, {}).catch((error_: unknown) => error_);

      expect((error as AggregatedError).errors).toEqual([notAllowed]);
    });

    it('should keep the previous data and the errors of the server when a refetch fails', () => {
      const data = { user: { name: 'Alice' } };
      const notAllowed = new GraphQLError('Not allowed', { path: ['user'] });
      const client = setup({ data }, { data: { user: null }, errors: [notAllowed] });
      let state = initObserverState<unknown>();

      const run = () =>
        pipe(
          client.executeQuery(query, {}),
          subscribe({ next: (result) => void (state = reduceObserverResult(state, 'Viewer', result)) }),
        );
      run();
      run();

      expect(state.emission?.data).toEqual(data);
      expect(state.emission?.error?.errors).toEqual([notAllowed]);
    });

    it('should report a null @required field when the list of errors is empty', async () => {
      const client = setup({ data: { user: null }, errors: [] });

      const error = await client.query(query, {}).catch((error_: unknown) => error_);

      expect((error as AggregatedError).errors.map((item) => isExchangeError(item, 'required'))).toEqual([true]);
    });
  });

  describe('CASCADE action', () => {
    it('should set data to null when cascade field is null', async () => {
      const exchange = requiredExchange();
      const selections: Selection[] = [
        { kind: 'Field', name: 'id', type: 'ID' },
        {
          kind: 'Field',
          name: 'name',
          type: 'String',
          directives: [{ name: 'required', args: { action: 'CASCADE' } }],
        },
      ];
      const forward = makeTestForward(() => ({
        data: { id: '1', name: null },
      }));
      const operation = makeTestOperation({ kind: 'query', selections });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results).toHaveLength(1);
      expect(results[0]!.data).toBeNull();
      expect(results[0]!.errors).toBeUndefined();
    });
  });

  describe('nested validation', () => {
    it('should validate nested @required fields', async () => {
      const exchange = requiredExchange();
      const selections: Selection[] = [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: 'id', type: 'ID' },
            {
              kind: 'Field',
              name: 'name',
              type: 'String',
              directives: [{ name: 'required' }],
            },
          ],
        },
      ];
      const forward = makeTestForward(() => ({
        data: { user: { id: '1', name: null } },
      }));
      const operation = makeTestOperation({ kind: 'query', selections });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results).toHaveLength(1);
      expect(results[0]!.errors).toHaveLength(1);
      expect(isExchangeError(results[0]!.errors![0]!, 'required')).toBe(true);
    });
  });

  describe('fragment spreads', () => {
    it('should validate @required fields from multiple fragment spreads selecting same object field', async () => {
      const exchange = requiredExchange();
      const selections: Selection[] = [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String', directives: [{ name: 'required' }] },
          ],
        },
        {
          kind: 'FragmentSpread',
          name: 'Fragment1',
          selections: [
            {
              kind: 'Field',
              name: 'user',
              type: 'User',
              selections: [
                { kind: 'Field', name: 'id', type: 'ID' },
                { kind: 'Field', name: 'email', type: 'String', directives: [{ name: 'required' }] },
              ],
            },
          ],
        },
      ];

      const forward = makeTestForward(() => ({
        data: { user: { id: '1', name: 'Alice', email: null } },
      }));
      const operation = makeTestOperation({ kind: 'query', selections });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results).toHaveLength(1);
      expect(results[0]!.errors).toHaveLength(1);
      expect(isExchangeError(results[0]!.errors![0]!, 'required')).toBe(true);
    });
  });

  describe('multiple operations', () => {
    it('should validate each operation independently', async () => {
      const exchange = requiredExchange();
      const selections: Selection[] = [
        {
          kind: 'Field',
          name: 'name',
          type: 'String',
          directives: [{ name: 'required' }],
        },
      ];

      let callCount = 0;
      const forward = makeTestForward(() => {
        callCount++;
        return { data: callCount === 1 ? { name: 'Alice' } : { name: null } };
      });

      const op1 = makeTestOperation({ kind: 'query', selections });
      const op2 = makeTestOperation({ kind: 'query', selections });

      const results = await testExchange(exchange, forward, [op1, op2]);

      expect(results).toHaveLength(2);
      expect(results[0]!.data).toEqual({ name: 'Alice' });
      expect(results[0]!.errors).toBeUndefined();
      expect(results[1]!.errors).toHaveLength(1);
    });
  });

  describe('cache patches', () => {
    const makeSelections = (action: 'THROW' | 'CASCADE'): Selection[] => [
      {
        kind: 'Field',
        name: 'user',
        type: 'User',
        nullable: true,
        selections: [
          { kind: 'Field', name: 'id', type: 'ID' },
          { kind: 'Field', name: 'name', type: 'String', directives: [{ name: 'required', args: { action } }] },
        ],
      },
    ];

    const setup = (selections: Selection[]) => {
      const upstream = makeSubject<OperationResult>();
      const operations = makeSubject<Operation>();
      const operation = makeTestOperation({ kind: 'query', selections });
      const results: OperationResult[] = [];

      pipe(
        operations.source,
        requiredExchange()({
          forward: (ops$) => {
            pipe(ops$, subscribe({}));
            return upstream.source;
          },
          client: null as never,
        }).io,
        subscribe({ next: (result) => void results.push(result) }),
      );
      operations.next(operation);

      return {
        results,
        emitData: (data: unknown) => upstream.next({ operation, data, errors: [] }),
        emitErrors: () => upstream.next({ operation, errors: [new GraphQLError('Failed')] }),
        emitPatches: (...patches: Patch[]) =>
          upstream.next({ operation, metadata: { cache: { patches } }, errors: [] }),
        teardown: () => operations.next({ variant: 'teardown', key: operation.key, metadata: {} }),
      };
    };

    const setName = (value: unknown): Patch => ({ type: 'set', path: ['user', 'name'], value });

    it('should pass patches through while the data satisfies @required', () => {
      const { results, emitData, emitPatches } = setup(makeSelections('THROW'));

      emitData({ user: { id: '1', name: 'Alice' } });
      emitPatches(setName('Bob'));

      expect(results[1]!.data).toBeUndefined();
      expect(results[1]!.errors).toEqual([]);
      expect(results[1]!.metadata?.cache?.patches).toEqual([setName('Bob')]);
    });

    it('should report an error without the patches when a patch nulls a @required field', () => {
      const { results, emitData, emitPatches } = setup(makeSelections('THROW'));

      emitData({ user: { id: '1', name: 'Alice' } });
      emitPatches(setName(null));

      expect(isExchangeError(results[1]!.errors![0]!, 'required')).toBe(true);
      expect(results[1]!.data).toBeUndefined();
      expect(results[1]!.metadata?.cache?.patches).toBeUndefined();
    });

    it('should send the whole data once a withheld patch is followed by valid data', () => {
      const { results, emitData, emitPatches } = setup(makeSelections('THROW'));

      emitData({ user: { id: '1', name: 'Alice' } });
      emitPatches({ type: 'set', path: ['user', 'id'], value: '2' }, setName(null));
      emitPatches(setName('Bob'));
      emitPatches(setName('Carol'));

      expect(results[2]!.data).toEqual({ user: { id: '2', name: 'Bob' } });
      expect(results[2]!.errors).toEqual([]);
      expect(results[2]!.metadata?.cache?.patches).toBeUndefined();
      expect(results[3]!.metadata?.cache?.patches).toEqual([setName('Carol')]);
    });

    it('should send the cascaded data when a patch nulls a field with CASCADE, and restore it later', () => {
      const { results, emitData, emitPatches } = setup(makeSelections('CASCADE'));

      emitData({ user: { id: '1', name: 'Alice' } });
      emitPatches(setName(null));
      emitPatches(setName('Bob'));

      expect(results[1]!.data).toEqual({ user: null });
      expect(results[1]!.metadata?.cache?.patches).toBeUndefined();
      expect(results[2]!.data).toEqual({ user: { id: '1', name: 'Bob' } });
    });

    it('should apply patches to the data received before CASCADE changed it', () => {
      const { results, emitData, emitPatches } = setup(makeSelections('CASCADE'));

      emitData({ user: { id: '1', name: null } });
      emitPatches(setName('Alice'));

      expect(results[0]!.data).toEqual({ user: null });
      expect(results[1]!.data).toEqual({ user: { id: '1', name: 'Alice' } });
    });

    it('should keep passing patches through after a result with errors', () => {
      const { results, emitData, emitErrors, emitPatches } = setup(makeSelections('THROW'));

      emitData({ user: { id: '1', name: 'Alice' } });
      emitErrors();
      emitPatches(setName('Bob'));

      expect(results[2]!.metadata?.cache?.patches).toEqual([setName('Bob')]);
    });

    it('should pass patches through when no selection has @required', () => {
      const { results, emitData, emitPatches } = setup([{ kind: 'Field', name: 'name', type: 'String' }]);
      const patch: Patch = { type: 'set', path: ['name'], value: null };

      emitData({ name: 'Alice' });
      emitPatches(patch);

      expect(results[1]!.errors).toEqual([]);
      expect(results[1]!.metadata?.cache?.patches).toEqual([patch]);
    });

    it('should forget the data on teardown', () => {
      const { results, emitData, emitPatches, teardown } = setup(makeSelections('THROW'));

      emitData({ user: { id: '1', name: 'Alice' } });
      teardown();
      emitPatches(setName(null));

      expect(results[1]!.errors).toEqual([]);
    });

    it('should report a field that another query nulls in the cache', async () => {
      const responses: Record<string, unknown> = {
        First: { user: { __typename: 'User', id: '1', name: 'Alice' } },
        Second: { user: { __typename: 'User', id: '1', name: null } },
      };
      const client = createClient({
        schema: { entities: { User: { keyFields: ['id'] } }, inputs: {}, scalars: {} },
        exchanges: [
          cacheExchange(),
          () => ({
            name: 'server',
            io: (ops$) =>
              pipe(
                ops$,
                filter((op) => op.variant === 'request'),
                mergeMap((op) =>
                  fromPromise(Promise.resolve({ operation: op, data: responses[op.artifact.name], errors: [] })),
                ),
              ),
          }),
        ],
      });
      const makeQuery = (name: string, required: boolean): Artifact<'query'> => ({
        kind: 'query',
        name,
        body: '',
        selections: [
          {
            kind: 'Field',
            name: 'user',
            type: 'User',
            nullable: true,
            selections: [
              { kind: 'Field', name: '__typename', type: 'String' },
              { kind: 'Field', name: 'id', type: 'ID' },
              {
                kind: 'Field',
                name: 'name',
                type: 'String',
                ...(required && { directives: [{ name: 'required' }] }),
              },
            ],
          },
        ],
      });
      let state = initObserverState<unknown>();

      const unsubscribe = pipe(
        client.executeQuery(makeQuery('First', true), {}),
        subscribe({
          next: (result) => {
            state = reduceObserverResult(state, 'First', result, { applyPatches: applyPatchesImmutable });
          },
        }),
      );
      await vi.waitFor(() => expect(state.emission).toBeDefined());
      await client.query(makeQuery('Second', false), {}, { fetchPolicy: 'network-only' });

      expect(state.emission?.data).toEqual(responses.First);
      expect(state.emission?.error?.errors).toHaveLength(1);
      unsubscribe();
    });
  });
});
