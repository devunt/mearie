---
'@mearie/core': patch
---

Keep all fields of an object while its query waits. A query can select an object twice, directly and in a fragment on one type of the object around it, such as `owner { badge { label } }` next to `... on Light { owner { badge { level } } }`. If the outer object became another type and the query waited for a field of that type, it still showed the previous one. A change to the `label` then replaced the `badge` with only the fields of the direct selection, so the `level` disappeared.
