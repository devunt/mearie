# @mearie/codegen

## 0.3.1

### Patch Changes

- Updated dependencies [72a58e4]
  - @mearie/native@0.7.1

## 0.3.0

### Minor Changes

- b11af2d: Add `$mearie/schema`, a module with only the generated `schema`. `$mearie` holds the schema together with the code of every document, so editing a document also updated the module that creates the client. That module usually starts the app and cannot be replaced on its own, so the Vite dev server reloaded the page. Import `schema` from `$mearie/schema` to keep the page; `$mearie` still exports it.

### Patch Changes

- Updated dependencies [b11af2d]
  - @mearie/native@0.7.0

## 0.2.2

### Patch Changes

- Updated dependencies [ce4cade]
- Updated dependencies [38461f1]
  - @mearie/native@0.6.1
  - @mearie/config@0.1.3

## 0.2.1

### Patch Changes

- Updated dependencies [98267f1]
  - @mearie/native@0.6.0
  - @mearie/shared@0.6.0

## 0.2.0

### Minor Changes

- 17eca5d: Add alternative query API based on TypeScript DSL. Compared to the existing template-string-based API, the alternative API provides real-time output type inference without codegen process.

### Patch Changes

- Updated dependencies [24bc2d0]
- Updated dependencies [17eca5d]
  - @mearie/native@0.5.0
  - @mearie/shared@0.5.0

## 0.1.7

### Patch Changes

- Updated dependencies [6167b22]
  - @mearie/native@0.4.1

## 0.1.6

### Patch Changes

- Updated dependencies [cacc553]
  - @mearie/native@0.4.0
  - @mearie/shared@0.4.0

## 0.1.5

### Patch Changes

- Updated dependencies [ff503be]
- Updated dependencies [c5af823]
  - @mearie/native@0.3.0
  - @mearie/shared@0.3.0

## 0.1.4

### Patch Changes

- 1b248b5: Add snapshot release support
- Updated dependencies [1b248b5]
  - @mearie/config@0.1.2
  - @mearie/shared@0.2.2
  - @mearie/native@0.2.2

## 0.1.3

### Patch Changes

- f391689: fix: correct publishConfig exports to match tsdown output extensions

  `tsdown` outputs `.mjs`/`.cjs` files with `.d.mts`/`.d.cts` type declarations,
  but `publishConfig.exports` was referencing `.js`/`.d.ts` files that do not exist.
  TypeScript with `moduleResolution: bundler` follows the `exports` field directly,
  so it failed to resolve types for all published packages.

  Updated all `publishConfig.exports` to use nested `import`/`require` conditions
  with the correct `.mjs`/`.d.mts` and `.cjs`/`.d.cts` extensions respectively.

- Updated dependencies [f391689]
  - @mearie/config@0.1.1
  - @mearie/shared@0.2.1

## 0.1.2

### Patch Changes

- Updated dependencies [c9b482b]
  - @mearie/native@0.2.1

## 0.1.1

### Patch Changes

- Updated dependencies [7a7f7d6]
- Updated dependencies [bbb9412]
- Updated dependencies [b8df747]
- Updated dependencies [ccfabf9]
  - @mearie/shared@0.2.0
  - @mearie/native@0.2.0

## 0.1.0

### Minor Changes

- cf2f4e0: Version packages

### Patch Changes

- Updated dependencies [cf2f4e0]
  - @mearie/native@0.1.0
  - @mearie/config@0.1.0
  - @mearie/shared@0.1.0
