import type {
  Artifact,
  ArtifactKind,
  DataOf,
  OperationKind,
  VariablesOf,
  FragmentRefs,
  SchemaMeta,
} from '@mearie/shared';
import type { Exchange, ExchangeExtensionMap, Operation, OperationMetadata, OperationResult } from './exchange.ts';
import type { ScalarsConfig } from './scalars.ts';
import { composeExchanges } from './compose.ts';
import { fragmentExchange } from './exchanges/fragment.ts';
import { requiredExchange } from './exchanges/required.ts';
import { scalarExchange } from './exchanges/scalar.ts';
import { terminalExchange } from './exchanges/terminal.ts';
import { makeSubject, type Subject } from './stream/sources/make-subject.ts';
import type { Source } from './stream/types.ts';
import { pipe } from './stream/pipe.ts';
import { filter } from './stream/operators/filter.ts';
import { initialize } from './stream/operators/initialize.ts';
import { share } from './stream/operators/share.ts';
import { finalize } from './stream/operators/finalize.ts';
import { never } from './stream/sources/never.ts';
import { take } from './stream/operators/take.ts';
import { takeUntil } from './stream/operators/take-until.ts';
import { collect } from './stream/sinks/collect.ts';
import { fromAbortSignal } from './stream/sources/from-abort-signal.ts';
import { AggregatedError } from './errors.ts';

export type FetchPolicy = 'cache-first' | 'cache-and-network' | 'network-only' | 'cache-only';

export type QueryOptions<T extends Artifact<'query'> = Artifact<'query'>> = {
  initialData?: DataOf<T>;
  metadata?: OperationMetadata<T>;
  signal?: AbortSignal;
  fetchPolicy?: FetchPolicy;
};
export type MutationOptions<T extends Artifact<'mutation'> = Artifact<'mutation'>> = {
  metadata?: OperationMetadata<T>;
  signal?: AbortSignal;
};
export type SubscriptionOptions = {
  metadata?: OperationMetadata;
};
export type FragmentOptions = {
  metadata?: OperationMetadata;
};

export type ClientOptions<T extends SchemaMeta> = {
  schema: T;
  exchanges: Exchange[];
} & (T['scalars'] extends Record<string, never> ? { scalars?: undefined } : { scalars: ScalarsConfig<T> });

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const withFetchPolicyMetadata = <T extends Artifact<'query'>>(
  metadata: OperationMetadata<T> | undefined,
  fetchPolicy: FetchPolicy | undefined,
): OperationMetadata<T> | undefined => {
  if (!fetchPolicy) return metadata;

  return {
    ...metadata,
    cache: {
      ...(isRecord(metadata?.cache) ? metadata.cache : {}),
      fetchPolicy,
    },
  } as OperationMetadata<T>;
};

export class Client<TMeta extends SchemaMeta = SchemaMeta> {
  #schema: TMeta;
  #scalars?: ScalarsConfig<TMeta>;
  #extensions: Map<string, unknown>;
  private operations$: Subject<Operation>;
  private results$: Source<OperationResult>;

  constructor(config: ClientOptions<TMeta>) {
    this.#schema = config.schema;
    this.#scalars = config.scalars;

    const { io, extensions } = composeExchanges(
      {
        exchanges: [requiredExchange(), scalarExchange(), ...config.exchanges, fragmentExchange(), terminalExchange()],
      },
      { forward: never, client: this as Client },
    );

    this.#extensions = extensions;
    this.operations$ = makeSubject<Operation>();
    this.results$ = io(this.operations$.source);
  }

  get schema(): TMeta {
    return this.#schema;
  }

  get scalars(): ScalarsConfig<TMeta> | undefined {
    return this.#scalars;
  }

  private createOperationKey(): string {
    return Math.random().toString(36).slice(2) + Date.now().toString(36);
  }

  createOperation(artifact: Artifact, variables?: unknown, metadata?: Record<string, unknown>): Operation {
    const key = this.createOperationKey();

    return {
      variant: 'request',
      key,
      metadata: { ...metadata } as Operation['metadata'],
      artifact: artifact as Artifact<OperationKind>,
      variables: variables ?? {},
    };
  }

  private createQueryOperation<T extends Artifact<'query'>>(
    artifact: T,
    variables: VariablesOf<T> | undefined,
    options: QueryOptions<T> | undefined,
  ): Operation<'query'> {
    return this.createOperation(
      artifact,
      variables,
      withFetchPolicyMetadata(options?.metadata, options?.fetchPolicy),
    ) as Operation<'query'>;
  }

