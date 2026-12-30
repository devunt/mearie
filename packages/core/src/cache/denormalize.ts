import type { Selection } from '@mearie/shared';
import { makeFieldKey, resolveArguments, isEntityLink, isNullish, mergeFields, shouldIncludeField } from './utils.ts';
import { EntityLinkKey, RootFieldKey, FragmentRefKey, FragmentVarsKey } from './constants.ts';
import type { Storage, StorageKey, FieldKey, PropertyPath } from './types.ts';

const typenameFieldKey = makeFieldKey({ kind: 'Field', name: '__typename', type: 'String' }, {});

const inlineFragmentMatches = (
  selection: Selection,
  typename: unknown,
): selection is Extract<Selection, { kind: 'InlineFragment' }> =>
  selection.kind === 'InlineFragment' && (selection.on === undefined || selection.on === typename);

/**
 * Builds the data of the selections from a stored value.
 * `options.storageKey` is the key of the record that the value is. It is the root record by default, and null for a
 * value inside a record: a fragment on such a value has no record to refer to, so its fields are included in the data.
 * @internal
 */
export const denormalize = (
  selections: readonly Selection[],
  storage: Storage,
  value: unknown,
  variables: Record<string, unknown>,
  accessor?: (
    storageKey: StorageKey,
    fieldKey: FieldKey,
    path: PropertyPath,
    selections?: readonly Selection[],
  ) => void,
  options?: { trackFragmentDeps?: boolean; storageKey?: StorageKey | null },
): { data: unknown; partial: boolean } => {
  let partial = false;

  const denormalizeField = (
    storageKey: StorageKey | null,
    selections: readonly Selection[],
    value: unknown,
    path: PropertyPath,
  ): unknown => {
    if (isNullish(value)) {
      return value;
    }

    if (Array.isArray(value)) {
      return value.map((item: unknown, i: number) => denormalizeField(storageKey, selections, item, [...path, i]));
    }

    const data = value as Record<string, unknown>;

    if (isEntityLink(data)) {
      const entityKey = data[EntityLinkKey];
      const entity = storage[entityKey];

      if (!entity) {
        accessor?.(entityKey, typenameFieldKey, path);
        partial = true;

        return null;
      }

      return denormalizeField(entityKey, selections, entity, path);
    }

    const fields: Record<string, unknown> = {};

    for (const selection of selections) {
      if (selection.kind === 'Field') {
        if (!shouldIncludeField(selection.directives, variables)) continue;

        const fieldKey = makeFieldKey(selection, variables);
        const fieldValue = data[fieldKey];
        const fieldPath = [...path, selection.alias ?? selection.name];

        if (storageKey !== null) {
          accessor?.(storageKey, fieldKey, fieldPath, selection.selections);
        }

        if (fieldValue === undefined) {
          partial = true;
          continue;
        }

        const name = selection.alias ?? selection.name;
        const resolvedValue = selection.selections
          ? denormalizeField(null, selection.selections, fieldValue, fieldPath)
          : fieldValue;

        if (name in fields) {
          mergeFields(fields, { [name]: resolvedValue }, true);
        } else {
          fields[name] = resolvedValue;
        }
      } else if (selection.kind === 'FragmentSpread') {
        if (storageKey !== null && storageKey !== RootFieldKey) {
          fields[FragmentRefKey] = storageKey;
          const merged = selection.args
            ? { ...variables, ...resolveArguments(selection.args, variables) }
            : { ...variables };
          const existing = fields[FragmentVarsKey] as Record<string, Record<string, unknown>> | undefined;
          fields[FragmentVarsKey] = { ...existing, [selection.name]: merged };

          if (accessor) {
            const inner = denormalize(
              selection.selections,
              storage,
              { [EntityLinkKey]: storageKey },
              variables,
              options?.trackFragmentDeps === false ? undefined : accessor,
              options,
            );

            if (inner.partial) {
              partial = true;
            }
          }
        } else if (storageKey === RootFieldKey) {
          fields[FragmentRefKey] = RootFieldKey;
          const merged = selection.args
            ? { ...variables, ...resolveArguments(selection.args, variables) }
            : { ...variables };
          const existing = fields[FragmentVarsKey] as Record<string, Record<string, unknown>> | undefined;
          fields[FragmentVarsKey] = { ...existing, [selection.name]: merged };

          if (accessor) {
            const inner = denormalize(
              selection.selections,
              storage,
              storage[RootFieldKey],
              variables,
              options?.trackFragmentDeps === false ? undefined : accessor,
              options,
            );

            if (inner.partial) {
              partial = true;
            }
          }
        } else {
          mergeFields(fields, denormalizeField(storageKey, selection.selections, value, path), true);
        }
      } else if (inlineFragmentMatches(selection, data[typenameFieldKey])) {
        mergeFields(fields, denormalizeField(storageKey, selection.selections, value, path), true);
      }
    }

    return fields;
  };

  const storageKey = options?.storageKey === undefined ? RootFieldKey : options.storageKey;
  const data = denormalizeField(storageKey, selections, value, []);

  return { data, partial };
};
