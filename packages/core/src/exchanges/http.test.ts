import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Artifact, SchemaMeta } from '@mearie/shared';
import { applyPatchesImmutable } from '../cache/patch.ts';
import { createClient } from '../client.ts';
import { cacheExchange } from './cache.ts';
import { httpExchange } from './http.ts';
import { makeTestOperation, makeTestForward, testExchange } from './test-utils.ts';
import { isExchangeError, isGraphQLError } from '../errors.ts';
import type { Operation } from '../exchange.ts';
import { pipe } from '../stream/pipe.ts';
import { subscribe } from '../stream/sinks/subscribe.ts';
import { dedupExchange } from './dedup.ts';

describe('httpExchange', () => {
  const mockFetch = vi.fn();

  const sentHeader = (name: string, call = 0): string | null => {
    const [, init] = mockFetch.mock.calls[call] as [string, RequestInit];
    return new Headers(init.headers).get(name);
  };

  beforeEach(() => {
    mockFetch.mockClear();
    globalThis.fetch = mockFetch;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('request execution', () => {
    it('should execute query operation', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => ({ data: { user: { id: '1' } } }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(mockFetch).toHaveBeenCalled();
      expect(results).toHaveLength(1);
    });

    it('should execute mutation operation', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: { createUser: { id: '1' } } }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'mutation' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(mockFetch).toHaveBeenCalled();
      expect(results).toHaveLength(1);
    });

    it('should not execute subscription operation', async () => {
      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });
      const operation = makeTestOperation({ kind: 'subscription' });

      await testExchange(exchange, forward, [operation]);

      expect(mockFetch).not.toHaveBeenCalled();
      expect(forwardedOps).toHaveLength(1);
    });

    it('should not execute fragment operation', async () => {
      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });
      const operation = makeTestOperation({ kind: 'fragment' });

      await testExchange(exchange, forward, [operation]);

      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('fetch behavior', () => {
    it('should send POST request with correct body', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: {} }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query', name: 'GetUser', variables: { id: 1 } });

      await testExchange(exchange, forward, [operation]);

      expect(mockFetch).toHaveBeenCalledWith(
        'http://test.com/graphql',
        expect.objectContaining({
          method: 'POST',
        }),
      );
    });

    it('should include query source in body', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: {} }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      await testExchange(exchange, forward, [operation]);

      const callArgs = mockFetch.mock.calls[0]!;
      const body = JSON.parse((callArgs[1] as { body: string }).body) as Record<string, unknown>;
      expect(body).toHaveProperty('query');
    });

    it('should include variables in body', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: {} }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query', variables: { id: 1 } });

      await testExchange(exchange, forward, [operation]);

      const callArgs = mockFetch.mock.calls[0]!;
      const body = JSON.parse((callArgs[1] as { body: string }).body) as Record<string, unknown>;
      expect(body.variables).toEqual({ id: 1 });
    });

    it('should set Content-Type header to application/json', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: {} }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      await testExchange(exchange, forward, [operation]);

      expect(sentHeader('Content-Type')).toBe('application/json');
    });

    it('should ask for a GraphQL response before plain JSON', async () => {
      mockFetch.mockResolvedValue(Response.json({ data: {} }));

      const exchange = httpExchange({ url: 'http://test.com/graphql' });

      await testExchange(exchange, makeTestForward(), [makeTestOperation({ kind: 'query' })]);

      expect(sentHeader('Accept')).toBe('application/graphql-response+json, application/json;q=0.9');
    });

    it('should let custom headers replace the Accept header', async () => {
      mockFetch.mockResolvedValue(Response.json({ data: {} }));

      const exchange = httpExchange({ url: 'http://test.com/graphql', headers: { Accept: 'application/json' } });

      await testExchange(exchange, makeTestForward(), [makeTestOperation({ kind: 'query' })]);

      expect(sentHeader('Accept')).toBe('application/json');
    });

    it('should include custom headers', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: {} }),
      });

      const exchange = httpExchange({
        url: 'http://test.com/graphql',
        headers: { Authorization: 'Bearer token123' },
      });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      await testExchange(exchange, forward, [operation]);

      expect(sentHeader('Authorization')).toBe('Bearer token123');
    });

    it.each([
      ['a Headers object', new Headers({ accept: 'application/json', authorization: 'Bearer token123' })],
      [
        'an array of pairs',
        [
          ['accept', 'application/json'],
          ['authorization', 'Bearer token123'],
        ] as [string, string][],
      ],
      ['an object with lowercase names', { accept: 'application/json', authorization: 'Bearer token123' }],
    ])('should include custom headers given as %s', async (_, headers) => {
      mockFetch.mockResolvedValue(Response.json({ data: {} }));

      const exchange = httpExchange({ url: 'http://test.com/graphql', headers });

      await testExchange(exchange, makeTestForward(), [makeTestOperation({ kind: 'query' })]);

      expect(sentHeader('Authorization')).toBe('Bearer token123');
      expect(sentHeader('Accept')).toBe('application/json');
      expect(sentHeader('Content-Type')).toBe('application/json');
    });

    it.each([
      ['returns', (token: string) => ({ Authorization: token })],
      ['resolves to', (token: string) => Promise.resolve({ Authorization: token })],
    ])('should send the headers a function %s at each request', async (_, makeHeaders) => {
      mockFetch.mockImplementation(() => Promise.resolve(Response.json({ data: {} })));

      let token = 'first';
      const exchange = httpExchange({ url: 'http://test.com/graphql', headers: () => makeHeaders(token) });

      await testExchange(exchange, makeTestForward(), [makeTestOperation({ kind: 'query' })]);
      token = 'second';
      await testExchange(exchange, makeTestForward(), [makeTestOperation({ kind: 'query' })]);

      expect(sentHeader('Authorization', 0)).toBe('first');
      expect(sentHeader('Authorization', 1)).toBe('second');
    });
  });

  describe('response handling', () => {
    it('should parse successful response', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: { user: { id: '1', name: 'Alice' } } }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.data).toEqual({ user: { id: '1', name: 'Alice' } });
    });

    it('should extract data from response', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: { test: true } }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.data).toEqual({ test: true });
    });

    it('should extract GraphQL errors from response', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            errors: [{ message: 'User not found' }],
          }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.errors).toBeDefined();
      expect(results[0]!.errors).toHaveLength(1);
      expect(results[0]!.errors![0]!.message).toBe('User not found');
    });

    it('should extract extensions from response', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            data: {},
            extensions: { tracing: { duration: 123 } },
          }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.extensions).toEqual({ tracing: { duration: 123 } });
    });
  });

  describe('error handling', () => {
    it('should handle network errors', async () => {
      mockFetch.mockRejectedValue(new Error('Network error'));

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.errors).toBeDefined();
      expect(results[0]!.errors![0]!.message).toBe('Network error');
    });

    it('should not send a request when the headers function fails', async () => {
      const cause = new Error('No token');
      const exchange = httpExchange({ url: 'http://test.com/graphql', headers: () => Promise.reject(cause) });

      const results = await testExchange(exchange, makeTestForward(), [makeTestOperation({ kind: 'query' })]);

      const error = results[0]!.errors![0]!;
      expect(isExchangeError(error, 'http')).toBe(true);
      expect(error.cause).toBe(cause);
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('should give no result when the headers function fails after teardown', async () => {
      const headers = Promise.withResolvers<HeadersInit>();
      const exchange = httpExchange({ url: 'http://test.com/graphql', headers: () => headers.promise });
      const forward = makeTestForward((op) => {
        headers.reject(new Error('No token'));
        return { operation: op };
      });
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation, { ...operation, variant: 'teardown' }]);

      expect(results.filter((result) => result.errors)).toHaveLength(0);
    });

    it('should handle HTTP error status codes', async () => {
      mockFetch.mockResolvedValue({
        ok: false,
        status: 500,
        statusText: 'Internal Server Error',
        headers: new Headers(),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.errors).toBeDefined();
      expect(results[0]!.errors![0]!.message).toContain('500');
    });

    it.each(['application/graphql-response+json', 'Application/GraphQL-Response+JSON; charset=utf-8'])(
      'should read the GraphQL errors of a %s response with an error status',
      async (contentType) => {
        mockFetch.mockResolvedValue(
          Response.json(
            { errors: [{ message: 'Invalid variable', extensions: { code: 'BAD_USER_INPUT' } }] },
            { status: 400, headers: { 'Content-Type': contentType } },
          ),
        );

        const exchange = httpExchange({ url: 'http://test.com/graphql' });

        const results = await testExchange(exchange, makeTestForward(), [makeTestOperation({ kind: 'query' })]);

        expect(results[0]!.errors).toHaveLength(1);
        const error = results[0]!.errors![0]!;
        expect(isGraphQLError(error)).toBe(true);
        expect(error.message).toBe('Invalid variable');
        expect(error.extensions).toEqual({ code: 'BAD_USER_INPUT' });
      },
    );

    it('should not read an application/json response with an error status', async () => {
      mockFetch.mockResolvedValue(Response.json({ errors: [{ message: 'From a proxy' }] }, { status: 502 }));

      const exchange = httpExchange({ url: 'http://test.com/graphql' });

      const results = await testExchange(exchange, makeTestForward(), [makeTestOperation({ kind: 'query' })]);

      expect(results[0]!.errors).toHaveLength(1);
      const error = results[0]!.errors![0]!;
      expect(isExchangeError(error, 'http')).toBe(true);
      expect(error.extensions).toEqual({ statusCode: 502 });
    });

    it('should handle JSON parse errors', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.reject(new Error('Invalid JSON')),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.errors).toBeDefined();
      expect(results[0]!.errors![0]!.message).toBe('Invalid JSON');
    });

    it('should create ExchangeError with correct properties', async () => {
      mockFetch.mockRejectedValue(new Error('Test error'));

      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(isExchangeError(results[0]!.errors![0], 'http')).toBe(true);
    });
  });

  describe('teardown operations', () => {
    it('should forward teardown operations', async () => {
      const exchange = httpExchange({ url: 'http://test.com/graphql' });
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });
      const operation = makeTestOperation({ variant: 'teardown' });

      await testExchange(exchange, forward, [operation]);

      expect(forwardedOps).toHaveLength(1);
      expect(forwardedOps[0]!.variant).toBe('teardown');
    });
  });

  describe('requests that replace each other', () => {
    const GetUser: Artifact<'query'> = {
      kind: 'query',
      name: 'GetUser',
      body: '',
      selections: [
        {
          kind: 'Field',
          name: 'user',
          type: 'User',
          selections: [
            { kind: 'Field', name: '__typename', type: 'String' },
            { kind: 'Field', name: 'id', type: 'ID' },
            { kind: 'Field', name: 'name', type: 'String' },
          ],
        },
      ],
    };

    const schema: SchemaMeta = { entities: { User: { keyFields: ['id'] } }, inputs: {}, scalars: {} };

    const answer = (name: string) => Response.json({ data: { user: { __typename: 'User', id: '1', name } } });

    /** A query that shows "first". Each `refetch` sends a request that is answered by hand. */
    const setup = async () => {
      mockFetch.mockResolvedValueOnce(answer('first'));
      const client = createClient({
        schema: { ...schema, scalars: {} },
        exchanges: [cacheExchange(), httpExchange({ url: '/' })],
      });
      const query = { data: undefined as unknown, errors: [] as string[], unmount: () => {} };

      await new Promise<void>((resolve) => {
        query.unmount = pipe(
          client.executeQuery(GetUser, {}),
          subscribe({
            next: ({ data, errors, metadata }) => {
              const patches = metadata?.cache?.patches;
              if (errors && errors.length > 0) query.errors.push(errors[0]!.message);
              else query.data = patches ? applyPatchesImmutable(query.data, patches) : data;
              resolve();
            },
          }),
        );
      });

      const refetch = async () => {
        const response = Promise.withResolvers<Response>();
        const request = { signal: undefined as AbortSignal | undefined, respond: response.resolve };
        mockFetch.mockImplementationOnce((_, { signal }: { signal: AbortSignal }) => {
          request.signal = signal;
          signal.addEventListener('abort', () => response.reject(signal.reason));
          return response.promise;
        });
        client.extension('cache').invalidate({ __typename: 'User', id: '1' });
        await flush();
        return request;
      };

      return { query, refetch };
    };

    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    it('should cancel the latest request when the query is unmounted', async () => {
      const { query, refetch } = await setup();
      const second = await refetch();
      const third = await refetch();
      expect(second.signal!.aborted).toBe(true);
      expect(third.signal!.aborted).toBe(false);

      query.unmount();

      expect(third.signal!.aborted).toBe(true);
    });

    it('should not show an older response that arrives after a newer one', async () => {
      const { query, refetch } = await setup();
      await refetch();
      const third = await refetch();
      const fourth = await refetch();

      fourth.respond(answer('fourth'));
      await flush();
      third.respond(answer('third'));
      await flush();

      expect(query.data).toMatchObject({ user: { name: 'fourth' } });
      query.unmount();
    });

    it('should not show an error for a request that is aborted while its body is read', async () => {
      const { query, refetch } = await setup();
      const second = await refetch();
      const body = Promise.withResolvers<never>();
      second.signal!.addEventListener('abort', () => body.reject(second.signal!.reason));
      second.respond({ ok: true, json: () => body.promise } as unknown as Response);
      await flush();

      const third = await refetch();
      third.respond(answer('third'));
      await flush();

      expect(query.errors).toEqual([]);
      expect(query.data).toMatchObject({ user: { name: 'third' } });
      query.unmount();
    });
  });

  describe('fetch options', () => {
    it('should use provided URL', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: {} }),
      });

      const exchange = httpExchange({ url: 'http://custom.com/api' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      await testExchange(exchange, forward, [operation]);

      expect(mockFetch).toHaveBeenCalledWith('http://custom.com/api', expect.anything());
    });

    it('should use provided mode', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: {} }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql', mode: 'cors' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      await testExchange(exchange, forward, [operation]);

      const callArgs = mockFetch.mock.calls[0]!;
      expect((callArgs[1] as { mode: string }).mode).toBe('cors');
    });

    it('should use provided credentials', async () => {
      mockFetch.mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ data: {} }),
      });

      const exchange = httpExchange({ url: 'http://test.com/graphql', credentials: 'include' });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'query' });

      await testExchange(exchange, forward, [operation]);

      const callArgs = mockFetch.mock.calls[0]!;
      expect((callArgs[1] as { credentials: string }).credentials).toBe('include');
    });
  });

  it('should report a bigint in the variables that has no transformer as an error of the query', async () => {
    const client = createClient({
      schema: { entities: {}, inputs: {}, scalars: {} },
      exchanges: [
        dedupExchange(),
        cacheExchange(),
        httpExchange({ url: 'https://api.example.com/graphql', fetch: mockFetch }),
      ],
    });
    const query = {
      kind: 'query',
      name: 'Account',
      body: '',
      selections: [{ kind: 'Field', name: 'account', type: 'String', args: { id: { kind: 'variable', name: 'id' } } }],
      variableDefs: [],
    } as const;

    await expect(client.query(query as never, { id: 1n } as never)).rejects.toMatchObject({
      errors: [{ exchangeName: 'http', cause: expect.any(TypeError) as unknown }],
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
