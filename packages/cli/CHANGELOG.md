# @mearie/cli

## 0.1.12

### Patch Changes

- @mearie/codegen@0.3.1

## 0.1.11

### Patch Changes

- Updated dependencies [b11af2d]
  - @mearie/codegen@0.3.0

## 0.1.10

### Patch Changes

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
