---
'@mearie/core': patch
---

Wait before subscribing again after a subscription fails. `subscriptionExchange` subscribed again immediately after every error, so a subscription that failed each time, for example because the server rejects it, sent requests without a pause. If the client failed without waiting for the network, such as when a `headers` function throws, the page froze. The first new attempt now comes after 1 second, and the delay doubles with each error in a row up to 30 seconds. An event from the server resets it. As before, every error reaches `onError`, and there is no limit on the number of attempts.

Recovering can take longer than before. After a longer outage, it can take up to 30 seconds once the server is back. If the client is set to `retryAttempts: 0`, a single lost connection now costs a second. By default, `graphql-sse` and `graphql-ws` retry a connection that was lost on their own first, but `graphql-ws` reports one that can't be opened, such as when the server is down, at once.

This also fixes a connection that could stay open. After an error, the attempt that failed was never unsubscribed from, and `graphql-ws` kept counting it as in use. If a connection had failed once, its WebSocket stayed open even after the last subscription was closed. A failed attempt is now unsubscribed from before the next one, or when the subscription is closed.
