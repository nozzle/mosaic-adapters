import { Store } from '@tanstack/store';
import { makeClient } from '@uwdata/mosaic-core';
import type { MosaicClient, QueryError, Selection } from '@uwdata/mosaic-core';
import { Query } from '@uwdata/mosaic-sql';
import type { FilterExpr, Query as MosaicQuery, SelectQuery } from '@uwdata/mosaic-sql';

import { mirrorClientMeta } from './client-meta';
import type { DataClientMeta } from './client-meta';
import { isDevelopment } from './dev';
import { freezeQueryParams } from './freeze-query';
import { isQueryCancellation } from './query-error';
import { assertQuerySource, dottedTableNameWarning, isDottedTableName } from './query-source';
import { createSkipProjectedSelection } from './skip-projection';
import type {
  DataClient,
  DataClientOptions,
  DataClientSettled,
  DataClientState,
  QueryContext,
  QueryPreview,
  QueryPreviewOptions,
  QuerySource,
} from './types';
import { deepEqual } from './utils';

/**
 * Whether a coalesced re-query can ride upstream's animation-frame throttle.
 *
 * False outside browsers (no `requestAnimationFrame`) and while the document
 * is hidden: browsers pause animation frames in hidden tabs and occluded
 * windows, so a frame-throttled re-query would stall until the tab is shown
 * again. A `requestAnimationFrame` without a `document` (dedicated workers)
 * keeps the frame path.
 */
function canUseAnimationFrame(): boolean {
  if (typeof requestAnimationFrame !== 'function') {
    return false;
  }
  if (typeof document === 'undefined') {
    return true;
  }
  return document.visibilityState !== 'hidden';
}

/** The provenance (`DataClientState.settled`) a request's response would carry. */
interface RequestOrigin<TInputs extends object> {
  id: number;
  /** Built SQL, or `null` for a query this class did not build. */
  sql: string | null;
  inputs: TInputs;
}

/**
 * A `queryPending` call from the coordinator. Whether a request came with it
 * shows only once the call has returned (see `#confirmPending`).
 */
interface PendingCall<TInputs extends object> extends RequestOrigin<TInputs> {
  /** Upstream's latest delivery to the client when the call was made. */
  delivery: Promise<unknown> | undefined;
  /** The coordinator connection the call was made on. */
  connection: unknown;
  /** The table update the call belongs to; `null` for the client's own query. */
  update: TableUpdate<TInputs> | null;
  /** Builds the update's query on its table, if the call announces an update. */
  buildTableQuery: TableQueryBuilder | null;
  /** The update's query on its table, if the call issues it. */
  tableQuery: MosaicQuery | null;
}

/** A main query this client built. */
interface BuiltQuery<TInputs extends object> {
  sql: string;
  ctx: QueryContext<TInputs>;
  /** Whether the client had a pre-aggregation entry at the time. */
  hadEntry: boolean;
}

/** Builds the coordinator's query on the table of a selection update. */
type TableQueryBuilder = () => MosaicQuery;

/** A main-query request the coordinator has issued and not answered yet. */
interface InflightRequest<TInputs extends object> extends RequestOrigin<TInputs> {
  /** The table update that issued it; `null` for any other query. */
  update: TableUpdate<TInputs> | null;
  /** That update's query on its table, as it was when the request was issued. */
  tableQuery: MosaicQuery | null;
  /** The coordinator connection it was issued on. */
  connection: unknown;
}

/** A selection update the coordinator answers from a pre-aggregated table. */
interface TableUpdate<TInputs extends object> {
  id: number;
  inputs: TInputs;
  /** Set once the coordinator has announced the update; `null` before. */
  buildTableQuery: TableQueryBuilder | null;
  /** A query on the table is in flight. */
  reading: boolean;
}

/**
 * Which predicates a user query factory received while one main query was
 * built, and which of them it read (the development-only ignored-filter
 * warning; see `#warnIgnoredPredicates`).
 */
interface PredicateUse {
  whereActive: boolean;
  whereRead: boolean;
  havingActive: boolean;
  havingRead: boolean;
}

/**
 * Framework-agnostic base for every data client: wraps upstream
 * `makeClient`, projects the query lifecycle onto a reactive store, wires
 * Params and the HAVING-routed Selection to re-queries, and holds the query
 * factory by latest-ref.
 *
 * Re-query triggers are exactly: inputs change, Selection activation,
 * Param change, `refetch()`, `invalidate()`.
 *
 * Input-driven triggers (`setInputs`, Param `'value'`, `havingBy` `'value'`,
 * and `filterBy` `'value'` on a client that cannot pre-aggregate — see
 * `#wireFilterBy`) and `invalidate()` are coalesced — a burst of synchronous
 * changes in one tick collapses into a single query build instead of one
 * full query per event. In a visible
 * browser tab this rides upstream `MosaicClient.requestUpdate()`
 * (animation-frame throttle); in hidden tabs and outside browsers a
 * core-owned macrotask fallback coalesces (see `#requestCoalescedUpdate`).
 * `refetch()` (and any user-explicit re-query) stays immediate via
 * `requestQuery()`.
 *
 * Every trigger supersedes the in-flight main query: only the response to
 * the most recent request reaches the store (see `#settle`).
 */
export abstract class BaseDataClient<
  TInputs extends object,
  TState extends DataClientState<TInputs>,
