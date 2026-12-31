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
import { type Component, Show, createSignal } from 'solid-js';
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
    try {
      await updateUser({ id: props.userId, name: name() });
    } catch {
      // The form shows `mutation.error`.
    }
  };

  return (
    <form onSubmit={handleSubmit}>
      <input value={name()} onInput={(e) => setName(e.currentTarget.value)} required />
      <button type="submit" disabled={mutation.loading}>
        {mutation.loading ? 'Saving...' : 'Save'}
      </button>
      <Show when={mutation.error}>{(error) => <p>Error: {error().message}</p>}</Show>
    </form>
  );
};
```

A mutation keeps its `data`, `loading` and `error` fields and never shows a `<Loading>` or `<Errored>` fallback. `updateUser()` returns a promise with the data. It rejects if the mutation fails, so catch the error there, also if you show `mutation.error`.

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

To collect events, use the `onData` option, as in [Accumulating Events](/guides/subscriptions#accumulating-events). It gets each event before `subscription.data` changes. Pass the options as a function here, like the variables.

## Loading States

When variables change, the page keeps the previous variables and their data until the new result arrives. Then both change together. Use `isPending` to show that something is loading:

```tsx
<Loading fallback={<div>Loading...</div>}>
  <h1 class={{ loading: isPending(() => query.data) }}>{query.data.user.name}</h1>
</Loading>
```

To show the fallback for new variables instead, pass them to `on`:

```tsx
<Loading on={props.userId} fallback={<div>Loading...</div>}>
  <h1>{query.data.user.name}</h1>
</Loading>
```

### After Clearing the Cache

[Clearing the cache](/exchanges/cache#clearing-the-cache) sends the active queries again at once. A signal changes only at the next flush, so call `flush` in between if your `headers` read the token from one:

```ts
setToken(null);
flush(); // From 'solid-js'. Not possible in an action, so clear the cache after it
client.extension('cache').clear();
```

The page keeps the old data until the new result arrives, and shows the nearest `<Errored>` if the request fails. To hide the data of the previous user at once, render the components only while the user is logged in, for example with `<Show when={token()}>`.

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

`<Errored>` gets an `AggregatedError`, as described in [Error Types](/guides/queries#error-types). To try again, call `refetch()`. It clears the error of that query once it succeeds:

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
      fallback={(error) => (
        <div>
          <p>Error: {(error() as Error).message}</p>
          <button onClick={() => void query.refetch()}>Try Again</button>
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

`<Errored>` also passes a `reset` function. You need it for errors that do not come from a query, such as those of a fragment, a subscription or your own components. For a query, it sends no request and shows the same error again.

Put at least one `<Errored>` around your app. Solid stops updating the page after an error that nothing catches.

What else to expect:

- **A request fails for variables that have data:** the page stays as it is, except [after the cache was cleared](#after-clearing-the-cache). `refetch()` rejects, but nothing tells you about a request that Mearie sent by itself, for example with `cache-and-network`. Use a [custom exchange](/exchanges/custom) to handle these errors.
- **A request for new variables fails:** `<Errored>` replaces the previous data. The error stays until `refetch()` succeeds or the result for other variables arrives. Objects you kept from `query.data` throw the same error, see [Pagination](#pagination).
- **A field with [`@required(action: THROW)`](/directives/required) is null:** the error goes to `<Errored>`, for queries, fragments and subscriptions, also if there was data before. If the server sends an error of its own for the field of a query, you get that one instead. It counts as a failed request, so data from before stays.
- **A query with `fetchPolicy: 'cache-only'` does not find its data in the cache:** the error goes to `<Errored>` until all of the data is in the cache. A query with `initialData` shows that instead. If the data came from an [optimistic response](/guides/mutations#optimistic-updates) and the mutation fails, the error comes back. With server-side rendering, a query does not notice data that the server sends after the query was hydrated, so call `refetch()` there, which sends a request. If `cache-only` is the default of your `cacheExchange` instead, the same applies, but `data` is `null` and there is no error.
- **An item in a list of fragments has no data in the cache:** the error goes to `<Errored>`. Once the data of the item is there, call `reset` to show the list.
- **A subscription fails:** `onError` gets every error. `<Errored>` gets it only if there is no event for the current variables yet. `reset` clears the error, and `subscription.data` is `undefined` until the next event.

## Refetching

`refetch()` always sends a request, also if the data is in the cache. It returns a promise that resolves once you can read the new result from `query.data`, and rejects with an `AggregatedError` if the request fails. If you abort the `signal` of the query, it rejects with the reason, by default an `AbortError`. You can also ignore the promise.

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
import { type Component, Errored, For, Loading, Show, createSignal, isPending, snapshot } from 'solid-js';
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

  const loadMore = () => {
    const { edges, pageInfo } = snapshot(query.data.posts);
    setEarlierPosts([...earlierPosts(), ...edges.map((edge) => edge.node)]);
    setAfter(pageInfo.endCursor ?? null);
  };

  return (
    <>
      <For each={earlierPosts()}>{(post) => <div>{post.title}</div>}</For>
      <Errored fallback={<button onClick={() => void query.refetch()}>Try Again</button>}>
        <Loading fallback={<div>Loading...</div>}>
          <For each={query.data.posts.edges}>{(edge) => <div>{edge.node.title}</div>}</For>
          <Show when={query.data.posts.pageInfo.hasNextPage}>
            <button onClick={loadMore} disabled={isPending(() => query.data)}>
              Load More
            </button>
          </Show>
        </Loading>
      </Errored>
    </>
  );
};
```

