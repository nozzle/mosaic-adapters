---
'@nozzleio/mosaic-core': minor
'@nozzleio/react-mosaic': minor
---

**Breaking:** remove the `sqlFromParts` helper and its `SqlTemplateValue` type. It was a stopgap, and since Mosaic 0.37 the `sql` tag from `@uwdata/mosaic-sql` accepts string parts built at runtime. There is no alias.

```ts
// Before
import { sqlFromParts } from '@nozzleio/mosaic-core';

sqlFromParts(['coalesce(', ', ', ')'], column('a'), 0);
```

```ts
// After
import { sql } from '@uwdata/mosaic-sql';

sql(['coalesce(', ', ', ')'], column('a'), 0);
```

Both render the same SQL. Two things differ:

- **No argument checks.** `sqlFromParts` threw a `RangeError` unless there was exactly one more part than values, and a `TypeError` for a part that was not a string. `sql` checks neither: a missing part can render as `undefined`, and extra parts are dropped.
- **The value type.** Replace `SqlTemplateValue` with `Parameters<typeof sql>[1]`.