> implements DataClient<TInputs, TState> {
  readonly store: Store<TState>;

  protected readonly options: DataClientOptions<TInputs>;
  protected inputs: TInputs;

  #querySource: QuerySource<TInputs>;
  #client: MosaicClient;
  /**
   * The Selections the coordinator and the HAVING wiring actually observe.
   * Identical to `options.filterBy`/`options.havingBy` unless `skipSources`
   * is non-empty, in which case each is a skip-projected derivation (see
   * `skip-projection.ts`) so skipped-only changes never reach the coordinator.
   */
  readonly #filterBy: Selection | undefined;
  readonly #havingBy: Selection | undefined;
  /**
   * True when `filterBy` re-queries through this client's coalesced batch
   * (`#wireFilterBy`) rather than upstream `Coordinator.updateSelection`:
   * a `filterBy` Selection, pre-aggregation off, and `coalesceFilterBy` not
   * set to `false`.
   */
  readonly #coalesceFilterBy: boolean;
  #destroyed = false;
  /** The dotted-table-name warning fires at most once per client. */
  #warnedDottedSource = false;
  #teardown: Array<() => void> = [];
  /** Pending macrotask flush for the hidden-tab / non-browser coalescing fallback. */
  #coalesceHandle: ReturnType<typeof setTimeout> | null = null;

  /**
   * Request-identity bookkeeping for the current-request guarantee (see
   * `#settle`). `#inflight` is the FIFO of main-query requests the coordinator
   * has issued but not yet answered; `#latestRequest` is the id of the
   * request whose result the store is waiting on (or of the most recent
   * "nothing to fetch" round, which supersedes every in-flight request).
   */
  #requestSeq = 0;
  #latestRequest = 0;
  #inflight: Array<InflightRequest<TInputs>> = [];
  /** The last `queryPending` call, until `#confirmPending` has read it. */
  #pendingCall: PendingCall<TInputs> | null = null;
  /** The table update the coordinator is working on, if any. */
  #tableUpdate: TableUpdate<TInputs> | null = null;
  /**
   * The main query last built, attributed to the request at the next
   * `queryPending`. The coordinator submits a query in the same synchronous
   * run that builds it, so a build is dropped a microtask later.
   */
  #lastBuilt: BuiltQuery<TInputs> | null = null;
  /**
   * True from the start of a `requestQuery()` until it builds its query. Tells
   * that build apart from the optimizer reading the query (see `#materialize`).
   */
  #requesting = false;
  /**
   * The client's pre-aggregation entry at the last coalesced trigger. Its
   * table was built from the inputs and Params before that trigger, so its
   * answers are out of date. The coalesced query makes the coordinator drop it.
   */
  #outdatedEntry: unknown = undefined;

  /** Consumer-owned debugging metadata, held by latest-ref (`setMeta`). */
  #meta: DataClientMeta | undefined;
  /**
   * Predicate reads of the user query factory during the main-query build in
   * progress; `null` outside a build, in production, and once the
   * ignored-filter warning has fired (see `#warnIgnoredPredicates`).
   */
  #predicateUse: PredicateUse | null = null;
  #warnedIgnoredPredicates = false;
  /** True while `previewQuery` builds (see `previewing`). */
  #previewing = false;

  protected constructor(
    options: DataClientOptions<TInputs>,
    query: QuerySource<TInputs>,
    payload: Omit<TState, keyof DataClientState<TInputs>>,
    hooks?: {
      /**
       * Runs once during client initialization, before the first query
       * (upstream `MosaicClient.prepare`) — for one-time discovery queries
       * such as bin extents. Deferred while the client is disabled.
       */
      prepare?: () => Promise<void>;
      /**
       * `false` keeps Mosaic from pre-aggregating this client. Unlike
       * `filterStable: false`, `filterBy` stays on the coordinator's own path.
       */
      preaggregate?: boolean;
    },
  ) {
    this.options = options;
    assertQuerySource(query);
    this.#querySource = query;
    this.#warnOnDottedSource(query);
    this.#meta = options.meta;
    this.inputs = options.inputs ?? ({} as TInputs);

    this.store = new Store({
      status: 'idle',
      error: null,
      inputs: this.inputs,
      lastQuery: null,
      settled: null,
      ...payload,
    } as TState);

    this.#filterBy = this.#project(options.filterBy);
    this.#havingBy =
      options.havingBy === options.filterBy ? this.#filterBy : this.#project(options.havingBy);

    // A non-empty `skipSources` forces pre-aggregation off: the optimizer
    // re-applies the active clause independent of the `query` callback
    // (upstream `PreAggregator`), so a skipped active clause would otherwise
    // leak back into the materialized-view query. A Selection routed to both
    // WHERE and HAVING does too: the view would keep the HAVING predicate it
    // was built with.
    const sharedHaving = this.#havingBy !== undefined && this.#havingBy === this.#filterBy;
    const filterStable = this.#skipping() || sharedHaving ? false : (options.filterStable ?? true);
    this.#coalesceFilterBy =
      this.#filterBy !== undefined && !filterStable && options.coalesceFilterBy !== false;

    const prepare = hooks?.prepare;
    this.#client = makeClient({
      coordinator: options.coordinator,
      // A coalesced `filterBy` is withheld from the coordinator so it never
      // joins a filter group (no `updateSelection` re-query); `#wireFilterBy`
      // re-queries instead.
      selection: this.#coalesceFilterBy ? undefined : this.#filterBy,
      enabled: options.enabled ?? true,
      filterStable: hooks?.preaggregate === false ? false : filterStable,
      // makeClient connects (and may initialize) synchronously inside this
      // constructor; defer the hook one microtask so it runs against a fully
      // constructed subclass. The coordinator awaits the returned promise
      // before issuing the first query either way. The client can be destroyed
      // within that microtask window (a React StrictMode or fast unmount/remount
      // discards the first client before its deferred hook runs); a destroyed
      // client must not re-key adopted FilterSet clauses to its own about-to-die
      // MosaicClient, so short-circuit the hook here.
      prepare: prepare
        ? () =>
            Promise.resolve().then(() => {
              if (this.#destroyed) {
                return undefined;
              }
              return prepare();
            })
        : undefined,
      // Upstream types the filter as always-present, but `requestQuery()`
      // passes undefined when the active clause cross-filters this client.
      // On selection-driven updates the coordinator computes the predicate
      // from `#filterBy` — already skip-projected — so it is used as-is.
      query: (filter: FilterExpr | null | undefined) => this.#materialize(filter),
      queryPending: () => {
        if (this.#destroyed) {
          return;
        }
        this.#onPending();
      },
      queryResult: (data) => {
        if (this.#destroyed) {
          return;
        }
        const request = this.#takeAnswered();
        if (request?.update && request.update === this.#tableUpdate) {
          this.#tableUpdate = null;
        }
        if (!this.#settle(request)) {
          return;
        }
        this.patchState({
          status: 'success',
          error: null,
          settled: settledFrom(request, this.inputs),
          ...this.onResult(data),
        });
      },
      // Mosaic wraps main-query failures in QueryError (a subclass of
      // Error carrying `.sql`/`.cause`) before dispatch. It lands on the store
      // intact; `state.error` stays typed `Error | null` so consumers narrow.
      queryError: (error: QueryError) => {
        if (this.#destroyed) {
          return;
        }
        const request = this.#takeAnswered();
        const update = request?.update ?? null;
        if (update !== null && this.#isTableQuery(error.sql, request?.tableQuery)) {
          // Upstream answers a failed query on a pre-aggregated table by
          // retrying it (after rebuilding a dropped table) or by issuing the
          // client's own query, so the store keeps waiting. If a newer
          // request has replaced the update, that one is awaited instead.
          update.reading = false;
          return;
        }
        if (update !== null && update === this.#tableUpdate) {
          // A custom query (`Coordinator.updateClient`) replaced the update.
          this.#tableUpdate = null;
        }
        if (!this.#settle(request)) {
          return;
        }
        // `coordinator.cancel()` and `coordinator.clear({ clients: false })`
        // reject the current request with 'Canceled'/'Cleared'. Nothing
        // failed, so the store keeps its `'pending'` status (and `error`)
        // until the next trigger rather than advertising an error (see
        // `isQueryCancellation`).
        if (isQueryCancellation(error)) {
          return;
        }
        // Widened to Error first: `as Partial<TState>` on a QueryError-typed
        // property fails the comparability check against the generic TState.
        const stateError: Error = error;
        this.patchState({
          status: 'error',
          error: stateError,
        } as Partial<TState>);
      },
    });

    // `makeClient` first requests a query a microtask from now, after `prepare`.
    const requestQuery = this.#client.requestQuery.bind(this.#client);
    this.#client.requestQuery = (explicit) => {
      // An explicit query is sent as is: no build, and none before it, is its own.
      this.#requesting = !explicit;
      this.#lastBuilt = null;
      try {
        return requestQuery(explicit);
      } finally {
        this.#requesting = false;
      }
    };

    // Coordinator-level observers only see the MosaicClient; the getter
    // always reads the latest `meta`, so `setMeta` needs no re-mirroring.
    mirrorClientMeta(this.#client, () => this.#meta);

    if (this.#coalesceFilterBy) {
      // Withheld from the coordinator above, but still reported as the
      // client's filter Selection to `mosaicClient` interop. Assigned after
      // `makeClient` connected, so no filter group is created for it; the
      // first query runs after `prepare`, by which time this is set. This
      // relies on upstream `Coordinator.connect` reading `client.filterBy`
      // synchronously (re-verify on upstream bumps).
      this.#client._filterBy = this.#filterBy;
    }

    this.#wireParams();
    this.#wireFilterBy();
    this.#wireHavingBy();
  }

  get mosaicClient(): MosaicClient {
    return this.#client;
  }

  get destroyed(): boolean {
    return this.#destroyed;
  }

  get meta(): DataClientMeta | undefined {
    return this.#meta;
  }

  setMeta(meta: DataClientMeta | undefined): void {
    this.#meta = meta;
  }

  /**
   * Build the main query (and any side-channel COUNT query) for the current
   * filters and inputs, or the given overrides, without issuing anything.
   *
   * Pure with respect to the client: no store patch, no request bookkeeping,
   * no `afterQueryBuilt` (so no COUNT query is issued), and no
   * ignored-filter warning. Specializations gate any build-time state on
   * `previewing`. WHERE/HAVING default to what a client-initiated query
   * (`refetch()`) would resolve right now.
   */
  previewQuery(options?: QueryPreviewOptions<TInputs>): QueryPreview {
    const current = this.currentContext();
    const ctx: QueryContext<TInputs> = {
      where: options?.where ?? current.where,
      having: options?.having ?? current.having,
      inputs: { ...this.inputs, ...options?.inputs },
    };
    this.#previewing = true;
    try {
      const main = this.buildQuery(ctx);
      const count = this.buildCountQuery(ctx);
      return {
        main: main === null ? null : String(main),
        count: count === null ? null : String(count),
      };
    } finally {
      this.#previewing = false;
    }
  }

  setQuery(query: QuerySource<TInputs>): void {
    assertQuerySource(query);
    this.#querySource = query;
    this.#warnOnDottedSource(query);
  }

  /**
   * Development-only hint, once per client: a plain-string source with a dot
   * renders as ONE quoted table name, which is rarely what `'main.events'`
   * meant. The string is never split automatically, because a quoted table
   * name can legitimately contain dots — a `TableRefNode` says which.
   */
  #warnOnDottedSource(query: QuerySource<TInputs>): void {
    if (this.#warnedDottedSource || !isDottedTableName(query)) {
      return;
    }
    if (!isDevelopment()) {
      return;
    }
    this.#warnedDottedSource = true;
    console.warn(dottedTableNameWarning(query));
  }

  setInputs(patch: Partial<TInputs>): void {
    if (this.#destroyed) {
      return;
    }
    const next = { ...this.inputs, ...patch };
    if (deepEqual(next, this.inputs)) {
      return;
    }
    this.inputs = next;
    this.#requestCoalescedUpdate();
  }

  setEnabled(enabled: boolean): void {
    if (this.#destroyed) {
      return;
    }
    this.#client.enabled = enabled;
  }

  async refetch(): Promise<void> {
    if (this.#destroyed) {
      return;
    }
    this.onRefetch();
    // An explicit refetch queries with the latest state immediately; a
    // pending coalesced flush would only issue the same query again.
    this.#cancelCoalescedUpdate();
    const request = this.#client.requestQuery();
    if (request) {
      await request;
    }
  }

  invalidate(): void {
    if (this.#destroyed) {
      return;
    }
    // Same coalesced path as `setInputs`, so an `invalidate()` in the same
    // tick as an inputs change (the hooks' `queryKey`) issues one query. No
    // `onRefetch()`: query-derived memos key on the SQL they derive from, so
    // a recompiled query re-runs them by itself and an unchanged one need not.
    this.#requestCoalescedUpdate();
  }

  /**
   * Coalesce an input-driven re-query so a burst of synchronous triggers in
   * one tick (page-spam, dragged slider Params) collapses into a single query
   * build, rather than one full query per event as `requestQuery()` would
   * issue.
   *
   * The coordinator only calls `queryPending()` when the coalesced query
   * actually runs (a beat later, once the flush fires), so patch a local
   * `'pending'` status synchronously here to keep loading indicators
   * responsive — preserving the same-tick pending signal that the previous
   * immediate `requestQuery()` produced via `updateClient`. Skipped while the
   * client is disabled: upstream defers the request until re-enable and never
   * marks it pending, so the store must not strand itself in `'pending'`.
   *
   * In a visible browser tab this delegates to upstream
   * `MosaicClient.requestUpdate()`, whose throttle debounces on
   * `requestAnimationFrame` — Mosaic's default, kept unchanged. Upstream's
   * throttle calls `requestAnimationFrame` unconditionally with no fallback
   * (it is a browser view-layer entry point), so this class owns a macrotask
   * fallback for the two cases where no frame will arrive in time:
   *
   * - environments without `requestAnimationFrame` (Node);
   * - hidden tabs (`document.visibilityState === 'hidden'`), where browsers
   *   pause animation frames, so a frame-throttled re-query would stay
   *   `'pending'` until the tab is shown again.
   *
   * The fallback is one `setTimeout` flush per tick, with the flush reading
   * the latest state (last inputs win). Its handle is cancelled by
   * `refetch()` (an explicit refetch already queries with the latest state,
   * so the pending flush would only duplicate it) and by `destroy()`.
   *
   * Known edges, accepted as low severity (results stay correct, one extra
   * query at most): upstream's throttle exposes no cancel, so in the frame
   * path an interleaved `refetch()` plus a pending throttle flush can produce
   * one redundant query; a frame already scheduled just before the tab hides
   * still waits until the tab is visible; and a hidden-tab timer flush plus
   * that late frame can produce one duplicate query on return to the tab.
   * The reverse order is covered: while a fallback flush is pending, later
   * triggers join it rather than also requesting a frame, even if the tab
   * has become visible in between.
   */
  #requestCoalescedUpdate(): void {
    this.#outdatedEntry = this.#preaggregationEntry();
    if (!this.#client.enabled) {
      // Upstream records the request and issues it as soon as the client is
      // enabled, as its own `requestUpdate` does.
      this.#cancelCoalescedUpdate();
      void this.#client.requestQuery();
      return;
    }
    // The coalesced request is now the one the store waits on; a result
    // from an older in-flight request landing before the flush fires must
    // not report success for the newer inputs (see `#settle`).
    this.#nextRequestId();
    this.patchState({ status: 'pending' } as Partial<TState>);
    if (this.#coalesceHandle !== null) {
      // A fallback flush is already pending and reads the latest state when
      // it fires, so it covers this trigger too — even if the tab became
      // visible meanwhile (avoids a second, frame-throttled query).
      return;
    }
    if (canUseAnimationFrame()) {
      this.#client.requestUpdate();
      return;
    }
    this.#coalesceHandle = setTimeout(() => {
      this.#coalesceHandle = null;
      void this.#client.requestQuery();
    });
  }

  /** Cancel a pending fallback (hidden-tab / non-browser) coalescing flush, if any. */
  #cancelCoalescedUpdate(): void {
    if (this.#coalesceHandle === null) {
      return;
    }
    clearTimeout(this.#coalesceHandle);
    this.#coalesceHandle = null;
  }

  destroy(): void {
    if (this.#destroyed) {
      return;
    }
    this.#destroyed = true;
    this.#cancelCoalescedUpdate();
    const teardown = this.#teardown;
    this.#teardown = [];
    for (const dispose of teardown) {
      dispose();
    }
    this.#client.destroy();
  }

  /**
   * Build the full main query for the given context (specializations append
   * their input-derived SQL here). Returning `null` signals "nothing to
   * fetch" — `#materialize` publishes the specialization's `onEmpty()`
   * payload and skips the round trip instead of issuing a query.
   *
   * CONTRACT: returning `null` is only safe for clients WITHOUT a `filterBy`
   * Selection. Every trigger this base class owns (initialize, `setInputs`,
   * `refetch`, Params, `havingBy`, a coalesced `filterBy`) flows through
   * upstream `MosaicClient.requestQuery()`, which null-guards the query — but
   * upstream `Coordinator.updateSelection` (the `filterBy` 'value' listener
   * for clients that can pre-aggregate or set `coalesceFilterBy: false`)
   * calls `client.query(filter)` and submits the result to the connector
   * with NO null guard, so a `null` query would reach the database as the
   * SQL string "null" and fail to parse. Cross-filtered clients must always
   * return a real (if trivial) query.
   */
  protected abstract buildQuery(ctx: QueryContext<TInputs>): MosaicQuery | string | null;

  /** Map a query result to the specialization's store payload. */
  protected abstract onResult(data: unknown): Partial<TState>;

  /**
   * Payload published when `buildQuery` returns `null` instead of a query
   * (e.g. a batched client with nothing selected). Defaults to no extra
   * fields — specializations whose `buildQuery` never returns `null` never
   * need to override this.
   */
  protected onEmpty(): Partial<TState> {
    return {};
  }

  /**
   * Hook invoked when the coordinator submits a main query this client built,
   * and on an empty round. Rows clients issue their side-channel count query
   * here. Not invoked for queries built only to be analyzed, for custom queries,
   * or for updates answered from a pre-aggregated table.
   */
  protected afterQueryBuilt(_ctx: QueryContext<TInputs>): void {}

  /**
   * The side-channel COUNT query for the given context, if this client issues
   * one (rows clients with `rowCount: 'query'`); `null` by default. Used by
   * `previewQuery`; specializations that issue it reuse it from
   * `afterQueryBuilt`.
   */
  protected buildCountQuery(_ctx: QueryContext<TInputs>): MosaicQuery | null {
    return null;
  }

  /**
   * True while `previewQuery` is building. `buildQuery` must not record
   * build-time state its result handling depends on (the histogram's bin
   * spec) or emit one-time diagnostics while previewing.
   */
  protected get previewing(): boolean {
    return this.#previewing;
  }

  /**
   * Hook invoked at the start of `refetch()`, before the forced re-query.
   * Lets a specialization invalidate any query-derived memo so an explicit
   * refetch re-runs work it would otherwise skip when the predicate is
   * unchanged (the underlying data may have changed). Default no-op.
   */
  protected onRefetch(): void {}

  /** Register cleanup that runs once on `destroy()`. */
  protected onDestroy(dispose: () => void): void {
    this.#teardown.push(dispose);
  }

  /**
   * True once the clause sourced by `specId` is present in the `filterBy`
   * selection AND keyed (via its `clients` set) to this client's MosaicClient —
   * i.e. the crossfilter context is self-excluding this client's own selection,
   * so the client is not filtered by it. False while a surviving clause is still
   * keyed to a prior, now-unmounted client (the state right after an
   * unmount/remount adopt, before the re-key lands on the composed value).
   */
  #isClauseSelfExcluded(specId: string): boolean {
    const filterBy = this.options.filterBy;
    if (!filterBy) {
      return false;
    }
    for (const clause of filterBy.clauses) {
      const source = clause.source as { id?: unknown };
      if (source.id === specId) {
        return clause.clients?.has(this.#client) ?? false;
      }
    }
    return false;
  }

  /**
   * Re-query this client exactly once, the moment its own FilterSet clause is
   * confirmed self-excluded for this client in the `filterBy` selection.
   *
   * A freshly-mounted client that adopts a surviving spec re-keys that spec's
   * clause to itself for crossfilter self-exclusion, but the re-keyed `clients`
   * set only reaches the composed `filterBy` selection's published value one
   * event-dispatch later — after this client has already issued its first query
   * against the stale clause (still keyed to the prior, now-destroyed client).
   * Because a client is never re-queried for a change to its OWN clause, that
   * stale first query would otherwise stay on screen: self-exclusion matches no
   * live client, so the client filters itself down to just its own selection.
   *
   * Checking the actual self-exclusion condition (rather than refetching on the
   * first event or after a fixed delay) is what makes this robust across the
   * differing dispatch orderings of different composed contexts. The listener
   * is one-shot and idempotent, uses no timers, detaches the moment it fires,
   * and is torn down on destroy; a synchronous check first handles the case
   * where the re-key already landed before the listener was attached. A no-op
   * without a `filterBy` selection or on an already-destroyed client.
   */
  protected requeryOnSelfExclusion(specId: string): void {
    const filterBy = this.options.filterBy;
    if (!filterBy || this.#destroyed) {
      return;
    }
    let done = false;
    const settle = (): void => {
      if (done || this.#destroyed) {
        return;
      }
      if (!this.#isClauseSelfExcluded(specId)) {
        return;
      }
      done = true;
      filterBy.removeEventListener('value', settle);
      void this.refetch();
    };
    filterBy.addEventListener('value', settle);
    this.onDestroy(() => {
      done = true;
      filterBy.removeEventListener('value', settle);
    });
    // Catch the case where the re-key already landed before this listener.
    settle();
  }

  protected patchState(partial: Partial<TState>): void {
    this.store.setState((prev) => ({ ...prev, ...partial }));
  }

  /**
   * Resolve the query source to its base query. Table-name and
   * table-reference sources become `SELECT * FROM <table>` with WHERE/HAVING
   * applied by the client (a `TableRefNode` renders its qualified name,
   * `"main"."events"`); factory sources receive the context and own
   * predicate placement.
   */
  protected resolveBase(ctx: QueryContext<TInputs>): SelectQuery {
    const source = this.#querySource;
    if (typeof source === 'function') {
      const use = this.#predicateUse;
      if (use === null) {
        return source(ctx);
      }
      return source(trackPredicateReads(ctx, use));
    }
    const query = Query.from(source).select('*');
    query.where(ctx.where);
    query.having(ctx.having);
    return query;
  }

  protected createContext(where: FilterExpr): QueryContext<TInputs> {
    return {
      where,
      having: this.#resolveHaving(),
      inputs: this.inputs,
    };
  }

  /** Context for the current filter state, outside a coordinator callback. */
  protected currentContext(): QueryContext<TInputs> {
    return this.createContext(this.#currentWhere());
  }

  /** True when a non-empty `skipSources` set is in effect. */
  #skipping(): boolean {
    const skip = this.options.skipSources;
    return skip !== undefined && skip.size > 0;
  }

  /**
   * The Selection this client observes for `selection`: the Selection itself,
   * or — when `skipSources` is non-empty — a derived Selection that never
   * carries a skipped clause. The derivation is detached on `destroy()`.
   */
  #project(selection: Selection | undefined): Selection | undefined {
    if (!selection || !this.#skipping()) {
      return selection;
    }
    const projected = createSkipProjectedSelection(selection, this.options.skipSources!);
    this.#teardown.push(projected.destroy);
    return projected.selection;
  }

  /**
   * Resolve the WHERE predicate for a client-initiated query. `noSkip`
   * bypasses the active-clause short-circuit (which exists to elide
   * redundant selection updates) while still excluding this client's own
   * clauses in cross-filtering contexts.
   */
  #currentWhere(): FilterExpr {
    return this.#filterBy?.predicate(this.#client, true) ?? [];
  }

  /**
   * Build the main query upstream asked for. It passes the filter it resolved,
   * or none (`undefined`; `null` is treated alike) in two cases:
   *
   * - `requestQuery()` while the active clause cross-filters this client, so
   *   the predicate short-circuits. The query still needs the other clauses.
   * - The pre-aggregation optimizer reading the query without its filter, to
   *   see where the filter applies. Filters added here would look like part of
   *   the query, and the optimizer would give up on the client. This query is
   *   never submitted.
   */
  #materialize(filter: FilterExpr | null | undefined): MosaicQuery | string | null {
    const requested = this.#requesting;
    this.#requesting = false;
    const filtered = filter !== undefined && filter !== null;
    if (!filtered && !requested) {
      const unfiltered = this.buildQuery(this.createContext([]));
      return unfiltered === null || typeof unfiltered === 'string'
        ? unfiltered
        : freezeQueryParams(unfiltered);
    }
    const ctx = this.createContext(filtered ? filter : this.#currentWhere());
    const query = this.#buildTracked(ctx);
    if (query === null) {
      // No query issued this round: `lastQuery` is explicitly `null` rather
      // than left as whatever the prior query was, since a stale SQL string
      // would misrepresent the current (empty, unqueried) state. The empty
      // payload is the current state, so any still in-flight request is now
      // superseded and its late result must not replace it.
      this.#nextRequestId();
      this.#lastBuilt = null;
      this.patchState({
        inputs: this.inputs,
        lastQuery: null,
        status: 'success',
        error: null,
        settled: { inputs: this.inputs, query: null },
        ...this.onEmpty(),
      });
      this.afterQueryBuilt(ctx);
      return null;
    }
    const sql = String(query);
    // The optimizer also passes filters to analyze the query, so nothing else
    // happens until the coordinator submits this one (see `#onPending`).
    const built = {
      sql,
      ctx,
      hadEntry: this.#preaggregationEntry() !== undefined,
    };
    this.#lastBuilt = built;
    queueMicrotask(() => {
      if (this.#lastBuilt === built) {
        this.#lastBuilt = null;
      }
    });
    if (typeof query === 'string') {
      return query;
    }
    // The coordinator renders the query again when it sends, consolidates,
    // caches or reports it; freezing its Params keeps all of those at `sql`.
    return freezeQueryParams(query);
  }

  /**
   * `buildQuery` for a main query the coordinator asked for, recording — in
   * development, until the warning has fired once — whether the user query
   * factory read the predicates it was handed (see `#warnIgnoredPredicates`).
   *
   * Tracking wraps only the context handed to the user factory (in
   * `resolveBase`), not the one handed to `buildQuery`: specializations
   * spread and re-derive the context, which would count as reads and hide a
   * factory that drops them. A table-name or table-reference source never
   * warns — the client applies both predicates itself.
   */
  #buildTracked(ctx: QueryContext<TInputs>): MosaicQuery | string | null {
    if (this.#warnedIgnoredPredicates || !isDevelopment()) {
      return this.buildQuery(ctx);
    }
    const use: PredicateUse = {
      whereActive: false,
      whereRead: false,
      havingActive: false,
      havingRead: false,
    };
    this.#predicateUse = use;
    let query: MosaicQuery | string | null;
    try {
      query = this.buildQuery(ctx);
    } finally {
      this.#predicateUse = null;
    }
    this.#warnIgnoredPredicates(use);
    return query;
  }

  /**
   * Development-only, once per client: warn when the user query factory was
   * handed an active WHERE or HAVING predicate and never read it, so the
   * query it built silently drops a filter. Reads are recorded by property
   * access, so destructuring or spreading the context counts as a read
   * (never a false positive, at the cost of missing a factory that
   * destructures and then drops a predicate). Empty predicates (`[]`, the
   * unfiltered and self-excluded cases) never warn.
   */
  #warnIgnoredPredicates(use: PredicateUse): void {
    const ignored: Array<string> = [];
    if (use.whereActive && !use.whereRead) {
      ignored.push('`ctx.where` (filterBy)');
    }
    if (use.havingActive && !use.havingRead) {
      ignored.push('`ctx.having` (havingBy)');
    }
    if (ignored.length === 0) {
      return;
    }
    this.#warnedIgnoredPredicates = true;
    const message =
      `[mosaic-core] A data client's query factory never read ${ignored.join(' or ')} ` +
      'while it carried an active predicate, so the query ignores that filter. ' +
      'Pass it to `.where(...)` / `.having(...)` — or read it (`void ctx.where`) ' +
      'if dropping it is intentional. Development-only; warned once per client.';
    if (this.#meta === undefined) {
      console.warn(message);
      return;
    }
    console.warn(message, { meta: this.#meta });
  }

  /**
   * Attribute an upstream `queryPending` call.
   *
   * Upstream marks a client pending right before each request it issues, and
   * once more at the start of every selection update it can answer from a
   * pre-aggregated table, before it waits for the table to build. That first
   * call has no response of its own, and the update may end without issuing
   * anything (a newer request replaces it). It does supersede the requests
   * before it: the selection has changed.
   *
   * A call that follows a build carries the client's own query, which reads the
   * latest state, so it always becomes the current request. Any other call
   * belongs to a table update. The update's queries answer the state it started
   * from, so they share its id: an inputs or Param change made in the meantime
   * supersedes them.
   */
  #onPending(): void {
    this.#confirmPending();
    const built = this.#takeSubmittedBuild();
    let origin: RequestOrigin<TInputs>;
    let update: TableUpdate<TInputs> | null = null;
    if (built !== null) {
      this.#tableUpdate = null;
      const { sql, ctx } = built;
      origin = { id: this.#nextRequestId(), sql, inputs: ctx.inputs };
      this.patchState({ inputs: ctx.inputs, lastQuery: sql } as Partial<TState>);
      this.afterQueryBuilt(ctx);
    } else {
      if (this.#tableUpdate === null || this.#tableUpdate.reading) {
        this.#tableUpdate = this.#startTableUpdate();
      }
      update = this.#tableUpdate;
      origin = { id: update.id, sql: null, inputs: update.inputs };
    }
    this.#pendingCall = {
      ...origin,
      update,
      buildTableQuery: this.#tableQueryBuilder(),
      tableQuery: update?.buildTableQuery?.() ?? null,
      delivery: this.#latestDelivery(),
      connection: this.#connection(),
    };
    if (origin.id === this.#latestRequest || this.#isOutdatedTable()) {
      this.patchState({ status: 'pending' } as Partial<TState>);
    }
  }

  /**
   * Settle whether the last `queryPending` call came with a request, and queue
   * the request if so.
   *
   * `Coordinator.updateClient` replaces the client's latest delivery in the
   * same run as the call; nothing else does. Every later event of this client
   * runs this first, so the answer is always read before it can change again.
   */
  #confirmPending(): void {
    const call = this.#pendingCall;
    if (call === null) {
      return;
    }
    this.#pendingCall = null;
    const { id, sql, inputs, update, buildTableQuery, tableQuery, connection } = call;
    if (connection !== this.#connection()) {
      // The client has been disconnected since; nothing will answer the call.
      this.#tableUpdate = null;
      return;
    }
    if (this.#latestDelivery() === call.delivery) {
      // The coordinator announced a table update.
      if (update !== null) {
        // It replaces one announced before it, and may have another table.
        update.buildTableQuery = buildTableQuery;
        return;
      }
      // Someone else built the client's query just before the announcement.
      this.#tableUpdate = {
        id,
        inputs,
        buildTableQuery,
        reading: false,
      };
      return;
    }
    const reader = update?.buildTableQuery ? update : null;
    if (reader === null) {
      // The client's own query, or one from outside it (`Coordinator.updateClient`).
      this.#tableUpdate = null;
    } else {
      reader.reading = true;
    }
    this.#inflight.push({ id, sql, inputs, update: reader, tableQuery, connection });
  }

  /**
   * Remove and return the request the coordinator is answering: the oldest one
   * issued on the current connection. Requests from an earlier connection are
   * never answered, even after the client reconnects.
   */
  #takeAnswered(): InflightRequest<TInputs> | undefined {
    this.#confirmPending();
    const connection = this.#connection();
    this.#inflight = this.#inflight.filter((request) => request.connection === connection);
    return this.#inflight.shift();
  }

  /** Start a table update, already superseded if its table is out of date. */
  #startTableUpdate(): TableUpdate<TInputs> {
    const update = {
      id: this.#nextRequestId(),
      inputs: this.inputs,
      buildTableQuery: null,
      reading: false,
    };
    if (this.#isOutdatedTable()) {
      // The coalesced query stays the one the store waits on.
      this.#nextRequestId();
    }
    return update;
  }

  /**
   * How the coordinator will query the client's table for the selection update
   * it is announcing. It keeps the entry and the active clause of that moment,
   * and so does this; the table is the one the entry has when it is called.
   */
  #tableQueryBuilder(): TableQueryBuilder | null {
    const entry = this.#preaggregationEntry();
    const active = this.#client.filterBy?.active;
    if (!entry || !('query' in entry) || !active) {
      return null;
    }
    return () => entry.query(active);
  }

  /**
   * Whether a failed request was the update's query on its table, not a custom
   * query issued meanwhile (`Coordinator.updateClient`).
   */
  #isTableQuery(sql: string, tableQuery: MosaicQuery | null | undefined): boolean {
    if (!tableQuery) {
      return false;
    }
    // Rendered as the coordinator does for the error: a query its SQL dialect
    // cannot express was never sent, and is reported in the default dialect.
    let expected: string | undefined;
    try {
      expected = this.#client.coordinator?.manager.sql(tableQuery);
    } catch {
      expected = String(tableQuery);
    }
    return expected === sql;
  }

  /** Whether the client's table predates its latest inputs or Params. */
  #isOutdatedTable(): boolean {
    const entry = this.#preaggregationEntry();
    return !!entry && 'query' in entry && entry === this.#outdatedEntry;
  }

  /**
   * Take the query built in this run, if the coordinator is submitting it. The
   * pre-aggregation optimizer also builds the client's query, to analyze it,
   * exactly when it holds no entry for the client, and then creates one.
   */
  #takeSubmittedBuild(): BuiltQuery<TInputs> | null {
    const built = this.#lastBuilt;
    this.#lastBuilt = null;
    if (built === null) {
      return null;
    }
    const analyzed = !built.hadEntry && this.#preaggregationEntry() !== undefined;
    return analyzed ? null : built;
  }

  /** The coordinator's pre-aggregation entry for this client; `undefined` without one. */
  #preaggregationEntry() {
    return this.#client.coordinator?.preaggregator.entries.get(this.#client);
  }

  /**
   * The coordinator's latest delivery to this client. Upstream keeps it in a
   * private field, read here (never written) because the client hooks do not
   * say whether a `queryPending` call has a request behind it. Re-check both
   * private reads when bumping the Mosaic peer range. Without the field, no
   * request is tracked: answers still show, in the order they arrive, but older
   * ones are not dropped.
   */
  #latestDelivery(): Promise<unknown> | undefined {
    return this.#client.coordinator?.['lastUpdate']?.get(this.#client);
  }

  /** Identifies the client's current coordinator connection (upstream-private). */
  #connection(): unknown {
    return this.#client.coordinator?.['connections']?.get(this.#client);
  }

  /**
   * Mint the next request id and make it the one the store waits on. Every
   * request issued earlier is superseded from this point.
   */
  #nextRequestId(): number {
    this.#requestSeq += 1;
    this.#latestRequest = this.#requestSeq;
    return this.#requestSeq;
  }

  /**
   * Current-request guarantee: a completed main-query request may only write
   * `status`/data (and its provenance, `settled`) to the store when it is the
   * request the store is waiting on.
   * A response for a request that has since been superseded — by a newer
   * `filterBy`/`havingBy`/Param-driven query, `setInputs`, `refetch()`, or an
   * empty round — is dropped, so the store never advertises `'success'` (or
   * `'error'`) against inputs that a still-pending request will answer.
   *
   * The upstream hooks (`queryPending`/`queryResult`/`queryError`) carry no
   * request identity. `Coordinator.updateClient` delivers a client's results
   * and errors in the order it issued them, one per request, so the oldest
   * in-flight request is the one being answered.
   *
   * Returns true when the settled request is the current one. Also returns
   * true when no in-flight request is known (nothing to compare against), so
   * an unexpected completion is surfaced rather than swallowed.
   */
  #settle(request: { id: number } | undefined): boolean {
    if (!request) {
      return true;
    }
    return request.id === this.#latestRequest;
  }

  /**
   * The HAVING predicate, without this client's own clauses in cross-filtering
   * contexts. Like `#currentWhere`, it does not short-circuit when one of them
   * is active: the query still needs the other clauses.
   */
  #resolveHaving(): FilterExpr {
    return this.#havingBy?.predicate(this.#client, true) ?? [];
  }

  #wireParams(): void {
    const params = this.options.params;
    if (!params) {
      return;
    }
    for (const param of Object.values(params)) {
      const listener = () => {
        if (this.#destroyed) {
          return;
        }
        this.#requestCoalescedUpdate();
      };
      param.addEventListener('value', listener);
      this.onDestroy(() => param.removeEventListener('value', listener));
    }
  }

  /**
   * Re-query a coalesced `filterBy` (see `#coalesceFilterBy`) through the
   * same batch as Params, `havingBy` and `setInputs`, so a clause change and
   * a Param change made in the same tick — in either order — build one query
   * with both, where upstream `Coordinator.updateSelection` would query at
   * once for the clause and again a beat later for the Param.
   *
   * Only wired for clients whose pre-aggregation is off, so leaving the
   * upstream path forgoes no optimization; a client that can pre-aggregate
   * keeps `updateSelection`, which is what feeds the optimizer.
   *
   * - cross-mode self-skip: no re-query when the clause that changed is this
   *   client's own (`predicate(client)` is `undefined`), as in
   *   `updateSelection` and `#wireHavingBy`. Skipping is safe because an own
   *   clause never participates in this client's own predicate, and clause
   *   re-keying only happens in `prepare`, which the initialization skip
   *   below and the first query cover;
   * - a disabled client records the request and runs it once re-enabled
   *   (via `#requestCoalescedUpdate` → upstream `requestQuery`), as
   *   `updateSelection` does.
   *
   * One deliberate difference: while the client is still initializing
   * (`prepare` pending), the change is not re-queried. Upstream waits for the
   * initial query and then queries again; here the initial query has not
   * been built yet and reads the latest clause list when it is, so the
   * second query would repeat it.
   */
  #wireFilterBy(): void {
    const filterBy = this.#filterBy;
    if (!filterBy || !this.#coalesceFilterBy) {
      return;
    }
    const listener = () => {
      if (this.#destroyed) {
        return;
      }
      if (filterBy.predicate(this.#client) === undefined) {
        return;
      }
      // A disabled client deliberately falls through even when uninitialized:
      // upstream `requestQuery` records the deferred request (`_request`) and
      // runs it once the client is enabled.
      if (this.#client.enabled && !this.#client.initialized) {
        return;
      }
      this.#requestCoalescedUpdate();
    };
    filterBy.addEventListener('value', listener);
    this.onDestroy(() => filterBy.removeEventListener('value', listener));
  }

  /**
   * Upstream coordinators only react to the `filterBy` selection; the
   * HAVING-routed selection is our extension, so its re-query wiring lives
   * here. Cross-mode self-skip mirrors `Coordinator.updateSelection`.
   *
   * When the same Selection is passed as both `filterBy` and `havingBy`,
   * the `filterBy` wiring (the coordinator's, or `#wireFilterBy`) already
   * re-queries on its activation and `#materialize` resolves the HAVING
   * predicate fresh on every query, so wiring a second listener would
   * double-query. Skip it.
   */
  #wireHavingBy(): void {
    const havingBy = this.#havingBy;
    if (!havingBy || havingBy === this.#filterBy) {
      return;
    }
    const listener = () => {
      if (this.#destroyed) {
        return;
      }
      if (havingBy.predicate(this.#client) === undefined) {
        return;
      }
      this.#requestCoalescedUpdate();
    };
    havingBy.addEventListener('value', listener);
    this.onDestroy(() => havingBy.removeEventListener('value', listener));
  }
}

