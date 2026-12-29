# @nozzleio/mosaic-tanstack-table-core

## 0.19.0

### Minor Changes

- [`9cc98f5`](https://github.com/nozzle/mosaic-adapters/commit/9cc98f523eb19aa565fd57fbec8b344bde550073) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - **Breaking:** require Mosaic 0.37.0. The `@uwdata/mosaic-core`, `@uwdata/mosaic-sql` and `@uwdata/vgplot` peer ranges are now `>=0.37.0 <1`, so apps must upgrade Mosaic alongside this release.

  - **Wrong results after some filter changes are fixed in Mosaic.** A pre-aggregated table could keep old filters after `selection.reset()`, or when two sources changed a Selection in quick succession. If you set `filterStable: false` or batched writes only to avoid this, you can undo that.
  - **Data clients still pre-aggregate on Mosaic 0.37.** Earlier releases of this library accept Mosaic 0.37 too, but there most of their selection updates fall back to standard queries: correct, but slower.
  - **A Selection passed as both `filterBy` and `havingBy` no longer pre-aggregates.** The table kept the `HAVING` filter it was built with, so later changes could return wrong rows.
  - **A client's own `HAVING` filter no longer drops the others.** On a crossfilter Selection, a re-query made while the client's own clause was the active one left out every `havingBy` clause, not just its own.
  - **`lastQuery` and `rowCount: 'query'` follow issued queries.** Mosaic also builds a client's query only to analyze it, for example when a source is activated. That on its own no longer changes `lastQuery` or sends a COUNT query. Rows clients with `rowCount: 'query'` are no longer pre-aggregated unless you pass `filterStable: true`, because `totalRows` could leave out the active filter.
  - **Filters below an `ORDER BY … LIMIT` are safe with the default `filterStable`.** Mosaic now uses the standard query for them.
  - **Histogram bins can change slightly.** Mosaic now puts values on decimal bin edges in the right bin.

### Patch Changes

- Updated dependencies [[`9cc98f5`](https://github.com/nozzle/mosaic-adapters/commit/9cc98f523eb19aa565fd57fbec8b344bde550073), [`d343e5c`](https://github.com/nozzle/mosaic-adapters/commit/d343e5c5256786cccfe658d93145e078e1a520dc)]:
  - @nozzleio/mosaic-core@0.15.0

## 0.18.0

### Minor Changes

- [#331](https://github.com/nozzle/mosaic-adapters/pull/331) [`0ae533b`](https://github.com/nozzle/mosaic-adapters/commit/0ae533bf3b71241e0670724feb808557b688d31b) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Support Mosaic 0.36.0. The `@uwdata/mosaic-core`, `@uwdata/mosaic-sql` and `@uwdata/vgplot` peer ranges are now `>=0.36.0 <1`, so apps must upgrade Mosaic to 0.36.0 alongside this release. Mosaic 0.36 uses `@duckdb/duckdb-wasm` 1.33.1-dev136.0 in the browser.

  Mosaic 0.36 changes how the coordinator schedules queries and builds pre-aggregated tables. Data clients follow the new behavior:

  - **Rapid selection changes.** For clients on Mosaic's own selection path (`filterStable` left on, or `coalesceFilterBy: false`), the coordinator keeps one selection update in flight and then queries only the newest value. Several writes in one tick now cost about two queries instead of one per write on a crossfilter Selection. While you drag a brush, the store can show the answer for an intermediate value before it goes back to `'pending'` for the newest one. The coordinator's `maxPendingUpdates` option raises the limit.
  - **Errors arrive in request order.** When the newest query fails while an older one is still running, `status` becomes `'error'` once the older one has answered, not immediately.
  - **Pre-aggregation failures are not errors.** If building or querying a pre-aggregated table fails, the coordinator rebuilds a table the server has dropped, or issues the client's own query. The store stays `'pending'` until one of them answers, and no longer passes through `'error'`.
  - **Siblings keep their pre-aggregated tables.** A Param, `setInputs`, `refetch()` or `invalidate()` re-query no longer discards the pre-aggregated tables of other clients on the coordinator.
  - **Disconnected clients hear nothing.** Destroying a client or calling `coordinator.clear()` cancels its queries, and the client gets neither a result nor an error.
  - **`selection.pending('value')` no longer waits for queries.** It resolves once the Selection has delivered its value. To wait for data, watch the client's `status`.
  - **Custom connectors must answer `preagg` requests.** For `{ type: 'preagg', sql }`, create a table from the SELECT and resolve to `{ reference }`, its name parts. Without it, clients fall back to their own queries. A `restConnector` needs a Mosaic data server of 0.36 or newer to pre-aggregate.

  `VgPlotApi` (from `useVgPlot`) now includes vgplot's new `tableRef`.

### Patch Changes

- [#335](https://github.com/nozzle/mosaic-adapters/pull/335) [`40e5ef2`](https://github.com/nozzle/mosaic-adapters/commit/40e5ef2eab31f682f4f77c9bec51a94a0287499b) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Update the TanStack Store runtime dependencies to the versions TanStack Table 9.3.8 uses: `@tanstack/store` `^0.11.3` in `@nozzleio/mosaic-core` and `@tanstack/react-store` `^0.11.4` in `@nozzleio/react-mosaic`.

  Packages are now built with TypeScript 7.1 and tsdown 0.23.11. Declaration files no longer reference source maps that were never published. Public APIs and peer dependency ranges are unchanged.

- Updated dependencies [[`40e5ef2`](https://github.com/nozzle/mosaic-adapters/commit/40e5ef2eab31f682f4f77c9bec51a94a0287499b), [`0ae533b`](https://github.com/nozzle/mosaic-adapters/commit/0ae533bf3b71241e0670724feb808557b688d31b), [`9dc574c`](https://github.com/nozzle/mosaic-adapters/commit/9dc574c0400347ad07949bbea68628dfebe76905), [`bd33bed`](https://github.com/nozzle/mosaic-adapters/commit/bd33bedaa130769487ca74ce8a34499fe757c086)]:
  - @nozzleio/mosaic-core@0.14.0

## 0.17.0

### Minor Changes

- [#321](https://github.com/nozzle/mosaic-adapters/pull/321) [`509332d`](https://github.com/nozzle/mosaic-adapters/commit/509332dc90e2ff7add5134187c70de346d0bd386) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Support Mosaic 0.35.0. The `@uwdata/mosaic-core`, `@uwdata/mosaic-sql` and `@uwdata/vgplot` peer ranges are now `>=0.35.0 <1`, so apps must upgrade Mosaic to 0.35.0 alongside this release. Mosaic 0.35 moves its in-browser connector to DuckDB 2.0 (`@duckdb/duckdb-wasm` 1.33.1-dev114.0).

  - Array-column text operators (`columnType: 'array'`) now render their element test with DuckDB's `lambda x: …` syntax, e.g. `len(list_filter("tags", lambda x: x ILIKE '%beta%' ESCAPE '\')) > 0`. DuckDB 2.0 rejects the old `x -> …` arrow by default, so the previous SQL failed with a Binder Error. The `lambda` keyword needs DuckDB 1.3 or newer, which matters only if you run these predicates on your own (server-side) DuckDB.
  - Composite-key membership subqueries (`buildSubqueryClauseParts` / `subqueryFilterKind` with several columns) follow DuckDB 2.0's standard SQL row comparison: a row that differs from every subquery tuple in a column where neither side is NULL now tests false instead of unknown, so `negate: true` keeps it. That covers both sides. A row whose own key holds a NULL (`(NULL, 'z')` against `(1, 'x')`) was always dropped by `negate: true` before and is now kept, and a NULL in a subquery tuple no longer makes every non-matching row unknown. Negated composite membership can therefore return more rows than before. The predicate SQL is unchanged; the membership docs describe the new rules.

### Patch Changes

- [#322](https://github.com/nozzle/mosaic-adapters/pull/322) [`e4efde6`](https://github.com/nozzle/mosaic-adapters/commit/e4efde6b0305736fe7a04a6dbe28db0116079e27) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Refresh development dependencies and the build toolchain: TanStack Table 9.3.1, React 19.3.1, tsdown 0.23.4, Vite 8.3.5, Vitest 5.0.5, Playwright 1.64.1, oxlint 1.90.0, oxfmt 0.75.0 and publint 0.3.25. Packages are now built with tsdown 0.23.4. Public APIs and peer dependency ranges are unchanged.
- Updated dependencies [[`e4efde6`](https://github.com/nozzle/mosaic-adapters/commit/e4efde6b0305736fe7a04a6dbe28db0116079e27), [`509332d`](https://github.com/nozzle/mosaic-adapters/commit/509332dc90e2ff7add5134187c70de346d0bd386)]:
  - @nozzleio/mosaic-core@0.13.0

## 0.16.0

### Minor Changes

- [#313](https://github.com/nozzle/mosaic-adapters/pull/313) [`bc080d6`](https://github.com/nozzle/mosaic-adapters/commit/bc080d62bb336cc4353b98b516558dba73128839) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Support Mosaic 0.34.3. The `@uwdata/mosaic-core`, `@uwdata/mosaic-sql` and `@uwdata/vgplot` peer ranges are now `>=0.34.3 <1`, so apps must upgrade Mosaic to 0.34.3 alongside this release.

  - Multi-column point clauses use Mosaic's new tuple form. Row selections published by the rows client, and `points` FilterSet specs with a `{ columns, tuples }` value, now render `("a", "b") IN (("x", 1), ("y", 2))` instead of an `OR` of per-row `IS NOT DISTINCT FROM` conjunctions. Tuples that contain `NULL` are still matched explicitly, so the selected rows are unchanged.
  - `coordinator.clear()` now also aborts in-flight connector queries (not `exec` statements), so a refetch after a clear sends a fresh request instead of joining the aborted one. A client whose current query is cleared still stays `'pending'` without an error.
  - `selectStarExclude` still quotes an excluded column literally named `*` (`EXCLUDE ("*")`). mosaic-sql 0.34 would render it as the bare wildcard, so the helper now passes that entry as a custom node.

- [#314](https://github.com/nozzle/mosaic-adapters/pull/314) [`afaf53f`](https://github.com/nozzle/mosaic-adapters/commit/afaf53ffe18867018572e0485044e4f938fee8a5) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Require stable TanStack Table v9. The `@tanstack/table-core` peer range (for `@nozzleio/mosaic-tanstack-table-core`) and the `@tanstack/react-table` peer range (for `@nozzleio/mosaic-tanstack-react-table`) are now `^9.0.0` instead of `^9.0.0-beta.34`, so v9 beta releases no longer satisfy them. TanStack Table v9 is the npm `latest` release, so install it without the `@beta` tag.

### Patch Changes

- Updated dependencies [[`bc080d6`](https://github.com/nozzle/mosaic-adapters/commit/bc080d62bb336cc4353b98b516558dba73128839)]:
  - @nozzleio/mosaic-core@0.12.0

## 0.15.0

### Minor Changes

- [#308](https://github.com/nozzle/mosaic-adapters/pull/308) [`6e3387c`](https://github.com/nozzle/mosaic-adapters/commit/6e3387c4d6554bde8f6fada9f8358b100d0d1484) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Support Mosaic 0.33.0. The `@uwdata/mosaic-core`, `@uwdata/mosaic-sql` and `@uwdata/vgplot` peer ranges are now `>=0.33.0 <1`, so apps must upgrade Mosaic to 0.33 alongside this release.

  - `createTypedAccess` now builds its `TRY_CAST` with mosaic-sql's `tryCast()`, and `selectStarExclude` builds its clause with mosaic-sql's `star(null, { exclude })`. Both render the same SQL as before, and both exports keep their signatures.
  - `selectStarExclude` now emits a real star node instead of an opaque SQL fragment, so Mosaic's pre-aggregation can follow it. Previously, a client reading through a `* EXCLUDE` subquery or CTE always used the standard query path. One shape now needs care: a filtered subquery or CTE with `ORDER BY … LIMIT` under an outer aggregate. Mosaic's optimizer lifts the active filter out of that subquery, and filtering does not commute with a top-k, so the result is wrong. This already applies to plain `select('*')` queries. Pass `filterStable: false` on clients with that shape; the rows client docs describe it under "Nested top-k".
  - The `filterStable` warning now also reports `SELECT DISTINCT ON` (new in mosaic-sql 0.33) as a filter-unstable shape.

### Patch Changes

- Updated dependencies [[`6e3387c`](https://github.com/nozzle/mosaic-adapters/commit/6e3387c4d6554bde8f6fada9f8358b100d0d1484)]:
  - @nozzleio/mosaic-core@0.11.0

## 0.14.1

### Patch Changes

- Updated dependencies [[`12348ac`](https://github.com/nozzle/mosaic-adapters/commit/12348ac09b9feb4bd04c15f5738b5736dc1112c6)]:
  - @nozzleio/mosaic-core@0.10.1

## 0.14.0

### Minor Changes

- [#288](https://github.com/nozzle/mosaic-adapters/pull/288) [`95ba3e1`](https://github.com/nozzle/mosaic-adapters/commit/95ba3e1ae10725051e5a34fe681ed46217d04529) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Expose the rows client's row selection as state, and let the TanStack Table filter bridge be conditional or keep its filters applied after teardown.

  - `RowsClientState` gains `selected`: the currently published row-selection tuples (aligned to `publish.select.columns`), `[]` when nothing is selected. It follows every change, including `selectRows`, `setSelectedValues`, persisted/FilterSet hydration, external clears and the destroy-time clear. It only notifies subscribers when the value actually changes.
  - `setSelectedValues` now accepts readonly tuples, so `state.selected` can be replayed directly. The tuples are copied, not held.
  - `FilterBridge.destroy()` accepts an optional `{ retainSpecs: true }` (new `FilterBridgeDestroyOptions` type) to leave every managed spec in the set instead of removing it. The default is unchanged: destroy removes the specs the bridge wrote.
  - `useTanStackTableFilterBridge` accepts `set: undefined`, which makes the bridge inert (no bridge, no publishing, no `onExternalChange`). Switching a set to `undefined` tears the bridge down like an unmount. The new `retainSpecsOnUnmount` option (default `false`) keeps the managed specs in the set on teardown.

### Patch Changes

- [#274](https://github.com/nozzle/mosaic-adapters/pull/274) [`4810a46`](https://github.com/nozzle/mosaic-adapters/commit/4810a46e410c6885b63d53395a1c3990e642b115) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Facet client `search` now matches `%`, `_` and `\` literally, like upstream's `clauseMatch` 'contains' mode. The search text is escaped and the `ILIKE` uses `ESCAPE '\'`, so searching `0%` no longer matches `1000`. The `clampPagination` JSDoc now shows applying it to the pagination state in an effect after the total settles, not during render.
- Updated dependencies [[`e1c1f3d`](https://github.com/nozzle/mosaic-adapters/commit/e1c1f3df9537098d92b0901e016d8423d6b898cb), [`a357023`](https://github.com/nozzle/mosaic-adapters/commit/a3570237be6e5c00b49beedfae40226217650f8f), [`3c35f1e`](https://github.com/nozzle/mosaic-adapters/commit/3c35f1e9dcc67aeb5eab41ddb93d9c49d4bc1756), [`c71dc46`](https://github.com/nozzle/mosaic-adapters/commit/c71dc463512416c18ad9b70eda1da1959e27cf74), [`7ad8964`](https://github.com/nozzle/mosaic-adapters/commit/7ad89646d7f771b11c3e9d0e0e00d6581e50b32e), [`4810a46`](https://github.com/nozzle/mosaic-adapters/commit/4810a46e410c6885b63d53395a1c3990e642b115), [`4ad2f5d`](https://github.com/nozzle/mosaic-adapters/commit/4ad2f5df1674bf1709523ce46dc957519ef23714), [`ec34218`](https://github.com/nozzle/mosaic-adapters/commit/ec34218a96fb713777979df61225a61586d00b9c), [`27fe544`](https://github.com/nozzle/mosaic-adapters/commit/27fe544138b29c4a7323eddc3f2b0410fe02ae3f), [`9799aaa`](https://github.com/nozzle/mosaic-adapters/commit/9799aaa3e3df1557e6256acb7fcebae76a2d5f2a), [`4df81ea`](https://github.com/nozzle/mosaic-adapters/commit/4df81eaef7b43cd10b9d55671836f401d38c4a0a), [`6608afc`](https://github.com/nozzle/mosaic-adapters/commit/6608afc216a75604ab15cfd341a860f395e9ca87), [`974f5d7`](https://github.com/nozzle/mosaic-adapters/commit/974f5d79baed078d5afbfb0f5573f5c3bee6f8d6), [`e1277e1`](https://github.com/nozzle/mosaic-adapters/commit/e1277e1ec168fb5ea0bb7059efe6ec255725b9de), [`95ba3e1`](https://github.com/nozzle/mosaic-adapters/commit/95ba3e1ae10725051e5a34fe681ed46217d04529), [`9c5a5ee`](https://github.com/nozzle/mosaic-adapters/commit/9c5a5eea7fce13b4e0f125e93645deea24283e72), [`9c5a5ee`](https://github.com/nozzle/mosaic-adapters/commit/9c5a5eea7fce13b4e0f125e93645deea24283e72), [`5f066c8`](https://github.com/nozzle/mosaic-adapters/commit/5f066c8eddc855d1ffec27cd427f8e58237545f1), [`15f1cd3`](https://github.com/nozzle/mosaic-adapters/commit/15f1cd3e0a3f632c66cce24e903882f32d950586), [`5067e8a`](https://github.com/nozzle/mosaic-adapters/commit/5067e8af5a9b82698a90bfd6a2938fd2370e1138)]:
  - @nozzleio/mosaic-core@0.10.0

## 0.13.1

### Patch Changes

- Updated dependencies [[`0fb10fc`](https://github.com/nozzle/mosaic-adapters/commit/0fb10fcc1f26795763b9e00fea97943ed69c66e9)]:
  - @nozzleio/mosaic-core@0.9.1

## 0.13.0

### Minor Changes

- [#241](https://github.com/nozzle/mosaic-adapters/pull/241) [`6bdf67f`](https://github.com/nozzle/mosaic-adapters/commit/6bdf67fd6ce2de5f527802c62d60c00a40221532) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - **BREAKING — require `@uwdata/mosaic-core` and `@uwdata/mosaic-sql` `>=0.32.0 <1`** (and `@uwdata/vgplot` `>=0.32.0 <1` for the optional `@nozzleio/react-mosaic/vgplot` subpath). Upgrade the Mosaic packages together when installing any of the four adapter packages: `@uwdata/mosaic-core@0.32` depends on `@uwdata/mosaic-sql@^0.32`, and a mismatched pair nests a second SQL AST copy in the tree, which breaks the pre-aggregator's class-identity matching of clause `fields`.

  No adapter APIs change. Adapting to Mosaic 0.32:

  - Clearing a multi-select facet (`select: 'multi'`) or a rows client's row selection/hover (`selectRows([])`, `setSelectedValues([])`, `hoverRow(null)`, destroy-time cleanup) still **removes** the published clause. Mosaic 0.32's `clausePoints` turns an empty value list into an active `FALSE` predicate (uwdata/mosaic#1256), which would otherwise have filtered every consumer down to zero rows; these paths now publish a clear clause instead.
  - Mosaic 0.32 drops JSON query transport and moves Arrow IPC decoding from connectors into the coordinator's `QueryManager` (set IPC extraction options with `new Coordinator(connector, { ipc })`). Custom `Connector` implementations must return raw Arrow IPC bytes for `arrow` queries; the built-in `wasmConnector`/`socketConnector`/`restConnector` already do.
  - The `QueryManager` now shares one in-flight connector request between concurrent requests for identical SQL (uwdata/mosaic#1171), so a `refetch()` that rebuilds the same SQL as a pending query joins it rather than issuing a second round trip. The current-request guarantee is unaffected: the store settles once, on the current request.
  - Date literals in generated SQL are now zero-padded (`DATE '2024-01-01'`).

  The adapters' own current-request guarantee and the `skipSources` projection in front of the coordinator remain in place: upstream `Coordinator.updateClient` still delivers completions without request identity, and `updateSelection` still re-queries on every `'value'` event without comparing predicates.

### Patch Changes

- [#247](https://github.com/nozzle/mosaic-adapters/pull/247) [`aa5855f`](https://github.com/nozzle/mosaic-adapters/commit/aa5855f111c8b583605b813f48aef1e649a33d03) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Reformat the source with oxfmt. There are no runtime or API changes. The published `package.json` lists its fields in a new order.

- [#244](https://github.com/nozzle/mosaic-adapters/pull/244) [`21f2afd`](https://github.com/nozzle/mosaic-adapters/commit/21f2afd3e5893746032bf224e491edaea26502b9) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Refactor source for the move from ESLint to type-aware oxlint and TypeScript 7. There are no runtime or API changes, and the published type declarations are unchanged.

  - `@nozzleio/mosaic-core`: the fire-and-forget query promises in the base client's coalesced flush and in `RowsClient.prefetch` are now explicitly discarded with `void`. A redundant `void` on the `skipSources` projection's `'value'` emit is removed.
  - Both packages: lint annotations, plus formatting from Prettier 3.9.

- [#245](https://github.com/nozzle/mosaic-adapters/pull/245) [`ee4eae3`](https://github.com/nozzle/mosaic-adapters/commit/ee4eae3e790105c53791a3430374be1b7bf4297b) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Build the published packages with tsdown instead of Vite library mode, with type declarations emitted by TypeScript 7. There are no runtime or API changes. The `dist/esm` layout, entry points, and `exports` map are unchanged.

  - Declaration files that no public type refers to are no longer emitted (`base-client.d.ts` and `topology/wiring.d.ts` in `@nozzleio/mosaic-core`, `use-data-client.d.ts` in `@nozzleio/react-mosaic`).
  - The emitted JavaScript and declarations are formatted differently (for example `const` instead of `var` for module-level bindings).

- Updated dependencies [[`6bdf67f`](https://github.com/nozzle/mosaic-adapters/commit/6bdf67fd6ce2de5f527802c62d60c00a40221532), [`71e7827`](https://github.com/nozzle/mosaic-adapters/commit/71e7827dcd633368dd600858f5e5cdaace811e6f), [`5a75b38`](https://github.com/nozzle/mosaic-adapters/commit/5a75b38fd4c82231e6a3e168ac0827a2b3d35542), [`21f2afd`](https://github.com/nozzle/mosaic-adapters/commit/21f2afd3e5893746032bf224e491edaea26502b9), [`ee4eae3`](https://github.com/nozzle/mosaic-adapters/commit/ee4eae3e790105c53791a3430374be1b7bf4297b)]:
  - @nozzleio/mosaic-core@0.9.0

## 0.12.2

### Patch Changes

- Updated dependencies [[`0a64cd3`](https://github.com/nozzle/mosaic-adapters/commit/0a64cd3835feb784ef27cdfb6d84d5295b05841c)]:
  - @nozzleio/mosaic-core@0.8.2

## 0.12.1

### Patch Changes

- Updated dependencies [[`587ab10`](https://github.com/nozzle/mosaic-adapters/commit/587ab10157ac742a44d43451f77fa3ae5bad7c2f), [`b0443b5`](https://github.com/nozzle/mosaic-adapters/commit/b0443b5fdd6fb236a812f5ce3a831386f622abd6)]:
  - @nozzleio/mosaic-core@0.8.1

## 0.12.0

### Minor Changes

- [#222](https://github.com/nozzle/mosaic-adapters/pull/222) [`b92222b`](https://github.com/nozzle/mosaic-adapters/commit/b92222b6161ccd53097e2b6cb01096eed275bc9f) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - **BREAKING — require `@uwdata/mosaic-core` and `@uwdata/mosaic-sql` `>=0.31.0 <1`** (and `@uwdata/vgplot` `>=0.31.0 <1` for the optional `@nozzleio/react-mosaic/vgplot` subpath). Upgrade the Mosaic packages together when installing any of the four adapter packages: `@uwdata/mosaic-core@0.31` depends on `@uwdata/mosaic-sql@^0.31`, and a mismatched pair nests a second SQL AST copy in the tree, which breaks the pre-aggregator's class-identity matching of clause `fields`.

  No adapter APIs change. Mosaic 0.31 is adopted for its upstream hardening, which the adapters inherit as-is:

  - Pre-aggregated materialized-view **creation** failures are now caught, logged through the coordinator's logger, and degrade to the standard query path (uwdata/mosaic#1158) — previously only a failing pre-aggregated **update** fell back. A wrong-but-valid pre-aggregated query still returns incorrect rows silently, so the `filterStable: false` guidance for grouped clients is unchanged.
  - Window-expression detection in `@uwdata/mosaic-sql` is now whitespace/case tolerant (uwdata/mosaic#1145), and additional DuckDB aggregate names (`countif`, `list`, `sem`, `geometric_mean`, `arg_max_null`, …) are recognized (uwdata/mosaic#1143), so verbatim aggregate/window expressions in query factories are classified correctly in more cases.

### Patch Changes

- Updated dependencies [[`b92222b`](https://github.com/nozzle/mosaic-adapters/commit/b92222b6161ccd53097e2b6cb01096eed275bc9f)]:
  - @nozzleio/mosaic-core@0.8.0

## 0.11.0

### Minor Changes

- [#217](https://github.com/nozzle/mosaic-adapters/pull/217) [`b96e9af`](https://github.com/nozzle/mosaic-adapters/commit/b96e9afbdc3c801ad1f4bb50192351bb1b21c9f1) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - **BREAKING — require `@uwdata/mosaic-core` and `@uwdata/mosaic-sql` `>=0.30.0 <1`.** Upgrade both Mosaic packages to 0.30 or newer when installing any of the four adapter packages. The two floors move together because `@uwdata/mosaic-core@0.30` itself depends on `@uwdata/mosaic-sql@^0.30`: pairing it with an older SQL release would leave two copies of the SQL AST in the tree, and Mosaic's pre-aggregator matches clause `fields` to predicate nodes by class identity.

  Main data-client query failures now retain Mosaic 0.30's `QueryError` in `store.state.error`. The public state type stays `Error | null`, while consumers can narrow with `instanceof QueryError` from `@uwdata/mosaic-core` to inspect the coordinator-issued SQL via `.sql` and the underlying failure via `.cause`. Schema field-info failures remain plain errors because that path queries the coordinator directly.

  Separate rows-count failures (`rowCount: 'query'`) are reported through the coordinator's logger and retried on a later build, leaving the successful main query's `status`/`error` untouched — a failed side-channel count must not wedge rows that loaded fine.

  Mosaic 0.30 also retries the standard (non pre-aggregated) query when a pre-aggregated selection update returns a `QueryError`, so a client that wrongly claims `filterStable` and produces a failing optimizer path degrades to a correct, slower query instead of getting stuck. A wrong-but-valid pre-aggregated query still returns incorrect rows with no error, so the `filterStable: false` guidance for grouped clients is unchanged.

### Patch Changes

- Updated dependencies [[`b96e9af`](https://github.com/nozzle/mosaic-adapters/commit/b96e9afbdc3c801ad1f4bb50192351bb1b21c9f1)]:
  - @nozzleio/mosaic-core@0.7.0

## 0.10.1

### Patch Changes

- Updated dependencies [[`1a5d3ab`](https://github.com/nozzle/mosaic-adapters/commit/1a5d3ab714c19bbebacc68c8c8f81ef0b1e792ed), [`1a5d3ab`](https://github.com/nozzle/mosaic-adapters/commit/1a5d3ab714c19bbebacc68c8c8f81ef0b1e792ed)]:
  - @nozzleio/mosaic-core@0.6.0

## 0.10.0

### Minor Changes

- [#210](https://github.com/nozzle/mosaic-adapters/pull/210) [`2abc8ae`](https://github.com/nozzle/mosaic-adapters/commit/2abc8ae20c58fbe11e94b5dfbaa1c3fbcd809e07) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Require `@uwdata/mosaic-core` and `@uwdata/mosaic-sql` `>=0.29.0`. Mosaic 0.29 adds a required `fields` property to the `SelectionClause` interface — the input field expressions a clause filters over — which the PreAggregator matches to predicate nodes by object identity. Every Selection clause this package constructs (value, subquery, clear, facet, and FilterSet emissions) now populates `fields`, sharing the exact column node instances referenced in each predicate so pre-aggregation keeps working. Clear clauses use the canonical empty form (`clauseNone`/`fields: []`). This is a breaking change for the peer-dependency range; consumers must upgrade their Mosaic packages to `>=0.29.0`.

  `@nozzleio/mosaic-core` also gains a new export, `buildSubqueryClauseParts`, which returns both the `column [NOT] IN (SELECT ...)` predicate and the outer column node so consumers can populate a clause's `fields` with the identical node instance.

### Patch Changes

- Updated dependencies [[`2abc8ae`](https://github.com/nozzle/mosaic-adapters/commit/2abc8ae20c58fbe11e94b5dfbaa1c3fbcd809e07)]:
  - @nozzleio/mosaic-core@0.5.0

## 0.9.4

### Patch Changes

- Updated dependencies [[`72d551d`](https://github.com/nozzle/mosaic-adapters/commit/72d551dce5b0c47f5f7625595521918a69c70581)]:
  - @nozzleio/mosaic-core@0.4.0

## 0.9.3

### Patch Changes

- Updated dependencies [[`870c794`](https://github.com/nozzle/mosaic-adapters/commit/870c794ad58c1a62f8472dced2ee265c26c27525), [`74ef2a7`](https://github.com/nozzle/mosaic-adapters/commit/74ef2a73d3349430a224c30cee9d06586301542f), [`07aae12`](https://github.com/nozzle/mosaic-adapters/commit/07aae12f262b044e6d30ddc04f7e9ba7a7093f3c), [`b7d6a27`](https://github.com/nozzle/mosaic-adapters/commit/b7d6a273092525fb83d2a9fde5b1a96062c4d66c), [`c6cc739`](https://github.com/nozzle/mosaic-adapters/commit/c6cc7397c36f8e4e360d1ec5bdbe60f515b812c2)]:
  - @nozzleio/mosaic-core@0.3.1

## 0.9.2

### Patch Changes

- Updated dependencies [[`bfd311c`](https://github.com/nozzle/mosaic-adapters/commit/bfd311ce04021cef18cf8d9cfc975933bd8384b4)]:
  - @nozzleio/mosaic-core@0.3.0

## 0.9.1

### Patch Changes

- Updated dependencies [[`33367fb`](https://github.com/nozzle/mosaic-adapters/commit/33367fba7ed50e915612e67570d83d19bf386207)]:
  - @nozzleio/mosaic-core@0.2.1

## 0.9.0

### Minor Changes

- [#192](https://github.com/nozzle/mosaic-adapters/pull/192) [`0c42068`](https://github.com/nozzle/mosaic-adapters/commit/0c42068fcb75fa7625bd73528846ca91d8aa2361) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Rename the filter-bridge APIs to name TanStack Table explicitly (not the
  umbrella "TanStack" brand):

  - `@nozzleio/mosaic-tanstack-react-table`: `useTanStackFilterBridge` →
    `useTanStackTableFilterBridge` (and `UseTanStackFilterBridgeOptions` →
    `UseTanStackTableFilterBridgeOptions`). The old names remain as `@deprecated`
    aliases, so this is non-breaking — migrate at your convenience.
  - `@nozzleio/mosaic-tanstack-table-core`: `createFilterBridge` →
    `createTanStackTableFilterBridge`. No alias is kept, so framework-agnostic
    consumers importing it directly must update the name.

- [#192](https://github.com/nozzle/mosaic-adapters/pull/192) [`f3b1718`](https://github.com/nozzle/mosaic-adapters/commit/f3b1718fe4eeae336e86a90decbbc6b3afe2f7a6) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Reorient the TanStack Table glue to v9-first ([#166](https://github.com/nozzle/mosaic-adapters/issues/166)). Public API unchanged — the
  only TanStack types crossing it (`SortingState`, `PaginationState`,
  `ColumnFiltersState`) are identical in v9, so no source changes were required.
  TanStack Table moves from a regular dependency to a peerDependency matching what
  consumers actually install: `@nozzleio/mosaic-tanstack-react-table` now peers on
  `@tanstack/react-table` (`^9.0.0-beta.34`) and `@nozzleio/mosaic-tanstack-table-core`
  peers on `@tanstack/table-core` (`^9.0.0-beta.34`, provided transitively by any
  TanStack Table framework adapter).

  Verified against `@tanstack/table-core@9.0.0-beta.34`.

## 0.8.0

### Minor Changes

- [#185](https://github.com/nozzle/mosaic-adapters/pull/185) [`a477934`](https://github.com/nozzle/mosaic-adapters/commit/a4779349415e9ec6f6869cbcd8d4e31ed4fa65a3) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Add `clampPagination(pagination, totalRows)` — clamps a stale `pageIndex` into range when a filter shrinks the result set below the current page (the sharp edge of the manual-pagination model, where an unclamped index otherwise renders an empty table with a broken pager). `totalRows` of `0`/`undefined` clamps to page 0; the input is returned unchanged when already in range. Under `rowCount: 'window'`, past-the-end recovers only to page 0 (`totalRows: 0` is ambiguous there); use `rowCount: 'query'` for exact last-page recovery.

- [#167](https://github.com/nozzle/mosaic-adapters/pull/167) [`4771d10`](https://github.com/nozzle/mosaic-adapters/commit/4771d10e5053ba0d631f452efb005fc3eca1b9f7) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - **BREAKING — rebuilt as pure TanStack glue.** The monolithic `MosaicDataTable` adapter is removed; TanStack Table is now driven in fully manual mode by the consumer, and this package only supplies the translation layer between TanStack state and Mosaic clients/selections.

  - State translators: `sortingToOrderBy` and `paginationToWindow`.
  - `createFilterBridge` — publishes one clause per actively filtered column onto a Selection, with six declarative clause kinds (`equals`, `ilike`, `prefix`, `range`, `date-range`, `in`), struct-path columns (dotted ids → struct access), stable per-column clause sources, and an `onExternalClear` callback for reconciling external clause removals (chip-bar X, `selection.reset()`) back into TanStack `columnFilters`.

  See `docs/tanstack/integration.md`.

- [#176](https://github.com/nozzle/mosaic-adapters/pull/176) [`7be04e4`](https://github.com/nozzle/mosaic-adapters/commit/7be04e475f942761e17d2bc83d62af91d4e65cf7) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - **BREAKING — bridge re-cut over FilterSet.** The column-filter bridge is now a thin `columnFilters` → `FilterSpec` translator; the target `FilterSet` owns all clause machinery (publishing, per-spec sources, targets, external-clear detection).

  - `FilterBridgeOptions.selection` is replaced by `set: FilterSet`.
  - New `idPrefix` option (spec id = `` `${idPrefix}${columnId}` ``) and per-column `label`/`target` on `FilterBridgeColumn`.
  - `onExternalClear` is replaced by `onExternalChange`, which now reports the full rebuilt `ColumnFiltersState` for both external spec removals and pre-mount hydrated specs, so consumers can adopt persisted state.
  - Internal clause construction, `BridgeClauseSource` bookkeeping, and the Selection value-listener plumbing are deleted — the six clause kinds and their TanStack-value normalization are unchanged.

  See `docs/tanstack/integration.md`.

### Patch Changes

- [#177](https://github.com/nozzle/mosaic-adapters/pull/177) [`981a59f`](https://github.com/nozzle/mosaic-adapters/commit/981a59f6745282e2cc1c49df169316fc84222a58) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - build(deps): upgrade dependencies to their latest eligible versions.

  Notably `@tanstack/store` and `@tanstack/react-store` move to `^0.11.0` (from `^0.9.1`) — no API changes. All other bumps are build tooling and dev dependencies (no change to published runtime surface). TypeScript moves to the `6.0.x` line.

- Updated dependencies [[`981a59f`](https://github.com/nozzle/mosaic-adapters/commit/981a59f6745282e2cc1c49df169316fc84222a58), [`4771d10`](https://github.com/nozzle/mosaic-adapters/commit/4771d10e5053ba0d631f452efb005fc3eca1b9f7), [`db5138b`](https://github.com/nozzle/mosaic-adapters/commit/db5138b57bad77ca9866c7052af6f4b2caebb761), [`45c8273`](https://github.com/nozzle/mosaic-adapters/commit/45c82730099083274ecfefa4bf2d8271447e5cbd), [`7be04e4`](https://github.com/nozzle/mosaic-adapters/commit/7be04e475f942761e17d2bc83d62af91d4e65cf7), [`2f5702c`](https://github.com/nozzle/mosaic-adapters/commit/2f5702c1f19dca55f7f4fa3dec82e7535b194ae4)]:
  - @nozzleio/mosaic-core@0.2.0

## 0.7.0

### Minor Changes

- [#150](https://github.com/nozzle/mosaic-adapters/pull/150) [`889066f`](https://github.com/nozzle/mosaic-adapters/commit/889066f74377b7e6aa4b9d244568b3fdec07ca2a) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - feat: subquery membership filters (`column [NOT] IN (SELECT ...)`)
  - `buildSubqueryPredicate` / `normalizeSubqueryFilterQuery` build IN-subquery
    predicates from mosaic-sql queries; `createSubqueryClause` publishes them as
    Selection clauses that never carry optimizer `meta`
  - filter-builder definitions accept a `subquery` factory: the predicate is
    rebuilt from the serializable binding state, so bindings, facets, and
    persistence work unchanged; runtimes accept a `context` Selection so
    factories can embed sibling-filter predicates, with automatic, convergent
    rebuilds on context changes (`reapplyCommittedFilterSelection`)
  - `MosaicFilter` / `useMosaicTableFilter` gain a `SUBQUERY` mode with a
    type-required `subquery` factory option

### Patch Changes

- [#150](https://github.com/nozzle/mosaic-adapters/pull/150) [`01d660d`](https://github.com/nozzle/mosaic-adapters/commit/01d660d57273fda2c9c893bc4691c592c7e86066) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - fix: prevent runaway rebuilds of subquery filters on sibling context changes

  `reapplyCommittedFilterSelection` republishes a subquery filter's clause when
  sibling context changes. Publishing relays synchronously back through the
  scope context (Mosaic relays a clause update to derived selections before
  committing its own value), re-entering the same listener while
  `filter.selection.clauses` still reports the pre-update predicate. The
  convergence guard therefore never matched and republished without bound,
  overflowing the stack and unmounting the consuming table. Reentrant reapplies
  for a selection are now suppressed while its publish settles.

- [#150](https://github.com/nozzle/mosaic-adapters/pull/150) [`2c00d03`](https://github.com/nozzle/mosaic-adapters/commit/2c00d036c0df450b1a558c14ce9c438c8131c4e0) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - fix: upgrade mosaic packages to `^0.27.0`

- [#150](https://github.com/nozzle/mosaic-adapters/pull/150) [`36162a6`](https://github.com/nozzle/mosaic-adapters/commit/36162a625f8db8440dbf43550d8f13d28cfeb068) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - feat: record executed main-query SQL on the client store (`_lastQuery`)

  Internal/experimental debug affordance: `MosaicDataTableStore._lastQuery`
  holds the stringified SQL of the most recent main table query, set right
  before submission to the coordinator. Marked `@internal`/`@experimental` —
  not part of the supported API and may change or be removed in any release.

- [#150](https://github.com/nozzle/mosaic-adapters/pull/150) [`744a74c`](https://github.com/nozzle/mosaic-adapters/commit/744a74cb5387509cd08e40d63557637cae554459) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - refactor(table-core,react-table): carve out clause construction and filter dispatch for subquery support

  Stage 1 of subquery-filter support; no behavior changes.
  - add clause-factory module (createValueClause/createClearClause) as the
    single construction point for Selection clauses, centralizing the
    clause meta policy ahead of meta-free subquery clauses
  - route all selection.update sites in table-core through the factory
  - export ResolvedFilter/StoredFilterValue(Mode)/FilterBuilderDataType
    from filter-builder types; make predicate dispatch and filter-client
    mode switches exhaustive (never guards)
  - make stored-filter-value reads mode-aware: unknown future modes (e.g.
    SUBQUERY) hydrate as empty state instead of being coerced into
    condition values
  - react-table: reuse createClearClause in filter-scope-hook; re-export
    the new filter-builder types

- [#147](https://github.com/nozzle/mosaic-adapters/pull/147) [`59caedb`](https://github.com/nozzle/mosaic-adapters/commit/59caedba242a58e6e7017da3e30363006285e503) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - refactor(table-core): expose table query factory as function in its own type

## 0.6.0

### Minor Changes

- [#145](https://github.com/nozzle/mosaic-adapters/pull/145) [`b648e9a`](https://github.com/nozzle/mosaic-adapters/commit/b648e9aeaef577a11d3a0707fc42f2f8a28a30e2) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - add HAVING routing for aggregate filters

  Adds HAVING routing for aggregate filters while preserving WHERE routing for row-level filters.

  Filter routing now supports both `where` and `having`, `havingBy` selections are applied to HAVING, and function-form table sources receive both routed predicates. Grouped tables can combine row filters in WHERE with aggregate filters in HAVING, and React filter-builder bindings can now apply and clear filters against a HAVING target.

  This also adds an Aggregate Filter Lab example, extends the filter-builder example with an aggregate HAVING scope, and updates docs and tests for WHERE/HAVING behavior.

  Includes follow-up fixes to keep grouped leaf row filters in WHERE even when grouped filter routing targets HAVING, and to reset pagination/requery correctly when aggregate filter selections change.

- [#145](https://github.com/nozzle/mosaic-adapters/pull/145) [`a2577ce`](https://github.com/nozzle/mosaic-adapters/commit/a2577ce346edaeb6420300116d802bc5d2c7d658) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - add explicit SQL filter clause routing

  Add explicit SQL filter clause routing for adapter-emitted predicates.

  This introduces a WHERE-only `SqlFilterClauseTarget` surface and routes generated predicates through explicit clause placement instead of applying them directly at each call site. Existing SQL behavior is preserved: all routed predicates still land in `WHERE`.

  Breaking change: function-form table sources now receive a routed filter object instead of the filter predicate directly.

  ```diff
  - table: (filter) => {
  + table: ({ where }) => {
      const query = mSql.Query.from("athletes").select("*");

  -   if (filter) {
  -     query.where(filter);
  +   if (where) {
  +     query.where(where);
      }

      return query;
    }
  ```

  Also added public API.

  ```ts
  type SqlFilterClauseTarget = 'where';

  type MosaicColumnMeta = {
    filterClauseTarget?: SqlFilterClauseTarget;
  };

  type MosaicDataTableOptions = {
    globalFilterClauseTarget?: SqlFilterClauseTarget;
    havingBy?: Selection;
    groupBy?: {
      filterClauseTarget?: SqlFilterClauseTarget;
    };
  };
  ```

## 0.5.1

### Patch Changes

- [#132](https://github.com/nozzle/mosaic-adapters/pull/132) [`5439926`](https://github.com/nozzle/mosaic-adapters/commit/54399261350487a9d49a4e388a2eed7ae68f4b1d) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - fix: trigger fresh CI release

## 0.5.0

### Minor Changes

- [#126](https://github.com/nozzle/mosaic-adapters/pull/126) [`83b321e`](https://github.com/nozzle/mosaic-adapters/commit/83b321e9a6797592441b182d55a602b6f8f0b38d) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - feat(table-core,react-table,react-mosaic): require 0.24.3 peer APIs

### Patch Changes

- [#126](https://github.com/nozzle/mosaic-adapters/pull/126) [`9e9e945`](https://github.com/nozzle/mosaic-adapters/commit/9e9e945a59cb540dd308833d3cce0b280f316389) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - fix: upgrade mosaic to `0.24.3`

- [#126](https://github.com/nozzle/mosaic-adapters/pull/126) [`fbb6809`](https://github.com/nozzle/mosaic-adapters/commit/fbb68090966b1ed82b3c496bfeaeeef4a5b875a4) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - refactor(table-core): use Mosaic null-safe inclusion predicates

## 0.4.0

### Minor Changes

- [#124](https://github.com/nozzle/mosaic-adapters/pull/124) [`4b95caf`](https://github.com/nozzle/mosaic-adapters/commit/4b95caf10bde70d3149d7acb2c45788362e4e6fe) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - feat: add Mosaic inputs and advanced table support

## 0.3.2

### Patch Changes

- [#121](https://github.com/nozzle/mosaic-adapters/pull/121) [`248668d`](https://github.com/nozzle/mosaic-adapters/commit/248668de9d828119429957ada1890abe709c23f8) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - fix(table-core): replace stale row-selection clauses across remounted clients

  When a table was remounted as a new client, the previous client's
  row-selection clause could remain in the shared Mosaic Selection.
  Subsequent selection updates from the new client then intersected with
  the stale clause, producing incorrect filters and stale KPI state.

  Reset stale row-selection clauses before publishing the current
  client's clause so shared row selection remains single-owner across
  fullscreen or enlarged table transitions.

  Add regression coverage for remount, replacement, and clear flows.

## 0.3.1

### Patch Changes

- [#118](https://github.com/nozzle/mosaic-adapters/pull/118) [`89621c2`](https://github.com/nozzle/mosaic-adapters/commit/89621c2c4df75ba8e11b1b6092019378318599e5) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - fix(table-core): make filter binding controllers StrictMode-safe

- [#120](https://github.com/nozzle/mosaic-adapters/pull/120) [`fc70c91`](https://github.com/nozzle/mosaic-adapters/commit/fc70c91c0b0e6df48c33d1dfea659a094bd1ff1c) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - fix(table-core): preserve row selection across remounted table clients

  Restore TanStack rowSelection from the shared Mosaic Selection value instead
  of only the current client-scoped value.

  Before this change, row selection UI was hydrated from
  selection.valueFor(client). That worked while the same table instance stayed
  mounted, but failed when a table was unmounted and remounted as a different
  client, such as when moving a widget into or out of fullscreen. In that
  case, crossfiltering and predicates remained active, but the new table
  instance lost its visual row-selection state because it had no source-scoped
  selection value of its own.

  This change adds shared selection hydration in the selection manager and uses
  it when syncing rowSelection back into table state. That keeps visual row
  selection consistent across multiple mounted clients and across remounts while
  preserving the existing source-scoped update behavior for writes.

  Also adds regression coverage for:
  - hydrating row selection into a remounted client
  - keeping row selection visuals in sync across two clients sharing one selection

## 0.3.0

### Minor Changes

- [#115](https://github.com/nozzle/mosaic-adapters/pull/115) [`661955f`](https://github.com/nozzle/mosaic-adapters/commit/661955fa18efaebca447c49424c56f654ca022ca) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - feat(table-core,react-table): support removable active chips for row-selection arrays

### Patch Changes

- [#117](https://github.com/nozzle/mosaic-adapters/pull/117) [`7fa4fc0`](https://github.com/nozzle/mosaic-adapters/commit/7fa4fc08bcfd3fcc55a1ee001277e3dda29ab730) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - chore(table-core): make mosaic packages peer dependencies

- [#117](https://github.com/nozzle/mosaic-adapters/pull/117) [`11f58c4`](https://github.com/nozzle/mosaic-adapters/commit/11f58c44eda51e0824d2b94683cec6d21ac2e30c) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - chore(deps): upgrade @uwdata/mosaic packages to 0.24.2

- [#113](https://github.com/nozzle/mosaic-adapters/pull/113) [`0f0c841`](https://github.com/nozzle/mosaic-adapters/commit/0f0c841a420ae855ed06e1b2c7650a90f95edf19) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - refactor: add SparklineStrategy for time-series facet queries

## 0.2.0

### Minor Changes

- [#110](https://github.com/nozzle/mosaic-adapters/pull/110) [`9d6eb8f`](https://github.com/nozzle/mosaic-adapters/commit/9d6eb8f66ec620660bd45b97f39e33b1ab86db50) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - feat: add public filter condition registries

## 0.1.1

### Patch Changes

- [#107](https://github.com/nozzle/mosaic-adapters/pull/107) [`87ab23c`](https://github.com/nozzle/mosaic-adapters/commit/87ab23c4f68caf15445fc2d8a3d78de888c14dbc) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Refresh the published packages against the latest compatible `@uwdata` Mosaic releases. This updates the workspace to `@uwdata/mosaic-core` `0.23.1` and `@uwdata/mosaic-sql` `0.23.0` for the adapter packages.

## 0.1.0

### Minor Changes

- [#103](https://github.com/nozzle/mosaic-adapters/pull/103) [`82ca7ff`](https://github.com/nozzle/mosaic-adapters/commit/82ca7ff9c0c558ee7e0b80b5b59eff6f8f5238ef) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Add schema-driven filter-builder primitives for page and widget filter scopes.

  `@nozzleio/mosaic-tanstack-react-table`
  - add `FilterDefinition`-based filter-builder types
  - add `useMosaicFilters` for creating page and widget filter scopes
  - add `useFilterBinding` for operator/value binding
  - add `useFilterFacet` for facet-backed filter options
  - add docs and a trimmed example showing dynamic filter scope composition

  `@nozzleio/react-mosaic`
  - add `useComposedSelection` for explicit selection composition in React

  `@nozzleio/mosaic-tanstack-table-core`
  - add reusable condition predicate construction for filter-builder-backed condition filters

## 0.0.3

### Patch Changes

- [#101](https://github.com/nozzle/mosaic-adapters/pull/101) [`0ca8136`](https://github.com/nozzle/mosaic-adapters/commit/0ca8136ac285d3fb845d7edc7f211945debf3891) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Trigger a patch release across the published packages.

## 0.0.2

### Patch Changes

- [#94](https://github.com/nozzle/mosaic-adapters/pull/94) [`46d0702`](https://github.com/nozzle/mosaic-adapters/commit/46d07023be41c7a297b5af72a2080fd3defe7d84) Thanks [@SeanCassiere](https://github.com/SeanCassiere)! - Publish the first automated patch release through the Changesets and trusted publishing workflow.

This file is maintained by Changesets.
