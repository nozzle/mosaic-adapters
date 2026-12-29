/**
 * The mosaic-sql gap helper (`andOrTrue`). The tests pin the exact SQL it
 * renders, so a mosaic-sql upgrade that changes it fails here. The "upstream
 * gaps" block pins the mosaic-sql behaviour it exists for; a failure there is
 * the cue to remove the helper.
 *
 * The "star exclusion" and "sql with parts built at runtime" blocks cover what
 * our clients and docs rely on from mosaic-sql itself.
 */
import { createAthletesDb } from '@nozzleio/test-support/duckdb';
import type { TestDb } from '@nozzleio/test-support/duckdb';
import { MosaicClient, Param, Selection, clausePoint } from '@uwdata/mosaic-core';
import {
  Query,
  and,
  asc,
  column,
  columns,
  count,
  cte,
  eq,
  isNull,
  lambda,
  literal,
  neq,
  not,
  sql,
  star,
} from '@uwdata/mosaic-sql';
import type { ExprNode, FilterExpr, SelectQuery } from '@uwdata/mosaic-sql';
import { beforeEach, describe, expect, test } from 'vitest';

import { andOrTrue, toResultRows } from '../src/index';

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

describe('star exclusion', () => {
  test('selects every column except the excluded ones', async () => {
    const query = Query.from('athletes')
      .select({ heavy: sql`weight > 75` }, star(null, { exclude: ['name', 'weight'] }))
      .orderby(asc('id'));

    expect(String(query)).toBe(
      'SELECT weight > 75 AS "heavy", * EXCLUDE ("name", "weight") FROM "athletes" ORDER BY "id" ASC',
    );
    expect((await rows(query))[0]).toEqual({ heavy: false, id: 1, sport: 'swim' });
  });

  test('a later star replaces an earlier one unless it has its own key', () => {
    const exclude = (name: string) => star(null, { exclude: [name] });

    // The second call wins, so "a" is selected again.
    expect(String(Query.from('t').select(exclude('a')).select(exclude('b')))).toBe(
      'SELECT * EXCLUDE ("b") FROM "t"',
    );
    expect(
      String(
        Query.from('t')
          .select('*')
          .select({ rest: exclude('a') }),
      ),
    ).toBe('SELECT *, * EXCLUDE ("a") FROM "t"');
  });

  // `star()` renders an excluded `*` as the bare wildcard, which DuckDB
  // rejects. The docs point to `columns()` for a column with that name.
  test('columns() leaves out a column named "*"', async () => {
    await db.coordinator.exec('CREATE TABLE starred AS SELECT 1 AS "*", 2 AS b');
    expect(String(star(null, { exclude: ['*'] }))).toBe('* EXCLUDE (*)');

    const named = Query.from('starred').select(columns(lambda('c', (c) => neq(c, literal('*')))));
    expect(await rows(named)).toEqual([{ b: 2 }]);

    // A client that filters outside of it can be pre-aggregated.
    const selection = Selection.crossfilter();
    const client = new QueryClient(selection, (filter) =>
      Query.from(named).select({ n: count() }).where(filter),
    );
    const clause = clausePoint('b', 2, { source: {} });
    const info = db.coordinator.preaggregator.request(client, selection, clause);
    if (info === null || !('create' in info)) {
      throw new Error(`expected pre-aggregation info, received ${String(info)}`);
    }
    await info.result;
    expect(await rows(info.query(clause))).toEqual([{ n: 1 }]);
  });

  test.each([
    {
      via: 'FROM subquery',
      build: (filter: FilterExpr) =>
        Query.from(Query.from('athletes').select(star(null, { exclude: ['name'] })))
          .select({ weight: 'weight', n: count() })
          .groupby('weight')
          .where(filter),
    },
    {
      via: 'CTE',
      build: (filter: FilterExpr) =>
        Query.from('src')
          .with(cte('src', Query.from('athletes').select(star(null, { exclude: ['name'] }))))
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

  test('filtering on an excluded column from outside fails, pre-aggregated or not', async () => {
    const selection = Selection.crossfilter();
    const clause = clausePoint('sport', 'swim', { source: {} });
    const client = new QueryClient(selection, (filter) =>
      Query.from(Query.from('athletes').select(star(null, { exclude: ['sport'] })))
        .select({ weight: 'weight', n: count() })
        .groupby('weight')
        .where(filter),
    );

    const info = db.coordinator.preaggregator.request(client, selection, clause);
    if (info === null || !('create' in info)) {
      throw new Error(`expected pre-aggregation info, received ${String(info)}`);
    }
    await expect(info.result).rejects.toThrow(/Binder Error/);
    await expect(rows(client.query(clause.predicate ?? []))).rejects.toThrow(/Binder Error/);
  });
});

// The docs point to calling `sql` directly for parts built at runtime.
describe('sql with parts built at runtime', () => {
  test('renders like the tag', () => {
    const names = ['id', 'weight'];
    const parts = ['greatest(', ...names.slice(1).map(() => ', '), ')'];
    const fragment = sql(parts, ...names.map((name) => column(name)));

    expect(String(fragment)).toBe('greatest("id", "weight")');
    expect(String(sql(['name = ', ''], literal("O'Reilly")))).toBe("name = 'O''Reilly'");
  });

  test('keeps params live', () => {
    const param = Param.value(5);
    const fragment = sql(['x > ', ''], param);
    param.update(7);
    expect(String(fragment)).toBe('x > 7');
  });

  // The changeset for removing `sqlFromParts` describes this difference.
  test('does not check that the part count matches the values', () => {
    expect(String(sql(['a > '], 1))).toBe('a > 1undefined');
    expect(String(sql(['a', ' b']))).toBe('a');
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
 * The gap the helper covers. When this fails after a mosaic-sql upgrade,
 * mosaic-sql ships the equivalent: remove the helper.
 */
describe('upstream gaps', () => {
  test('mosaic-sql renders an empty and() as an empty string', () => {
    expect(String(and())).toBe('');
  });
});
