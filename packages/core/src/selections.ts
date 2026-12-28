import type { FieldSelection, Selection } from '@mearie/shared';

/**
 * Collects the fields that selections ask for, through fragments. The selections of a field that is selected more than
 * once are put together.
 * @param selections - The selections to collect from.
 * @param matchesType - Whether an inline fragment on the given type applies. All of them do when omitted: fields with
 * the same response name have the same shape even when their parent types differ
 * (https://spec.graphql.org/October2021/#sec-Field-Selection-Merging).
 * @returns The fields by their name in the response.
 */
export const collectFields = (
  selections: readonly Selection[],
  matchesType: (on: string) => boolean = () => true,
): Map<string, FieldSelection> => {
  const fields = new Map<string, FieldSelection>();

  const collect = (selections: readonly Selection[]): void => {
    for (const selection of selections) {
      if (selection.kind === 'Field') {
        const name = selection.alias ?? selection.name;
        const field = fields.get(name);

        if (!field) {
          fields.set(name, selection);
        } else if (field.selections && selection.selections) {
          fields.set(name, { ...field, selections: [...field.selections, ...selection.selections] });
        }
      } else if (selection.kind === 'FragmentSpread' || selection.on === undefined || matchesType(selection.on)) {
        collect(selection.selections);
      }
    }
  };

  collect(selections);

  return fields;
};
