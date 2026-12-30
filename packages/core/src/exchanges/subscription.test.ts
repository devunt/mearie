import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { subscriptionExchange } from './subscription.ts';
import type { SubscriptionClient } from './subscription.ts';
import { makeTestOperation, makeTestForward, testExchange } from './test-utils.ts';
import { isExchangeError } from '../errors.ts';
import type { Operation, OperationResult } from '../exchange.ts';
import { pipe } from '../stream/pipe.ts';
import { subscribe } from '../stream/sinks/subscribe.ts';
import { makeSubject } from '../stream/sources/make-subject.ts';

type SubscriptionClientHandler = (
  payload: unknown,
  sink: {
    next: (value: unknown) => void;
    error: (error: Error) => void;
    complete: () => void;
  },
) => () => void;

const makeSubscriptionClient = (handler?: SubscriptionClientHandler): SubscriptionClient => {
  return {
    subscribe: vi.fn(
      handler ??
        ((_payload, sink: { complete: () => void }) => {
          sink.complete();
          return () => {};
        }),
    ),
  };
};

describe('subscriptionExchange', () => {
  describe('subscription operations', () => {
    it('should handle subscription operation', async () => {
      const mockClient = makeSubscriptionClient((_payload, sink) => {
        setTimeout(() => sink.next({ data: { count: 1 } }), 0);
        return () => {};
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription' });

      await testExchange(exchange, forward, [operation]);

      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(mockClient.subscribe).toHaveBeenCalled();
    });

    it('should forward non-subscription operations', async () => {
      const mockClient = makeSubscriptionClient();

      const exchange = subscriptionExchange({ client: mockClient });
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op, data: { test: true } };
      });
      const operation = makeTestOperation({ kind: 'query' });

      await testExchange(exchange, forward, [operation]);

      expect(forwardedOps).toHaveLength(1);
      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(mockClient.subscribe).not.toHaveBeenCalled();
    });

    it('should forward teardown operations', async () => {
      const mockClient = makeSubscriptionClient();

      const exchange = subscriptionExchange({ client: mockClient });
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

  describe('client integration', () => {
    it('should call client.subscribe with query', async () => {
      const mockClient = makeSubscriptionClient();

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription', name: 'OnMessageAdded' });

      await testExchange(exchange, forward, [operation]);

      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(mockClient.subscribe).toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.any(String) as string }) as Record<string, unknown>,
        expect.any(Object) as Record<string, unknown>,
      );
    });

    it('should call client.subscribe with variables', async () => {
      const mockClient = makeSubscriptionClient();

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({
        kind: 'subscription',
        variables: { roomId: '123' },
      });

      await testExchange(exchange, forward, [operation]);

      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(mockClient.subscribe).toHaveBeenCalledWith(
        expect.objectContaining({ variables: { roomId: '123' } }),
        expect.any(Object) as Record<string, unknown>,
      );
    });

    it('should pass observer to client', async () => {
      const mockClient = makeSubscriptionClient();

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription' });

      await testExchange(exchange, forward, [operation]);

      // eslint-disable-next-line @typescript-eslint/unbound-method
      expect(mockClient.subscribe).toHaveBeenCalledWith(expect.any(Object) as Record<string, unknown>, {
        next: expect.any(Function) as () => void,
        error: expect.any(Function) as () => void,
        complete: expect.any(Function) as () => void,
      });
    });
  });

  describe('data handling', () => {
    it('should emit data from subscription', async () => {
      const mockClient = makeSubscriptionClient((_payload, sink) => {
        setTimeout(() => {
          sink.next({ data: { message: 'Hello' } });
          sink.complete();
        }, 0);
        return () => {};
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.data).toEqual({ message: 'Hello' });
    });

    it('should convert GraphQL errors to error objects', async () => {
      const mockClient = makeSubscriptionClient((_payload, sink) => {
        setTimeout(() => {
          sink.next({
            errors: [{ message: 'Subscription error' }],
          });
          sink.complete();
        }, 0);
        return () => {};
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.errors).toBeDefined();
      expect(results[0]!.errors![0]!.message).toBe('Subscription error');
    });

    it('should include extensions from response', async () => {
      const mockClient = makeSubscriptionClient((_payload, sink) => {
        setTimeout(() => {
          sink.next({
            data: { test: true },
            extensions: { custom: 'data' },
          });
          sink.complete();
        }, 0);
        return () => {};
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.extensions).toEqual({ custom: 'data' });
    });
  });

  describe('error handling', () => {
    it('should handle client errors and re-subscribe', async () => {
      let subscribeCount = 0;
      const mockClient = makeSubscriptionClient((_payload, sink) => {
        subscribeCount++;
        if (subscribeCount === 1) {
          setTimeout(() => sink.error(new Error('Connection failed')), 0);
        } else {
          setTimeout(() => sink.complete(), 0);
        }
        return () => {};
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.errors).toBeDefined();
      expect(results[0]!.errors![0]!.message).toBe('Connection failed');
      expect(subscribeCount).toBe(2);
    });

    it('should create ExchangeError on error', async () => {
      let subscribeCount = 0;
      const mockClient = makeSubscriptionClient((_payload, sink) => {
        subscribeCount++;
        if (subscribeCount === 1) {
          setTimeout(() => sink.error(new Error('Test error')), 0);
        } else {
          setTimeout(() => sink.complete(), 0);
        }
        return () => {};
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(isExchangeError(results[0]!.errors![0]!, 'subscription')).toBe(true);
    });

    it('should re-subscribe after error and receive data', async () => {
      let subscribeCount = 0;
      const mockClient = makeSubscriptionClient((_payload, sink) => {
        subscribeCount++;
        if (subscribeCount === 1) {
          setTimeout(() => sink.error(new Error('Connection lost')), 0);
        } else {
          setTimeout(() => {
            sink.next({ data: { recovered: true } });
            sink.complete();
          }, 0);
        }
        return () => {};
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(subscribeCount).toBe(2);
      expect(results).toHaveLength(2);
      expect(results[0]!.errors![0]!.message).toBe('Connection lost');
      expect(results[1]!.data).toEqual({ recovered: true });
    });

    it('should stop re-subscribing on teardown', async () => {
      let subscribeCount = 0;
      const unsubscribeFn = vi.fn();
      const mockClient = makeSubscriptionClient((_payload, sink) => {
        subscribeCount++;
        setTimeout(() => sink.error(new Error('Error')), 0);
        return unsubscribeFn;
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription', key: 'sub-retry' });
      const teardown = makeTestOperation({ variant: 'teardown', key: 'sub-retry' });

      await testExchange(exchange, forward, [operation, teardown]);

      expect(subscribeCount).toBe(1);
    });

    it('should catch downstream exceptions in next handler', async () => {
      let nextCallCount = 0;
      const mockClient = makeSubscriptionClient((_payload, sink) => {
        setTimeout(() => {
          sink.next({ data: { count: 1 } });
          sink.next({ data: { count: 2 } });
          sink.complete();
        }, 0);
        return () => {};
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription' });

      const results: OperationResult[] = [];
      vi.useFakeTimers();

      const subject = makeSubject<Operation>();

      const unsubscribe = pipe(
        subject.source,
        exchange({ forward, client: null as never }).io,
        subscribe({
          next: (result) => {
            nextCallCount++;
            results.push(result);
            if (nextCallCount === 1) {
              throw new Error('downstream error');
            }
          },
        }),
      );

      subject.next(operation);
      await Promise.resolve();
      subject.complete();
      await vi.runAllTimersAsync();
      vi.useRealTimers();
      unsubscribe();

      expect(nextCallCount).toBe(3);
      expect(results[0]!.data).toEqual({ count: 1 });
      expect(results[1]!.errors).toBeDefined();
      expect(results[1]!.errors![0]!.message).toBe('downstream error');
      expect(results[2]!.data).toEqual({ count: 2 });
    });
  });

  describe('delay before subscribing again', () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    type Attempt = { at: number; sink: Parameters<SubscriptionClientHandler>[1]; unsubscribe: () => void };

    /**
     * Runs the exchange with one subscription.
     * @returns The attempts to subscribe with the time of each, and what the app received.
     */
    const run = async (
      onAttempt?: (attempt: Attempt, index: number) => void,
      onResult?: (result: OperationResult, close: () => void) => void,
    ) => {
      const start = Date.now();
      const attempts: Attempt[] = [];
      const received: unknown[] = [];
      const client = makeSubscriptionClient((_payload, sink) => {
        const attempt = { at: Date.now() - start, sink, unsubscribe: vi.fn() };
        attempts.push(attempt);
        onAttempt?.(attempt, attempts.length - 1);
        return attempt.unsubscribe;
      });

      const operations = makeSubject<Operation>();
      const close = () => operations.next(makeTestOperation({ variant: 'teardown', key: 'sub' }));

      pipe(
        operations.source,
        subscriptionExchange({ client })({ forward: makeTestForward(), client: null as never }).io,
        subscribe({
          next: (result) => {
            if (result.operation.variant === 'teardown') return;
            received.push(result.errors?.[0]?.message ?? result.data);
            onResult?.(result, close);
          },
        }),
      );

      operations.next(makeTestOperation({ kind: 'subscription', key: 'sub' }));
      await vi.advanceTimersByTimeAsync(0);

      return {
        received,
        close,
        attempt: (index: number) => attempts[index]!,
        get times() {
          return attempts.map((attempt) => attempt.at);
        },
      };
    };

    const failAlways = ({ sink }: Attempt) => void Promise.resolve().then(() => sink.error(new Error('rejected')));

    it('should wait longer after each error in a row, up to 30 seconds, without giving up', async () => {
      const { received, times } = await run(failAlways).then(async (subscription) => {
        await vi.advanceTimersByTimeAsync(121_000);
        return subscription;
      });

      expect(times).toEqual([0, 1000, 3000, 7000, 15_000, 31_000, 61_000, 91_000, 121_000]);
      expect(received).toEqual(times.map(() => 'rejected'));
    });

    it.each([
      ['data', { data: 1 }],
      ['errors', { errors: [{ message: 'invalid' }] }],
    ])('should start with the first delay again after an event with %s', async (_name, event) => {
      const subscription = await run((attempt, index) => {
        if (index < 2) failAlways(attempt);
      });
      await vi.advanceTimersByTimeAsync(3000);

      subscription.attempt(2).sink.next(event);
      subscription.attempt(2).sink.error(new Error('lost'));
      await vi.advanceTimersByTimeAsync(1000);

      expect(subscription.times).toEqual([0, 1000, 3000, 4000]);
    });

    it('should start with the first delay again after an event the app fails to handle', async () => {
      const subscription = await run(
        (attempt, index) => {
          if (index < 2) failAlways(attempt);
        },
        (result) => {
          if (result.data) throw new Error('broken handler');
        },
      );
      await vi.advanceTimersByTimeAsync(3000);

      subscription.attempt(2).sink.next({ data: 1 });
      subscription.attempt(2).sink.error(new Error('lost'));
      await vi.advanceTimersByTimeAsync(1000);

      expect(subscription.times).toEqual([0, 1000, 3000, 4000]);
    });

    it('should not subscribe again when it is closed during the delay', async () => {
      const subscription = await run(failAlways);

      subscription.close();

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(subscription.times).toEqual([0]);
      expect(subscription.attempt(0).unsubscribe).toHaveBeenCalledOnce();
    });

    it('should not subscribe again when the client completes during the delay', async () => {
      const subscription = await run(failAlways);

      subscription.attempt(0).sink.complete();

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(subscription.times).toEqual([0]);

      subscription.close();
      expect(subscription.attempt(0).unsubscribe).toHaveBeenCalledOnce();
    });

    it('should not wait when the error makes the app close the subscription', async () => {
      const subscription = await run(failAlways, (_result, close) => close());

      expect(subscription.received).toEqual(['rejected']);
      expect(vi.getTimerCount()).toBe(0);
      expect(subscription.attempt(0).unsubscribe).toHaveBeenCalledOnce();
    });

    it.each([
      ['before', ({ sink }: Attempt) => sink.error(new Error('rejected'))],
      ['after', failAlways],
    ])('should unsubscribe from an attempt that failed %s the client returned', async (_name, fail) => {
      const log: string[] = [];
      const subscription = await run((attempt, index) => {
        log.push(`subscribe ${index}`);
        vi.mocked(attempt.unsubscribe).mockImplementation(() => void log.push(`unsubscribe ${index}`));
        if (index < 2) fail(attempt);
      });
      await vi.advanceTimersByTimeAsync(3000);

      subscription.close();

      expect(log).toEqual([
        'subscribe 0',
        'unsubscribe 0',
        'subscribe 1',
        'unsubscribe 1',
        'subscribe 2',
        'unsubscribe 2',
      ]);
    });

    it('should unsubscribe from a failed attempt without waiting for the next one', async () => {
      const subscription = await run(failAlways);

      expect(subscription.times).toEqual([0]);
      expect(subscription.attempt(0).unsubscribe).toHaveBeenCalledOnce();
    });

    it('should not unsubscribe twice when the next attempt fails at once and the app closes the subscription', async () => {
      const subscription = await run(
        (attempt, index) => {
          if (index === 0) failAlways(attempt);
          else attempt.sink.error(new Error('failed at once'));
        },
        (result, close) => {
          if (result.errors?.[0]?.message === 'failed at once') close();
        },
      );
      await vi.advanceTimersByTimeAsync(1000);

      expect(subscription.times).toEqual([0, 1000]);
      expect(subscription.attempt(0).unsubscribe).toHaveBeenCalledOnce();
    });
  });

  describe('subscription lifecycle', () => {
    it('should call unsubscribe on teardown', async () => {
      const unsubscribeFn = vi.fn();
      const mockClient = makeSubscriptionClient(() => {
        return unsubscribeFn;
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription', key: 'sub-1' });
      const teardown = makeTestOperation({ variant: 'teardown', key: 'sub-1' });

      await testExchange(exchange, forward, [operation, teardown]);

      expect(unsubscribeFn).toHaveBeenCalled();
    });

    it('should complete stream on teardown', async () => {
      const mockClient = makeSubscriptionClient();

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription', key: 'sub-1' });
      const teardown = makeTestOperation({ variant: 'teardown', key: 'sub-1' });

      const results = await testExchange(exchange, forward, [operation, teardown]);

      expect(results).toBeDefined();
    });

    it('should handle multiple emissions', async () => {
      const mockClient = makeSubscriptionClient((_payload, sink) => {
        setTimeout(() => sink.next({ data: { count: 1 } }), 0);
        setTimeout(() => sink.next({ data: { count: 2 } }), 0);
        setTimeout(() => sink.next({ data: { count: 3 } }), 0);
        setTimeout(() => sink.complete(), 0);
        return () => {};
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results.length).toBeGreaterThanOrEqual(1);
    });

    it('should handle completion from client', async () => {
      const mockClient = makeSubscriptionClient((_payload, sink) => {
        setTimeout(() => {
          sink.next({ data: { final: true } });
          sink.complete();
        }, 0);
        return () => {};
      });

      const exchange = subscriptionExchange({ client: mockClient });
      const forward = makeTestForward();
      const operation = makeTestOperation({ kind: 'subscription' });

      const results = await testExchange(exchange, forward, [operation]);

      expect(results[0]!.data).toEqual({ final: true });
    });
  });

  describe('operation filtering', () => {
    it('should not forward subscription operations', async () => {
      const mockClient = makeSubscriptionClient();

      const exchange = subscriptionExchange({ client: mockClient });
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });
      const operation = makeTestOperation({ kind: 'subscription' });

      await testExchange(exchange, forward, [operation]);

      expect(forwardedOps).toHaveLength(0);
    });

    it('should forward queries', async () => {
      const mockClient = makeSubscriptionClient();

      const exchange = subscriptionExchange({ client: mockClient });
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });
      const operation = makeTestOperation({ kind: 'query' });

      await testExchange(exchange, forward, [operation]);

      expect(forwardedOps).toHaveLength(1);
      expect(forwardedOps[0]!.variant).toBe('request');
    });

    it('should forward mutations', async () => {
      const mockClient = makeSubscriptionClient();

      const exchange = subscriptionExchange({ client: mockClient });
      const forwardedOps: Operation[] = [];
      const forward = makeTestForward((op) => {
        forwardedOps.push(op);
        return { operation: op };
      });
      const operation = makeTestOperation({ kind: 'mutation' });

      await testExchange(exchange, forward, [operation]);

      expect(forwardedOps).toHaveLength(1);
      expect(forwardedOps[0]!.variant).toBe('request');
    });
  });
});
