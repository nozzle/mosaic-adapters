# mosaic-sql helpers (temporary)

`@uwdata/mosaic-sql`'s public API is missing a few query-building pieces. Without them, apps cast types or special-case empty conjunctions. `@nozzleio/mosaic-core` (and `@nozzleio/react-mosaic`, which re-exports it) ships small typed helpers for these gaps instead.

**These helpers are temporary.** Each one is removed once mosaic-sql ships the equivalent. The package's tests pin the exact SQL each one renders, so a mosaic-sql upgrade that changes the result fails the tests instead of breaking your queries.

| Helper                             | Gap it covers                                   | Renders                                 |
| ---------------------------------- | ----------------------------------------------- | --------------------------------------- |
| `sqlFromParts(strings, ...values)` | `sql` only accepts a `TemplateStringsArray`     | Same as the `sql` tag                   |
| `andOrTrue(...clauses)`            | `and()` with no clauses renders an empty string | `TRUE` when empty, otherwise like `and` |

For `* EXCLUDE`, a recursive CTE or a schema-qualified table, [use mosaic-sql directly](#using-mosaic-sql-directly).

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

## Using mosaic-sql directly

mosaic-sql covers these itself, so this package has no helper for them.

### Excluding columns

Pass `star(null, { exclude })` to `query.select(…)`:

```ts
import { Query, star } from '@uwdata/mosaic-sql';

Query.from('events').select(star(null, { exclude: ['payload', 'raw'] }));
// SELECT * EXCLUDE ("payload", "raw") FROM "events"
```

- List every excluded column in one `star(…)`. A later `select(star(…))` or `select('*')` replaces the stars from earlier `select()` calls, so the columns they excluded come back. To keep both, give one its own key: `select({ rest: star(…) })`. The key is not rendered.
- DuckDB rejects an excluded name that is empty, repeated, or not in the FROM clause.
- `exclude: ['*']` does not exclude a column named `*`: it renders `EXCLUDE (*)`, which DuckDB rejects. Use `select(columns(lambda('c', (c) => neq(c, literal('*')))))` instead. A client that reads through that expression uses the standard query path.
- A client that reads columns through a `* EXCLUDE` subquery or CTE can be pre-aggregated, with the same limits as any other query (see [nested top-k](./rows-client.md#grouped-queries-and-filterstable)).
- Do not filter on an excluded column from outside the subquery or CTE. The standard query fails with a DuckDB Binder Error, because the subquery does not output the column. The pre-aggregated query can still return rows, because Mosaic appends the active clause's column to the subquery (`SELECT * EXCLUDE ("sport"), "sport" FROM …`). Do not rely on that: the standard query runs with `filterStable: false`, when a clause on that column cannot be pre-aggregated, or when the client first queries while the clause is already active.

### Recursive CTEs

Pass `recursive_cte(name, query, options?)` to `query.with(…)`:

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

### Schema-qualified tables

Pass a `TableRefNode`:

```ts
import { createRowsClient } from '@nozzleio/mosaic-core';
import { TableRefNode } from '@uwdata/mosaic-sql';

const events = createRowsClient({ coordinator, query: new TableRefNode(['main', 'events']) });
// SELECT * FROM "main"."events"
```

mosaic-sql's `tableRef('main', 'events')` builds the same node. It returns `undefined` when given no names, and a client's `query` / `from` does not accept `undefined`, so check the result first.
