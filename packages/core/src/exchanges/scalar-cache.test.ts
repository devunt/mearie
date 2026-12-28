import type { Artifact, FieldSelection, SchemaMeta, Selection } from '@mearie/shared';
import { describe, expect, it } from 'vitest';
import { applyPatchesImmutable } from '../cache/patch.ts';
import { createClient, type Client } from '../client.ts';
import type { Exchange, OperationResult, RequestOperation } from '../exchange.ts';
import type { ScalarsConfig } from '../scalars.ts';
import { filter } from '../stream/operators/filter.ts';
import { mergeMap } from '../stream/operators/merge-map.ts';
import { pipe } from '../stream/pipe.ts';
import { subscribe } from '../stream/sinks/subscribe.ts';
import { makeSubject } from '../stream/sources/make-subject.ts';
import { fromValue } from '../stream/sources/from-value.ts';
import type { Source } from '../stream/types.ts';
import { cacheExchange } from './cache.ts';
import { dedupExchange } from './dedup.ts';

class Time {
  readonly iso: string;

  constructor(iso: string) {
    this.iso = iso;
  }
}

class Meta {
  readonly raw: unknown;

  constructor(raw: unknown) {
    this.raw = raw;
  }
}

/** Transformers that throw when a value is parsed or serialized twice. */
const scalars: ScalarsConfig = {
  DateTime: {
    parse: (value) => {
      if (typeof value !== 'string') throw new TypeError('Expected a string to parse');
      return new Time(value);
    },
    serialize: (value) => {
      if (!(value instanceof Time)) throw new TypeError('Expected a Time to serialize');
      return value.iso;
    },
  },
  JSON: {
    parse: (value) => {
      if (value instanceof Meta) throw new TypeError('Expected a raw value to parse');
      return new Meta(value);
    },
    serialize: (value) => (value as Meta).raw,
  },
};

const schema: SchemaMeta = {
  entities: { Note: { keyFields: ['id'] }, User: { keyFields: ['id'] } },
  inputs: {},
  scalars: {},
};

const field = (name: string, type: string, options: Partial<FieldSelection> = {}): FieldSelection => ({
  kind: 'Field',
  name,
  type,
  ...options,
});

const typename = field('__typename', 'String');
const id = field('id', 'ID');
const at = field('at', 'DateTime');
const author = field('author', 'User', { selections: [typename, id] });

const note = (...selections: Selection[]) => field('note', 'Note', { selections: [typename, id, ...selections] });

const artifact = <K extends 'query' | 'mutation' | 'fragment'>(kind: K, name: string, ...selections: Selection[]) =>
  ({ kind, name, body: '', selections, variableDefs: [] }) as Artifact<K, string, object, object>;

/** Makes a client of a server that gives the `responses` of the operations by name, and no answer without one. */
const makeClient = (responses: Record<string, Partial<OperationResult>>, ...exchanges: Exchange[]) => {
  const answers = makeSubject<string>();

  const server: Exchange = () => ({
    name: 'server',
    io: (ops$) =>
      pipe(
        ops$,
        filter((op): op is RequestOperation => op.variant === 'request'),
        mergeMap((operation) => {
          const answer = (): OperationResult => ({
            operation,
            ...structuredClone(responses[operation.artifact.name]),
          });

          return operation.artifact.name in responses
            ? fromValue(answer())
            : pipe(
                answers.source,
                filter((name) => name === operation.artifact.name),
                mergeMap(() => fromValue(answer())),
              );
        }),
      ),
  });

  const client = createClient({ schema, scalars, exchanges: [...exchanges, server] } as never) as unknown as Client;

  return {
    client,
    answer: (name: string, response: Partial<OperationResult>) => {
      responses[name] = response;
      answers.next(name);
    },
  };
};

/** Keeps the data of an operation as the framework packages do. */
const watch = <T>(source: Source<OperationResult>) => {
  const state: { data: T } = { data: undefined as T };

  pipe(
    source,
    subscribe({
      next: ({ data, metadata }) => {
        const patches = metadata?.cache?.patches;
        if (patches) {
          state.data = applyPatchesImmutable(state.data, patches) as T;
        } else if (data !== undefined) {
          state.data = data as T;
        }
      },
    }),
  );

  return state;
};

type NoteData = { note: { at: Time; author: { id: string }; meta: Meta } };

