/**
 * The mosaic-sql gap helpers (`selectStarExclude`, `sqlFromParts`,
 * `andOrTrue`) depend on mosaic-sql behaviour that is not all public API, so
 * the tests pin the exact SQL a helper renders. A mosaic-sql upgrade that
 * changes that behaviour fails here. The "upstream gaps" block pins the
 * mosaic-sql behaviour each helper exists for; a failure there is the cue to
 * remove the helper.
 */
import { createAthletesDb } from '@nozzleio/test-support/duckdb';
import type { TestDb } from '@nozzleio/test-support/duckdb';
import { MosaicClient, Param, Selection, clausePoint } from '@uwdata/mosaic-core';
import * as mSql from '@uwdata/mosaic-sql';
import {
  FragmentNode,
  Query,
  StarNode,
  and,
  asc,
  column,
  count,
  cte,
  deepClone,
  eq,
  isNull,
  literal,
  not,
  sql,
  star,
} from '@uwdata/mosaic-sql';
import type { ExprNode, FilterExpr, SelectQuery } from '@uwdata/mosaic-sql';
import { beforeEach, describe, expect, expectTypeOf, test } from 'vitest';

import { andOrTrue, selectStarExclude, sqlFromParts, toResultRows } from '../src/index';
import type { SqlTemplateValue } from '../src/index';

let db: TestDb;

beforeEach(async () => {
  db = await createAthletesDb();
});

/** A bare MosaicClient whose query is built by `build`. */
class QueryClient extends MosaicClient {
  constructor(
    filterBy: Selection,
    private readonly build: (filter: FilterExpr) => SelectQuery,
  ) {
    super(filterBy);
  }

  override query(filter: FilterExpr = []): SelectQuery {
    return this.build(filter);
  }
}

async function rows(query: Query | string): Promise<Array<Record<string, unknown>>> {
  return toResultRows(await db.coordinator.query(query, { cache: false }));
}

