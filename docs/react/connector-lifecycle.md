# Connector lifecycle recipe

The library ships exactly one piece of connection plumbing: [`MosaicProvider`](./hooks.md#provider-setup), which provisions a coordinator to the hooks below it. It deliberately stops there. **Which** connector backs that coordinator (DuckDB-WASM, a remote HTTP socket, a REST endpoint), when to retry, and what a reconnect means for page state are all app policy — they differ per deployment, so they live in your app, not in a package.

This recipe is the shape that policy takes: an app-owned `ConnectorProvider` that constructs its own `Coordinator`, hands it to `MosaicProvider`, and exposes a stable **connection identity** that downstream providers key on so everything resets cleanly on a reconnect. The reference implementation is [`examples/react/nozzle-paa/src/connector.tsx`](../../examples/react/nozzle-paa/src/connector.tsx) (the provider) plus the bootstrap gate in [`src/App.tsx`](../../examples/react/nozzle-paa/src/App.tsx).

## The connector provider

Construct the coordinator explicitly — `new Coordinator(connector)`, never the global singleton — so every client hook resolves _this_ instance through context. Track a `connectionId` that changes whenever the connector is rebuilt; that id is the connection's identity, and it is what downstream state keys on.

```tsx
import { Coordinator, wasmConnector } from '@uwdata/mosaic-core';
import type { DuckDBWASMConnector } from '@uwdata/mosaic-core';
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

export interface ConnectorState {
  /** The app-owned coordinator; stable for the life of one connection. */
  coordinator: Coordinator;
  /** Changes whenever the connector is (re)created — key providers on this. */
  connectionId: number;
  /** Tear down the current connection and build a fresh one. */
  recreate: () => void;
}

const ConnectorContext = createContext<ConnectorState | null>(null);

/** One live connection: the coordinator plus the connector it owns. */
interface Connection {
  id: number;
  coordinator: Coordinator;
  connector: DuckDBWASMConnector;
}

/** Build a fresh coordinator wired to an in-browser DuckDB (WASM). */
function createConnection(id: number): Connection {
  // `wasmConnector()` is lazy: no Web Worker starts until the first query.
  const connector = wasmConnector();
  return { id, coordinator: new Coordinator(connector), connector };
}

/** Clear the coordinator, then terminate DuckDB — only if it started. */
function disposeConnection(connection: Connection): void {
  connection.coordinator.clear();

  const { connector } = connection;
  const loading = connector._loadPromise; // set on the first query
  if (loading === undefined) {
    return;
  }
  void loading
    .catch(() => undefined)
    .then(() => connector._db?.terminate())
    .catch((error: unknown) => {
      console.warn('Failed to terminate DuckDB-WASM.', error);
    });
}

/** Owns the app's coordinator instance and its connection identity. */
export function ConnectorProvider(props: { children: ReactNode }) {
  const [generation, setGeneration] = useState(0);
  const [connection, setConnection] = useState<Connection | null>(null);

  // One connection per generation, created and disposed by the same effect.
  // Disposal is deferred to a microtask so it runs after every other cleanup in
  // the same commit: the subtree using the connection always goes first.
  useEffect(() => {
    const next = createConnection(generation);
    // Deliberate: the connection must be created here so it has a matching
    // cleanup below (a `useMemo` connection would have none).
    // oxlint-disable-next-line react/set-state-in-effect
    setConnection(next);
    return () => {
      queueMicrotask(() => disposeConnection(next));
    };
  }, [generation]);

  const recreate = useCallback(() => {
    setGeneration((id) => id + 1);
  }, []);

  // Render nothing against a connection that is about to be disposed, so its
  // subtree unmounts before the coordinator clears.
  const current = connection !== null && connection.id === generation ? connection : null;

  const value = useMemo<ConnectorState | null>(
    () =>
      current === null
        ? null
        : { coordinator: current.coordinator, connectionId: current.id, recreate },
    [current, recreate],
  );

  if (value === null) {
    return null;
  }
  return <ConnectorContext.Provider value={value}>{props.children}</ConnectorContext.Provider>;
}

/** Read the current connector state; throws outside a ConnectorProvider. */
export function useConnector(): ConnectorState {
  const state = useContext(ConnectorContext);
  if (state === null) {
    throw new Error('useConnector must be used within a ConnectorProvider.');
  }
  return state;
}
```

`recreate()` bumps the generation. The provider stops rendering the old connection, so every consumer keyed on `connectionId` unmounts; the effect cleanup then disposes the old connection and the effect body builds a fresh one, which the remounted subtree picks up. That is the whole reconnect mechanism — remounting _is_ the teardown, and the effect cleanup releases what the remount cannot (the coordinator's queue and the DuckDB worker).

### Create the coordinator in an effect, not `useMemo`

A `Coordinator` over `wasmConnector()` owns a DuckDB-WASM **Web Worker** once it runs its first query. `useMemo` has no cleanup, so a memoized coordinator leaks that worker on every reconnect — and StrictMode's throwaway mount mints a second one in dev. Create the connection in an effect (or a ref managed by one) whose cleanup disposes it:

- **Clear the coordinator** with `coordinator.clear()`: rejects queued and pending queries, aborts in-flight connector queries (not `exec` statements), disconnects any straggling client, and drops the cache.
- **Terminate DuckDB only if it started.** `wasmConnector()` is lazy: it starts nothing until its first query, at which point it sets the public `_loadPromise` field. No `_loadPromise` means no worker, so there is nothing to terminate (the StrictMode throwaway connection is the usual case). Otherwise wait for `_loadPromise` to settle — it may still be starting, or have failed part-way — and call `_db?.terminate()`.

One limitation: upstream assigns `_db` only after DuckDB-WASM instantiation succeeds. A start that fails later (opening the database or connecting) still leaves `_db` set, so its worker is reclaimed; a start that fails _during_ instantiation leaves the worker unreachable from the connector, and `_db?.terminate()` cannot reclaim it. If that case matters to you, construct the `AsyncDuckDB` yourself and pass it in with `wasmConnector({ duckdb })`, so you hold the instance to terminate.

Until the effect has run there is no connection, so the provider renders nothing for that first pass; downstream code still sees a non-null coordinator from `useConnector()`.

### Where a remote connector slots in

`createConnection` / `disposeConnection` are the one place connector choice lives. Swapping DuckDB-WASM for a remote backend changes only those two functions — the provider contract (a `Coordinator` plus a `connectionId`) is unchanged. A remote connector has no worker to terminate, so disposal is just `coordinator.clear()`:

```ts
import { Coordinator, restConnector } from '@uwdata/mosaic-core';

interface Connection {
  id: number;
  coordinator: Coordinator;
}

function createConnection(id: number): Connection {
  // A remote DuckDB / data server over HTTP instead of in-browser WASM.
  return {
    id,
    coordinator: new Coordinator(restConnector({ uri: 'https://data.example.com/query' })),
  };
}

function disposeConnection(connection: Connection): void {
  connection.coordinator.clear();
}
```

If you write your own connector, it must also answer `preagg` requests, which Mosaic 0.36 uses to build pre-aggregated tables: for `{ type: 'preagg', sql }`, create a table from the SELECT in `sql` and resolve to `{ reference }`, the table's name parts (`['memory', 'mosaic', 'preagg_c92f']`). The same query should give the same table. Mosaic's own `wasmConnector` does this in the browser, and its `restConnector` passes the request on, so the data server must be 0.36 or newer too. A connector that rejects `preagg` requests still works: the coordinator logs a warning and falls back to each client's own query. To skip the attempt, construct the coordinator with `preagg: { enabled: false }`. See Mosaic's [connector reference](https://idl.uw.edu/mosaic/api/core/connectors.html).

Retry and reconnect are app policy layered on top: a remote backend that goes away is exactly the case `recreate()` exists for. Wire a health-check ping (or your own connector's error handling) to call `recreate()`, and the connection-identity keying below does the rest — the whole page rebuilds against a fresh coordinator. The library takes no stance on _when_ to retry (immediate, backoff, user-triggered "Reconnect" button); that decision is yours.

## Teardown order

Tear a connection down in this order:

1. **Clients** — disconnect every Mosaic client (unmount the hooks).
2. **Topology** — destroy the page topology (and any standalone FilterSets / compositions).
3. **`coordinator.clear()`** — cancel what is still queued or in flight and drop the cache.
4. **Terminate the worker** — `_db.terminate()`, only if DuckDB started.

Steps 3–4 come last because clearing a coordinator disconnects its clients and cancels their queries without telling them: a client still on screen would stay `'pending'`. The provider above enforces that by unmounting the subtree before disposing, and by deferring disposal to a microtask so it runs after every cleanup in the commit — including when the provider itself unmounts, where React runs cleanups parent-first.

Steps 1 and 2 run in the opposite order inside React: effect cleanups run **parent-first**, so a `useTopology` parent is destroyed while its children's clients are still connected, and an app cannot reorder that. It is safe because [topology teardown is silent](../core/selection-topology.md#teardown-is-silent) — owned contexts and FilterSets detach without publishing a clear, so the still-connected children issue no query on their way out.

## Gating and connection-identity keying

The connector provider owns only the coordinator identity. Readiness — the async data load — is layered on top via the [data loader](./data-loading.md), and the two combine into the app's single status gate. A small `Bootstrap` component derives `'connecting' | 'error' | 'ready'`, provides the coordinator through `MosaicProvider`, and **keys the downstream tree on `connectionId`**:

```tsx
import { MosaicProvider, MosaicTopologyProvider } from '@nozzleio/react-mosaic';

import { ConnectorProvider, useConnector } from './connector';
import { useDataLoad } from './data-loader';

function App() {
  // Own the coordinator lifecycle. Everything below resolves this explicit
  // coordinator (via MosaicProvider) instead of Mosaic's global.
  return (
    <ConnectorProvider>
      <Bootstrap />
    </ConnectorProvider>
  );
}

type BootstrapStatus = 'connecting' | 'error' | 'ready';

function Bootstrap() {
  const { coordinator, connectionId } = useConnector();
  const load = useDataLoad(coordinator, dataLoadConfig);
  const status: BootstrapStatus =
    load.error !== null ? 'error' : load.done ? 'ready' : 'connecting';

  return (
    <MosaicProvider coordinator={coordinator}>
      {/* Key on the connection identity: recreating the connector remounts the
          whole topology subtree, so it builds fresh Selections and no stale
          state survives against the new coordinator. */}
      <PageTopology key={connectionId} status={status} error={load.error} />
    </MosaicProvider>
  );
}
```

### Why key by connection identity

Selections, a filter set, and a [topology](./topology.md) are long-lived objects created inside React lifecycles and bound to _a_ coordinator's clients. When the connector is recreated, the old coordinator's clients are gone, but the Selection/topology instances that published clauses into them are not — they would keep pointing at a dead coordinator, publishing into nothing while the UI shows stale chips and ranges.

Keying the topology subtree on `connectionId` makes React unmount and remount it whenever the connection changes, so the page constructs fresh Selections against the fresh coordinator and no stale state leaks across a reconnect. This is the connection-scoped analogue of the identity-change teardown that [`useVgPlot`'s `deps`](./use-vg-plot.md#deps--rebuild-when-captured-identities-change) does for a single plot.

## The vgplot gotcha: bind plots to the provided coordinator

This one bit during the migration and is easy to miss. The bare `vg.plot(...)` namespace connects marks to Mosaic's **global** singleton coordinator. So a plot built with the bare namespace inside an app that owns an explicit coordinator publishes and queries on the _wrong_ coordinator — it silently ignores the one in `MosaicProvider`, and half the page queries a different (possibly unloaded) database.

Build the plot through the `api` that [`useVgPlot`](./use-vg-plot.md#the-api-factory-argument) passes its factory. It is the vgplot namespace bound (via upstream `createAPIContext`) to the same coordinator the data hooks resolve — `MosaicProvider`'s here — and it is typed, so no cast is needed:

```tsx
import { useVgPlot } from '@nozzleio/react-mosaic/vgplot';

function VolumePanel() {
  // `api` is bound to the coordinator from MosaicProvider, so the marks and the
  // brush interactor live on the SAME coordinator as the hooks.
  const attachPlot = useVgPlot(
    (api) =>
      api.plot(
        api.rectY(api.from(tableName, { filterBy: $context }), {
          x: api.bin('search_volume'),
          y: api.count(),
        }),
        api.intervalX({ as: $brush }),
      ),
    [$brush, $context],
  );

  return <div ref={attachPlot} />;
}
```

Things to keep straight:

- The coordinator binding is decided by the calls that read the API context: `plot(...)` connects all of the plot's marks to its context's coordinator, and the inputs (`menu`, `search`, `slider`, `table`, …) connect themselves. Interactors such as `intervalX` attach to the plot's marks and don't read a context, so a bare `vg.plot(api.rectY(...))` lands on the global coordinator while `api.plot(...)` doesn't. Using `api` for the whole plot keeps that straight. Call `api.*` as methods; a destructured `const { plot } = api` loses the binding.
- A recreated connection (new coordinator from the provider) rebuilds the plot against the live coordinator automatically — the resolved coordinator is an implicit `useVgPlot` dep, so `api` doesn't go in `deps`.
- In development, `useVgPlot` warns once when a plot's marks end up on a different coordinator than the one it resolved, so a stray bare-namespace plot is loud instead of silent.

The full reference — including in-place resize and syncing the brush overlay to external clears — is the volume-brush panel in [`examples/react/nozzle-paa/src/components/volume-brush-panel.tsx`](../../examples/react/nozzle-paa/src/components/volume-brush-panel.tsx).

## See also

- [React hooks](./hooks.md#provider-setup) — coordinator resolution order (`coordinator` option → `MosaicProvider` → global) and `useMosaicCoordinator`.
- [Data loading](./data-loading.md) — the readiness half of the gate: serializable source config, sequential exec, and per-table status.
- [useVgPlot](./use-vg-plot.md) — mounting sugar, the coordinator-bound `api` factory argument, and `deps`-driven rebuilds.
- [nozzle-paa](../../examples/react/nozzle-paa) — the wired reference (`src/connector.tsx`, `src/App.tsx`).