describe('scalarExchange with cacheExchange', () => {
  it('should parse a scalar that another operation changed', () => {
    const { client } = makeClient(
      {
        Note: { data: { note: { __typename: 'Note', id: '1', at: 'one' } } },
        Touch: { data: { note: { __typename: 'Note', id: '1', at: 'two' } } },
      },
      cacheExchange(),
    );
    const query = watch<NoteData>(client.executeQuery(artifact('query', 'Note', note(at)), {}));
    expect(query.data.note.at).toEqual(new Time('one'));

    watch(client.executeMutation(artifact('mutation', 'Touch', note(at)), {}));

    expect(query.data.note.at).toStrictEqual(new Time('two'));
  });

  it('should keep a scalar parsed when only a link next to it changes', () => {
    const { client } = makeClient(
      {
        Note: { data: { note: { __typename: 'Note', id: '1', at: 'one', author: { __typename: 'User', id: '1' } } } },
        Assign: { data: { note: { __typename: 'Note', id: '1', author: { __typename: 'User', id: '2' } } } },
      },
      cacheExchange(),
    );
    const query = artifact('query', 'Note', note(at, author));
    watch(client.executeQuery(query, {}));
    const cached = watch<NoteData>(client.executeQuery(query, {}));
    const { at: before } = cached.data.note;

    watch(client.executeMutation(artifact('mutation', 'Assign', note(author)), {}));

    expect(cached.data.note.author.id).toBe('2');
    expect(cached.data.note.at).toStrictEqual(new Time('one'));
    expect(cached.data.note.at).toBe(before);
  });

  it('should parse a scalar whose value is an object as a whole', () => {
    const meta = field('meta', 'JSON');
    const data = (value: number, authorId: string) => ({
      note: { __typename: 'Note', id: '1', meta: { value, same: 0 }, author: { __typename: 'User', id: authorId } },
    });
    const { client } = makeClient({ Note: { data: data(1, '1') }, Change: { data: data(2, '2') } }, cacheExchange());
    const query = artifact('query', 'Note', note(meta, author));
    watch(client.executeQuery(query, {}));
    const cached = watch<NoteData>(client.executeQuery(query, {}));

    watch(client.executeMutation(artifact('mutation', 'Change', note(meta, author)), {}));

    expect(cached.data.note.author.id).toBe('2');
    expect(cached.data.note.meta).toStrictEqual(new Meta({ value: 2, same: 0 }));
  });

  it('should parse the scalars of an item added to a list', () => {
    const notes = field('notes', 'Note', { array: true, selections: [typename, id, at] });
    const one = { __typename: 'Note', id: '1', at: 'one' };
    const two = { __typename: 'Note', id: '2', at: 'two' };
    const { client } = makeClient(
      { Notes: { data: { notes: [one] } }, Add: { data: { notes: [two, one] } } },
      cacheExchange(),
    );
    const query = watch<{ notes: { at: Time }[] }>(client.executeQuery(artifact('query', 'Notes', notes), {}));

    watch(client.executeMutation(artifact('mutation', 'Add', notes), {}));

    expect(query.data.notes.map((item) => item.at)).toStrictEqual([new Time('two'), new Time('one')]);
  });

  it('should parse a changed scalar in a fragment on a list', () => {
    const spread: Selection = { kind: 'FragmentSpread', name: 'Row', selections: [at] };
    const notes = field('notes', 'Note', { array: true, selections: [typename, id, spread] });
    const { client } = makeClient(
      {
        Notes: {
          data: {
            notes: [
              { __typename: 'Note', id: '1', at: 'one' },
              { __typename: 'Note', id: '2', at: 'two' },
            ],
          },
        },
        Touch: { data: { note: { __typename: 'Note', id: '2', at: 'three' } } },
      },
      cacheExchange(),
    );
    const query = watch<{ notes: never[] }>(client.executeQuery(artifact('query', 'Notes', notes), {}));
    const rows = watch<{ at: Time }[]>(client.executeFragment(artifact('fragment', 'Row', at), query.data.notes));

    watch(client.executeMutation(artifact('mutation', 'Touch', note(at)), {}));

    expect(rows.data.map((row) => row.at)).toStrictEqual([new Time('one'), new Time('three')]);
  });

  it('should take parsed scalars in an optimistic response, and go back when the mutation fails', () => {
    const { client, answer } = makeClient(
      { Note: { data: { note: { __typename: 'Note', id: '1', at: 'one' } } } },
      cacheExchange(),
    );
    const query = artifact('query', 'Note', note(at));
    const open = watch<NoteData>(client.executeQuery(query, {}));
    const optimisticResponse = { note: { __typename: 'Note', id: '1', at: new Time('soon') } };

    watch(
      client.executeMutation(
        artifact('mutation', 'Touch', note(at)),
        {},
        { metadata: { cache: { optimisticResponse } } },
      ),
    );
    const opened = watch<NoteData>(client.executeQuery(query, {}));

    expect(open.data.note.at).toStrictEqual(new Time('soon'));
    expect(opened.data.note.at).toStrictEqual(new Time('soon'));

    answer('Touch', { errors: [new Error('Refused') as never] });

    expect(open.data.note.at).toStrictEqual(new Time('one'));
    expect(opened.data.note.at).toStrictEqual(new Time('one'));
    expect(optimisticResponse.note.at).toStrictEqual(new Time('soon'));
  });

  it('should not parse again the data of a fragment on an object that is not an entity', () => {
    const spread: Selection = { kind: 'FragmentSpread', name: 'Stats', selections: [at] };
    const stats = field('stats', 'Stats', { selections: [typename, spread] });
    const { client } = makeClient({ Stats: { data: { stats: { __typename: 'Stats', at: 'one' } } } }, cacheExchange());
    const query = watch<{ stats: never }>(client.executeQuery(artifact('query', 'Stats', stats), {}));

    const fragment = watch<{ at: Time }>(client.executeFragment(artifact('fragment', 'Stats', at), query.data.stats));

    expect(fragment.data.at).toStrictEqual(new Time('one'));
  });
});

describe('scalarExchange with dedupExchange', () => {
  it('should parse a result that goes to two operations for each of them', async () => {
    const { client, answer } = makeClient({}, dedupExchange());
    const query = artifact('query', 'Note', note(at));
    const states = [watch<NoteData>(client.executeQuery(query, {})), watch<NoteData>(client.executeQuery(query, {}))];

    // dedupExchange sends the operation in a later task.
    await new Promise((resolve) => setTimeout(resolve, 0));
    answer('Note', { data: { note: { __typename: 'Note', id: '1', at: 'one' } } });

    expect(states.map((state) => state.data.note.at)).toStrictEqual([new Time('one'), new Time('one')]);
  });
});
