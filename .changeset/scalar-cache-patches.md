---
'@mearie/core': patch
---

Transform custom scalars in every value that passes through the cache. A query or fragment that already has data receives later cache changes as patches, and only whole results were parsed, so a scalar that another operation changed reached the component as the raw value. Parsing also modified the data in place, which the cache keeps to compute later patches, so a change to another field could send the raw value of an unchanged scalar. Patches are now parsed, and data is copied where it changes.

An `optimisticResponse` is now serialized before it is written to the cache. Its parsed scalars were stored as they were, and parsed a second time when they were read.

The data of a fragment on a list is now parsed. It was never parsed, because the data is a list and not an object.

Two cases where a value was parsed twice are also fixed: a fragment on an object that is not an entity, and a result that `dedupExchange` gives to several operations. A change inside a scalar whose value is an object now replaces the whole scalar.