  executeOperation(operation: Operation, options?: { signal?: AbortSignal }): Source<OperationResult> {
    let source = pipe(
      this.results$,
      initialize(() => this.operations$.next(operation)),
      filter((result) => result.operation.key === operation.key),
    );

    if (options?.signal) {
      source = pipe(source, takeUntil(fromAbortSignal(options.signal)));
    }

    return pipe(
      source,
      finalize(() => this.operations$.next({ variant: 'teardown', key: operation.key, metadata: {} })),
      share(),
    );
  }

  executeQuery<T extends Artifact<'query'>>(
    artifact: T,
    ...[variables, options]: VariablesOf<T> extends undefined
      ? [undefined?, QueryOptions<T>?]
      : [VariablesOf<T>, QueryOptions<T>?]
  ): Source<OperationResult> {
    const operation = this.createQueryOperation(artifact, variables, options);
    return this.executeOperation(operation, { signal: options?.signal });
  }

  executeMutation<T extends Artifact<'mutation'>>(
    artifact: T,
    ...[variables, options]: VariablesOf<T> extends undefined
      ? [undefined?, MutationOptions<T>?]
      : [VariablesOf<T>, MutationOptions<T>?]
  ): Source<OperationResult> {
    const operation = this.createOperation(artifact, variables, options?.metadata);
    return this.executeOperation(operation, { signal: options?.signal });
  }

  executeSubscription<T extends Artifact<'subscription'>>(
    artifact: T,
    ...[variables, options]: VariablesOf<T> extends undefined
      ? [undefined?, SubscriptionOptions?]
      : [VariablesOf<T>, SubscriptionOptions?]
  ): Source<OperationResult> {
    const operation = this.createOperation(artifact, variables, options?.metadata);
    return this.executeOperation(operation);
  }

  executeFragment<T extends Artifact<'fragment'>>(
    artifact: T,
    fragmentRef: FragmentRefs<T['name']> | FragmentRefs<T['name']>[],
    options?: FragmentOptions,
  ): Source<OperationResult> {
    const key = this.createOperationKey();

    const operation: Operation = {
      variant: 'request',
      key,
      metadata: {
        ...options?.metadata,
        fragment: { ref: fragmentRef },
      } as Operation['metadata'],
      artifact: artifact as Artifact<ArtifactKind>,
      variables: {},
    };

    return this.executeOperation(operation);
  }

  async query<T extends Artifact<'query'>>(
    artifact: T,
    ...[variables, options]: VariablesOf<T> extends undefined
      ? [undefined?, QueryOptions<T>?]
      : [VariablesOf<T>, QueryOptions<T>?]
  ): Promise<DataOf<T>> {
    const signal = options?.signal;
    signal?.throwIfAborted();

    const operation = this.createQueryOperation(artifact, variables, options);

    let result: OperationResult;
    try {
      result = await pipe(
        this.executeOperation(operation, { signal }),
        // The result of the new request follows.
        filter(({ metadata }) => !metadata?.cache?.cleared),
        take(1),
        collect,
      );
    } catch (err) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      throw err;
    }

    if (result.errors && result.errors.length > 0) {
      throw new AggregatedError(result.errors);
    }

    return result.data as DataOf<T>;
  }

  async mutation<T extends Artifact<'mutation'>>(
    artifact: T,
    ...[variables, options]: VariablesOf<T> extends undefined
      ? [undefined?, MutationOptions<T>?]
      : [VariablesOf<T>, MutationOptions<T>?]
  ): Promise<DataOf<T>> {
    const signal = options?.signal;
    signal?.throwIfAborted();

    const operation = this.createOperation(artifact, variables, options?.metadata);

    let result: OperationResult;
    try {
      result = await pipe(this.executeOperation(operation, { signal }), take(1), collect);
    } catch (err) {
      if (signal?.aborted) {
        throw signal.reason;
      }
      throw err;
    }

    if (result.errors && result.errors.length > 0) {
      throw new AggregatedError(result.errors);
    }

    return result.data as DataOf<T>;
  }

  /**
   * Returns the extension registered by a named exchange.
   * @param name - The exchange name.
   * @returns The extension object provided by the exchange.
   */
  extension<TName extends keyof ExchangeExtensionMap<TMeta>>(name: TName): ExchangeExtensionMap<TMeta>[TName];
  extension(name: string): unknown;
  extension(name: string): unknown {
    const ext = this.#extensions.get(name);
    if (!ext) {
      throw new Error(`Exchange extension '${name}' is not registered. Check your exchange configuration.`);
    }
    return ext;
  }

  maybeExtension<TName extends keyof ExchangeExtensionMap<TMeta>>(
    name: TName,
  ): ExchangeExtensionMap<TMeta>[TName] | undefined;
  maybeExtension(name: string): unknown;
  maybeExtension(name: string): unknown {
    return this.#extensions.get(name);
  }

  dispose(): void {
    this.operations$.complete();
  }
}

export const createClient = <T extends SchemaMeta>(config: ClientOptions<T>): Client<T> => {
  return new Client(config);
};
