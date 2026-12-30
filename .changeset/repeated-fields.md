---
'@mearie/core': patch
---

Keep all fields of an object without a key that an operation selects more than once, such as `theme { color }` next to a fragment or an inline fragment with `theme { size }`. When the object changed, the cache sent a patch for each of the selections, and the last one replaced the object with only its own fields. If the fragment came first, writing the result also lost the fields of the fragment, and the query failed because its own result was incomplete in the cache.
