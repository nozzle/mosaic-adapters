/**
 * Temporary helpers for gaps in `@uwdata/mosaic-sql`.
 *
 * Each helper covers one thing mosaic-sql's public API does not offer.
 * Without them, callers write to private query fields or cast types, and
 * that code breaks whenever mosaic-sql changes its internals. The helpers
 * keep that dependency in one place, and `tests/sql-helpers.test.ts` pins the
 * SQL each one renders, so a mosaic-sql upgrade that changes the internals
 * fails loudly there instead of in an app.
 *
 * TEMPORARY: each helper is removed once mosaic-sql ships the equivalent.
 * `selectStarExclude` builds its clause with mosaic-sql's `star()` and only
 * adds append-without-de-duplication (and quoting for a column named `*`) on
 * top.
 * Keep these minimal; don't grow them into a SQL layer.
 */
import { ColumnNameRefNode, SelectClauseNode, and, literal, sql, star } from '@uwdata/mosaic-sql';
import type { ExprNode, ExprVarArgs, FragmentNode, SelectQuery } from '@uwdata/mosaic-sql';

/** A value interpolated by mosaic-sql's `sql` tag (and {@link sqlFromParts}). */
export type SqlTemplateValue = Parameters<typeof sql>[1];

/**
 * mosaic-sql's extension point: its code generator hands a node with this
 * type back to the node's own `toString(visitor)`.
 */
const CUSTOM_NODE_TYPE = 'CUSTOM';

/**
 * An EXCLUDE entry for a column literally named `*`.
 *
 * mosaic-sql renders every column reference named `*` as the bare wildcard,
 * so `star(null, { exclude: ['*'] })` renders `EXCLUDE (*)`. This node is
 * `CUSTOM`-typed so the code generator calls its `toString`, which renders
 * the quoted identifier instead. It is still a `ColumnNameRefNode` named `*`,
 * so Mosaic's pre-aggregation lineage treats it like any other excluded
 * column. It needs no `clone()` override: the node has no children, and the
 * base `clone()` builds the same class, whose constructor takes no arguments,
 * so a clone keeps the `CUSTOM` type and the quoted rendering.
 */
class QuotedStarColumnRefNode extends ColumnNameRefNode {
  override readonly type: string = CUSTOM_NODE_TYPE;

  constructor() {
    super('*');
  }

  override toString(): string {
    return '"*"';
  }
}

/**
 * Appends `* EXCLUDE ("a", "b")` to the SELECT list of `query`: every column
 * except the named ones. Mutates and returns `query`, like `query.select()`.
 * Every name is quoted as an identifier, including `*` (a column literally
 * named `*`). With an empty list it appends a plain `*`, through mosaic-sql's
 * own `select('*')`.
 *
 * Call it once per query. Unlike `select()`, it does not de-duplicate
 * against earlier SELECT entries, so a second call (or a `select('*')`)
 * adds another star and the result repeats those columns.
 *
 * The clause is mosaic-sql's own star node, `star(null, { exclude })`, so it
 * takes part in Mosaic's pre-aggregation like any other star. The one
 * difference is an excluded `*`: mosaic-sql would render it as the bare
 * wildcard, so it is passed as a custom node that renders `"*"`. Lineage
 * resolves a column the star still selects through it; for an excluded
 * column the pre-aggregator appends that column to the SELECT list instead.
 * See `docs/core/rows-client.md` for the query shapes (such as a filtered
 * top-k subquery) that need `filterStable: false`.
 *
 * The star is appended to the query's `_select` list directly, with an empty
 * alias. `query.select(star(…))` would key the clause as `*` and replace an
 * earlier `select('*')` (or be replaced by a later one), which would change
 * the de-duplication rules above.
 *
 * @example
 * ```ts
 * selectStarExclude(Query.from('events'), ['payload', 'raw']);
 * // SELECT * EXCLUDE ("payload", "raw") FROM "events"
 * ```
 */
export function selectStarExclude<Q extends SelectQuery>(
  query: Q,
  columns: ReadonlyArray<string>,
): Q {
  for (const name of columns) {
    if (typeof name !== 'string' || name.length === 0) {
      throw new TypeError('[selectStarExclude] Every excluded column must be a non-empty string.');
    }
  }
  if (columns.length === 0) {
    return query.select('*');
  }

  const expr = star(null, {
    exclude: columns.map((name) => (name === '*' ? new QuotedStarColumnRefNode() : name)),
  });
  query._select = query._select.concat(new SelectClauseNode(expr, ''));
  return query;
}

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
