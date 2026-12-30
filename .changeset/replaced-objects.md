---
'@mearie/core': patch
---

Replace an object in the data of a query when it becomes another entity or an object of another type, or when the new type of the object around it has other fragments on it. The cache only sent patches for the fields that differ. A fragment on the object kept reading the previous entity, for example after the viewer changed from one user to another, and the fields of the previous type stayed in the data.
