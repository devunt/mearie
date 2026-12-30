---
'@mearie/core': patch
---

Show the latest data in every query when a callback changes the cache while queries are being updated. If an effect of one query started an optimistic mutation as soon as its data changed, for example to mark messages as read, another query on the same data received the change of the mutation first and the older one after it. It then kept showing the old data. This happened in Solid with `createEffect`, in Vue with `watch` and `flush: 'sync'`, and in callbacks that listen to the client directly. Each query now receives the changes in the order in which they were made.

If such a callback throws an error, the other queries are now still updated, and the error is thrown after that. Before, they missed the change. Data that a callback invalidates also stays marked as stale, even if the change that caused the callback had just refreshed it.
