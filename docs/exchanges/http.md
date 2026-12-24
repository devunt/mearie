---
description: Send GraphQL operations to a server over HTTP. Configure URL, headers, credentials, and request cancellation for your GraphQL endpoint.
---

# HTTP Exchange

Send GraphQL operations to a server over HTTP.

## Basic Usage

```typescript
import { createClient, httpExchange } from '@mearie/react'; // or @mearie/vue, @mearie/svelte, @mearie/solid
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [httpExchange({ url: 'https://api.example.com/graphql' })],
});
```

::: warning Terminating Exchange
HTTP Exchange is a terminating exchange - it must be the last exchange in your chain (or one of the last if you have multiple terminating exchanges).
:::

## Configuration

### URL

Specify the GraphQL endpoint:

```typescript
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [httpExchange({ url: 'https://api.example.com/graphql' })],
});
```

### Headers

Add custom headers to all requests:

```typescript
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [
    httpExchange({
      url: 'https://api.example.com/graphql',
      headers: {
        'X-Client-Name': 'mearie',
        'X-Client-Version': '1.0.0',
      },
    }),
  ],
});
```

Pass a function when a header changes while the client is in use, such as an access token. It is called each time a request is sent, retries included, and may return a promise:

```typescript
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [
    httpExchange({
      url: 'https://api.example.com/graphql',
      headers: async () => ({ Authorization: `Bearer ${await getAccessToken()}` }),
    }),
  ],
});
```

If the function throws or its promise rejects, no request is sent and you get an exchange error with that error as its `cause`.

### Credentials

Control cookie/credential behavior:

```typescript
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [
    httpExchange({
      url: 'https://api.example.com/graphql',
      credentials: 'include', // 'omit' | 'same-origin' | 'include'
    }),
  ],
});
```

## Error Responses

The exchange sends `Accept: application/graphql-response+json, application/json;q=0.9`, as the [GraphQL over HTTP specification](https://graphql.github.io/graphql-over-http/draft/) recommends. Set `Accept` in `headers` to send another value.

When the response has an error status (`4xx` or `5xx`), its content type decides what you get:

- `application/graphql-response+json`: the body is a GraphQL response, so you get its GraphQL errors.
- Anything else: the body may come from a proxy instead of the GraphQL server, so you get an exchange error with the status in `extensions.statusCode`.

## Common Patterns

### Request Cancellation

Cancel requests using AbortController:

```typescript
const controller = new AbortController();

client.query(GetUserQuery, { id: '1' }, { signal: controller.signal });

// Cancel the request
controller.abort();
```

## Exchange Chain Placement

Place httpExchange at the end of your chain:

```typescript
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [
    dedupExchange(),
    retryExchange(),
    cacheExchange(),
    httpExchange({ url: 'https://api.example.com/graphql' }), // Last
  ],
});
```

This ensures all non-terminating exchanges execute before the network request.

## Next Steps

- [Cache Exchange](/exchanges/cache) - Add normalized caching
- [Retry Exchange](/exchanges/retry) - Automatically retry failed requests
- [Exchanges](/guides/exchanges) - Learn about the exchange system
