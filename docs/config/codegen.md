---
description: Configure Mearie's build plugin for automatic type generation from your GraphQL schema. Learn about schema, document, exclude, and scalars options.
---

# Codegen Config

Configure Mearie's build plugin for automatic type generation from your GraphQL schema.

## Basic Configuration

By default, Mearie looks for `./schema.graphql` relative to your config file. No configuration needed for basic usage:

```typescript
// vite.config.ts
import { defineConfig } from 'vite';
import mearie from 'mearie/vite';

export default defineConfig({
  plugins: [mearie()],
});
```

## Advanced Configuration

Create `mearie.config.ts` for custom schema locations or advanced options:

```typescript
// mearie.config.ts
import { defineConfig } from 'mearie';

export default defineConfig({
  schema: './graphql/schema.graphql',
  document: 'src/**/*.{ts,tsx,vue}',
  exclude: ['**/*.test.ts'],
  scalars: {
    DateTime: 'Date',
  },
});
```

The Vite plugin looks for this file in Vite's `root`, then in the folder you run Vite from.

## Configuration Options

### `schema`

GraphQL schema location (default: `schema.graphql`):

```typescript
export default defineConfig({
  // Single file
  schema: './schema.graphql',

  // Glob pattern
  schema: './graphql/**/*.graphql',

  // Multiple schemas
  schema: ['./schema1.graphql', './schema2.graphql'],
});
```

The schema is read from local files. URLs are not supported.

### `document`

Glob patterns for files to process (default: `**/*.{js,jsx,ts,tsx,vue,svelte,astro}`):

```typescript
export default defineConfig({
  schema: './schema.graphql',
  document: 'src/**/*.{ts,tsx}',
});
```

### `exclude`

Glob patterns to exclude (default: `['**/node_modules/**', '**/dist/**']`):

```typescript
export default defineConfig({
  schema: './schema.graphql',
  exclude: ['**/*.test.ts', '**/*.spec.ts'],
});
```

### `scalars`

Map custom GraphQL scalars to TypeScript types:

```typescript
export default defineConfig({
  schema: './schema.graphql',
  scalars: {
    DateTime: 'Date',
    JSON: 'Record<string, any>',
    UUID: 'string',
  },
});
```

## Next Steps

- [Scalars](/guides/scalars) - Learn more about custom scalars
- [Client Config](/config/client) - Configure the GraphQL client
