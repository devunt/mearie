---
description: Handle real-time GraphQL subscriptions using Server-Sent Events or WebSocket. Learn how to configure subscription clients and integrate with your GraphQL operations.
---

# Subscription Exchange

Handle real-time GraphQL subscriptions using Server-Sent Events or WebSocket.

## Basic Usage

### Server-Sent Events (Recommended)

Simple HTTP-based protocol recommended for most use cases:

```typescript
import { createClient, httpExchange, subscriptionExchange } from '@mearie/react'; // or @mearie/vue, @mearie/svelte, @mearie/solid
import { createClient as createSSEClient } from 'graphql-sse';
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [
    httpExchange({ url: 'https://api.example.com/graphql' }),
    subscriptionExchange({
      client: createSSEClient({
        url: 'https://api.example.com/graphql',
      }),
    }),
  ],
});
```

::: tip Install graphql-sse

```sh
npm install graphql-sse
```

:::

### WebSocket

Alternative protocol with lower latency:

```typescript
import { createClient, httpExchange, subscriptionExchange } from '@mearie/react'; // or @mearie/vue, @mearie/svelte, @mearie/solid
import { createClient as createWSClient } from 'graphql-ws';
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [
    httpExchange({ url: 'https://api.example.com/graphql' }),
    subscriptionExchange({
      client: createWSClient({
        url: 'wss://api.example.com/graphql',
      }),
    }),
  ],
});
```

::: tip Install graphql-ws

```sh
npm install graphql-ws
```

:::

::: warning Terminating Exchange
Subscription Exchange is a terminating exchange - it must be one of the last exchanges in your chain, typically placed after httpExchange.
:::

## Configuration

### Server-Sent Events Options

Configure the SSE client with additional options:

```typescript
import { createClient as createSSEClient } from 'graphql-sse';
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [
    httpExchange({ url: 'https://api.example.com/graphql' }),
    subscriptionExchange({
      client: createSSEClient({
        url: 'https://api.example.com/graphql',
        headers: {
          Authorization: 'Bearer token',
        },
        credentials: 'include',
      }),
    }),
  ],
});
```

### WebSocket Options

Configure the WebSocket client:

```typescript
import { createClient as createWSClient } from 'graphql-ws';
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [
    httpExchange({ url: 'https://api.example.com/graphql' }),
    subscriptionExchange({
      client: createWSClient({
        url: 'wss://api.example.com/graphql',
        connectionParams: {
          authToken: 'your-token',
        },
        retryAttempts: 3,
        shouldRetry: () => true,
      }),
    }),
  ],
});
```

## Reconnection

When the subscription client reports an error, the error is passed on to `onError` and the operation is subscribed again after a delay. The delay is 1 second at first and doubles with each further error in a row, up to 30 seconds. After a longer outage, it can therefore take up to 30 seconds to recover once the server is back. The next event from the server resets the delay. The number of attempts is not limited. Closing the subscription, for example by unmounting its component, stops them.

The clients can also retry on their own before they report an error:

- `graphql-sse` retries a failed request 5 times by default, even if the server answered with a status like 401.
- `graphql-ws` retries 5 times by default when an open connection is closed. It reports a connection that can't be opened and a subscription that the server rejects at once. With `shouldRetry: () => true`, as above, it also retries connections that can't be opened, with delays of its own that can grow far beyond 30 seconds in a long outage.

With `retryAttempts: 0`, both report every error at once.

## Exchange Chain Placement

Place subscriptionExchange as a terminating exchange:

```typescript
import { createClient as createSSEClient } from 'graphql-sse';
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [
    dedupExchange(),
    retryExchange(),
    cacheExchange(),
    httpExchange({ url: 'https://api.example.com/graphql' }),
    subscriptionExchange({
      client: createSSEClient({
        url: 'https://api.example.com/graphql',
      }),
    }),
  ],
});
```

## Next Steps

- [Subscriptions Guide](/guides/subscriptions) - Learn how to use subscriptions in your app
- [HTTP Exchange](/exchanges/http) - Send queries and mutations over HTTP
- [Exchanges](/guides/exchanges) - Learn about the exchange system
