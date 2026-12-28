# mosaic-sql helpers (temporary)

`@uwdata/mosaic-sql`'s public API is missing a few query-building pieces. Without them, apps write to private query fields or cast types, and that code breaks whenever mosaic-sql changes its internals. `@nozzleio/mosaic-core` (and `@nozzleio/react-mosaic`, which re-exports it) ships small typed helpers for these gaps instead.

**These helpers are temporary.** Each one is removed once mosaic-sql ships the equivalent. `selectStarExclude` builds its clause with mosaic-sql's own `star()` and only adds append-without-de-duplication (and quoting for a column named `*`) on top. It depends on a mosaic-sql internal (`_select`), so the package's tests pin the exact SQL each one renders. A mosaic-sql upgrade that changes the result fails the tests instead of breaking your queries.

| Helper                              | Gap it covers                                    | Renders                                 |
| ----------------------------------- | ------------------------------------------------ | --------------------------------------- |
| `selectStarExclude(query, columns)` | Star `EXCLUDE` without `select()` de-duplication | `SELECT * EXCLUDE ("a", "b")`           |
| `sqlFromParts(strings, ...values)`  | `sql` only accepts a `TemplateStringsArray`      | Same as the `sql` tag                   |
| `andOrTrue(...clauses)`             | `and()` with no clauses renders an empty string  | `TRUE` when empty, otherwise like `and` |

For a recursive CTE or a schema-qualified table, use mosaic-sql directly. [Recursive CTEs and table references](#recursive-ctes-and-table-references) shows both with a client.

## `selectStarExclude`

```ts
selectStarExclude(Query.from('events'), ['payload', 'raw']);
// SELECT * EXCLUDE ("payload", "raw") FROM "events"
```

- The clause is appended to the SELECT list, like `query.select()`. The query is mutated and returned.
- Every name is quoted as an identifier, including `*`: `['*']` excludes a column literally named `*` and renders `EXCLUDE ("*")`. DuckDB rejects a name that is not in the FROM clause.
- Call it once per query. Unlike `query.select()`, it does not de-duplicate against earlier SELECT entries, so a second call (or a later `select('*')`) adds another star and repeats those columns.
- An empty list appends a plain `*`.
- The clause is mosaic-sql's `star(null, { exclude: columns })`, appended with an empty alias. An excluded `*` is the exception: mosaic-sql renders it as the bare wildcard, so the helper passes it as a custom node that renders `"*"`. `query.select(star(…))` keys a star as `*`, so it replaces an earlier `select('*')` and is replaced by a later one; this helper keeps both.
- Like any mosaic-sql star, the clause takes part in pre-aggregation: a client that reads columns through a `* EXCLUDE` subquery or CTE can be pre-aggregated, with the same limits as any other query (see [nested top-k](./rows-client.md#grouped-queries-and-filterstable)).
- Mosaic's lineage resolves a column through the star unless it is excluded. When the active clause filters on an excluded column, the pre-aggregator appends that column to the subquery's SELECT list (`SELECT * EXCLUDE ("sport"), "sport" FROM …`). The optimized query then returns rows, while the same query on the standard path fails with a DuckDB Binder Error because the subquery does not output the column. Do not rely on this: the standard path fails whenever its predicate still references the excluded column — with `filterStable: false`, when a clause on that column cannot be pre-aggregated, or when the client first queries while the clause is already active.

## `sqlFromParts`

```ts
const columns = ['a', 'b', 'c'];
const parts = ['greatest(', ...columns.slice(1).map(() => ', '), ')'];
sqlFromParts(parts, ...columns.map((name) => column(name)));
// greatest("a", "b", "c")
```

This is the `sql` tag, typed for parts built at runtime. `strings` needs exactly one more entry than `values`. Otherwise it throws a `RangeError`. The value type is exported as `SqlTemplateValue`.

Values are interpolated exactly as the tag does it:

- Nodes (`column(…)`, `literal(…)`, other expressions) and params stay structured.
- Numbers, booleans and dates become SQL literals.
- **Strings are spliced in as raw SQL**, unquoted and unescaped. Never pass user or data strings directly: wrap them in `literal(value)` to get a quoted, escaped SQL string.

```ts
import { literal } from '@uwdata/mosaic-sql';

sqlFromParts(['name = ', ''], "O'Reilly"); // name = O'Reilly (raw SQL, invalid here)
sqlFromParts(['name = ', ''], literal("O'Reilly")); // name = 'O''Reilly'
```

## `andOrTrue`

```ts
andOrTrue(); // TRUE
andOrTrue(eq('a', 1)); // ("a" = 1)
andOrTrue(eq('a', 1), isNull('b')); // (("a" = 1) AND ("b" IS NULL))
```

The name is deliberately not `and`, so importing it never shadows mosaic-sql's own `and`.

mosaic-sql's `and()` with no clauses renders `''`. `query.where()` skips empty predicates, so that case is safe there. Anywhere else (`not(…)`, a `CASE WHEN`, a `sql` template) an empty `and()` produces broken SQL. `andOrTrue` returns `TRUE` instead, which is the identity for AND. Null clauses are dropped, as `and()` drops them. Only top-level emptiness is detected. A nested empty `and()` / `or()` passed as a clause still renders empty, and an empty OR is not dropped because it is not neutral.

## Recursive CTEs and table references

mosaic-sql covers these itself, so this package has no helper for them. Pass `recursive_cte(name, query, options?)` to `query.with(…)`:

```ts
import { createRowsClient } from '@nozzleio/mosaic-core';
import { Query, literal, recursive_cte, sql } from '@uwdata/mosaic-sql';

const seed = Query.select({ n: literal(1) });
const step = Query.from('t')
  .select({ n: sql`n + 1` })
  .where(sql`n < 3`);

const counter = createRowsClient({
  coordinator,
  query: ({ where }) =>
    Query.from('t')
      .select('n')
      .with(recursive_cte('t', Query.unionAll(seed, step)))
      .where(where),
});
// WITH RECURSIVE "t" AS (SELECT 1 AS "n" UNION ALL SELECT n + 1 AS "n" FROM "t" WHERE n < 3)
// SELECT "n" FROM "t"
```

A client can be pre-aggregated through a CTE whose body only reads one base table. A CTE that reads itself has no single base table, so those clients use the standard query path.

For a schema-qualified table, pass a `TableRefNode`:

```ts
import { createRowsClient } from '@nozzleio/mosaic-core';
import { TableRefNode } from '@uwdata/mosaic-sql';

const events = createRowsClient({ coordinator, query: new TableRefNode(['main', 'events']) });
// SELECT * FROM "main"."events"
```

mosaic-sql's `tableRef('main', 'events')` builds the same node. It returns `undefined` when given no names, and a client's `query` / `from` does not accept `undefined`, so check the result first.
