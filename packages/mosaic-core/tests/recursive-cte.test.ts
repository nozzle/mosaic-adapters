/**
 * Data clients over mosaic-sql's `recursive_cte`: the client's filter and
 * Mosaic's pre-aggregation both have to see through the CTE.
 */
import { createAthletesDb, waitFor } from '@nozzleio/test-support/duckdb';
import type { TestDb } from '@nozzleio/test-support/duckdb';
import { Selection, clausePoint } from '@uwdata/mosaic-core';
import { Query, asc, count, cte, literal, recursive_cte, sql } from '@uwdata/mosaic-sql';
import { beforeEach, describe, expect, test } from 'vitest';

import { createRowsClient, createValuesClient } from '../src/index';

let db: TestDb;

beforeEach(async () => {
  db = await createAthletesDb();
});

/** Counts up from the `base` CTE's row while `n < 3`. */
function countToThree(): Query {
  return Query.unionAll(
    Query.from('base').select('n'),
    Query.from('t')
      .select({ n: sql`n + 1` })
      .where(sql`n < 3`),
  );
}

describe('recursive_cte in a client query', () => {
  test('a self-referencing CTE is a client source, filtered on the standard query path', async () => {
    const filterBy = Selection.crossfilter();
    const client = createRowsClient<{ n: number }>({
      coordinator: db.coordinator,
      filterBy,
      rowCount: 'none',
      query: ({ where }) =>
        Query.from('t')
          .select('n')
          .with(cte('base', Query.select({ n: literal(1) })), recursive_cte('t', countToThree()))
          .where(where)
          .orderby(asc('n')),
    });
    const expectRows = (expected: Array<number>) =>
      waitFor(() => {
        expect(client.store.state.status).toBe('success');
        expect(client.store.state.rows.map((row) => Number(row.n))).toEqual(expected);
      });

    await expectRows([1, 2, 3]);
    expect(client.store.state.lastQuery).toContain(
      'WITH RECURSIVE "base" AS (SELECT 1 AS "n"), "t" AS (',
    );

    filterBy.update(clausePoint('n', 2, { source: {} }));
    await expectRows([2]);

    client.destroy();
  });

  test.each([
    {
      body: 'reads one base table',
      preagg: true,
      build: () => recursive_cte('src', Query.from('athletes').select('*')),
      before: 6,
      after: 4,
    },
    {
      body: 'reads itself',
      preagg: false,
      build: () =>
        recursive_cte(
          'src',
          Query.unionAll(
            Query.from('athletes').select('id', 'sport'),
            Query.from('src')
              .select({ id: sql`id + 10`, sport: 'sport' })
              .where(sql`id < 10`),
          ),
        ),
      before: 12,
      after: 8,
    },
  ])(
    'an aggregate over a CTE that $body: pre-aggregated $preagg',
    async ({ preagg, build, before, after }) => {
      const filterBy = Selection.crossfilter();
      const client = createValuesClient<{ n: number }>({
        coordinator: db.coordinator,
        filterBy,
        query: ({ where }) => Query.from('src').select({ n: count() }).with(build()).where(where),
      });
      const expectCount = (n: number) =>
        waitFor(() => {
          expect(client.store.state.status).toBe('success');
          expect(Number(client.store.state.values?.n)).toBe(n);
        });

      await expectCount(before);
      filterBy.update(clausePoint('sport', 'swim', { source: {} }));
      await expectCount(after);
      expect(db.clientQueries.at(-1)!.includes('preagg_')).toBe(preagg);

      client.destroy();
    },
  );
});