If a page fails to load, the earlier posts stay, and the button requests the page again.

The `snapshot` is what keeps them. As long as reading `query.data` throws an error, reading an object that you kept from it throws the same error. A `snapshot` can always be read, but it does not follow changes in the cache. Fragments still do, also if the reference you pass them comes from a `snapshot`.

## Server-Side Rendering

Queries run on the server, and the page brings the cache along. The browser continues with that cache and does not request the data again.

Set `solid({ start: true, ssr: true })` in your Vite config. The [Solid plugin](https://github.com/solidjs/solid-vite-plugin#readme) then renders the default export of `src/App.tsx` on the server, in development and in the build. With `ssr: true` alone, it only compiles your components for the server, and you write the server and both entry files yourself.

Create the client in a function instead of a module variable, and call it in your root component. The server renders that component once for each request, so users never share a cache. If users sign in with a cookie, pass the cookie of the request on, too:

::: code-group

```typescript [src/lib/graphql-client.ts]
import { createClient, httpExchange, cacheExchange, dedupExchange } from '@mearie/solid';
import { schema } from '$mearie/schema';

export const createGraphQLClient = (cookie?: string | null) =>
  createClient({
    schema,
    exchanges: [
      dedupExchange(),
      cacheExchange(),
      httpExchange({
        url: 'https://api.example.com/graphql',
        headers: cookie ? { Cookie: cookie } : {},
        credentials: 'include',
      }),
    ],
  });
```

```tsx [src/App.tsx]
import { getRequestEvent } from '@solidjs/web';
import { ClientProvider } from '@mearie/solid';
import { createGraphQLClient } from './lib/graphql-client';
import { UserProfile } from './components/UserProfile';

export default function App() {
  const client = createGraphQLClient(getRequestEvent()?.request.headers.get('Cookie'));

  return (
    <ClientProvider client={client}>
      <UserProfile userId="1" />
    </ClientProvider>
  );
}
```

:::

`getRequestEvent()` is `undefined` in the browser, which sends its cookies by itself with `credentials`. If the API is on another origin, it must also allow credentials in CORS and name the origin of your page, as `*` does not work with them. Without the cookie, the server renders the signed-out page or an error, and `cache-first` queries do not ask again in the browser. You can pass on an `Authorization` header in the same way, but the browser does not add that one by itself. The `url` has to be absolute, as the server cannot resolve one like `/graphql`.

::: warning
Pass on only the headers that your API needs, and only to your own API. Do not let a shared cache, such as a CDN, store a page with the data of a user: the plugin sets no `Cache-Control` header, so send `private, no-store` yourself.
:::

The plugin renders the page with `renderToStream`, which sends the fallback of a `<Loading>` first and its content as soon as the data is there. With `renderToString`, the page contains only the fallback, and the browser requests the data.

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

- **A part of the page keeps old text after hydration.** With streaming, this happens if a field changes in the browser while the `<Loading>` that shows it still waits for something else, or if you call `refetch()` while the query still waits for the server ([solidjs/solid#5832](https://github.com/solidjs/solid/issues/5832)). `query.data` is right, but the text stays old until the field changes again or that part is rendered again. It is rarer if each query has its own `<Loading>`. If the data is already on the page when hydration begins, reading the field in a `createMemo` outside of the `<Loading>` also helps:

  ```tsx
  const name = createMemo(() => query.data.user.name);

  <Loading fallback={<div>Loading...</div>}>
    <h1>{name()}</h1>
  </Loading>;
  ```

- **A retry in an open `action` shows its result late.** After an error of `@required`, the repaired data only shows when the action ends. Retry outside of the action to show it at once.
- **The server sends an error late.** If several queries share a `<Loading>` and one of them fails, the page keeps the fallback until the others have an answer, and only then shows `<Errored>`. Give each query its own `<Loading>` to show the error at once.
- **A page stays on its fallbacks if the connection breaks while the server still sends it.** Browsers based on Chromium and WebKit do not tell the page about this. Reload the page to load the data.
- **A component that opens with cached data shows its `<Loading>` fallback for a moment.** This happens if `dedupExchange` comes before `cacheExchange`, as it passes queries on with a short delay.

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

These behave differently now:

- `refetch()` always sends a request. Before, a `cache-first` query with its data in the cache did not.
- A list of fragments throws `Fragment data not found` if the data of one item is missing. Before, `data` was `null`.
- A query with `skip` in its options has the type `Query<T, DataOf<T> | undefined>`. It no longer fits where you expect a `Query<T>`.
- When `skip` ends, the page shows this together with the first result. Before, it showed at once, with `loading` set.
- If you call a mutation again before the first call has finished, `loading` stays `true` until all calls have finished. `data` and `error` belong to the call that started last.
- Which failures show an error has changed. See [Error Handling](#error-handling).
- Within `onData`, `subscription.data` is still the previous event. Use the argument instead.

## Next Steps

- [Queries](/guides/queries) - Learn more about queries
- [Mutations](/guides/mutations) - Learn more about mutations
- [Fragments](/guides/fragments) - Learn more about fragments
- [Subscriptions](/guides/subscriptions) - Learn more about subscriptions
