---
description: Automatically retry failed requests with exponential backoff. Configure max attempts, backoff strategy, and which errors to retry.
---

# Retry Exchange

Automatically retry failed requests with exponential backoff.

## Basic Usage

```typescript
import { createClient, retryExchange, httpExchange } from '@mearie/react'; // or @mearie/vue, @mearie/svelte, @mearie/solid
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [retryExchange(), httpExchange({ url: 'https://api.example.com/graphql' })],
});
```

## Configuration

### Max Attempts

Set how many times a request is sent at most, including the first time:

```typescript
export const client = createClient({
  schema,
  exchanges: [
    retryExchange({
      maxAttempts: 3, // Default: 3 (the first request and 2 retries)
    }),
    httpExchange({ url: 'https://api.example.com/graphql' }),
  ],
});
```

For subscriptions, the count starts again after each event.

### Backoff Strategy

Customize the delay before each retry in milliseconds. `attempt` is `0` for the first retry:

```typescript
export const client = createClient({
  schema,
  exchanges: [
    retryExchange({
      backoff: (attempt) => {
        // Exponential backoff: 1s, 2s, 4s, 8s...
        return Math.min(1000 * 2 ** attempt, 30000);
      },
    }),
    httpExchange({ url: 'https://api.example.com/graphql' }),
  ],
});
```

Default backoff: `Math.min(1000 * 2 ** attempt, 30000)` (max 30 seconds)

### Jitter

Add randomness in `backoff` to prevent thundering herd:

```typescript
export const client = createClient({
  schema,
  exchanges: [
    retryExchange({
      backoff: (attempt) => Math.min(1000 * 2 ** attempt, 30000) * (0.5 + Math.random() / 2),
    }),
    httpExchange({ url: 'https://api.example.com/graphql' }),
  ],
});
```

This varies each delay between 50% and 100%, preventing simultaneous retries across multiple users. The default backoff has no jitter.

### Retry Condition

Control which errors should be retried:

```typescript
import { isExchangeError } from '@mearie/react'; // or @mearie/vue, @mearie/svelte, @mearie/solid

export const client = createClient({
  schema,
  exchanges: [
    retryExchange({
      shouldRetry: (error) => {
        // Don't retry on GraphQL errors
        if (!isExchangeError(error, 'http')) return false;

        const statusCode = error.extensions?.statusCode;

        // Retry on network errors, which have no status code
        if (statusCode === undefined) return true;

        // Retry on 5xx server errors and rate limits
        return statusCode >= 500 || statusCode === 429;
      },
    }),
    httpExchange({ url: 'https://api.example.com/graphql' }),
  ],
});
```

An `http` error also has no status code when the `headers` function fails or the response is not valid JSON, so this example retries those errors too.

Default: Retries on 5xx server errors only. Network errors are not retried, and neither are the GraphQL errors of a [response with an error status](/exchanges/http#error-responses).

## How It Works

1. Catches errors from downstream exchanges
2. Checks if any of the errors should be retried (using `shouldRetry`)
3. Waits for backoff delay
4. Retries operation until it succeeds, fails with an error that should not be retried, or reaches max attempts

## Common Patterns

### Retry Only Network Errors

```typescript
import { isExchangeError } from '@mearie/react'; // or @mearie/vue, @mearie/svelte, @mearie/solid

export const client = createClient({
  schema,
  exchanges: [
    retryExchange({
      shouldRetry: (error) => isExchangeError(error, 'http') && error.extensions?.statusCode === undefined,
    }),
    httpExchange({ url: 'https://api.example.com/graphql' }),
  ],
});
```

This also retries when the `headers` function fails or the response is not valid JSON, as these errors have no status code either.

### Retry with Linear Backoff

```typescript
export const client = createClient({
  schema,
  exchanges: [
    retryExchange({
      backoff: (attempt) => (attempt + 1) * 1000, // 1s, 2s, 3s, 4s...
    }),
    httpExchange({ url: 'https://api.example.com/graphql' }),
  ],
});
```

### Monitor Retry Attempts

Place a [custom exchange](/exchanges/custom) after retryExchange. The operations that it retries have `metadata.retry`:

```typescript
import { pipe, tap } from '@mearie/core/stream';
import { type Exchange } from '@mearie/react'; // or @mearie/vue, @mearie/svelte, @mearie/solid

const retryLogExchange = (): Exchange => {
  return ({ forward }) => ({
    name: 'retry-log',
    io: (ops$) =>
      pipe(
        ops$,
        tap((op) => {
          if (op.metadata.retry) {
            console.log(`Retry ${op.metadata.retry.attempt} after ${op.metadata.retry.delay}ms`);
          }
        }),
        forward,
      ),
  });
};

export const client = createClient({
  schema,
  exchanges: [
    retryExchange(),
    retryLogExchange(), // After retry
    httpExchange({ url: 'https://api.example.com/graphql' }),
  ],
});
```

## Mutation Safety

**Mutations are never retried**, whatever `shouldRetry` returns, since they may not be idempotent:

```typescript
// This will NOT be retried, even with retryExchange
const [createUser] = useMutation(
  graphql(`
    mutation CreateUser($name: String!) {
      createUser(input: { name: $name }) {
        id
        name
      }
    }
  `),
);
```

## Subscription Reconnection

**Subscriptions automatically reconnect** when the connection is lost, independent of retryExchange. A custom `shouldRetry` is also called for the errors of subscriptions, and can return `false` for them. See [Subscription Exchange](/exchanges/subscription) for more information.

## Request Cancellation

Retries respect AbortController:

```typescript
const controller = new AbortController();

client.query(GetUserQuery, { id: '1' }, { signal: controller.signal });

// Aborts the current attempt and all future retries
controller.abort();
```

## Exchange Chain Placement

Place retryExchange early in the chain, after dedup but before cache:

```typescript
export const client = createClient({
  schema,
  exchanges: [
    dedupExchange(),
    retryExchange(), // After dedup
    cacheExchange(),
    httpExchange({ url: 'https://api.example.com/graphql' }),
  ],
});
```

This ensures retries trigger the entire cache + HTTP flow.

## Next Steps

- [Deduplication Exchange](/exchanges/dedup) - Prevent duplicate requests
- [Cache Exchange](/exchanges/cache) - Add normalized caching
- [Exchanges](/guides/exchanges) - Learn about the exchange system
