---
'@mearie/solid': minor
---

Support Solid 2, and only Solid 2. Solid 2 removed `solid-js/store` and `createComputed`, which this package was built on, so 0.5.x fails there as soon as it is imported. The primitives are now built on Solid 2 and work with `<Loading>`, `<Errored>`, `isPending`, `action` and streaming SSR.

This version needs `solid-js` and `@solidjs/web` 2.0.6 or later, and Node.js 22.12 or later, as Solid 2 does. If you use Solid 1, stay on `@mearie/solid@0.5`. It keeps the version of `@mearie/core` that it was released with, so later fixes of the core do not reach it.

`loading`, `error` and `previousData` are gone from queries and subscriptions, as Solid 2 handles these states itself. Mutations keep `loading` and `error`. Use instead:

- `query.loading` for the first load: `<Loading>` around the place that reads `query.data`
- `query.loading` while new variables load: `isPending(() => query.data)`
- `query.loading` during a refetch: the promise that `query.refetch()` returns
- `query.error`: `<Errored>`. To try again, call `query.refetch()`, which clears the error of that query once it succeeds
- `query.data ?? query.previousData`: `query.data`. The previous variables and their data now stay on the page until the new result arrives, and then both change together
- `subscription.loading`: `subscription.data === undefined`
- `subscription.error`: `onError`. If there is no event for the current variables yet, the error also goes to `<Errored>`
- `subscription.previousData`: keep the events you need in `onData`
- the type `DefinedQuery`: `Query`. A query with `skip` in its options has the type `Query<T, DataOf<T> | undefined>`, which does not fit `Query<T>`

Some things behave differently:

- `refetch()` always sends a request. Before, a query with `cache-first` was answered from the cache if it had the data. It also returns a promise now, which resolves when the new result can be read from `query.data` and rejects if the request fails.
- A failed request leaves the page as it is if there is data for the current variables. If this happens to a request that you did not start with `refetch()`, only an exchange can tell you. If a request for new variables fails, `<Errored>` replaces the previous data.
- When `skip` ends, the page shows this together with the first result. Before, it showed at once, with `loading` set.
- If mutation calls overlap, `loading` stays `true` until all of them have finished, and `data` and `error` belong to the call that started last. Before, the call that finished first set `loading` to `false`.
- A field with `@required(action: THROW)` that is null goes to `<Errored>`, also in a fragment, where the error was left out before. If the server sent an error for the field as well, this is a failed request, and earlier data for the current variables stays on the page.
- `createFragment` with a list throws `Fragment data not found` if the data of one item is missing. Before, `data` was `null`, although its type is a list.
- A query with `fetchPolicy: 'cache-only'` in its options goes to `<Errored>` if its data is not in the cache. Before, `data` was `null`, although its type does not allow that. It still is if `cache-only` is the default of `cacheExchange`.
- Within `onData`, `subscription.data` is still the previous event. Use the argument instead.

With SSR, the server now sends the cache along with the page, so the browser does not request the same data again. This needs `cacheExchange`. Create a client for each request, as a shared one would show the data of one user to another.

See https://mearie.dev/frameworks/solid#migrating-from-0-5 for how to migrate.
