# @mearie/shared

## 0.6.0

### Minor Changes

- 98267f1: Include the member types of every union in the generated `schema`, as `schema.unions[name].members`. A client is generated against one version of the schema, so when the server later adds a member to a union, a response can carry a `__typename` the client has never seen. Code that handles unions generically, such as an exchange or a wrapper around the client, can now tell such a member from the ones it was built with. `unions` is omitted when the schema defines no union.

## 0.5.0

### Minor Changes

- 17eca5d: Add alternative query API based on TypeScript DSL. Compared to the existing template-string-based API, the alternative API provides real-time output type inference without codegen process.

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

## 0.2.2

### Patch Changes

- 1b248b5: Add snapshot release support

## 0.2.1

### Patch Changes

- f391689: fix: correct publishConfig exports to match tsdown output extensions

  `tsdown` outputs `.mjs`/`.cjs` files with `.d.mts`/`.d.cts` type declarations,
  but `publishConfig.exports` was referencing `.js`/`.d.ts` files that do not exist.
  TypeScript with `moduleResolution: bundler` follows the `exports` field directly,
  so it failed to resolve types for all published packages.

  Updated all `publishConfig.exports` to use nested `import`/`require` conditions
  with the correct `.mjs`/`.d.mts` and `.cjs`/`.d.cts` extensions respectively.

## 0.2.0

### Minor Changes

- ccfabf9: Add `@required` directive support with `THROW` and `CASCADE` actions for client-side null handling. `THROW` throws `RequiredFieldError` when a required field is null; `CASCADE` propagates null to the nearest nullable ancestor.

### Patch Changes

- 7a7f7d6: Fix `FragmentRefs<T>` type so that a ref containing multiple fragments is assignable to a ref requiring a subset of those fragments

  Previously, `FragmentRefs<"A" | "B">` was not assignable to `FragmentRefs<"B">` because TypeScript evaluated `"A" | "B"` as not assignable to `"B"`. By changing the internal `' $fragmentRefs'` property to a mapped object type `{ [K in T]: true }`, structural subtyping now correctly allows `{ A: true, B: true }` to be assigned to `{ B: true }`.

## 0.1.0

### Minor Changes

- cf2f4e0: Version packages
