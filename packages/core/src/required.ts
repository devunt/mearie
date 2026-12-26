import type { Selection, Directive } from '@mearie/shared';

type RequiredAction = 'THROW' | 'CASCADE';

const CASCADE_NULL: unique symbol = Symbol('CASCADE_NULL');

class RequiredFieldError extends Error {
  public fieldPath: string[];
  public fieldName: string;

  constructor(fieldPath: string[], fieldName: string) {
    super(`Required field '${fieldPath.join('.')}.${fieldName}' is null`);
    this.name = 'RequiredFieldError';
    this.fieldPath = fieldPath;
    this.fieldName = fieldName;
  }
}

const getRequiredAction = (directives?: Directive[]): RequiredAction | null => {
  if (!directives) return null;

  const requiredDirective = directives.find((d) => d.name === 'required');
  if (!requiredDirective) return null;

  const action = requiredDirective.args?.action;
  if (action === 'CASCADE') return 'CASCADE';
  return 'THROW';
};

const hasRequired = (selections: readonly Selection[]): boolean =>
  selections.some(
    (selection) =>
      (selection.kind === 'Field' && getRequiredAction(selection.directives) !== null) ||
      (selection.selections !== undefined && hasRequired(selection.selections)),
  );

// The cache keeps the data it hands out and computes later patches from it, so the data is copied where it changes
// instead of being modified.
const validateRequiredInner = (
  selections: readonly Selection[],
  data: unknown,
  fieldPath: string[],
  validatedMap?: WeakMap<object, Set<string>>,
): unknown => {
  if (data === null || data === undefined) {
    return data;
  }

  if (typeof data !== 'object') {
    return data;
  }

  if (Array.isArray(data)) {
    const items = data.map((item: unknown, index) => {
      const result = validateRequiredInner(selections, item, [...fieldPath, `[${index}]`], validatedMap);
      return result === CASCADE_NULL ? null : result;
    });
    return items.some((item, index) => item !== data[index]) ? items : data;
  }

  let obj = data as Record<string, unknown>;
  validatedMap ??= new WeakMap();

  let validated = validatedMap.get(obj);
  if (!validated) {
    validated = new Set<string>();
    validatedMap.set(obj, validated);
  }

  const setField = (fieldName: string, value: unknown) => {
    if (obj === data) {
      obj = { ...obj };
      validatedMap.set(obj, validated);
    }
    obj[fieldName] = value;
  };

  for (const selection of selections) {
    if (selection.kind === 'Field') {
      const fieldName = selection.alias ?? selection.name;
      if (!(fieldName in obj)) continue;

      const fieldValue = obj[fieldName];
      const action = getRequiredAction(selection.directives);

      if (selection.selections) {
        if (action && fieldValue === null) {
          if (action === 'THROW') {
            throw new RequiredFieldError(fieldPath, fieldName);
          } else if (action === 'CASCADE') {
            return CASCADE_NULL;
          }
        }

        if (fieldValue !== null && fieldValue !== undefined) {
          const result = validateRequiredInner(
            selection.selections,
            fieldValue,
            [...fieldPath, fieldName],
            validatedMap,
          );

          if (result === CASCADE_NULL) {
            const isEffectivelyNullable = selection.nullable && !getRequiredAction(selection.directives);
            if (isEffectivelyNullable) {
              setField(fieldName, null);
            } else {
              return CASCADE_NULL;
            }
          } else if (result !== fieldValue) {
            setField(fieldName, result);
          }
        }
      } else {
        if (validated.has(fieldName)) continue;
        validated.add(fieldName);

        if (action && fieldValue === null) {
          if (action === 'THROW') {
            throw new RequiredFieldError(fieldPath, fieldName);
          } else if (action === 'CASCADE') {
            return CASCADE_NULL;
          }
        }
      }
    } else if (selection.kind === 'FragmentSpread' || selection.kind === 'InlineFragment') {
      const result = validateRequiredInner(selection.selections, obj, fieldPath, validatedMap);

      if (result === CASCADE_NULL) {
        return CASCADE_NULL;
      }

      obj = result as Record<string, unknown>;
    }
  }

  return obj;
};

const validateRequired = (selections: readonly Selection[], data?: unknown, fieldPath: string[] = []): unknown => {
  const result = validateRequiredInner(selections, data, fieldPath);
  return result === CASCADE_NULL ? null : result;
};

export { hasRequired, validateRequired, RequiredFieldError };
export type { RequiredAction };
