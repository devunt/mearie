import type { Selection, VariableDef, SchemaMeta, FieldSelection } from '@mearie/shared';
import type { Patch, PropertyPath } from './cache/types.ts';
import { collectFields } from './selections.ts';
import { isNullish } from './utils.ts';

export type ScalarTransformer<TExternal = unknown, TInternal = unknown> = {
  parse: (value: TInternal) => TExternal;
  serialize: (value: TExternal) => TInternal;
};

export type ScalarsConfig<TMeta extends SchemaMeta = SchemaMeta> = {
  [K in keyof TMeta['scalars']]: ScalarTransformer<TMeta['scalars'][K], unknown>;
};

type TransformLeaf = (type: string, value: unknown) => unknown;

const transformItems = (items: unknown[], transform: (item: unknown) => unknown): unknown[] => {
  const transformed = items.map((item) => transform(item));
  return transformed.some((item, index) => item !== items[index]) ? transformed : items;
};

const transformValue = (field: FieldSelection, value: unknown, transformLeaf: TransformLeaf): unknown => {
  if (isNullish(value)) {
    return value;
  }

  if (field.array && Array.isArray(value)) {
    return transformItems(value, (item) => transformValue({ ...field, array: false }, item, transformLeaf));
  }

  return field.selections ? transformData(field.selections, value, transformLeaf) : transformLeaf(field.type, value);
};

// The cache keeps the data it hands out and computes later patches from it, and one result can go to several
// operations, so the data is copied where it changes instead of being modified.
const transformData = (selections: readonly Selection[], value: unknown, transformLeaf: TransformLeaf): unknown => {
  if (isNullish(value)) {
    return value;
  }

  // The data of a fragment on a list is a list.
  if (Array.isArray(value)) {
    return transformItems(value, (item) => transformData(selections, item, transformLeaf));
  }

  const data = value as Record<string, unknown>;
  let transformed = data;

  for (const [name, field] of collectFields(selections, (on) => on === data.__typename)) {
    if (!(name in data)) continue;

    const fieldValue = transformValue(field, data[name], transformLeaf);
    if (fieldValue === data[name]) continue;

    if (transformed === data) {
      transformed = { ...data };
    }
    transformed[name] = fieldValue;
  }

  return transformed;
};

const transformAt = (
  selections: readonly Selection[],
  path: PropertyPath,
  value: unknown,
  transformLeaf: TransformLeaf,
): unknown => {
  let field: FieldSelection | undefined;

  for (const segment of path) {
    if (typeof segment === 'number') {
      field &&= { ...field, array: false };
      continue;
    }

    field = collectFields(field ? (field.selections ?? []) : selections).get(segment);
    if (!field) return value;
  }

  return field ? transformValue(field, value, transformLeaf) : transformData(selections, value, transformLeaf);
};

const makeParseLeaf =
  <TMeta extends SchemaMeta>(scalars: ScalarsConfig<TMeta>): TransformLeaf =>
  (type, value) => {
    const transformer = scalars[type];
    return transformer ? transformer.parse(value) : value;
  };

/**
 * Parses the custom scalars in the data of a result.
 * @param selections - The selections of the operation.
 * @param scalars - The transformers of the custom scalars.
 * @param value - The data to parse, which is not modified.
 * @returns The parsed data, which shares the parts without custom scalars with `value`.
 */
export const parse = <TMeta extends SchemaMeta = SchemaMeta>(
  selections: readonly Selection[],
  scalars: ScalarsConfig<TMeta>,
  value: unknown,
): unknown => transformData(selections, value, makeParseLeaf(scalars));

/**
 * Parses the custom scalars in the patches of the cache.
 * @param selections - The selections of the operation the patches are for.
 * @param scalars - The transformers of the custom scalars.
 * @param patches - The patches to parse, which are not modified.
 * @returns The parsed patches.
 */
export const parsePatches = <TMeta extends SchemaMeta = SchemaMeta>(
  selections: readonly Selection[],
  scalars: ScalarsConfig<TMeta>,
  patches: readonly Patch[],
): Patch[] => {
  const parseLeaf = makeParseLeaf(scalars);

  return patches.map((patch) => {
    if (patch.type === 'set') {
      return { ...patch, value: transformAt(selections, patch.path, patch.value, parseLeaf) };
    }

    if (patch.type === 'splice') {
      const itemPath = [...patch.path, patch.index];
      return { ...patch, items: patch.items.map((item) => transformAt(selections, itemPath, item, parseLeaf)) };
    }

    return patch;
  });
};

/**
 * Serializes the custom scalars in data that has the shape of a result, such as an optimistic response.
 * @param selections - The selections of the operation.
 * @param scalars - The transformers of the custom scalars.
 * @param value - The data to serialize, which is not modified.
 * @returns The data as the server would send it.
 */
export const serializeData = <TMeta extends SchemaMeta = SchemaMeta>(
  selections: readonly Selection[],
  scalars: ScalarsConfig<TMeta>,
  value: unknown,
): unknown =>
  transformData(selections, value, (type, leaf) => {
    const transformer = scalars[type];
    return transformer ? transformer.serialize(leaf as never) : leaf;
  });

export const serialize = <TMeta extends SchemaMeta = SchemaMeta>(
  schemaMeta: TMeta,
  variableDefs: readonly VariableDef[],
  scalars: ScalarsConfig<TMeta>,
  variables: unknown,
): unknown => {
  const serializeValue = (variableDef: VariableDef, value: unknown): unknown => {
    if (isNullish(value)) {
      return value;
    }

    if (variableDef.array && Array.isArray(value)) {
      return value.map((item: unknown) => serializeValue({ ...variableDef, array: false }, item));
    }

    const input = schemaMeta.inputs[variableDef.type];
    if (input) {
      return serializeField(input.fields, value);
    }

    const transformer = scalars[variableDef.type];
    if (transformer) {
      return transformer.serialize(value as never);
    }

    return value;
  };

  const serializeField = (variableDefs: readonly VariableDef[], value: unknown): unknown => {
    if (isNullish(value)) {
      return value;
    }

    const data = value as Record<string, unknown>;
    const fields: Record<string, unknown> = {};

    for (const variableDef of variableDefs) {
      const variableValue = data[variableDef.name];
      fields[variableDef.name] = serializeValue(variableDef, variableValue);
    }

    return fields;
  };

  return serializeField(variableDefs, variables);
};
