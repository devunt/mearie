---
'@mearie/core': patch
---

Stop the cache from storing the data of a result that has errors. A field that failed is `null` in the response, and the cache stored it like a field that is really `null`: a refetch that failed in part blanked what was on screen, and other queries over the same entity read the `null` as its value. The result still reaches the caller with its data and errors.
