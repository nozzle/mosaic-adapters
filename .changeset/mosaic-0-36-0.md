---
'@nozzleio/mosaic-core': minor
'@nozzleio/mosaic-tanstack-table-core': minor
'@nozzleio/mosaic-tanstack-react-table': minor
'@nozzleio/react-mosaic': minor
---

Support Mosaic 0.36.0. The `@uwdata/mosaic-core`, `@uwdata/mosaic-sql` and `@uwdata/vgplot` peer ranges are now `>=0.36.0 <1`, so apps must upgrade Mosaic to 0.36.0 alongside this release. Mosaic 0.36 uses `@duckdb/duckdb-wasm` 1.33.1-dev136.0 in the browser.

Mosaic 0.36 changes how the coordinator schedules queries and builds pre-aggregated tables. Data clients follow the new behavior:

- **Rapid selection changes.** For clients on Mosaic's own selection path (`filterStable` left on, or `coalesceFilterBy: false`), the coordinator keeps one selection update in flight and then queries only the newest value. Several writes in one tick now cost about two queries instead of one per write on a crossfilter Selection. While you drag a brush, the store can show the answer for an intermediate value before it goes back to `'pending'` for the newest one. The coordinator's `maxPendingUpdates` option raises the limit.
- **Errors arrive in request order.** When the newest query fails while an older one is still running, `status` becomes `'error'` once the older one has answered, not immediately.
- **Pre-aggregation failures are not errors.** If building or querying a pre-aggregated table fails, the coordinator rebuilds a table the server has dropped, or issues the client's own query. The store stays `'pending'` until one of them answers, and no longer passes through `'error'`.
- **Siblings keep their pre-aggregated tables.** A Param, `setInputs`, `refetch()` or `invalidate()` re-query no longer discards the pre-aggregated tables of other clients on the coordinator.
- **Disconnected clients hear nothing.** Destroying a client or calling `coordinator.clear()` cancels its queries, and the client gets neither a result nor an error.
- **`selection.pending('value')` no longer waits for queries.** It resolves once the Selection has delivered its value. To wait for data, watch the client's `status`.
- **Custom connectors must answer `preagg` requests.** For `{ type: 'preagg', sql }`, create a table from the SELECT and resolve to `{ reference }`, its name parts. Without it, clients fall back to their own queries. A `restConnector` needs a Mosaic data server of 0.36 or newer to pre-aggregate.

`VgPlotApi` (from `useVgPlot`) now includes vgplot's new `tableRef`.
