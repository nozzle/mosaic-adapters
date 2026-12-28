import { ParamNode, isNode } from '@uwdata/mosaic-sql';
import type { Query as MosaicQuery, ParamLike } from '@uwdata/mosaic-sql';

/**
 * A static stand-in for a Param: it holds the value the Param had when the
 * query was built and never changes or notifies.
 */
function snapshotParam(param: ParamLike): ParamLike {
  const value = param.value;
  return {
    value,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  };
}

/**
 * Copy-on-write walk that swaps every `ParamNode` for one bound to a
 * snapshot of its Param. Nodes (and arrays) with no Param below them are
 * returned as-is, so a query without Params is shared, not copied.
 *
 * The walk visits every own enumerable field of every AST node rather than
 * upstream's `recurse` table, which omits fields that can hold a Param (for
 * example `_limit` / `_offset`, as in ``.limit(sql`${param}`)``).
 */
function freezeValue(value: unknown, memo: Map<object, unknown>): unknown {
  if (Array.isArray(value)) {
    const next: Array<unknown> = [];
    let changed = false;
    for (const item of value as Array<unknown>) {
      const frozen = freezeValue(item, memo);
      if (frozen !== item) {
        changed = true;
      }
      next.push(frozen);
    }
    return changed ? next : value;
  }
  if (!isNode(value)) {
    return value;
  }
  if (memo.has(value)) {
    return memo.get(value);
  }
  if (value instanceof ParamNode) {
    const frozen = new ParamNode(snapshotParam(value.param));
    memo.set(value, frozen);
    return frozen;
  }
  // Treat a node as unchanged while it is being visited, so a (never
  // expected) cycle terminates instead of recursing forever.
  memo.set(value, value);
  const changes: Record<string, unknown> = {};
  let changed = false;
  for (const key of Object.keys(value)) {
    const field = (value as unknown as Record<string, unknown>)[key];
    const frozen = freezeValue(field, memo);
    if (frozen !== field) {
      changes[key] = frozen;
      changed = true;
    }
  }
  if (!changed) {
    return value;
  }
  const copy = Object.assign(
    Object.create(Object.getPrototypeOf(value) as object) as object,
    value,
    changes,
  );
  memo.set(value, copy);
  return copy;
}

/**
 * Freeze a built main query at the Param values it was built with, without
 * mutating the consumer's query object.
 *
 * A query that interpolates a live Param (``sql`… ${param}` ``,
 * `column(param)`, …) re-renders with the Param's *current* value every
 * time it is stringified. Upstream renders the query object long after the
 * build: when it sends the request (`QueryManager.submit`), when it wraps a
 * failure (`Coordinator.updateClient`), when the query consolidator merges it
 * with other queries, and when it caches a result by SQL. Without freezing, a
 * Param change while a request is queued would send and cache the older
 * request under the newer SQL, and report its failure with SQL it never ran.
 *
 * Every `ParamNode` in the AST is rebound to a snapshot of its Param's value.
 * The copy is copy-on-write: only the nodes on the path to a Param are copied,
 * and a query without Params is returned as is. The result is an ordinary
 * query, so everything upstream derives from it (`clone()`, `deepClone`, the
 * expressions the consolidator and the pre-aggregator read, any SQL dialect)
 * renders the build-time values.
 */
export function freezeQueryParams(query: MosaicQuery): MosaicQuery {
  return freezeValue(query, new Map()) as MosaicQuery;
}
