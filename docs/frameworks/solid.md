---
description: Solid primitives that leverage fine-grained reactivity for optimal performance and full type safety. Learn about createQuery, createMutation, createFragment, and createSubscription.
---

# Solid Integration

Mearie provides Solid primitives that leverage fine-grained reactivity for optimal performance and full type safety. They work with `<Loading>`, `<Errored>`, `isPending`, `action` and streaming SSR in Solid 2.

::: info Solid 2
`@mearie/solid` needs `solid-js` and `@solidjs/web` 2.0.6 or later, and Node.js 22.12 or later. For Solid 1, install `@mearie/solid@0.5`, which gets no further updates. See [Migrating from 0.5](#migrating-from-0-5).
:::

## Installation

Install the core package and the Solid integration:

::: code-group

```sh [npm]
npm install -D mearie
npm install @mearie/solid
```

```sh [yarn]
yarn add -D mearie
yarn add @mearie/solid
```

```sh [pnpm]
pnpm add -D mearie
pnpm add @mearie/solid
```

```sh [bun]
bun add -D mearie
bun add @mearie/solid
```

```sh [deno]
deno add --dev npm:mearie
deno add npm:@mearie/solid
```

:::

## Setup

### 1. Add Build Plugin

Add Mearie's build plugin to enable automatic type generation from your GraphQL documents:

```typescript
// vite.config.ts
import { defineConfig } from 'vite';
import solid from '@solidjs/vite-plugin';
import mearie from 'mearie/vite';

export default defineConfig({
  plugins: [solid(), mearie()],
});
```

::: tip
By default, Mearie looks for `./schema.graphql` relative to your `vite.config.ts`. For custom schema locations or advanced configuration, see [Codegen Config](/config/codegen).
:::

### 2. Create Client

Create a GraphQL client with your API endpoint. Import `createClient` and exchanges from `@mearie/solid`:

```typescript
// src/lib/graphql-client.ts
import { createClient, httpExchange, cacheExchange, dedupExchange } from '@mearie/solid';
import { schema } from '$mearie/schema';

export const client = createClient({
  schema,
  exchanges: [
    dedupExchange(),
    cacheExchange(),
    httpExchange({
      url: 'https://api.example.com/graphql',
    }),
  ],
});
```

See [Exchanges](/guides/exchanges) for more details on available exchanges and middleware.

### 3. Set Up Provider

Wrap your app with the client provider to make the GraphQL client available throughout your component tree:

```tsx
// src/index.tsx
import { ClientProvider } from '@mearie/solid';
import { client } from './lib/graphql-client';

<ClientProvider client={client}>
  <App />
</ClientProvider>;
```

If your app renders on the server, create a client for each request instead. See [Server-Side Rendering](#server-side-rendering).

## Primitives

### createQuery

Fetch data with fine-grained reactivity:

```tsx
import { type Component, Errored, Loading, Show } from 'solid-js';
import { graphql } from '$mearie';
import { createQuery } from '@mearie/solid';

interface UserProfileProps {
  userId: string;
}

export const UserProfile: Component<UserProfileProps> = (props) => {
  const query = createQuery(
    graphql(`
      query GetUserQuery($id: ID!) {
        user(id: $id) {
          id
          name
          email
          avatar
          bio
          age
        }
      }
    `),
    () => ({
      id: props.userId,
    }),
  );

  return (
    <Errored fallback={(error) => <div>Error: {(error() as Error).message}</div>}>
      <Loading fallback={<div>Loading...</div>}>
        <img src={query.data.user.avatar} alt={query.data.user.name} />
        <h1>{query.data.user.name}</h1>
        <Show when={query.data.user.bio}>
          <p>{query.data.user.bio}</p>
        </Show>
        <p>Email: {query.data.user.email}</p>
        <p>Age: {query.data.user.age}</p>
        <button onClick={() => query.refetch()}>Refresh</button>
      </Loading>
    </Errored>
  );
};
```

There is no `loading` or `error` field. Until the first result arrives, the nearest `<Loading>` around the place that reads `query.data` shows its fallback. If the query fails, the nearest `<Errored>` does.

::: warning
Read `query.data` in JSX, not in the body of the component. In the browser, such a read fails while the data is loading. On the server, it can keep the response open forever while a slower query of the same component is loading.
:::

### createMutation

Modify data with automatic cache updates:

```tsx
import { type Component, createSignal } from 'solid-js';
import { graphql } from '$mearie';
import { createMutation } from '@mearie/solid';

interface EditUserFormProps {
  userId: string;
}

export const EditUserForm: Component<EditUserFormProps> = (props) => {
  const [name, setName] = createSignal('');
  const [updateUser, mutation] = createMutation(
    graphql(`
      mutation UpdateUserMutation($id: ID!, $name: String!) {
        updateUser(id: $id, input: { name: $name }) {
          id
          name
        }
      }
    `),
  );

  const handleSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    await updateUser({ id: props.userId, name: name() });
  };

  return (
    <form onSubmit={handleSubmit}>
      <input value={name()} onInput={(e) => setName(e.currentTarget.value)} required />
      <button type="submit" disabled={mutation.loading}>
        {mutation.loading ? 'Saving...' : 'Save'}
      </button>
    </form>
  );
};
```

A mutation keeps its `data`, `loading` and `error` fields and never shows a `<Loading>` or `<Errored>` fallback. `updateUser()` returns a promise with the data, which rejects if the mutation fails. Catch that error, also if you show `mutation.error`:

```tsx
const handleSubmit = async (e: SubmitEvent) => {
  e.preventDefault();
  try {
    await updateUser({ id: props.userId, name: name() });
  } catch {
    // The page shows `mutation.error`.
  }
};
```

You can also call a mutation in an `action`. The three fields and the [optimistic response](/guides/mutations#optimistic-updates) show at once there, while Solid holds back your other changes until the action ends.

### createFragment

Co-locate data requirements with components:

```tsx
import { type Component } from 'solid-js';
import { graphql } from '$mearie';
import { createFragment } from '@mearie/solid';
import type { UserCard_user$key } from '$mearie';

interface UserCardProps {
  user: UserCard_user$key;
}

export const UserCard: Component<UserCardProps> = (props) => {
  const fragment = createFragment(
    graphql(`
      fragment UserCard_user on User {
        id
        name
        avatar
        email
      }
    `),
    () => props.user,
  );

  return (
    <div class="card">
      <img src={fragment.data.avatar} alt={fragment.data.name} />
      <h3>{fragment.data.name}</h3>
      <p>{fragment.data.email}</p>
    </div>
  );
};
```

A fragment sends no request. It shows its data together with the query that it is a part of, and updates on its own after that.

### createSubscription

Real-time updates via subscriptions:

```tsx
import { type Component, Show } from 'solid-js';
import { graphql } from '$mearie';
import { createSubscription } from '@mearie/solid';

interface ChatMessagesProps {
  chatId: string;
}

export const ChatMessages: Component<ChatMessagesProps> = (props) => {
  const subscription = createSubscription(
    graphql(`
      subscription MessageAddedSubscription($chatId: ID!) {
        messageAdded(chatId: $chatId) {
          id
          body
          author {
            name
          }
        }
      }
    `),
    () => ({ chatId: props.chatId }),
  );

  return (
    <Show when={subscription.data} fallback={<div>Waiting for messages...</div>}>
      {(data) => (
        <div>
          <strong>{data().messageAdded.author.name}:</strong>
          {data().messageAdded.body}
        </div>
      )}
    </Show>
  );
};
```

`subscription.data` holds the latest event only. It is `undefined` until the first event arrives and again after the variables change, and never shows a `<Loading>` fallback.

To collect events, use `onData`. It gets each event before `subscription.data` changes:

```tsx
import { type Component, For, createSignal } from 'solid-js';
import { graphql } from '$mearie';
import { createSubscription, type DataOf } from '@mearie/solid';
import type { ChatLogSubscription } from '$mearie';

type Message = DataOf<ChatLogSubscription>['messageAdded'];

export const ChatLog: Component<{ chatId: string }> = (props) => {
  const [messages, setMessages] = createSignal<Message[]>([]);

  createSubscription(
    graphql(`
      subscription ChatLogSubscription($chatId: ID!) {
        messageAdded(chatId: $chatId) {
          id
          body
        }
      }
    `),
    () => ({ chatId: props.chatId }),
    () => ({
      onData: (data) => setMessages((previous) => [...previous, data.messageAdded]),
      onError: (error) => console.error(error),
    }),
  );

  return <For each={messages()}>{(message) => <p>{message.body}</p>}</For>;
};
```

## Loading States

When variables change, the page keeps the previous variables and their data until the new result arrives. Then both change together. Use `isPending` to show that something is loading:

```tsx
import { type Component, Loading, isPending } from 'solid-js';
import { graphql } from '$mearie';
import { createQuery } from '@mearie/solid';

export const UserName: Component<{ userId: string }> = (props) => {
  const query = createQuery(
    graphql(`
      query GetUserNameQuery($id: ID!) {
        user(id: $id) {
          id
          name
        }
      }
    `),
    () => ({ id: props.userId }),
  );

  return (
    <Loading fallback={<div>Loading...</div>}>
      <h1 class={{ loading: isPending(() => query.data) }}>{query.data.user.name}</h1>
    </Loading>
  );
};
```

To show the fallback for new variables instead, pass them to `on`:

```tsx
<Loading on={props.userId} fallback={<div>Loading...</div>}>
  <h1>{query.data.user.name}</h1>
</Loading>
```

### Skipping a Query

With `skip`, the query does not run and `query.data` can be `undefined`:

```tsx
import { type Component, For, Loading, createSignal } from 'solid-js';
import { graphql } from '$mearie';
import { createQuery } from '@mearie/solid';

export const UserSearch: Component = () => {
  const [term, setTerm] = createSignal('');
  const query = createQuery(
    graphql(`
      query SearchQuery($term: String!) {
        search(term: $term) {
          id
          name
        }
      }
    `),
    () => ({ term: term() }),
    () => ({ skip: !term() }),
  );

  return (
    <div>
      <input value={term()} onInput={(e) => setTerm(e.currentTarget.value)} />
      <Loading on={term()} fallback={<div>Searching...</div>}>
        <For each={query.data?.search}>{(user) => <div>{user.name}</div>}</For>
      </Loading>
    </div>
  );
};
```

The end of `skip` works like a change of variables: without `on`, the whole page keeps the old `term` until the first result arrives. To show the new one somewhere before that, read it with `latest(term)`.

While a query is skipped, it keeps the data it already has for the same variables.

## Error Handling

`<Errored>` gets an `AggregatedError`, as described in [Error Types](/guides/queries#error-types). To try again, call both `refetch` and `reset`:

```tsx
import { type Component, Errored, For, Loading } from 'solid-js';
import { graphql } from '$mearie';
import { createQuery } from '@mearie/solid';

export const UserList: Component = () => {
  const query = createQuery(
    graphql(`
      query GetUsersQuery {
        users {
          id
          name
        }
      }
    `),
  );

  return (
    <Errored
      fallback={(error, reset) => (
        <div>
          <p>Error: {(error() as Error).message}</p>
          <button
            onClick={() => {
              void query.refetch();
              reset();
            }}
          >
            Try Again
          </button>
        </div>
      )}
    >
      <Loading fallback={<div>Loading...</div>}>
        <For each={query.data.users}>{(user) => <div>{user.name}</div>}</For>
      </Loading>
    </Errored>
  );
};
```

`reset` alone sends no request and shows the same error again.

Put at least one `<Errored>` around your app. Solid stops updating the page after an error that nothing catches.

What else to expect:

- **A request fails while its data is on the page:** the page stays as it is. `refetch()` rejects, but nothing tells you about a request that Mearie sent by itself, for example with `cache-and-network`. Use a [custom exchange](/exchanges/custom) to handle these errors.
- **A field with [`@required(action: THROW)`](/directives/required) is null:** the error goes to `<Errored>`, for queries, fragments and subscriptions, also if there was data before.
- **A `cache-only` query does not find its data in the cache when it starts:** the error goes to `<Errored>`. Such a query never sends a request, except when you call `refetch()`.
- **A subscription fails:** `onError` gets every error. `<Errored>` gets it only if there is no event for the current variables yet. `reset` clears the error, and `subscription.data` is `undefined` until the next event.

## Refetching

`refetch()` always sends a request, also if the data is in the cache. It returns a promise that resolves once you can read the new result from `query.data`, and rejects with an `AggregatedError` if the request fails. You can also ignore the promise.

The page stays as it is meanwhile, and `isPending` does not cover a refetch. Use the promise to show it:

```tsx
const [refreshing, setRefreshing] = createSignal(false);

const handleRefresh = async () => {
  setRefreshing(true);
  try {
    await query.refetch();
  } catch {
    // The page keeps the data it has.
  } finally {
    setRefreshing(false);
  }
};
```

## Pagination

Keep the earlier pages in a signal, and set it together with the new cursor. The page shows both changes at once when the next result arrives:

```tsx
import { type Component, For, Loading, Show, createMemo, createSignal, isPending } from 'solid-js';
import { graphql } from '$mearie';
import { createQuery, type DataOf } from '@mearie/solid';
import type { GetPostsQuery } from '$mearie';

type PostNode = DataOf<GetPostsQuery>['posts']['edges'][number]['node'];

export const PostList: Component = () => {
  const [after, setAfter] = createSignal<string | null>(null);
  const [earlierPosts, setEarlierPosts] = createSignal<PostNode[]>([]);

  const query = createQuery(
    graphql(`
      query GetPostsQuery($after: String, $first: Int!) {
        posts(after: $after, first: $first) {
          edges {
            node {
              id
              title
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
        }
      }
    `),
    () => ({ after: after(), first: 10 }),
  );

  const posts = createMemo(() => [...earlierPosts(), ...query.data.posts.edges.map((edge) => edge.node)]);

  const loadMore = () => {
    setEarlierPosts(posts());
    setAfter(query.data.posts.pageInfo.endCursor ?? null);
  };

  return (
    <Loading fallback={<div>Loading...</div>}>
      <For each={posts()}>{(post) => <div>{post.title}</div>}</For>
      <Show when={query.data.posts.pageInfo.hasNextPage}>
        <button onClick={loadMore} disabled={isPending(() => query.data)}>
          Load More
        </button>
      </Show>
    </Loading>
  );
};
```

## Server-Side Rendering

Queries run on the server, and the page brings the cache along. The browser continues with that cache and does not request the data again.

Turn on `ssr` in the Solid plugin:

```typescript
// vite.config.ts
import { defineConfig } from 'vite';
import solid from '@solidjs/vite-plugin';
import mearie from 'mearie/vite';

export default defineConfig({
  plugins: [solid({ ssr: true }), mearie()],
});
```

Create the client in a function instead of a module variable, and call it in your root component. The server renders that component once for each request, so users never share a cache:

::: code-group

```typescript [src/lib/graphql-client.ts]
import { createClient, httpExchange, cacheExchange, dedupExchange } from '@mearie/solid';
import { schema } from '$mearie/schema';

export const createGraphQLClient = () =>
  createClient({
    schema,
    exchanges: [
      dedupExchange(),
      cacheExchange(),
      httpExchange({
        url: 'https://api.example.com/graphql',
      }),
    ],
  });
```

```tsx [src/App.tsx]
import { ClientProvider } from '@mearie/solid';
import { createGraphQLClient } from './lib/graphql-client';
import { UserProfile } from './components/UserProfile';

export const App = () => {
  const client = createGraphQLClient();

  return (
    <ClientProvider client={client}>
      <UserProfile userId="1" />
    </ClientProvider>
  );
};
```

:::

Render the page with `renderToStream`. It sends the fallback of a `<Loading>` first and its content as soon as the data is there. With `renderToString`, the page contains only the fallback, and the browser requests the data.

- Queries with `cache-and-network` or `network-only` send one request after hydration, as their policy asks for.
- If a query fails on the server, the page contains the fallback of `<Errored>`, and `cache-first` queries do not try again by themselves. The error is part of the page: GraphQL errors with `message`, `path`, `locations` and `extensions`, all others with their `message`.
- Subscriptions start in the browser. Call mutations in event handlers, not in the body of a component, or they are sent on the server and again in the browser.
- Format dates with a fixed locale and time zone. If the browser formats them differently, the page keeps the text of the server.

::: warning
This needs the [`cacheExchange`](/exchanges/cache). Without it, the page contains the parsed data instead, so [scalars](/guides/scalars) that are instances of your own classes do not work, and each query sends one request after hydration.
:::

## Fine-Grained Reactivity

Solid's fine-grained reactivity works seamlessly with Mearie. When a field changes in the cache, only the places that read this field update:

```tsx
<h1>{query.data.user.name}</h1>
<p>{query.data.user.email}</p>
```

Re-execution depends on exactly three things: the observer key (the document and its variables), `skip`, and the `fetchPolicy` value. Each is compared by value, so other reactive values that you read inside the `variables` or options accessors do not re-trigger the query on their own.

## Known Limitations

- **A part of the page keeps old text after hydration.** This happens with streaming if a field changes in the browser before the `<Loading>` that shows it has arrived ([solidjs/solid#5832](https://github.com/solidjs/solid/issues/5832)). If your page can run into this, read the field in a `createMemo` outside of the `<Loading>`:

  ```tsx
  const name = createMemo(() => query.data.user.name);

  <Loading fallback={<div>Loading...</div>}>
    <h1>{name()}</h1>
  </Loading>;
  ```

- **An error disappears while an `action` is running.** This happens to a query that never had data if the action reloads something its variables depend on ([solidjs/solid#5833](https://github.com/solidjs/solid/issues/5833)). The error is back when the action ends.
- **`reset` and `refetch` in an `action` show their result late.** After an error of `@required`, the repaired data shows when the action ends. Call them outside of an action to show it at once.

## Migrating from 0.5

Version 0.6 needs Solid 2, so follow the [Solid 2 migration guide](https://github.com/solidjs/solid/blob/main/documentation/solid-2.0/MIGRATION.md) first. Then replace the fields that are gone:

| 0.5                                              | 0.6                                                                             |
| ------------------------------------------------ | ------------------------------------------------------------------------------- |
| `query.loading`, first load                      | [`<Loading>`](#createquery)                                                     |
| `query.loading`, new variables                   | [`isPending(() => query.data)`](#loading-states)                                |
| `query.loading`, refetch                         | [the promise of `query.refetch()`](#refetching)                                 |
| `query.error`                                    | [`<Errored>`](#error-handling)                                                  |
| `query.data ?? query.previousData`               | `query.data`                                                                    |
| `subscription.loading`                           | `subscription.data === undefined`                                               |
| `subscription.error`                             | [`onError`](#createsubscription), or [`<Errored>`](#error-handling)             |
| `subscription.data ?? subscription.previousData` | `subscription.data`, and [`onData`](#createsubscription) to keep earlier events |
| `DefinedQuery`                                   | `Query`                                                                         |

Mutations keep `data`, `loading` and `error`.

These behave differently now:

- `refetch()` always sends a request. Before, a `cache-first` query with its data in the cache did not.
- A list of fragments throws `Fragment data not found` if the data of one item is missing. Before, `data` was `null`.
- A `cache-only` query without data in the cache goes to `<Errored>`. Before, `data` was `null`.
- A failed request leaves the page as it is if there is data for the current variables. Before, `error` was set next to `data`.
- A fragment with a null field that has `@required(action: THROW)` goes to `<Errored>`. Before, this error was left out.
- Within `onData`, `subscription.data` is still the previous event. Use the argument instead.

## Next Steps

- [Queries](/guides/queries) - Learn more about queries
- [Mutations](/guides/mutations) - Learn more about mutations
- [Fragments](/guides/fragments) - Learn more about fragments
- [Subscriptions](/guides/subscriptions) - Learn more about subscriptions
