---
'@mearie/native': patch
---

Skip a fragment on a member of a union or interface if the data has another type. With `item { ...Success }`, where `Success` is a fragment on one member, an answer of another member failed with `Cache failed to denormalize the network response`, as the cache looked for the fields of the fragment in it. In Solid, the page stayed at `<Loading>` if there was no `<Errored>`. A query that was already on the page kept its previous data instead. Only the generated code changes. The fix takes effect once it is generated again.