describe('selectStarExclude', () => {
  test('renders * EXCLUDE (…) with quoted names and runs on DuckDB', async () => {
    const query = selectStarExclude(Query.from('athletes'), ['name', 'weight']).orderby(asc('id'));

    expect(String(query)).toBe(
      'SELECT * EXCLUDE ("name", "weight") FROM "athletes" ORDER BY "id" ASC',
    );
    expect((await rows(query))[0]).toEqual({ id: 1, sport: 'swim' });
  });

  test('appends to the SELECT list and returns the same query', async () => {
    const query = Query.from('athletes').select({ heavy: sql`weight > 75` });
    const result = selectStarExclude(query, ['name', 'weight', 'sport']).orderby(asc('id'));

    expect(result).toBe(query);
    expectTypeOf(result).toEqualTypeOf<SelectQuery>();
    expect(String(query)).toBe(
      'SELECT weight > 75 AS "heavy", * EXCLUDE ("name", "weight", "sport") FROM "athletes" ORDER BY "id" ASC',
    );
    expect((await rows(query))[3]).toEqual({ heavy: true, id: 4 });
  });

  test('escapes double quotes inside a column name', () => {
    expect(String(selectStarExclude(Query.from('t'), ['we"ird']))).toBe(
      'SELECT * EXCLUDE ("we""ird") FROM "t"',
    );
  });

  test('quotes a column named "*" as an identifier, not a wildcard', async () => {
    const source = Query.select({ '*': literal(1), b: literal(2) });
    const query = selectStarExclude(Query.from(source), ['*']);

    expect(String(query)).toBe('SELECT * EXCLUDE ("*") FROM (SELECT 1 AS "*", 2 AS "b")');
    expect(await rows(query)).toEqual([{ b: 2 }]);
  });

  test('an empty exclusion list selects a plain star', () => {
    expect(String(selectStarExclude(Query.from('t'), []))).toBe('SELECT * FROM "t"');
  });

  test("appends mosaic-sql's own star node", () => {
    const columns = ['name', 'weight'];
    const query = selectStarExclude(Query.from('athletes'), columns);
    const expr = query._select[0]?.expr;
    if (!(expr instanceof StarNode)) {
      throw new Error(`expected a StarNode, received ${String(expr)}`);
    }

    expect(expr.exclude.map((ref) => ref.column)).toEqual(['name', 'weight']);
    expect(String(expr)).toBe(String(star(null, { exclude: columns })));
  });

  test('does not de-duplicate against other stars', () => {
    const before = selectStarExclude(Query.from('t').select('*'), ['a']);
    expect(String(before)).toBe('SELECT *, * EXCLUDE ("a") FROM "t"');

    const after = selectStarExclude(Query.from('t'), ['a']).select('*');
    expect(String(after)).toBe('SELECT * EXCLUDE ("a"), * FROM "t"');
  });

  test.each([
    {
      via: 'FROM subquery',
      build: (filter: FilterExpr) =>
        Query.from(selectStarExclude(Query.from('athletes'), ['name']))
          .select({ weight: 'weight', n: count() })
          .groupby('weight')
          .where(filter),
    },
    {
      via: 'CTE',
      build: (filter: FilterExpr) =>
        Query.from('src')
          .with(cte('src', selectStarExclude(Query.from('athletes'), ['name'])))
          .select({ weight: 'weight', n: count() })
          .groupby('weight')
          .where(filter),
    },
  ])('pre-aggregates through a * EXCLUDE $via', async ({ build }) => {
    const selection = Selection.crossfilter();
    const clause = clausePoint('sport', 'swim', { source: {} });
    const client = new QueryClient(selection, build);

    // Lineage resolves "sport" through the star (it is not excluded), so the
    // pre-aggregator reads it from the star instead of appending a column.
    const info = db.coordinator.preaggregator.request(client, selection, clause);
    if (info === null || !('create' in info)) {
      throw new Error(`expected pre-aggregation info, received ${String(info)}`);
    }
    expect(String(info.create)).toContain('SELECT * EXCLUDE ("name") FROM "athletes"');
    // The connector names the table, so it is known once the build is done.
    await info.result;
    expect(String(info.query(clause))).toMatch(/FROM "memory"."mosaic"."preagg_[0-9a-f]+"/);

    const optimized = await rows(Query.from(info.query(clause)).select('*').orderby(asc('weight')));
    const direct = await rows(
      Query.from(client.query(clause.predicate ?? []))
        .select('*')
        .orderby(asc('weight')),
    );
    expect(optimized).toEqual(direct);
    expect(direct.length).toBeGreaterThan(0);
  });

  test('an excluded column does not resolve through the star', async () => {
    const selection = Selection.crossfilter();
    const clause = clausePoint('sport', 'swim', { source: {} });
    const client = new QueryClient(selection, (filter) =>
      Query.from(selectStarExclude(Query.from('athletes'), ['sport']))
        .select({ weight: 'weight', n: count() })
        .groupby('weight')
        .where(filter),
    );

    // "sport" is excluded, so lineage cannot read it from the star and the
    // pre-aggregator appends it to the subquery's SELECT list instead.
    const info = db.coordinator.preaggregator.request(client, selection, clause);
    if (info === null || !('create' in info)) {
      throw new Error(`expected pre-aggregation info, received ${String(info)}`);
    }
    expect(String(info.create)).toContain('SELECT * EXCLUDE ("sport"), "sport" FROM "athletes"');
    await info.result;

    // The optimized query answers, while the same query on the standard path
    // cannot bind the excluded column.
    const optimized = await rows(Query.from(info.query(clause)).select('*'));
    expect(optimized.length).toBeGreaterThan(0);
    await expect(rows(client.query(clause.predicate ?? []))).rejects.toThrow(/Binder Error/);
  });

  test('an excluded "*" survives deepClone and walk, and pre-aggregates', async () => {
    await db.coordinator.exec('CREATE TABLE starred AS SELECT "name" AS "*", * FROM athletes');
    const sub = selectStarExclude(Query.from('starred'), ['*']);

    const copy = deepClone(sub);
    expect(String(copy)).toBe('SELECT * EXCLUDE ("*") FROM "starred"');
    const excluded: Array<string> = [];
    mSql.walk(copy, (node) => {
      if (
        node instanceof mSql.ColumnNameRefNode &&
        node.column === '*' &&
        !(node instanceof StarNode)
      ) {
        excluded.push(String(node));
      }
    });
    expect(excluded).toEqual(['"*"']);

    // Lineage reads "sport" through the star; the excluded "*" does not
    // shadow it.
    const selection = Selection.crossfilter();
    const clause = clausePoint('sport', 'swim', { source: {} });
    const client = new QueryClient(selection, (filter) =>
      Query.from(selectStarExclude(Query.from('starred'), ['*']))
        .select({ weight: 'weight', n: count() })
        .groupby('weight')
        .where(filter),
    );
    const info = db.coordinator.preaggregator.request(client, selection, clause);
    if (info === null || !('create' in info)) {
      throw new Error(`expected pre-aggregation info, received ${String(info)}`);
    }
    expect(String(info.create)).toContain('SELECT * EXCLUDE ("*") FROM "starred"');
    await info.result;

    const optimized = await rows(Query.from(info.query(clause)).select('*').orderby(asc('weight')));
    const direct = await rows(
      Query.from(client.query(clause.predicate ?? []))
        .select('*')
        .orderby(asc('weight')),
    );
    expect(optimized).toEqual(direct);
    expect(direct.length).toBeGreaterThan(0);
  });

  test('rejects an empty column name', () => {
    expect(() => selectStarExclude(Query.from('t'), ['a', ''])).toThrow(TypeError);
  });
});

