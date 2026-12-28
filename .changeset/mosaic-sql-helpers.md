---
'@nozzleio/mosaic-core': minor
'@nozzleio/react-mosaic': minor
---

**Breaking:** remove the `tableRef` and `withRecursive` helpers and the `WithRecursiveOptions` type. They were stopgaps, and `@uwdata/mosaic-sql` 0.36 has its own `tableRef` and `recursive_cte`. Import those from `@uwdata/mosaic-sql` instead. There are no aliases.

**`withRecursive` → `recursive_cte`.** The CTE is now an argument to `query.with(...)`:

```ts
// Before
import { withRecursive } from '@nozzleio/mosaic-core';

const query = withRecursive(Query.from('t').select('n'), 't', body, { materialized: true });
```

```ts
// After
import { recursive_cte } from '@uwdata/mosaic-sql';

const query = Query.from('t')
  .select('n')
  .with(recursive_cte('t', body, { materialized: true }));
```

- The rendered SQL is the same, including `RECURSIVE` appearing once when the query has other CTEs. `materialized` and `columnNames` mean the same, and `usingKey` is new.
- mosaic-sql does not export a type for the options. Where you used `WithRecursiveOptions`, write `Parameters<typeof recursive_cte>[2]`.
- `withRecursive` threw a `TypeError` for an empty name or a body that is not a `Query`. `recursive_cte` checks neither. An empty name reaches the database as `""`, which DuckDB rejects. Depending on its type, a body that is not a `Query` either throws when the query is rendered or renders as is (a `sql` fragment does).
- `columnNames` is typed `string[]`, so copy a readonly array. It is also kept by reference, and shared by clones, so do not change the array afterwards.
- `withRecursive` hid the body of the query's first CTE from mosaic-sql's `walk()`. `walk()` now visits every CTE body. `deepClone()` still copies the body, but a CTE node's own `clone()` is now shallow.

**`tableRef` → mosaic-sql's `tableRef`, or `new TableRefNode([...])`.** Both build the same node and SQL as before:

```ts
// Before
import { tableRef } from '@nozzleio/mosaic-core';

const events = tableRef('main', 'events');
```

```ts
// After, when you know the names
import { TableRefNode } from '@uwdata/mosaic-sql';

const events = new TableRefNode(['main', 'events']);
```

```ts
// After, when the names are built at runtime
import { tableRef } from '@uwdata/mosaic-sql';

const events = tableRef(names);
if (events === undefined) {
  throw new Error('Expected at least one table name.');
}
```

- Our `tableRef` threw for an empty list. mosaic-sql's returns `undefined` and is typed `TableRefNode | undefined`. `Query.from()` and a client's `query` / `from` do not accept `undefined`, so strict TypeScript needs the check even for fixed names.
- Our `tableRef` threw for an empty or missing name. mosaic-sql's keeps an empty name (`tableRef('main', '')` renders `"main".""`, which DuckDB rejects) and drops `null` and `undefined`. Check names that may be missing: `tableRef(schema, 'events')` with an undefined `schema` silently reads `"events"` from the default schema.
- It takes `string` and `string[]` arguments, so copy a readonly array: `tableRef([...names])`.
