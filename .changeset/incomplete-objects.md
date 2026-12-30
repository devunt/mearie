---
'@mearie/core': patch
---

Keep the previous data of a query while an object without a key lacks fields that the query selects, as for an entity. Before, the query received the object without these fields, although its type says that they are there. A query that waits also no longer receives a change that belongs to fields it does not show yet. If an object had changed its type, such a change could remove a field from the data that the query still showed. This can still happen if the query selects the same object inside it both directly and in a fragment on the previous type.

This changes what you see after a mutation that returns such an object with fewer fields. If a mutation adds a line to a cart and returns only its `qty`, a query that also selects the `price` no longer shows the new line, nor other changes in the list of lines, until the price arrives. Select the same fields in the mutation as in the query, for example with a shared fragment, or refetch the query after the mutation.
