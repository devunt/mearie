# @mearie/solid

Solid bindings for Mearie GraphQL client.

This package provides Solid primitives, components, and the GraphQL client
runtime for using Mearie in Solid applications.

## Installation

```bash
npm install -D mearie
npm install @mearie/solid
```

The `mearie` package provides build-time code generation, while `@mearie/solid`
includes the runtime client and Solid-specific primitives.

It needs `solid-js` and `@solidjs/web` 2.0.6 or later, and Node.js 22.12 or
later. For Solid 1, install `@mearie/solid@0.5`.

## Usage

First, create a client and wrap your app with the provider:

```tsx
// src/App.tsx
import { type Component } from 'solid-js';
import { createClient, httpExchange, cacheExchange, dedupExchange, ClientProvider } from '@mearie/solid';
import { schema } from '$mearie/schema';
import { UserProfile } from './components/UserProfile';

const client = createClient({
  schema,
  exchanges: [dedupExchange(), cacheExchange(), httpExchange({ url: 'https://api.example.com/graphql' })],
});

const App: Component = () => {
  return (
    <ClientProvider client={client}>
      <UserProfile userId="1" />
    </ClientProvider>
  );
};
```

Then use it in your components:

```tsx
// src/components/UserProfile.tsx
import { type Component, Errored, Loading } from 'solid-js';
import { graphql } from '$mearie';
import { createQuery } from '@mearie/solid';

interface UserProfileProps {
  userId: string;
}

export const UserProfile: Component<UserProfileProps> = (props) => {
  const query = createQuery(
    graphql(`
      query GetUser($id: ID!) {
        user(id: $id) {
          id
          name
        }
      }
    `),
    () => ({ id: props.userId }),
  );

  return (
    <Errored fallback={(error) => <div>Error: {(error() as Error).message}</div>}>
      <Loading fallback={<div>Loading...</div>}>
        <h1>{query.data.user.name}</h1>
      </Loading>
    </Errored>
  );
};
```

If your app renders on the server, create a client for each request instead of
one per module. See [Server-Side Rendering](https://mearie.dev/frameworks/solid#server-side-rendering).

## Documentation

Full documentation is available at <https://mearie.dev/frameworks/solid>.
