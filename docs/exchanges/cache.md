---
description: Normalized caching with automatic dependency tracking and fine-grained updates. Configure fetch policies and enable progressive enhancement.
---

# Cache Exchange

Normalized caching with automatic dependency tracking and fine-grained updates.

## Basic Usage

```typescript
import { createClient, cacheExchange, httpExchange } from '@mearie/react'; // or @mearie/vue, @mearie/svelte, @mearie/solid
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [cacheExchange(), httpExchange({ url: 'https://api.example.com/graphql' })],
});
```

## How It Works

- **Normalize** - Breaks down responses into entities (e.g., `User:123`)
- **Store** - Saves entities in a normalized map
- **Track** - Registers which queries depend on which entities
- **Invalidate** - Updates only affected queries when data changes

## Configuration

### Fetch Policy

Set default caching behavior:

```typescript
export const client = createClient({
  schema,
  exchanges: [
    cacheExchange({
      fetchPolicy: 'cache-first', // Default for all operations
    }),
    httpExchange({ url: 'https://api.example.com/graphql' }),
  ],
});
```

Available policies:

- **cache-first** (default) - Use cache if available, otherwise fetch
- **cache-and-network** - Return cached data immediately, then fetch and update
- **network-only** - Always fetch from network, update cache
- **cache-only** - Only use cache, never send a request. `data` is `null` if the cache lacks the data when the query starts. In Solid, a query that sets this policy itself goes to [`<Errored>`](/frameworks/solid#error-handling) instead

::: info
Mutations and subscriptions always use `network-only` fetch policy, regardless of the configured default.
:::

You can override this per operation. See [Per-Operation Fetch Policy](#per-operation-fetch-policy).

## Automatic Cache Updates

Cache automatically updates when mutations return data:

```typescript
export const EditUser = ({ userId }: { userId: string }) => {
  const [updateUser] = useMutation(
    graphql(`
      mutation UpdateUser($id: ID!, $name: String!) {
        updateUser(id: $id, input: { name: $name }) {
          id
          name
        }
      }
    `),
  );

  const handleSubmit = async (name: string) => {
    await updateUser({ id: userId, name });
    // Cache automatically updates User:${userId} with new name
    // All components using this user re-render automatically
  };

  // ...
};
```

## Per-Operation Fetch Policy

Override the default fetch policy for specific queries:

```typescript
export const UserProfile = ({ userId }: { userId: string }) => {
  const { data } = useQuery(
    graphql(`
      query GetUser($id: ID!) {
        user(id: $id) {
          id
          name
        }
      }
    `),
    { id: userId },
    { fetchPolicy: 'network-only' }, // Override default
  );

  return <h1>{data.user.name}</h1>;
};
```

::: warning
Mutations and subscriptions always use `network-only` and cannot be overridden.
:::

## Clearing the Cache

Clear the cache when its data must not be shown any more, for example when the user logs out:

```typescript
setToken(null); // First, so that the new requests don't use the old token
client.extension('cache').clear();
```

Active queries go back to `loading` without `data` and `previousData`, or to their `initialData`, and are requested again. A `cache-only` query sends no request, and its `data` becomes `null`, or it fails in Solid, as [without cached data](#fetch-policy).

Some data stays, so take these components off the screen if it must not be seen:

- Queries with `skip` and `network-only` queries don't follow the cache, and keep their data.
- A fragment keeps its data until its parent removes it or there is new data for it.
- In Solid, the page [keeps the old data](/frameworks/solid#after-clearing-the-cache) until the new result arrives. There, a token in a signal also needs a `flush()` before the clear.

The answer to a mutation, a subscription or a `network-only` query that started before the clear is still written to the cache.

## Progressive Enhancement

Cache is completely optional. Start without it:

```typescript
export const client = createClient({
  schema,
  exchanges: [httpExchange({ url: 'https://api.example.com/graphql' })],
});
```

Add caching later with one line - components automatically benefit:

```typescript
export const client = createClient({
  schema,
  exchanges: [cacheExchange(), httpExchange({ url: 'https://api.example.com/graphql' })],
});
```

## Exchange Chain Placement

Place cacheExchange before httpExchange:

```typescript
export const client = createClient({
  schema,
  exchanges: [
    dedupExchange(),
    retryExchange(),
    cacheExchange(), // Before HTTP
    httpExchange({ url: 'https://api.example.com/graphql' }),
  ],
});
```

This ensures cache is checked before making network requests.

## Next Steps

- [Retry Exchange](/exchanges/retry) - Automatically retry failed requests
- [Deduplication Exchange](/exchanges/dedup) - Prevent duplicate requests
- [Exchanges](/guides/exchanges) - Learn about the exchange system
