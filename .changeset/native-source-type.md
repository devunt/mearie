---
'@mearie/native': patch
---

Parse `.ts`, `.mts`, and `.cts` files as TypeScript without JSX. Every file was parsed as TSX, where a type assertion such as `<string>value` or a generic arrow function such as `<T>(value: T) => value` is a syntax error, so one such file among the documents stopped the whole generation.
