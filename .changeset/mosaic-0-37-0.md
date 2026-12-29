---
'@nozzleio/mosaic-core': minor
'@nozzleio/mosaic-tanstack-table-core': minor
'@nozzleio/mosaic-tanstack-react-table': minor
'@nozzleio/react-mosaic': minor
---

**Breaking:** require Mosaic 0.37.0. The `@uwdata/mosaic-core`, `@uwdata/mosaic-sql` and `@uwdata/vgplot` peer ranges are now `>=0.37.0 <1`, so apps must upgrade Mosaic alongside this release.

- **Wrong results after some filter changes are fixed in Mosaic.** A pre-aggregated table could keep old filters after `selection.reset()`, or when two sources changed a Selection in quick succession. If you set `filterStable: false` or batched writes only to avoid this, you can undo that.
- **Data clients still pre-aggregate on Mosaic 0.37.** Earlier releases of this library accept Mosaic 0.37 too, but there most of their selection updates fall back to standard queries: correct, but slower.
- **A Selection passed as both `filterBy` and `havingBy` no longer pre-aggregates.** The table kept the `HAVING` filter it was built with, so later changes could return wrong rows.
- **A client's own `HAVING` filter no longer drops the others.** On a crossfilter Selection, a re-query made while the client's own clause was the active one left out every `havingBy` clause, not just its own.
- **`lastQuery` and `rowCount: 'query'` follow issued queries.** Mosaic also builds a client's query only to analyze it, for example when a source is activated. That on its own no longer changes `lastQuery` or sends a COUNT query. Rows clients with `rowCount: 'query'` are no longer pre-aggregated unless you pass `filterStable: true`, because `totalRows` could leave out the active filter.
- **Filters below an `ORDER BY … LIMIT` are safe with the default `filterStable`.** Mosaic now uses the standard query for them.
- **Histogram bins can change slightly.** Mosaic now puts values on decimal bin edges in the right bin.