/**
 * A copy of `ctx` whose `where`/`having` getters record reads into `use`,
 * after recording which of the two carry an active predicate.
 */
function trackPredicateReads<TInputs extends object>(
  ctx: QueryContext<TInputs>,
  use: PredicateUse,
): QueryContext<TInputs> {
  const { where, having, inputs } = ctx;
  if (isActivePredicate(where)) {
    use.whereActive = true;
  }
  if (isActivePredicate(having)) {
    use.havingActive = true;
  }
  return {
    get where() {
      use.whereRead = true;
      return where;
    },
    get having() {
      use.havingRead = true;
      return having;
    },
    inputs,
  };
}

/**
 * Whether a resolved predicate filters anything: an empty list, a nullish
 * entry, a literal `true` and blank SQL do not. A literal `false` does (an
 * `empty: true` Selection with no clauses resolves to `[FALSE]`).
 */
function isActivePredicate(expr: unknown): boolean {
  if (expr === null || expr === undefined || expr === true) {
    return false;
  }
  if (Array.isArray(expr)) {
    return expr.some(isActivePredicate);
  }
  if (expr === false) {
    return true;
  }
  return String(expr).trim() !== '';
}

/**
 * Provenance for a successful response: the settled request's own build
 * inputs and SQL. A completion with no known in-flight request (surfaced
 * rather than swallowed, see `#settle`) is attributed to the current inputs
 * with unknown SQL.
 */
function settledFrom<TInputs extends object>(
  request: InflightRequest<TInputs> | undefined,
  inputs: TInputs,
): DataClientSettled<TInputs> {
  if (!request) {
    return { inputs, query: null };
  }
  return { inputs: request.inputs, query: request.sql };
}
