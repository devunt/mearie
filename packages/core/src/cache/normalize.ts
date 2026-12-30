import type { Selection, SchemaMeta } from '@mearie/shared';
import {
  makeEntityKey,
  makeFieldKey,
  isEntityLink,
  isNullish,
  isEqual,
  mergeFields,
  markNormalized,
  shouldIncludeField,
} from './utils.ts';
import { EntityLinkKey, RootFieldKey } from './constants.ts';
import type { StorageKey, FieldKey, Storage } from './types.ts';

const resolveTypename = (selections: readonly Selection[], data: Record<string, unknown>): string | undefined => {
  for (const s of selections) {
    if (s.kind === 'Field' && s.name === '__typename') {
      return data[s.alias ?? '__typename'] as string;
    }
  }
  return data.__typename as string | undefined;
};

const inlineFragmentMatches = (
  selection: Selection,
  typename: string | undefined,
): selection is Extract<Selection, { kind: 'InlineFragment' }> =>
  selection.kind === 'InlineFragment' && (selection.on === undefined || selection.on === typename);

export const normalize = (
  schemaMeta: SchemaMeta,
  selections: readonly Selection[],
  storage: Storage,
  data: unknown,
  variables: Record<string, unknown>,
  accessor?: (storageKey: StorageKey, fieldKey: FieldKey, oldValue: unknown, newValue: unknown) => void,
): void => {
  const accessorNotified = accessor ? new Map<string, unknown>() : undefined;

  const callAccessor = (storageKey: StorageKey, fieldKey: FieldKey, oldValue: unknown, newValue: unknown): void => {
    const key = `${storageKey}\0${fieldKey}`;
    if (accessorNotified!.has(key) && isEqual(accessorNotified!.get(key), newValue)) return;
    accessorNotified!.set(key, newValue);
    accessor!(storageKey, fieldKey, oldValue, newValue);
  };

  const resolveEntityKey = (typename: string | undefined, data: Record<string, unknown>): StorageKey | null => {
    if (!typename) return null;

    const entityMeta = schemaMeta.entities[typename];
    if (!entityMeta) return null;

    const keys = entityMeta.keyFields.map((field) => data[field]);
    if (keys.every((k) => k !== undefined && k !== null)) {
      return makeEntityKey(typename, keys);
    }

    return null;
  };

  const normalizeField = (
    storageKey: StorageKey | null,
    selections: readonly Selection[],
    value: unknown,
    parentType?: string,
  ): unknown => {
    if (isNullish(value)) {
      return value;
    }

    if (Array.isArray(value)) {
      return value.map((item: unknown) => normalizeField(storageKey, selections, item, parentType));
    }

    const data = value as Record<string, unknown>;

    const typename =
      resolveTypename(selections, data) ?? (parentType && schemaMeta.entities[parentType] ? parentType : undefined);
    const entityKey = resolveEntityKey(typename, data);
    if (entityKey) {
      storageKey = entityKey;
    }

    const fields: Record<string, unknown> = {};

    for (const selection of selections) {
      if (selection.kind === 'Field') {
        if (!shouldIncludeField(selection.directives, variables)) continue;

        const fieldKey = makeFieldKey(selection, variables);
        let fieldValue = data[selection.alias ?? selection.name];

        if (selection.name === '__typename' && fieldValue === undefined && typename) {
          fieldValue = typename;
        }

        if (
          storageKey !== null &&
          selection.selections &&
          typeof fieldValue === 'object' &&
          fieldValue !== null &&
          !Array.isArray(fieldValue)
        ) {
          const fieldTypename =
            resolveTypename(selection.selections, fieldValue as Record<string, unknown>) ??
            (selection.type && schemaMeta.entities[selection.type] ? selection.type : undefined);
          if (
            fieldTypename &&
            schemaMeta.entities[fieldTypename] &&
            !resolveEntityKey(fieldTypename, fieldValue as Record<string, unknown>) &&
            isEntityLink(storage[storageKey]?.[fieldKey])
          ) {
            continue;
          }
        }

        const oldValue = storageKey === null ? undefined : storage[storageKey]?.[fieldKey];

        if (storageKey !== null && !selection.selections) {
          callAccessor?.(storageKey, fieldKey, oldValue, fieldValue);
        }

        const normalized = selection.selections
          ? normalizeField(null, selection.selections, fieldValue, selection.type)
          : fieldValue;
        // An earlier selection of the same field can have written other parts of the value.
        mergeFields(fields, { [fieldKey]: normalized });

        // For nested selections the accessor must observe the normalized value
        // (entity links, not raw response objects) so that link creation is
        // classified as a structural change and subscriptions are re-traced.
        if (storageKey !== null && selection.selections) {
          callAccessor?.(storageKey, fieldKey, oldValue, fields[fieldKey]);
        }
      } else if (selection.kind === 'FragmentSpread' || inlineFragmentMatches(selection, typename)) {
        const inner = normalizeField(storageKey, selection.selections, value);
        if (!isEntityLink(inner)) {
          mergeFields(fields, inner);
        }
      }
    }

    markNormalized(fields);

    if (entityKey) {
      const existing = storage[entityKey];
      if (existing) {
        mergeFields(existing, fields);
      } else {
        storage[entityKey] = fields as Storage[StorageKey];
      }
      return { [EntityLinkKey]: entityKey };
    }

    return fields;
  };

  const fields = normalizeField(RootFieldKey, selections, data) as Record<string, unknown>;
  mergeFields(storage[RootFieldKey], fields);
};
