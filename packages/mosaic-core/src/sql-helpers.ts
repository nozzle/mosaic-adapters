/**
 * Temporary helpers for gaps in `@uwdata/mosaic-sql`.
 *
 * Each helper covers one thing mosaic-sql's public API does not offer.
 * Without them, callers cast types or special-case empty conjunctions.
 * `tests/sql-helpers.test.ts` pins the SQL each one renders, so a mosaic-sql
 * upgrade that changes it fails loudly there instead of in an app.
 *
 * TEMPORARY: each helper is removed once mosaic-sql ships the equivalent.
 * Keep these minimal; don't grow them into a SQL layer.
 */
import { and, literal, sql } from '@uwdata/mosaic-sql';
import type { ExprNode, ExprVarArgs, FragmentNode } from '@uwdata/mosaic-sql';

/** A value interpolated by mosaic-sql's `sql` tag (and {@link sqlFromParts}). */
export type SqlTemplateValue = Parameters<typeof sql>[1];

/**
 * mosaic-sql's `sql` template tag, callable with parts built at runtime:
 * `strings` holds the literal SQL between the values, so it needs exactly one
 * more entry than `values`. Values are interpolated exactly as the tag does:
 * nodes and params stay structured; numbers, booleans and dates become SQL
 * literals; and **strings are spliced in as raw SQL**, unquoted and unescaped.
 * Wrap string data in `literal(value)` to get a quoted SQL string, otherwise
 * `"O'Reilly"` renders as invalid (or injectable) SQL.
 *
 * TEMPORARY: `sql` is typed to take a `TemplateStringsArray`, so a programmatic
 * call needs a cast. This wrapper is removed once mosaic-sql ships a typed
 * entry point for it.
 *
 * @example
 * ```ts
 * sqlFromParts(['coalesce(', ', ', ')'], column('a'), 0);
 * // coalesce("a", 0)
 * sqlFromParts(['name = ', ''], literal("O'Reilly"));
 * // name = 'O''Reilly'
 * ```
 */
export function sqlFromParts(
  strings: ReadonlyArray<string>,
  ...values: Array<SqlTemplateValue>
): FragmentNode {
  if (strings.length !== values.length + 1) {
    throw new RangeError(
      `[sqlFromParts] Expected ${values.length + 1} string parts for ` +
        `${values.length} values, received ${strings.length}.`,
    );
  }
  for (const part of strings) {
    if (typeof part !== 'string') {
      throw new TypeError('[sqlFromParts] Every string part must be a string.');
    }
  }
  const parts = [...strings];
  const template: TemplateStringsArray = Object.assign(parts, { raw: parts.slice() });
  return sql(template, ...values);
}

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
