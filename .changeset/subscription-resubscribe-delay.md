---
'@mearie/core': patch
---

Wait before subscribing again after a subscription fails. `subscriptionExchange` subscribed again immediately after every error, so a subscription that failed each time, for example because the server rejects it, sent requests without a pause. If the client failed without waiting for the network, such as when a `headers` function throws, the page froze. The first new attempt now comes after 1 second, and the delay doubles with each error in a row up to 30 seconds. An event from the server resets it. As before, every error reaches `onError`, and there is no limit on the number of attempts.

A subscription also takes 1 second instead of no time to recover from a single error that the client reports. A lost connection is usually not affected, as `graphql-sse` and `graphql-ws` retry it on their own before they report an error.
