import type { Artifact, Selection, SchemaMeta } from '@mearie/shared';
import type { EntityLinkKey, RootFieldKey } from './constants.ts';

/**
 * Unique identifier for an entity in the format "typename:id1:id2:...".
 * @internal
 */
export type EntityKey = `${string}:${string}`;

/**
 * Storage key that can be either an entity key or the root field key.
 * @internal
 */
export type StorageKey = EntityKey | typeof RootFieldKey;

/**
 * Field key used to identify fields in the cache.
 * @internal
 */
export type FieldKey = `${string}@${string}`;

/**
 * Scalar values that can be stored in the cache.
 * @internal
 */
export type Scalar = string | number | boolean | null;

/**
 * Unique identifier for an query based on operation name and variables.
 * @internal
 */
export type QueryKey = `${string}@${string}`;

/**
 * Dependency key in the format "storageKey.field" used to track field dependencies.
 * @internal
 */
export type DependencyKey = `${StorageKey}.${FieldKey}`;

/**
 * Entity link object that references an entity in the cache.
 * @internal
 */
export type EntityLink = { [EntityLinkKey]: EntityKey };

/**
 * Field value that can be stored in the cache.
 * @internal
 */
export type FieldValue = Scalar | EntityLink | { [key: string]: FieldValue } | FieldValue[] | undefined;

/**
 * Fields record containing field keys and their values.
 * @internal
 */
export type Fields = Record<FieldKey, FieldValue>;

/**
 * Storage map containing normalized entities and root query fields.
 * @internal
 */
export type Storage = Record<StorageKey, Fields>;

/**
 * GraphQL response data type.
 * @internal
 */
export type Data = {
  [key: string]: Scalar | Scalar[] | Data | Data[];
};

/**
 * Path into a denormalized query result tree.
 */
export type PropertyPath = (string | number)[];

/**
 * Describes a targeted mutation to a denormalized query result.
 */
export type Patch =
  | { type: 'set'; path: PropertyPath; value: unknown }
  | { type: 'splice'; path: PropertyPath; index: number; deleteCount: number; items: unknown[] }
  | { type: 'swap'; path: PropertyPath; i: number; j: number };

/**
 * A cursor entry tracking a single field dependency for a subscription.
 * `hasEntities` tells that the value of the field had entities inside, which have cursors of their own.
 * @internal
 */
export type CursorEntry = {
  subscriptionId: number;
  path: PropertyPath;
  selections?: readonly Selection[];
  dependency: 'direct' | 'transitive';
  hasEntities?: boolean;
};

/**
 * An active subscription for a query or fragment.
 * @internal
 */
export type Subscription = {
  id: number;
  kind: 'query' | 'fragment';
  artifact: Artifact;
  variables: Record<string, unknown>;
  listener: (notification: CacheNotification) => void;
  entityKey?: StorageKey;
  data: unknown;
  stale: boolean;
  /** The patches that the listener has yet to get, in the order of the changes. */
  pending: Patch[][];
  cursors: Set<CursorEntry>;
};

/**
 * Notification sent to subscription listeners. `lost` means that a rollback took fields away that the subscription shows,
 * and that the cache has no other value for them. `cleared` means that all data is gone.
 */
export type CacheNotification =
  | { type: 'patch'; patches: Patch[] }
  | { type: 'stale' }
  | { type: 'lost' }
  | { type: 'cleared' };

/**
 * Information about a stalled subscription waiting for missing dependencies.
 * @internal
 */
export type StalledInfo = {
  subscription: Subscription;
  missingDeps: Set<DependencyKey>;
};

/**
 * A field that optimistic layers have written: its value from before them, and the writes since then in their order.
 * The writes of a result have no key.
 * @internal
 */
export type OptimisticField = {
  base: FieldValue;
  writes: { key: string | null; value: FieldValue }[];
};

/**
 * A single field change produced by normalization.
 * @internal
 */
export type FieldChange = {
  depKey: DependencyKey;
  storageKey: StorageKey;
  fieldKey: FieldKey;
  oldValue: FieldValue;
  newValue: FieldValue;
};

type EntityTypes<TMeta extends SchemaMeta> = NonNullable<TMeta[' $entityTypes']>;
type QueryFields<TMeta extends SchemaMeta> = NonNullable<TMeta[' $queryFields']>;
type KeyFieldsOf<E> = E extends { keyFields: infer KF } ? KF : Record<string, unknown>;
type FieldsOf<E> = E extends { fields: infer F extends string } ? F : string;

type EntityInvalidateTarget<Entities> = {
  [K in keyof Entities & string]:
    | { __typename: K }
    | ({ __typename: K } & KeyFieldsOf<Entities[K]>)
    | { __typename: K; $field: FieldsOf<Entities[K]>; $args?: Record<string, unknown> }
    | ({ __typename: K; $field: FieldsOf<Entities[K]>; $args?: Record<string, unknown> } & KeyFieldsOf<Entities[K]>);
}[keyof Entities & string];

type QueryInvalidateTarget<QF extends string> =
  | { __typename: 'Query' }
  | { __typename: 'Query'; $field: QF; $args?: Record<string, unknown> };

/**
 * Target specification for cache invalidation operations.
 */
export type InvalidateTarget<TMeta extends SchemaMeta = SchemaMeta> =
  | EntityInvalidateTarget<EntityTypes<TMeta>>
  | QueryInvalidateTarget<QueryFields<TMeta>>;

/**
 * Opaque type representing a serializable cache snapshot.
 */
export type CacheSnapshot = { readonly __brand: unique symbol };

/**
 * Operations available for programmatic cache manipulation.
 */
export type CacheOperations<TMeta extends SchemaMeta = SchemaMeta> = {
  extract(): CacheSnapshot;
  hydrate(data: CacheSnapshot): void;
  invalidate(...targets: InvalidateTarget<TMeta>[]): void;
  clear(): void;
};
