/**
 * Temporary helper for a gap in `@uwdata/mosaic-sql`.
 *
 * It covers something mosaic-sql's public API does not offer. Without it,
 * callers special-case empty conjunctions.
 * `tests/sql-helpers.test.ts` pins the SQL it renders, so a mosaic-sql
 * upgrade that changes it fails loudly there instead of in an app.
 *
 * TEMPORARY: it is removed once mosaic-sql ships the equivalent.
 * Keep this file minimal; don't grow it into a SQL layer.
 */
import { and, literal } from '@uwdata/mosaic-sql';
import type { ExprNode, ExprVarArgs } from '@uwdata/mosaic-sql';

/**
 * mosaic-sql's `and()`, except that a conjunction with no clauses renders
 * `TRUE` instead of an empty string. Null and undefined clauses are dropped,
 * as `and()` drops them.
 *
 * `and()` with no clauses is fine in `query.where()`, which skips empty
 * predicates, but it produces broken SQL anywhere else: `NOT ()`,
 * `CASE WHEN  THEN …`, or an empty slot in a `sql` template. `TRUE` is the
 * identity for AND, so this is always safe to embed.
 *
 * Only top-level emptiness is detected: a nested empty `and()` / `or()` passed
 * as a clause still renders empty. (An empty OR is not neutral, so it is not
 * dropped.)
 *
 * TEMPORARY: covers mosaic-sql rendering an empty `and()` as `''`. It is
 * removed once mosaic-sql renders an empty conjunction as `TRUE`.
 */
export function andOrTrue(...clauses: Array<ExprVarArgs>): ExprNode {
  const conjunction = and(...clauses);
  if (conjunction.clauses.length === 0) {
    return literal(true);
  }
  return conjunction;
}
