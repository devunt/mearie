---
'@mearie/core': patch
---

Keep fragments working on an object without a key after the object changes. Such an object is stored inside its parent, so the data of a fragment on it is a part of the parent's data. When the object changed, the cache built its new value as if it were the root of the cache, and the query received a reference to the root instead of the fields. The fragment then looked for its fields in the root and got no answer. A changed object now has the same form as in the first result, also in lists and in optimistic updates.

Some cases where a query received the internal form of the cache instead of its data are also fixed: a change to a list of lists, of such objects or of entities, and the rollback of an optimistic update to an object that came from `hydrate`.
