---
'@mearie/core': patch
---

Check `@required` again when the cache changes. A query or fragment that already has data receives later cache changes as patches, and only whole results were checked, so a `@required` field that another query or mutation set to null reached the component as null although its type is non-null. Such a change now leaves the previous data in place, with an error on the query, or nulls the nearest nullable parent with `action: CASCADE`. When the field has a value again, the current data is sent. This also fixes `CASCADE` inside a list that is not at the root, which left the item in place instead of replacing it with null, and `CASCADE` modifying data that the cache still uses.
