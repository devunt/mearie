import { createSignal, flush, latest } from 'solid-js';
import { isServer } from '@solidjs/web';
import type { VariablesOf, DataOf, Artifact, MutationOptions, OperationResult } from '@mearie/core';
import { AggregatedError } from '@mearie/core';
import { pipe, take, collect } from '@mearie/core/stream';
import { useClient } from './client-provider.ts';
import { copyPlain } from './emission.ts';

export type MutationResult<T extends Artifact<'mutation'>> =
  | {
      data: undefined;
      loading: true;
      error: undefined;
      metadata: OperationResult['metadata'];
    }
  | {
      data: DataOf<T> | undefined;
      loading: false;
      error: undefined;
      metadata: OperationResult['metadata'];
    }
  | {
      data: DataOf<T> | undefined;
      loading: false;
      error: AggregatedError;
      metadata: OperationResult['metadata'];
    };

export type CreateMutationOptions<T extends Artifact<'mutation'> = Artifact<'mutation'>> = MutationOptions<T>;

export type Mutation<T extends Artifact<'mutation'>> = [
  (
    ...[variables, options]: VariablesOf<T> extends Record<string, never>
      ? [undefined?, CreateMutationOptions<T>?]
      : [VariablesOf<T>, CreateMutationOptions<T>?]
  ) => Promise<DataOf<T>>,
  MutationResult<T>,
];

type State<T extends Artifact<'mutation'>> = {
  data: DataOf<T> | undefined;
  loading: boolean;
  error: AggregatedError | undefined;
  metadata: OperationResult['metadata'];
};

/** What the state becomes once a call has settled. A failed call has no `data`, so the previous one stays. */
type Outcome<T extends Artifact<'mutation'>> = Partial<Omit<State<T>, 'loading'>>;

export const createMutation = <T extends Artifact<'mutation'>>(mutation: T): Mutation<T> => {
  const client = useClient();

  // Read with `latest`, as Solid keeps the previous value for a plain read while something that depends on it is loading.
  const [data, setData] = createSignal<DataOf<T> | undefined>();
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<AggregatedError | undefined>();
  const [metadata, setMetadata] = createSignal<OperationResult['metadata']>();

  /**
   * Writes to the state apart from everything else that is written in the same tick. Solid applies the writes of a tick
   * together, and an action holds back all of them until it ends. That would tie the state to the action, and with it
   * every other action that calls this mutation.
   */
  const writeApart = (write: () => void): void => {
    flush();
    write();
    flush();
  };

  let pending = 0;
  let last: Promise<Outcome<T>> | undefined;

  const track = async (call: Promise<Outcome<T>>): Promise<void> => {
    last = call;
    pending += 1;

    // Solid refuses to flush while the body of an action runs, and to write while a component is created.
    await Promise.resolve();
    writeApart(() => {
      setLoading(true);
      setError(undefined);
      setMetadata(undefined);
    });

    let outcome: Outcome<T> = {};
    try {
      outcome = await call;
    } catch (err) {
      if (err instanceof AggregatedError) outcome = { error: err };
    }

    pending -= 1;
    // The result is the one of the call that was started last, whichever settles last.
    if (last === call) {
      writeApart(() => {
        setError(outcome.error);
        setMetadata(outcome.metadata);
        if ('data' in outcome) setData(() => outcome.data);
      });
    }
    // Not together with the result, which Solid shows only once the queries that depend on it have loaded.
    writeApart(() => setLoading(pending > 0));
  };

  const send = async (variables?: VariablesOf<T>, options?: CreateMutationOptions<T>): Promise<Outcome<T>> => {
    // Copied, as an exchange may read them only after the app has reset its form.
    const sent = copyPlain(variables);
    const sentOptions = options && { ...options, metadata: copyPlain(options.metadata) };

    const { data, errors, metadata } = await pipe(
      // @ts-expect-error - conditional signature makes this hard to type correctly
      client.executeMutation(mutation, sent, sentOptions),
      take(1),
      collect,
    );

    return errors && errors.length > 0
      ? { error: new AggregatedError(errors), metadata }
      : { data: data as DataOf<T>, metadata };
  };

  const execute = async (variables?: VariablesOf<T>, options?: CreateMutationOptions<T>): Promise<DataOf<T>> => {
    const call = send(variables, options);
    // The server renders once, so it has no use for the state. Solid reports writes there.
    if (!isServer) void track(call);

    const outcome = await call;
    if (outcome.error) throw outcome.error;
    return outcome.data!;
  };

  return [
    execute,
    {
      get data() {
        return latest(data);
      },
      get loading() {
        return latest(loading);
      },
      get error() {
        return latest(error);
      },
      get metadata() {
        return latest(metadata);
      },
    },
  ] as Mutation<T>;
};
