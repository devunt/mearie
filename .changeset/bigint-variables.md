---
'@mearie/core': patch
---

Accept a `bigint` in variables and field arguments. The keys of queries, requests and cached fields were built with `JSON.stringify`, which throws for a `bigint`. In the framework packages, a query with such a variable failed with `Do not know how to serialize a BigInt` even with a transformer for the scalar, because its key is built from the value that the app passes. Without a transformer, `dedupExchange` and `cacheExchange` failed too. The keys now contain the `bigint`, and tell `1n` apart from `1` and `"1"`.

To send a `bigint` to the server, the scalar still needs a transformer that turns it into a string or a number, as JSON has no format for it. Without one, `httpExchange` returns that same message as an error of the query.