describe('sqlFromParts', () => {
  test('matches the sql tag for the same parts', () => {
    const fromParts = sqlFromParts(['coalesce(', ', ', ')'], column('a'), 0);

    expect(fromParts).toBeInstanceOf(FragmentNode);
    expect(String(fromParts)).toBe('coalesce("a", 0)');
    expect(String(fromParts)).toBe(String(sql`coalesce(${column('a')}, ${0})`));
  });

  test('accepts parts built at runtime', () => {
    const columns = ['a', 'b', 'c'];
    const parts = ['greatest(', ...columns.slice(1).map(() => ', '), ')'];

    expect(String(sqlFromParts(parts, ...columns.map((name) => column(name))))).toBe(
      'greatest("a", "b", "c")',
    );
    expect(String(sqlFromParts(['TRUE']))).toBe('TRUE');
  });

  test('keeps params structured and renders literals like the tag', () => {
    const param = Param.value(5);
    const fragment = sqlFromParts(['x > ', ' AND y = ', ''], param, 'raw_sql');

    expect(String(fragment)).toBe('x > 5 AND y = raw_sql');
    param.update(7);
    expect(String(fragment)).toBe('x > 7 AND y = raw_sql');
    expect(String(sqlFromParts(['', ''], new Date(Date.UTC(2026, 0, 2))))).toBe(
      "DATE '2026-01-02'",
    );
  });

  test('interpolates strings as raw SQL, like the tag; literal() quotes string data', () => {
    // Plain strings are spliced in verbatim, exactly as the `sql` tag does.
    expect(String(sqlFromParts(['SELECT ', ''], "O'Reilly"))).toBe("SELECT O'Reilly");
    expect(String(sqlFromParts(['SELECT ', ''], "O'Reilly"))).toBe(
      String(sql`SELECT ${"O'Reilly"}`),
    );
    // Wrap string data in literal() to get a quoted, escaped SQL string.
    expect(String(sqlFromParts(['SELECT ', ''], literal("O'Reilly")))).toBe("SELECT 'O''Reilly'");
    // Numbers, booleans, and dates become SQL literals.
    expect(String(sqlFromParts(['', ', ', ''], 1.5, false))).toBe('1.5, FALSE');
  });

  test('types values as the sql tag does', () => {
    expectTypeOf<SqlTemplateValue>().toEqualTypeOf<Parameters<typeof sql>[1]>();
    // @ts-expect-error objects are not template values
    sqlFromParts(['', ''], { a: 1 });
  });

  test('rejects a part count that does not match the values', () => {
    expect(() => sqlFromParts(['a', 'b'])).toThrow(RangeError);
    expect(() => sqlFromParts(['a'], 1)).toThrow(RangeError);
    expect(() => sqlFromParts([])).toThrow(RangeError);
  });
});

describe('andOrTrue', () => {
  test('renders TRUE for no clauses', () => {
    expect(String(andOrTrue())).toBe('TRUE');
    expect(String(andOrTrue(null, []))).toBe('TRUE');
    expect(String(not(andOrTrue()))).toBe('(NOT TRUE)');
  });

  test('renders like and() for one or more clauses', () => {
    expect(String(andOrTrue(eq('a', 1)))).toBe('("a" = 1)');
    expect(String(andOrTrue(eq('a', 1), null, isNull('b')))).toBe('(("a" = 1) AND ("b" IS NULL))');
    expect(String(andOrTrue([eq('a', 1), eq('b', 2)]))).toBe(String(and(eq('a', 1), eq('b', 2))));
  });

  test('filters correctly on DuckDB with and without clauses', async () => {
    const total = (filter: ExprNode) =>
      rows(
        Query.from('athletes')
          .select({ n: count() })
          .where(sql`${filter}`),
      );

    expect(await total(andOrTrue())).toEqual([{ n: 6 }]);
    expect(await total(andOrTrue(eq('sport', literal('run'))))).toEqual([{ n: 2 }]);
  });
});

/**
 * The gaps the helpers cover. When one of these fails after a mosaic-sql
 * upgrade, mosaic-sql ships the equivalent: remove the helper.
 */
describe('upstream gaps', () => {
  test('mosaic-sql renders an empty and() as an empty string', () => {
    expect(String(and())).toBe('');
  });

  test('the sql tag is not typed for string parts built at runtime', () => {
    const parts = ['TRUE'];
    // @ts-expect-error a plain string array is not a TemplateStringsArray
    expect(String(sql(parts))).toBe('TRUE');
  });

  // `selectStarExclude` passes an excluded `*` as a custom node for this.
  test('mosaic-sql renders an excluded column named * as the bare wildcard', () => {
    expect(String(star(null, { exclude: ['*'] }))).toBe('* EXCLUDE (*)');
  });

  // `selectStarExclude` appends its star directly instead of going through
  // `select()`, which keys a star clause as `*` and so replaces an earlier one.
  test("mosaic-sql's select() de-duplicates star clauses", () => {
    const query = Query.from('t')
      .select('*')
      .select(star(null, { exclude: ['a'] }));
    expect(String(query)).toBe('SELECT * EXCLUDE ("a") FROM "t"');
  });
});
