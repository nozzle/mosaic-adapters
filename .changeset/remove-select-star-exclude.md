---
'@nozzleio/mosaic-core': minor
'@nozzleio/react-mosaic': minor
---

**Breaking:** remove the `selectStarExclude` helper. It was a stopgap, and `@uwdata/mosaic-sql` has its own `star(null, { exclude })`. Import `star` from `@uwdata/mosaic-sql` instead. There is no alias.

```ts
// Before
import { selectStarExclude } from '@nozzleio/mosaic-core';
import { Query } from '@uwdata/mosaic-sql';

const query = selectStarExclude(Query.from('events'), ['payload', 'raw']);
```

```ts
// After
import { Query, star } from '@uwdata/mosaic-sql';

const query = Query.from('events').select(star(null, { exclude: ['payload', 'raw'] }));
```

Both render `SELECT * EXCLUDE ("payload", "raw") FROM "events"`, change the query in place and return it, and can be pre-aggregated the same way. An empty list still selects a plain `*`. These cases differ:

- **Several stars in one query.** With a non-empty list, `selectStarExclude` always added another star. With `star`, a later `select(star(...))` or `select('*')` replaces the stars from earlier `select()` calls. With `.select(star(null, { exclude: ['a'] })).select(star(null, { exclude: ['b'] }))`, column `a` is selected again. List every excluded column in one `star`. To keep both stars, give one its own key: `.select({ rest: star(null, { exclude: ['a'] }) })`. The key is not rendered. A column you named `*` yourself (`select({ '*': expr })`) is replaced in the same way.
- **A column named `*`.** `selectStarExclude(query, ['*'])` rendered `EXCLUDE ("*")`. `star` renders `EXCLUDE (*)`, which DuckDB rejects, and mosaic-sql has no typed way to quote that name in `exclude`. To leave the column out, use `query.select(columns(lambda('c', (c) => neq(c, literal('*')))))`, with all four functions from `@uwdata/mosaic-sql`. It returns the same columns, but clients that read through it are not pre-aggregated.
- **Invalid names.** `selectStarExclude` threw a `TypeError` for a name that was empty or not a string. `star` checks neither. An empty name reaches the database as `""`, which DuckDB rejects, and `undefined` or `null` throws when the query is rendered.
- **Readonly arrays.** `exclude` is typed as a mutable array, so copy a readonly one: `exclude: [...names]`.
