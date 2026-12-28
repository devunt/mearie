# @mearie/native

## 0.7.1

### Patch Changes

- 72a58e4: Generate `inputs` in `schema` even when the GraphQL schema has no input type. It was left out in that case, although the type of the schema says it is always there. A client with custom scalars reads it for each variable, so every operation with variables failed with `Cannot read properties of undefined`.

## 0.7.0

### Minor Changes

- b11af2d: Add `$mearie/schema`, a module with only the generated `schema`. `$mearie` holds the schema together with the code of every document, so editing a document also updated the module that creates the client. That module usually starts the app and cannot be replaced on its own, so the Vite dev server reloaded the page. Import `schema` from `$mearie/schema` to keep the page; `$mearie` still exports it.

## 0.6.1

### Patch Changes

- ce4cade: Parse `.ts`, `.mts`, and `.cts` files as TypeScript without JSX. Every file was parsed as TSX, where a type assertion such as `<string>value` or a generic arrow function such as `<T>(value: T) => value` is a syntax error, so one such file among the documents stopped the whole generation.

## 0.6.0

### Minor Changes

- 98267f1: Include the member types of every union in the generated `schema`, as `schema.unions[name].members`. A client is generated against one version of the schema, so when the server later adds a member to a union, a response can carry a `__typename` the client has never seen. Code that handles unions generically, such as an exchange or a wrapper around the client, can now tell such a member from the ones it was built with. `unions` is omitted when the schema defines no union.

## 0.5.0

### Minor Changes

- 17eca5d: Add alternative query API based on TypeScript DSL. Compared to the existing template-string-based API, the alternative API provides real-time output type inference without codegen process.

### Patch Changes

- 24bc2d0: Include automatically injected fields (\_\_typename and entity key fields) in the runtime selections array (graphql.js). Previously these fields appeared in the query body but were missing from the selections metadata, causing the runtime to lack information about implicit fields. TypeScript types (types.d.ts) remain unchanged — only explicitly selected fields appear in types.

## 0.4.1

### Patch Changes

- 6167b22: Support `@skip` and `@include` directives in type generation and normalized cache
  - **Type generation**: Fields with `@skip` or `@include` directives are now generated as optional properties in TypeScript types, since they may be absent from the response. No-op cases (`@skip(if: false)`, `@include(if: true)`) are correctly detected and left non-optional.
  - **Normalized cache**: `denormalize`, `normalize`, and `traceSelections` now evaluate `@skip`/`@include` directive conditions against variables. Skipped fields are excluded from cache reads/writes, preserving previously cached values and avoiding false partial results.

## 0.4.0

### Minor Changes

- cacc553: feat(native,shared,core): add client-only fragment arguments support

  Fragments can now declare parameters and accept arguments at spread sites, following the GraphQL spec PR #1081 semantics. Arguments are compiled away at codegen time — no changes to the server query — and bound automatically at runtime via fragment refs.

  Parser and AST accept `fragment Foo($x: Int! = 1) on Bar { ... }` definitions and `...Foo(x: 42)` spreads. Validation enforces all 9 spec rules (argument names, required args, uniqueness, scoping, type compatibility, etc.). The transformation pipeline strips variable definitions and spread arguments from operation bodies sent to the server.

  At runtime, fragment spread arguments are resolved during denormalization and stored on fragment refs as `__fragmentVars`. `readFragment` and `subscribeFragment` use these vars to compute correct cache field keys, with zero API surface changes — `useFragment` works as before.

## 0.3.0

### Minor Changes

- c5af823: Type-safe `cache.invalidate()` with schema-aware key fields and field names
  - **Breaking:** `invalidate()` now uses actual entity key field names instead of a generic `id` property. Entities with `keyFields: ["_id"]` now require `{ __typename: 'User', _id: '123' }` instead of `{ __typename: 'User', id: '123' }`. Composite keys are spread directly: `{ __typename: 'Comment', postId: '1', commentId: '2' }`.
  - **Breaking:** `field` and `args` properties renamed to `$field` and `$args` to avoid conflicts with GraphQL field identifiers.
  - `InvalidateTarget` is now generic over `SchemaMeta`, providing compile-time validation of `__typename`, key field names, and `$field` values.
  - `CacheOperations` and `ExchangeExtensionMap` are now generic over `SchemaMeta`, flowing schema type information from `Client<TMeta>` through `extension('cache')`.
  - `SchemaMeta` extended with phantom type properties (`' $entityTypes'`, `' $queryFields'`) carrying entity key field types and query field names.
  - Codegen now emits `entities` and `queryFields` metadata in the `$Schema` type declaration, enabling end-to-end type safety from schema to `invalidate()` calls.

### Patch Changes

- ff503be: Fix `queryFields` codegen falling back to `string` when schema omits explicit `schema { query: Query }` definition

## 0.2.2

### Patch Changes

- 1b248b5: Add snapshot release support

## 0.2.1

### Patch Changes

- c9b482b: Update macOS CI runners to `macos-latest` to fix build failures caused by the deprecated `macos-13` runner.

## 0.2.0

### Minor Changes

- ccfabf9: Add `@required` directive support with `THROW` and `CASCADE` actions for client-side null handling. `THROW` throws `RequiredFieldError` when a required field is null; `CASCADE` propagates null to the nearest nullable ancestor.

### Patch Changes

- bbb9412: Fix `@required` directive not being stripped from fragment sources included in operation body
- b8df747: Allow GraphQL keywords as identifiers in all parser contexts, per the GraphQL specification.

## 0.1.0

### Minor Changes

- cf2f4e0: Version packages
