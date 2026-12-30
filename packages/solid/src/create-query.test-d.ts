import { describe, expectTypeOf, it } from 'vitest';
import type { Artifact, DataOf } from '@mearie/core';
import { createQuery, type CreateQueryOptions, type Query } from './create-query.ts';
import { GetUser } from './test-schema.ts';

type UserData = DataOf<typeof GetUser>;

declare const NoVars: Artifact<'query', 'NoVars', { version: string }, Record<string, never>>;
declare const cond: boolean;
declare const initialData: UserData;

describe('data', () => {
  it('is defined without `skip`', () => {
    expectTypeOf(createQuery(GetUser, () => ({ id: '1' })).data).toEqualTypeOf<UserData>();
    expectTypeOf(
      createQuery(
        GetUser,
        () => ({ id: '1' }),
        () => ({ fetchPolicy: 'cache-only' }),
      ).data,
    ).toEqualTypeOf<UserData>();
  });

  it('may be undefined when the options may hold `skip`', () => {
    expectTypeOf(
      createQuery(
        GetUser,
        () => ({ id: '1' }),
        () => ({ skip: cond }),
      ).data,
    ).toEqualTypeOf<UserData | undefined>();

    const options = (): CreateQueryOptions<typeof GetUser> => ({});
    expectTypeOf(createQuery(GetUser, () => ({ id: '1' }), options).data).toEqualTypeOf<UserData | undefined>();

    const conditional = () => (cond ? { skip: true } : {});
    expectTypeOf(createQuery(GetUser, () => ({ id: '1' }), conditional).data).toEqualTypeOf<UserData | undefined>();
  });

  it('is defined with `initialData`, even when skipped', () => {
    expectTypeOf(
      createQuery(
        GetUser,
        () => ({ id: '1' }),
        () => ({ initialData }),
      ).data,
    ).toEqualTypeOf<UserData>();
    expectTypeOf(
      createQuery(
        GetUser,
        () => ({ id: '1' }),
        () => ({ skip: cond, initialData }),
      ).data,
    ).toEqualTypeOf<UserData>();
  });

  it('may be undefined when `initialData` may be missing and the query skipped', () => {
    expectTypeOf(
      createQuery(
        GetUser,
        () => ({ id: '1' }),
        () => ({ skip: cond, initialData: cond ? initialData : undefined }),
      ).data,
    ).toEqualTypeOf<UserData | undefined>();
  });
});

describe('variables', () => {
  it('can be left out only when the query has none', () => {
    expectTypeOf(createQuery(NoVars)).toEqualTypeOf<Query<typeof NoVars>>();
    expectTypeOf(createQuery(NoVars, undefined, () => ({ skip: cond })).data).toEqualTypeOf<
      { version: string } | undefined
    >();
    expectTypeOf(createQuery(NoVars, undefined, () => ({ initialData: { version: '1' } })).data).toEqualTypeOf<{
      version: string;
    }>();

    // @ts-expect-error variables are required
    createQuery(GetUser);
    // @ts-expect-error variables are required
    createQuery(GetUser, undefined, () => ({ skip: cond }));
    // @ts-expect-error variables have the wrong type
    createQuery(GetUser, () => ({ id: 1 }));
  });
});

describe('options', () => {
  it('are checked', () => {
    // @ts-expect-error there is no such policy
    createQuery(NoVars, undefined, () => ({ fetchPolicy: 'cache' }));
    // @ts-expect-error `initialData` must be the data of the query
    createQuery(NoVars, undefined, () => ({ initialData: { version: 1 } }));
  });
});

describe('Query', () => {
  it('is read only and refetches', () => {
    const query = createQuery(GetUser, () => ({ id: '1' }));

    expectTypeOf(query.refetch).toEqualTypeOf<() => Promise<void>>();
    // @ts-expect-error `data` is read only
    query.data = initialData;
  });

  it('has none of the fields that Solid 2 replaces', () => {
    const query = createQuery(GetUser, () => ({ id: '1' }));

    expectTypeOf(query).not.toHaveProperty('loading');
    expectTypeOf(query).not.toHaveProperty('error');
    expectTypeOf(query).not.toHaveProperty('previousData');
  });
});
