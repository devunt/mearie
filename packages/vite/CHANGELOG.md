# @mearie/vite

## 0.2.1

### Patch Changes

- @mearie/codegen@0.3.1

## 0.2.0

### Minor Changes

- b11af2d: Add `$mearie/schema`, a module with only the generated `schema`. `$mearie` holds the schema together with the code of every document, so editing a document also updated the module that creates the client. That module usually starts the app and cannot be replaced on its own, so the Vite dev server reloaded the page. Import `schema` from `$mearie/schema` to keep the page; `$mearie` still exports it.

### Patch Changes

- Updated dependencies [b11af2d]
  - @mearie/codegen@0.3.0

## 0.1.10

### Patch Changes

- 38461f1: Look for the Mearie config file in Vite's `root` first. The Vite plugin only looked in the folder Vite was run from, so running Vite for an app from another folder, as a monorepo or a test runner does, ignored the app's `mearie.config.ts` and wrote `.mearie` to the wrong folder. When `root` has no config file, the plugin looks in the current folder as before.
- 6eb625f: Update a changed document together with the code generated for it. The Vite plugin generated the code 100 ms after a change, so the browser ran the changed file with the old generated code, which does not have the new document, and the update failed with an error such as `Cannot read properties of undefined`. The plugin now waits for the generation and sends both in one update. It also leaves the generated module alone when its code did not change.
- Updated dependencies [38461f1]
  - @mearie/config@0.1.3
  - @mearie/codegen@0.2.2

## 0.1.9

### Patch Changes

- @mearie/codegen@0.2.1

## 0.1.8

### Patch Changes

- Updated dependencies [17eca5d]
  - @mearie/codegen@0.2.0

## 0.1.7

### Patch Changes

- @mearie/codegen@0.1.7

## 0.1.6

### Patch Changes

- @mearie/codegen@0.1.6

## 0.1.5

### Patch Changes

- @mearie/codegen@0.1.5

## 0.1.4

### Patch Changes

- 1b248b5: Add snapshot release support
- Updated dependencies [1b248b5]
  - @mearie/codegen@0.1.4
  - @mearie/config@0.1.2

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
  - @mearie/codegen@0.1.3
  - @mearie/config@0.1.1

## 0.1.2

### Patch Changes

- @mearie/codegen@0.1.2

## 0.1.1

### Patch Changes

- @mearie/codegen@0.1.1

## 0.1.0

### Minor Changes

- cf2f4e0: Version packages

### Patch Changes

- Updated dependencies [cf2f4e0]
  - @mearie/codegen@0.1.0
  - @mearie/config@0.1.0
