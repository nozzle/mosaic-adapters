/**
 * How data clients settle when the coordinator answers their selection
 * updates from pre-aggregated tables.
 *
 * Before such an update issues anything, the coordinator marks the client
 * pending and waits for the table to build. That mark has no response of its
 * own, and the update may end without a request at all, so the client must not
 * wait on it. The first block runs the same steps on a real DuckDB with
 * pre-aggregation on and off; the others hold builds and queries open to drive
 * each ordering exactly.
 */
import { createAthletesDb, rowsToIPC, settle, waitFor } from '@nozzleio/test-support/duckdb';
import {
  ConnectorError,
  ConnectorErrorCode,
  Coordinator,
  Param,
  Selection,
  clausePoint,
} from '@uwdata/mosaic-core';
import type { ClauseSource, Connector, ConnectorRequest } from '@uwdata/mosaic-core';
import {
  Query,
  clickHouseCodeGenerator,
  count,
  duckDBCodeGenerator,
  sql,
} from '@uwdata/mosaic-sql';
import { describe, expect, test } from 'vitest';

import { createRowsClient, createValuesClient } from '../src/index';
import type { DataClientStatus, ValuesClient } from '../src/index';

type Totals = { n: number };

const sportSource = { id: 'sport' } as ClauseSource;
/** A `sport = value` clause; `undefined` removes it. */
const sport = (value: string | undefined) => clausePoint('sport', value, { source: sportSource });

const nameSource = { id: 'name' } as ClauseSource;
const name = (value: string) => clausePoint('name', value, { source: nameSource });

interface Snapshot {
  status: DataClientStatus;
  n: number | undefined;
}

/** Record every distinct (status, value) the store goes through from now on. */
function record(client: ValuesClient<Totals>): Array<Snapshot> {
  const log: Array<Snapshot> = [];
  const push = () => {
    const { status, values } = client.store.state;
    const n = values === undefined ? undefined : Number(values.n);
    const last = log.at(-1);
    if (last?.status === status && last.n === n) {
      return;
    }
    log.push({ status, n });
  };
  push();
  client.store.subscribe(push);
  return log;
}

describe.each([{ preagg: true }, { preagg: false }])(
  'on DuckDB with pre-aggregation $preagg',
  ({ preagg }) => {
    async function createReady() {
      const db = await createAthletesDb();
      db.coordinator.preaggregator.enabled = preagg;
      const filterBy = Selection.crossfilter();
      const client = createValuesClient<Totals>({
        coordinator: db.coordinator,
        filterBy,
        query: ({ where }) => Query.from('athletes').select({ n: count() }).where(where),
      });
      const expectSettled = async (n: number) => {
        await waitFor(() => {
          expect(client.store.state.status).toBe('success');
          expect(Number(client.store.state.values?.n)).toBe(n);
        });
        await settle(20);
        expect(client.store.state.status).toBe('success');
        expect(Number(client.store.state.values?.n)).toBe(n);
      };
      await expectSettled(6);
      return { db, filterBy, client, expectSettled };
    }

    test('repeated changes, a cleared clause and a reset each settle with their own data', async () => {
      const { db, filterBy, client, expectSettled } = await createReady();

      filterBy.update(sport('swim'));
      await expectSettled(4);
      filterBy.update(sport('run'));
      await expectSettled(2);
      filterBy.update(name('Ed'));
      await expectSettled(1);
      filterBy.update(sport(undefined));
      await expectSettled(1);
      filterBy.reset();
      await expectSettled(6);
      filterBy.update(sport('swim'));
      await expectSettled(4);

      expect(db.clientQueries.some((query) => query.includes('preagg_'))).toBe(preagg);
      client.destroy();
    });

    test('rapid changes settle on the newest one', async () => {
      const { filterBy, client, expectSettled } = await createReady();

      for (const value of ['swim', 'run', 'bike', 'swim', 'run']) {
        filterBy.update(sport(value));
      }
      await expectSettled(2);
      for (const value of ['swim', 'run', 'swim']) {
        filterBy.update(sport(value));
        await Promise.resolve();
      }
      await expectSettled(4);

      client.destroy();
    });
  },
);

interface Held {
  sql: string;
  settled: boolean;
  reject: (error: Error) => void;
}

interface HeldQuery extends Held {
  resolve: (n: number) => void;
}

interface HeldBuild extends Held {
  resolve: () => void;
}

/** A coordinator with pre-aggregation on, whose builds and queries stay open. */
function createHeldDb() {
  const queries: Array<HeldQuery> = [];
  const builds: Array<HeldBuild> = [];
  const connector = {
    query(request: ConnectorRequest) {
      return new Promise<unknown>((resolve, reject) => {
        const held = {
          sql: request.sql,
          settled: false,
          reject: (error: Error) => {
            held.settled = true;
            reject(error);
          },
        };
        const answer = (value: unknown) => {
          held.settled = true;
          resolve(value);
        };
        if (request.type === 'preagg') {
          const reference = ['mosaic', `preagg_${builds.length + 1}`];
          builds.push(Object.assign(held, { resolve: () => answer({ reference }) }));
          return;
        }
        queries.push(Object.assign(held, { resolve: (n: number) => answer(rowsToIPC([{ n }])) }));
      });
    },
  } as Connector;
  const coordinator = new Coordinator(connector, {
    logger: null,
    consolidate: false,
    cache: false,
  });
  return { coordinator, queries, builds };
}

/** A settled client (`n: 6`), its Selection and its `$min` Param. */
async function createHeldClient() {
  const db = createHeldDb();
  const filterBy = Selection.crossfilter();
  const $min = Param.value(0);
  const client = createValuesClient<Totals>({
    coordinator: db.coordinator,
    filterBy,
    params: { min: $min },
    query: ({ where }) =>
      Query.from('t')
        .select({ n: count() })
        .where(where, sql`weight >= ${$min}`),
  });
  await settle(0);
  db.queries[0]!.resolve(6);
  await settle(0);
  expect(client.store.state.values).toEqual({ n: 6 });
  const log = record(client);
  return { ...db, filterBy, $min, client, log };
}

describe('waiting for a table to build', () => {
  test('stays pending on the old value during the build, then shows the answer from the table', async () => {
    const { filterBy, client, builds, queries, log } = await createHeldClient();

    filterBy.update(sport('swim'));
    await settle(0);
    expect(builds).toHaveLength(1);
    expect(queries).toHaveLength(1);
    expect(client.store.state.status).toBe('pending');

    builds[0]!.resolve();
    await settle(0);
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).toContain('"mosaic"."preagg_1"');
    queries[1]!.resolve(4);
    await settle(0);

    // The next change reuses the table.
    filterBy.update(sport('run'));
    await settle(0);
    expect(builds).toHaveLength(1);
    queries[2]!.resolve(2);
    await settle(0);

    expect(log).toEqual([
      { status: 'success', n: 6 },
      { status: 'pending', n: 6 },
      { status: 'success', n: 4 },
      { status: 'pending', n: 4 },
      { status: 'success', n: 2 },
    ]);
    expect(client.store.state.settled?.query).toBeNull();
    client.destroy();
  });

  test('an update replaced by a refetch while it waits never answers; the refetch settles the store', async () => {
    const { filterBy, client, builds, queries, log } = await createHeldClient();

    filterBy.update(sport('swim'));
    await settle(0);
    const refetch = client.refetch();
    await settle(0);
    expect(queries).toHaveLength(2);

    // The update finds itself replaced once its table is ready.
    builds[0]!.resolve();
    await settle(0);
    expect(queries).toHaveLength(2);
    expect(client.store.state.status).toBe('pending');

    queries[1]!.resolve(4);
    await refetch;
    expect(client.store.state.status).toBe('success');
    expect(client.store.state.values).toEqual({ n: 4 });
    expect(client.store.state.settled?.query).toBe(queries[1]!.sql);

    // The mark left no trace: later updates still settle.
    filterBy.update(sport('run'));
    await settle(0);
    queries[2]!.resolve(2);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 2 } });
    expect(log.map((entry) => entry.n)).toEqual([6, 6, 4, 4, 2]);
    client.destroy();
  });

  test('a result that was already in flight when the update started is dropped', async () => {
    const { filterBy, client, builds, queries, log } = await createHeldClient();

    void client.refetch();
    await settle(0);
    filterBy.update(sport('swim'));
    await settle(0);
    queries[1]!.resolve(60);
    await settle(0);
    expect(client.store.state.status).toBe('pending');

    builds[0]!.resolve();
    await settle(0);
    queries[2]!.resolve(4);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 } });
    expect(log.some((entry) => entry.n === 60)).toBe(false);
    client.destroy();
  });

  test.each([1, 3])(
    'changes made during the build settle on the newest (maxPendingUpdates: %i)',
    async (maxPendingUpdates) => {
      const { coordinator, filterBy, client, builds, queries } = await createHeldClient();
      coordinator.maxPendingUpdates = maxPendingUpdates;

      for (const value of ['swim', 'run', 'bike']) {
        filterBy.update(sport(value));
        await settle(0);
      }
      expect(builds).toHaveLength(1);
      expect(client.store.state.status).toBe('pending');

      builds[0]!.resolve();
      // Answer every query as it is issued.
      for (let round = 0; round < 3; round += 1) {
        await settle(0);
        for (const query of queries) {
          if (!query.settled) {
            query.resolve(query.sql.includes('bike') ? 1 : 99);
          }
        }
      }
      await settle(0);
      expect(queries.at(-1)!.sql).toContain('bike');
      expect(client.store.state).toMatchObject({ status: 'success', values: { n: 1 } });
      client.destroy();
    },
  );

  test("a Param change during the build supersedes the update's answer", async () => {
    const { filterBy, $min, client, builds, queries, log } = await createHeldClient();

    filterBy.update(sport('swim'));
    await settle(0);
    // The Param's own re-query is a macrotask away; the table is ready first.
    $min.update(70);
    builds[0]!.resolve();
    await settle(0);
    expect(queries).toHaveLength(3);
    expect(queries[1]!.sql).toContain('preagg_1');
    expect(queries[2]!.sql).toContain('weight >= 70');

    queries[1]!.resolve(4);
    await settle(0);
    expect(client.store.state.status).toBe('pending');

    queries[2]!.resolve(3);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 3 } });
    expect(client.store.state.settled?.query).toBe(queries[2]!.sql);
    expect(log.some((entry) => entry.n === 4)).toBe(false);
    client.destroy();
  });

  test('activating another source during the build does not lend its query to the answer', async () => {
    const { filterBy, client, builds, queries } = await createHeldClient();

    filterBy.update(sport('swim'));
    await settle(0);
    // The optimizer builds the client's query again to analyze it.
    filterBy.activate(name('Ada'));
    expect(builds).toHaveLength(2);
    await settle(0);

    builds[0]!.resolve();
    await settle(0);
    expect(queries).toHaveLength(2);
    queries[1]!.resolve(4);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 } });
    expect(client.store.state.settled?.query).toBeNull();
    client.destroy();
  });

  test('a change that lands as the build completes settles on the newest (maxPendingUpdates: 3)', async () => {
    const { coordinator, filterBy, client, builds, queries } = await createHeldClient();
    coordinator.maxPendingUpdates = 3;

    filterBy.update(sport('swim'));
    const entry = coordinator.preaggregator.entries.get(client.mosaicClient);
    const build = entry && 'result' in entry ? entry.result : null;
    builds[0]!.resolve();
    // Between the build settling and the coordinator resuming the update.
    await build;
    filterBy.update(sport('run'));
    await settle(0);
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).toContain('run');
    queries[1]!.resolve(2);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 2 } });
    client.destroy();
  });

  test('activating another source as the build completes does not lend its query to the answer', async () => {
    const { coordinator, filterBy, client, builds, queries } = await createHeldClient();

    filterBy.update(sport('swim'));
    const entry = coordinator.preaggregator.entries.get(client.mosaicClient);
    const build = entry && 'result' in entry ? entry.result : null;
    builds[0]!.resolve();
    await build;
    filterBy.activate(name('Ada'));
    await settle(0);
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).toContain('preagg_1');
    queries[1]!.resolve(4);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 } });
    expect(client.store.state.settled?.query).toBeNull();
    client.destroy();
  });

  test('activating another source as a cached table is read keeps a newer Param value current', async () => {
    const { filterBy, $min, client, builds, queries, log } = await createHeldClient();
    filterBy.update(sport('swim'));
    builds[0]!.resolve();
    await settle(0);
    queries[1]!.resolve(4);
    await settle(0);

    filterBy.update(sport('run'));
    await Promise.resolve();
    filterBy.activate(name('Ada'));
    $min.update(70);
    await settle(0);
    // The table answers for the old Param value, or fails; neither shows.
    queries[2]!.reject(new Error('boom'));
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'pending', values: { n: 4 }, error: null });

    for (const query of queries) {
      if (!query.settled) {
        query.resolve(0);
      }
    }
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 0 } });
    expect(client.store.state.settled?.query).toContain('weight >= 70');
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    client.destroy();
  });

  test('destroying the client during the build leaves its store alone', async () => {
    const { filterBy, client, builds, queries, log } = await createHeldClient();

    filterBy.update(sport('swim'));
    await settle(0);
    client.destroy();
    builds[0]!.resolve();
    await settle(0);

    expect(queries).toHaveLength(1);
    expect(log.at(-1)).toEqual({ status: 'pending', n: 6 });
  });
});

describe('falling back from a table', () => {
  test("a failed build settles with the client's own query, without an error", async () => {
    const { filterBy, client, builds, queries, log } = await createHeldClient();

    filterBy.update(sport('swim'));
    await settle(0);
    builds[0]!.reject(new Error('read-only database'));
    await settle(0);
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).toContain('FROM "t"');
    queries[1]!.resolve(4);
    await settle(0);

    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 }, error: null });
    expect(client.store.state.settled?.query).toBe(queries[1]!.sql);
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    client.destroy();
  });

  test("a failed query on the table settles with the client's own query, without an error", async () => {
    const { filterBy, client, builds, queries, log } = await createHeldClient();

    filterBy.update(sport('swim'));
    await settle(0);
    builds[0]!.resolve();
    await settle(0);
    queries[1]!.reject(new Error('boom'));
    await settle(0);
    expect(queries).toHaveLength(3);
    expect(queries[2]!.sql).toContain('FROM "t"');
    expect(client.store.state.status).toBe('pending');
    queries[2]!.resolve(4);
    await settle(0);

    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 }, error: null });
    expect(client.store.state.settled?.query).toBe(queries[2]!.sql);
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    client.destroy();
  });

  test('a change made as a query on the table fails may read the same table, and fail quietly too', async () => {
    const { coordinator, filterBy, client, builds, queries, log } = await createHeldClient();
    coordinator.maxPendingUpdates = 3;
    filterBy.update(sport('swim'));
    builds[0]!.resolve();
    await settle(0);

    // The change lands after the failure and before the fallback query.
    const { mosaicClient } = client;
    const queryError = mosaicClient.queryError.bind(mosaicClient);
    mosaicClient.queryError = (error) => {
      mosaicClient.queryError = queryError;
      queryError(error);
      filterBy.update(sport('run'));
      return mosaicClient;
    };
    queries[1]!.reject(new Error('boom'));
    await settle(0);
    expect(queries[2]!.sql).toContain('preagg_1');
    queries[2]!.reject(new Error('boom'));
    await settle(0);
    queries[3]!.resolve(2);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 2 }, error: null });
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    client.destroy();
  });

  test('activity on an unrelated Selection does not turn a failed table query into an error', async () => {
    const { coordinator, filterBy, client, builds, queries, log } = await createHeldClient();
    const other = Selection.crossfilter();
    const bystander = createValuesClient<Totals>({
      coordinator,
      filterBy: other,
      query: ({ where }) => Query.from('u').select({ n: count() }).where(where),
    });
    await settle(0);
    queries[1]!.resolve(1);
    await settle(0);

    filterBy.update(sport('swim'));
    await settle(0);
    // The coordinator forgets every client's entry when the active source changes.
    other.activate(name('Ada'));
    builds[0]!.resolve();
    await settle(0);
    expect(queries[2]!.sql).toContain('preagg_1');
    queries[2]!.reject(new Error('boom'));
    await settle(0);
    queries[3]!.resolve(4);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 } });
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    bystander.destroy();
    client.destroy();
  });

  test('a change from another source during the build may fail quietly on its own table', async () => {
    const { coordinator, filterBy, client, builds, queries, log } = await createHeldClient();
    coordinator.maxPendingUpdates = 3;
    filterBy.update(sport('swim'));
    await settle(0);
    filterBy.update(name('Ada'));
    await settle(0);
    expect(builds).toHaveLength(2);
    builds[0]!.resolve();
    builds[1]!.resolve();
    await settle(0);
    // Only the newer update goes on to read its table.
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).toContain('preagg_2');
    queries[1]!.reject(new Error('boom'));
    await settle(0);
    queries[2]!.resolve(1);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 1 } });
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    client.destroy();
  });

  test('a table replaced while a query on it is in flight does not turn its failure into an error', async () => {
    const { coordinator, filterBy, client, builds, queries, log } = await createHeldClient();
    // Shares the client's table, but reads it with different SQL.
    const sibling = createValuesClient<{ total: number }>({
      coordinator,
      filterBy,
      query: ({ where }) =>
        Query.from('t')
          .select({ total: count() })
          .where(where, sql`weight >= 0`),
    });
    await settle(0);
    queries[1]!.resolve(6);
    filterBy.update(sport('swim'));
    await settle(0);
    expect(builds).toHaveLength(1);
    builds[0]!.resolve();
    await settle(0);
    const [read, siblingRead] = queries.slice(2);
    expect(read!.sql).toContain('AS "n"');
    expect(siblingRead!.sql).toContain('AS "total"');

    const gone = () =>
      new ConnectorError('table not found', {
        code: ConnectorErrorCode.TableNotFound,
        reference: ['mosaic', 'preagg_1'],
      });
    siblingRead!.reject(gone());
    await settle(0);
    expect(builds).toHaveLength(2);
    // An activation makes the coordinator move the client to the new table.
    filterBy.activate(sport('swim'));
    builds[1]!.resolve();
    await settle(0);
    read!.reject(gone());
    await settle(0);
    for (const query of queries) {
      if (!query.settled) {
        expect(query.sql).toContain('preagg_2');
        query.resolve(4);
      }
    }
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 } });
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    sibling.destroy();
    client.destroy();
  });

  test("a failed query on the table in another SQL dialect settles with the client's own query", async () => {
    const { coordinator, filterBy, client, builds, queries, log } = await createHeldClient();
    coordinator.manager.sqlCodegen(clickHouseCodeGenerator);

    filterBy.update(sport('swim'));
    builds[0]!.resolve();
    await settle(0);
    expect(queries[1]!.sql).toContain('preagg_1');
    queries[1]!.reject(new Error('boom'));
    await settle(0);
    expect(queries[2]!.sql).not.toContain('preagg_1');
    queries[2]!.resolve(4);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 }, error: null });
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    client.destroy();
  });

  test("a table query the SQL dialect cannot express settles with the client's own query", async () => {
    const { coordinator, filterBy, client, builds, queries, log } = await createHeldClient();
    const dialect = Object.create(duckDBCodeGenerator) as typeof duckDBCodeGenerator;
    dialect.toString = (node) => {
      const text = duckDBCodeGenerator.toString(node);
      if (text.includes('preagg_')) {
        throw new Error('unsupported');
      }
      return text;
    };
    coordinator.manager.sqlCodegen(dialect);

    filterBy.update(sport('swim'));
    builds[0]!.resolve();
    await settle(0);
    // The query on the table never reached the database.
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).toContain('FROM "t"');
    queries[1]!.resolve(4);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 }, error: null });
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    client.destroy();
  });

  test("the client's own query failing too is an error", async () => {
    const { filterBy, client, builds, queries } = await createHeldClient();

    filterBy.update(sport('swim'));
    await settle(0);
    builds[0]!.reject(new Error('read-only database'));
    await settle(0);
    queries[1]!.reject(new Error('boom'));
    await settle(0);
    expect(client.store.state.status).toBe('error');
    expect(client.store.state.error?.message).toContain('boom');
    client.destroy();
  });

  /** Drives an update to the rebuild of a table the server has dropped. */
  async function createRebuilding() {
    const context = await createHeldClient();
    const { filterBy, builds, queries } = context;
    filterBy.update(sport('swim'));
    await settle(0);
    builds[0]!.resolve();
    await settle(0);
    queries[1]!.reject(
      new ConnectorError('table not found', {
        code: ConnectorErrorCode.TableNotFound,
        reference: ['mosaic', 'preagg_1'],
      }),
    );
    await settle(0);
    expect(builds).toHaveLength(2);
    expect(queries).toHaveLength(2);
    return context;
  }

  test('a dropped table is rebuilt and answers the update', async () => {
    const { client, builds, queries, log } = await createRebuilding();
    expect(client.store.state.status).toBe('pending');

    builds[1]!.resolve();
    await settle(0);
    expect(queries).toHaveLength(3);
    expect(queries[2]!.sql).toContain('preagg_2');
    queries[2]!.resolve(4);
    await settle(0);

    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 }, error: null });
    expect(client.store.state.settled?.query).toBeNull();
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    client.destroy();
  });

  test.each([1, 3])(
    'a selection change during the rebuild settles on the new value (maxPendingUpdates: %i)',
    async (maxPendingUpdates) => {
      const { coordinator, filterBy, client, builds, queries } = await createRebuilding();
      coordinator.maxPendingUpdates = maxPendingUpdates;

      filterBy.update(sport('run'));
      await settle(0);
      expect(client.store.state.status).toBe('pending');

      builds[1]!.resolve();
      for (let round = 0; round < 3; round += 1) {
        await settle(0);
        for (const query of queries) {
          if (!query.settled) {
            query.resolve(query.sql.includes('run') ? 2 : 4);
          }
        }
      }
      await settle(0);
      expect(queries.at(-1)!.sql).toContain('run');
      expect(client.store.state).toMatchObject({ status: 'success', values: { n: 2 } });
      client.destroy();
    },
  );

  test.each([1, 3])(
    'a change from another source during the rebuild settles on the new value (maxPendingUpdates: %i)',
    async (maxPendingUpdates) => {
      const { coordinator, filterBy, client, builds, queries } = await createRebuilding();
      coordinator.maxPendingUpdates = maxPendingUpdates;

      filterBy.update(name('Ada'));
      for (let round = 0; round < 4; round += 1) {
        await settle(0);
        for (const build of builds) {
          if (!build.settled) {
            build.resolve();
          }
        }
        for (const query of queries) {
          if (!query.settled) {
            query.resolve(query.sql.includes('Ada') ? 1 : 4);
          }
        }
      }
      await settle(0);
      expect(queries.at(-1)!.sql).toContain('Ada');
      expect(client.store.state).toMatchObject({ status: 'success', values: { n: 1 } });
      client.destroy();
    },
  );

  test.each([0, 1, 2, 3, 4, 5, 6])(
    'a change %i microtasks after the rebuild settles on the new value (maxPendingUpdates: 3)',
    async (microtasks) => {
      const { coordinator, filterBy, client, builds, queries } = await createRebuilding();
      coordinator.maxPendingUpdates = 3;
      const entry = coordinator.preaggregator.entries.get(client.mosaicClient);
      const rebuild = entry && 'result' in entry ? entry.result : null;

      builds[1]!.resolve();
      await rebuild;
      for (let step = 0; step < microtasks; step += 1) {
        await Promise.resolve();
      }
      filterBy.update(sport('run'));
      for (let round = 0; round < 3; round += 1) {
        await settle(0);
        for (const query of queries) {
          if (!query.settled) {
            query.resolve(query.sql.includes('run') ? 2 : 4);
          }
        }
      }
      await settle(0);
      expect(queries.at(-1)!.sql).toContain('run');
      expect(client.store.state).toMatchObject({ status: 'success', values: { n: 2 } });

      // Nothing is left over to swallow the next answer.
      filterBy.update(sport('swim'));
      await settle(0);
      queries.at(-1)!.resolve(4);
      await settle(0);
      expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 } });
      client.destroy();
    },
  );

  test.each([0, 1, 2, 3, 4])(
    'a change replaced by a refetch %i microtasks after the rebuild settles on the refetch',
    async (microtasks) => {
      const { coordinator, filterBy, client, builds, queries } = await createRebuilding();
      coordinator.maxPendingUpdates = 3;
      const entry = coordinator.preaggregator.entries.get(client.mosaicClient);
      const rebuild = entry && 'result' in entry ? entry.result : null;

      builds[1]!.resolve();
      await rebuild;
      for (let step = 0; step < microtasks; step += 1) {
        await Promise.resolve();
      }
      filterBy.update(sport('run'));
      void client.refetch();
      await settle(0);
      for (const query of queries) {
        if (!query.settled) {
          query.resolve(query.sql.includes('run') ? 2 : 4);
        }
      }
      await settle(0);
      expect(client.store.state).toMatchObject({ status: 'success', values: { n: 2 } });
      expect(client.store.state.settled?.query).toContain('run');
      client.destroy();
    },
  );

  test('activating another source during the rebuild falls back to the client query', async () => {
    const { filterBy, client, builds, queries } = await createRebuilding();

    filterBy.activate(name('Ada'));
    builds[1]!.resolve();
    await settle(0);
    expect(queries).toHaveLength(3);
    expect(queries[2]!.sql).toContain('FROM "t"');
    queries[2]!.resolve(4);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 } });
    expect(client.store.state.settled?.query).toBe(queries[2]!.sql);
    client.destroy();
  });

  test.each(['updateClient', 'requestQuery'])(
    'a custom query through %s that fails during the rebuild is an error',
    async (method) => {
      const { coordinator, client, builds, queries } = await createRebuilding();

      const custom = Query.from('nope').select({ n: count() });
      if (method === 'updateClient') {
        void coordinator.updateClient(client.mosaicClient, custom);
      } else {
        void client.mosaicClient.requestQuery(custom);
      }
      await settle(0);
      queries[2]!.reject(new Error('boom'));
      builds[1]!.resolve();
      await settle(0);
      expect(queries).toHaveLength(3);
      expect(client.store.state.status).toBe('error');
      client.destroy();
    },
  );

  test('a Param change during the rebuild settles with the new value', async () => {
    const { $min, client, builds, queries } = await createRebuilding();

    $min.update(70);
    await settle(0);
    expect(queries).toHaveLength(3);
    builds[1]!.resolve();
    await settle(0);
    expect(queries).toHaveLength(3);
    queries[2]!.resolve(3);
    await settle(0);

    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 3 } });
    expect(client.store.state.settled?.query).toBe(queries[2]!.sql);
    client.destroy();
  });
});

describe('requests made through Mosaic itself', () => {
  test('building the query to inspect it does not disturb the next update', async () => {
    const { filterBy, client, builds, queries } = await createHeldClient();
    filterBy.update(sport('swim'));
    builds[0]!.resolve();
    await settle(0);
    queries[1]!.resolve(4);
    await settle(0);

    client.mosaicClient.query();
    filterBy.update(sport('run'));
    await settle(0);
    queries[2]!.resolve(2);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 2 } });
    expect(client.store.state.settled?.query).toBeNull();
    client.destroy();
  });

  test('a custom query is one more request: a later refetch supersedes it', async () => {
    const { coordinator, client, queries, log } = await createHeldClient();

    void coordinator.updateClient(client.mosaicClient, 'SELECT 60 AS n');
    void client.refetch();
    await settle(0);
    queries[1]!.resolve(60);
    await settle(0);
    expect(client.store.state.status).toBe('pending');
    queries[2]!.resolve(5);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 5 } });
    expect(client.store.state.settled?.query).toBe(queries[2]!.sql);
    expect(log.some((entry) => entry.n === 60)).toBe(false);
    client.destroy();
  });

  test.each(['updateClient', 'requestQuery'])(
    'a custom query through %s that fails while a table builds is an error',
    async (method) => {
      const { coordinator, filterBy, client, builds, queries } = await createHeldClient();

      filterBy.update(sport('swim'));
      await settle(0);
      const custom = Query.from('nope').select({ n: count() });
      if (method === 'updateClient') {
        void coordinator.updateClient(client.mosaicClient, custom);
      } else {
        void client.mosaicClient.requestQuery(custom);
      }
      await settle(0);
      queries[1]!.reject(new Error('boom'));
      builds[0]!.resolve();
      await settle(0);
      // The query replaced the update, so nothing else follows.
      expect(queries).toHaveLength(2);
      expect(client.store.state.status).toBe('error');
      client.destroy();
    },
  );

  test('a custom query that fails while another client rebuilds a shared table is an error', async () => {
    const { coordinator, filterBy, client, builds, queries } = await createHeldClient();
    // Same query and clause source, so both clients read one table.
    const twinFilter = Selection.crossfilter();
    const twin = createValuesClient<Totals>({
      coordinator,
      filterBy: twinFilter,
      query: ({ where }) =>
        Query.from('t')
          .select({ n: count() })
          .where(where, sql`weight >= 0`),
    });
    await settle(0);
    queries[1]!.resolve(6);
    filterBy.update(sport('swim'));
    twinFilter.update(sport('swim'));
    await settle(0);
    expect(builds).toHaveLength(1);
    builds[0]!.resolve();
    await settle(0);
    // Identical reads share one database query.
    queries[2]!.resolve(4);
    await settle(0);
    expect(twin.store.state).toMatchObject({ status: 'success', values: { n: 4 } });

    // One client finds the table gone; the twin's next update joins the rebuild.
    filterBy.update(sport('run'));
    await settle(0);
    queries[3]!.reject(
      new ConnectorError('table not found', {
        code: ConnectorErrorCode.TableNotFound,
        reference: ['mosaic', 'preagg_1'],
      }),
    );
    await settle(0);
    expect(builds).toHaveLength(2);
    twinFilter.update(sport('run'));
    await settle(0);
    void coordinator.updateClient(twin.mosaicClient, 'SELECT nope');
    await settle(0);
    queries[4]!.reject(new Error('boom'));
    await settle(0);
    builds[1]!.resolve();
    await settle(0);
    queries[5]!.resolve(2);
    await settle(0);

    expect(queries).toHaveLength(6);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 2 } });
    expect(twin.store.state.status).toBe('error');
    twin.destroy();
    client.destroy();
  });

  test('a custom query right after a change answered from a table is an error if it fails', async () => {
    const { coordinator, filterBy, client, builds, queries } = await createHeldClient();
    filterBy.update(sport('swim'));
    builds[0]!.resolve();
    await settle(0);
    queries[1]!.resolve(4);
    await settle(0);

    filterBy.update(sport('run'));
    void coordinator.updateClient(client.mosaicClient, 'SELECT nope');
    await settle(0);
    expect(queries).toHaveLength(3);
    queries[2]!.reject(new Error('boom'));
    await settle(0);
    expect(client.store.state.status).toBe('error');
    client.destroy();
  });

  test.each([
    'SELECT count(*) AS "n" FROM "preagg_1"',
    'SELECT count(*) AS "n" FROM "archive"."mosaic"."preagg_1"',
    'SELECT count(*) AS "n" FROM "archive". "mosaic"."preagg_1"',
    'SELECT count(*) AS "n" FROM "mosaic"."preagg_1"."events"',
    'SELECT "mosaic"."preagg_1" AS "n" FROM "t"',
    'SELECT count(*) AS "n" FROM "mosaic"."preagg_1"',
  ])(
    'a failed custom query is not taken for a read of the table mosaic.preagg_1: %s',
    async (custom) => {
      const { coordinator, filterBy, client, builds, queries } = await createHeldClient();
      filterBy.update(sport('swim'));
      builds[0]!.resolve();
      await settle(0);
      expect(queries[1]!.sql).toContain('FROM "mosaic"."preagg_1"');
      queries[1]!.resolve(4);
      await settle(0);

      filterBy.update(sport('run'));
      void coordinator.updateClient(client.mosaicClient, custom);
      await settle(0);
      queries[2]!.reject(new Error('boom'));
      await settle(0);
      expect(client.store.state.status).toBe('error');
      client.destroy();
    },
  );

  test('a custom query that fails is an error', async () => {
    const { coordinator, client, queries } = await createHeldClient();

    void coordinator.updateClient(client.mosaicClient, 'SELECT nope');
    await settle(0);
    queries[1]!.reject(new Error('boom'));
    await settle(0);
    expect(client.store.state.status).toBe('error');
    client.destroy();
  });
});

describe('a table built from older Param values', () => {
  test.each([true, false])(
    'an answer from before a change made while disabled never shows once re-enabled (pre-aggregation %s)',
    async (preagg) => {
      const { coordinator, filterBy, $min, client, builds, queries, log } =
        await createHeldClient();
      coordinator.preaggregator.enabled = preagg;
      filterBy.update(sport('swim'));
      builds[0]?.resolve();
      await settle(0);
      expect(queries).toHaveLength(2);

      client.setEnabled(false);
      $min.update(70);
      client.setEnabled(true);
      queries[1]!.resolve(99);
      await settle(0);
      expect(client.store.state.status).toBe('pending');
      expect(queries).toHaveLength(3);
      queries[2]!.resolve(3);
      await settle(0);
      expect(client.store.state).toMatchObject({ status: 'success', values: { n: 3 } });
      expect(log.some((entry) => entry.n === 99)).toBe(false);
      client.destroy();
    },
  );

  test('its answer never shows when the value changed while the client was disabled', async () => {
    const { filterBy, $min, client, builds, queries, log } = await createHeldClient();
    filterBy.update(sport('swim'));
    builds[0]!.resolve();
    await settle(0);
    queries[1]!.resolve(4);
    await settle(0);

    client.setEnabled(false);
    $min.update(70);
    client.setEnabled(true);
    filterBy.update(sport('run'));
    for (let round = 0; round < 4; round += 1) {
      builds[1]?.resolve();
      for (const query of queries) {
        if (!query.settled) {
          query.resolve(query.sql.includes('preagg_1') ? 99 : 0);
        }
      }
      await settle(0);
    }
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 0 } });
    expect(log.some((entry) => entry.n === 99)).toBe(false);
    client.destroy();
  });

  test('its answer never shows after a reset re-queried the client in between', async () => {
    const { filterBy, $min, client, builds, queries, log } = await createHeldClient();
    filterBy.update(sport('swim'));
    builds[0]!.resolve();
    await settle(0);
    queries[1]!.resolve(4);
    await settle(0);

    $min.update(70);
    filterBy.reset();
    filterBy.update(sport('run'));
    for (let round = 0; round < 4; round += 1) {
      for (const query of queries) {
        if (!query.settled) {
          query.resolve(query.sql.includes('preagg_1') ? 99 : query.sql.includes('run') ? 0 : 3);
        }
      }
      await settle(0);
    }
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 0 } });
    expect(log.some((entry) => entry.n === 99)).toBe(false);
    client.destroy();
  });

  test('its answer never shows once the new value waits to be queried', async () => {
    const db = await createAthletesDb();
    const filterBy = Selection.crossfilter();
    const $min = Param.value(0);
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      filterBy,
      params: { min: $min },
      query: ({ where }) =>
        Query.from('athletes')
          .select({ n: count() })
          .where(where, sql`weight >= ${$min}`),
    });
    const settledOn = async (n: number) => {
      await waitFor(() => {
        expect(client.store.state.status).toBe('success');
        expect(Number(client.store.state.values?.n)).toBe(n);
      });
    };
    await settledOn(6);
    filterBy.update(sport('swim'));
    await settledOn(4);
    const log = record(client);

    // The cached table was built with `$min` at 0 and counts two runners. At
    // 70 there are none.
    $min.update(70);
    filterBy.update(sport('run'));
    await settledOn(0);
    await settle();

    expect(log).toEqual([
      { status: 'success', n: 4 },
      { status: 'pending', n: 4 },
      { status: 'success', n: 0 },
    ]);
    expect(client.store.state.settled?.query).toContain('weight >= 70');

    // Later updates are answered from a table built with the new value.
    filterBy.update(sport('swim'));
    await settledOn(3);
    expect(client.store.state.settled?.query).toBeNull();
    client.destroy();
  });
});

describe('cancellation and clearing', () => {
  test('initialize() on a connected client keeps track of the requests in flight', async () => {
    const { $min, client, queries, log } = await createHeldClient();

    void client.refetch();
    $min.update(70);
    await settle(0);
    client.mosaicClient.initialize();
    await settle(0);
    queries[1]!.resolve(60);
    await settle(0);
    expect(client.store.state.status).toBe('pending');

    for (const query of queries) {
      if (!query.settled) {
        query.resolve(3);
      }
    }
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 3 } });
    expect(client.store.state.settled?.query).toContain('weight >= 70');
    expect(log.some((entry) => entry.n === 60)).toBe(false);
    client.destroy();
  });

  test("cancelling the query on the table settles with the client's own query", async () => {
    const { coordinator, filterBy, client, builds, queries, log } = await createHeldClient();
    const issued: Array<Promise<unknown>> = [];
    const query = coordinator.query.bind(coordinator);
    coordinator.query = (...args) => {
      const result = query(...args);
      issued.push(result);
      return result;
    };

    filterBy.update(sport('swim'));
    await settle(0);
    builds[0]!.resolve();
    await settle(0);
    coordinator.cancel([issued[0]!]);
    await settle(0);
    expect(queries).toHaveLength(3);
    expect(queries[2]!.sql).toContain('FROM "t"');
    queries[2]!.resolve(4);
    await settle(0);

    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 }, error: null });
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    client.destroy();
  });

  test('clear({ clients: false }) during a build re-queries the client', async () => {
    const { coordinator, filterBy, client, queries, log } = await createHeldClient();

    filterBy.update(sport('swim'));
    await settle(0);
    coordinator.clear({ clients: false });
    await settle(0);
    expect(queries).toHaveLength(2);
    expect(queries[1]!.sql).toContain('FROM "t"');
    queries[1]!.resolve(4);
    await settle(0);

    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 } });
    expect(log.some((entry) => entry.status === 'error')).toBe(false);
    client.destroy();
  });

  test.each(['a query', 'a table read'])(
    'a client reconnected after clear() forgets %s that was in flight',
    async (kind) => {
      const { coordinator, filterBy, client, builds, queries } = await createHeldClient();
      if (kind === 'a query') {
        void client.refetch();
      } else {
        filterBy.update(sport('swim'));
        builds[0]!.resolve();
      }
      await settle(0);
      expect(queries).toHaveLength(2);

      coordinator.clear();
      coordinator.connect(client.mosaicClient);
      for (const n of [11, 12, 13]) {
        await settle(0);
        queries.at(-1)!.resolve(n);
        await settle(0);
        expect(client.store.state).toMatchObject({ status: 'success', values: { n } });
        void client.refetch();
      }
      client.destroy();
    },
  );

  test('a client reconnected after clear() settles, whatever it was waiting for', async () => {
    const { coordinator, filterBy, client, queries } = await createHeldClient();

    void client.refetch();
    await settle(0);
    filterBy.update(sport('swim'));
    await settle(0);
    coordinator.clear();
    await settle(0);
    // A disconnected client gets no result and no error.
    expect(client.store.state).toMatchObject({ status: 'pending', error: null });

    coordinator.connect(client.mosaicClient);
    await settle(0);
    queries.at(-1)!.resolve(4);
    await settle(0);
    expect(client.store.state).toMatchObject({ status: 'success', values: { n: 4 } });
    client.destroy();
  });
});

describe('clauses that change while another source is active', () => {
  async function createTotals() {
    const db = await createAthletesDb();
    const filterBy = Selection.crossfilter();
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      filterBy,
      query: ({ where }) => Query.from('athletes').select({ n: count() }).where(where),
    });
    const settledOn = async (n: number) => {
      await waitFor(() => {
        expect(client.store.state.status).toBe('success');
        expect(Number(client.store.state.values?.n)).toBe(n);
      });
    };
    await settledOn(6);
    return { client, filterBy, settledOn };
  }

  test('a table is built and read while other clauses are set', async () => {
    const { client, filterBy, settledOn } = await createTotals();
    filterBy.update(name('Ada'));
    await settledOn(1);
    filterBy.update(sport('run'));
    await settledOn(0);
    filterBy.update(sport('swim'));
    await settledOn(1);
    // `null`: answered from the table, not by the client's own query.
    expect(client.store.state.settled?.query).toBeNull();
    client.destroy();
  });

  test('a reset followed by the same source answers without the old clauses', async () => {
    const { client, filterBy, settledOn } = await createTotals();
    filterBy.update(name('Ada'));
    await settledOn(1);
    filterBy.update(sport('swim'));
    await settledOn(1);
    filterBy.reset();
    await settledOn(6);
    filterBy.update(sport('swim'));
    await settledOn(4);
    expect(client.store.state.settled?.query).toBeNull();
    client.destroy();
  });

  test('a change held back between two changes from one source is not lost', async () => {
    const { client, filterBy, settledOn } = await createTotals();
    filterBy.update(sport('swim'));
    await settledOn(4);
    filterBy.update(sport('run'));
    filterBy.update(name('Ada'));
    filterBy.update(sport('swim'));
    await settledOn(1);
    expect(client.store.state.settled?.query).toBeNull();
    client.destroy();
  });

  test('a Selection routed to both WHERE and HAVING keeps up with its clause', async () => {
    const db = await createAthletesDb();
    const both = Selection.crossfilter();
    const client = createValuesClient<{ sport: string; n: number }>({
      coordinator: db.coordinator,
      filterBy: both,
      havingBy: both,
      // Overridden: Mosaic cannot pre-aggregate a filter used in HAVING.
      filterStable: true,
      query: ({ where, having }) =>
        Query.from('athletes')
          .select({ sport: 'sport', n: count() })
          .groupby('sport')
          .where(where)
          .having(having),
    });
    for (const [value, n] of [
      ['swim', 4],
      ['run', 2],
      ['swim', 4],
    ] as const) {
      both.update(sport(value));
      await waitFor(() => {
        expect(client.store.state).toMatchObject({ status: 'success', values: { sport: value } });
        expect(Number(client.store.state.values?.n)).toBe(n);
      });
    }
    client.destroy();
  });
});

describe('queries Mosaic builds only to analyze them', () => {
  test('activating a source sends nothing and leaves the store alone', async () => {
    const db = await createAthletesDb();
    const filterBy = Selection.crossfilter();
    const client = createRowsClient({
      coordinator: db.coordinator,
      query: 'athletes',
      filterBy,
      rowCount: 'query',
    });
    filterBy.update(sport('swim'));
    await waitFor(() => {
      expect(client.store.state).toMatchObject({ status: 'success', totalRows: 4 });
      expect(client.store.state.rows).toHaveLength(4);
    });
    await settle();
    const before = client.store.state;
    const sent = db.connectorQueries.length;

    filterBy.activate(name('Ada'));
    expect(String(client.mosaicClient.query())).not.toContain('WHERE');
    expect(String(client.mosaicClient.query(false))).toContain('WHERE FALSE');
    await settle();

    expect(db.connectorQueries).toHaveLength(sent);
    expect(client.store.state).toBe(before);
    client.destroy();
  });

  test.each([1, 3])(
    'a row count matches the rows of a grouped query (maxPendingUpdates: %i)',
    async (maxPendingUpdates) => {
      const db = await createAthletesDb();
      db.coordinator.maxPendingUpdates = maxPendingUpdates;
      const filterBy = Selection.crossfilter();
      const client = createRowsClient({
        coordinator: db.coordinator,
        filterBy,
        rowCount: 'query',
        query: ({ where }) =>
          Query.from('athletes').select({ name: 'name', n: count() }).groupby('name').where(where),
      });
      const settledOn = async (rows: number) => {
        await waitFor(() => {
          expect(client.store.state).toMatchObject({ status: 'success', totalRows: rows });
          expect(client.store.state.rows).toHaveLength(rows);
        });
      };
      await settledOn(6);
      filterBy.update(sport('swim'));
      await settledOn(4);
      filterBy.update(sport('swim'));
      await Promise.resolve();
      filterBy.update(sport('run'));
      await settledOn(2);
      await settle();
      await settledOn(2);
      client.destroy();
    },
  );

  test.each(['updateClient', 'requestQuery'])(
    'a custom query through %s right after activating sends no row count',
    async (method) => {
      const db = await createAthletesDb();
      const filterBy = Selection.crossfilter();
      const client = createRowsClient({
        coordinator: db.coordinator,
        query: 'athletes',
        filterBy,
        rowCount: 'query',
      });
      filterBy.update(sport('swim'));
      await waitFor(() => {
        expect(client.store.state).toMatchObject({ status: 'success', totalRows: 4 });
      });
      await settle();
      const { lastQuery } = client.store.state;
      const sent = db.connectorQueries.length;

      const custom = Query.from('athletes')
        .select('*')
        .where(sql`sport = 'run'`);
      filterBy.activate(name('Ada'));
      if (method === 'updateClient') {
        await db.coordinator.updateClient(client.mosaicClient, custom);
      } else {
        await client.mosaicClient.requestQuery(custom);
      }
      await settle();

      expect(db.connectorQueries).toHaveLength(sent + 1);
      expect(client.store.state).toMatchObject({ status: 'success', totalRows: 4, lastQuery });
      expect(client.store.state.settled?.query).toBeNull();
      expect(client.store.state.rows).toHaveLength(2);
      client.destroy();
    },
  );

  test.each(['updateClient', 'requestQuery'])(
    'a query the client built keeps its row count and SQL when sent through %s',
    async (method) => {
      const db = await createAthletesDb();
      const filterBy = Selection.crossfilter();
      const client = createRowsClient({
        coordinator: db.coordinator,
        query: 'athletes',
        filterBy,
        rowCount: 'query',
      });
      filterBy.update(sport('swim'));
      await waitFor(() => {
        expect(client.store.state).toMatchObject({ status: 'success', totalRows: 4 });
      });
      await settle();

      const { mosaicClient } = client;
      for (const [filter, rows] of [
        [sql`sport = 'run'`, 2],
        [undefined, 6],
      ] as const) {
        const query = mosaicClient.query(filter) as Query;
        if (method === 'updateClient') {
          await db.coordinator.updateClient(mosaicClient, query);
        } else {
          await mosaicClient.requestQuery(query);
        }
        await waitFor(() => {
          expect(client.store.state).toMatchObject({ status: 'success', totalRows: rows });
        });
        expect(client.store.state.rows).toHaveLength(rows);
        expect(client.store.state.lastQuery).toBe(String(query));
        expect(client.store.state.settled?.query).toBe(String(query));
      }
      client.destroy();
    },
  );

  test('activating a source during a custom request reads the query unfiltered', async () => {
    const db = await createAthletesDb();
    const filterBy = Selection.crossfilter();
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      filterBy,
      query: ({ where }) => Query.from('athletes').select({ n: count() }).where(where),
    });
    filterBy.update(name('Ada'));
    await waitFor(() => {
      expect(Number(client.store.state.values?.n)).toBe(1);
    });
    await settle();
    let read = '';
    const { unsubscribe } = client.store.subscribe(() => {
      unsubscribe();
      read = String(client.mosaicClient.query());
    });
    await client.mosaicClient.requestQuery(Query.from('athletes').select({ n: count() }));
    expect(read).toBe('SELECT count(*) AS "n" FROM "athletes"');
    client.destroy();
  });

  test("a table is built while the client's own clause is the active one", async () => {
    const db = await createAthletesDb();
    const filterBy = Selection.crossfilter();
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      filterBy,
      query: ({ where }) => Query.from('athletes').select({ n: count() }).where(where),
    });
    filterBy.update(name('Ada'));
    await waitFor(() => {
      expect(Number(client.store.state.values?.n)).toBe(1);
    });
    await settle();
    const own = clausePoint('id', 1, { source: {}, clients: new Set([client.mosaicClient]) });
    filterBy.update(own);
    await settle();

    filterBy.activate(sport('swim'));
    expect(db.coordinator.preaggregator.entries.get(client.mosaicClient)).not.toBeNull();
    filterBy.update(sport('run'));
    await waitFor(() => {
      expect(client.store.state.status).toBe('success');
      expect(Number(client.store.state.values?.n)).toBe(0);
    });
    expect(client.store.state.settled?.query).toBeNull();
    client.destroy();
  });
});

describe("a client's own HAVING clause", () => {
  test('keeps the other HAVING clauses when it is the active one', async () => {
    const db = await createAthletesDb();
    const havingBy = Selection.crossfilter();
    const client = createRowsClient({
      coordinator: db.coordinator,
      havingBy,
      query: ({ where, having }) =>
        Query.from('athletes')
          .select({ sport: 'sport', n: count() })
          .groupby('sport')
          .where(where)
          .having(having),
    });
    await waitFor(() => {
      expect(client.store.state.rows).toHaveLength(2);
    });
    havingBy.update(sport('swim'));
    havingBy.update(
      clausePoint('sport', 'run', { source: {}, clients: new Set([client.mosaicClient]) }),
    );
    await settle();
    await client.refetch();
    expect(client.store.state.rows).toMatchObject([{ sport: 'swim' }]);
    client.destroy();
  });
});

/** When this fails, Mosaic has fixed it: drop the note in docs/core/concepts.md. */
describe('Selections Mosaic does not pre-aggregate correctly', () => {
  test.each([
    { kind: 'union', create: () => Selection.union(), stable: 0, direct: 3 },
    {
      kind: 'empty: true',
      create: () => Selection.intersect({ empty: true }),
      stable: 0,
      direct: 1,
    },
  ])('$kind', async ({ kind, create, stable, direct }) => {
    const db = await createAthletesDb();
    for (const filterStable of [true, false]) {
      const filterBy = create();
      const client = createValuesClient<Totals>({
        coordinator: db.coordinator,
        filterBy,
        filterStable,
        query: ({ where }) => Query.from('athletes').select({ n: count() }).where(where),
      });
      await settle();
      filterBy.update(name('Ada'));
      await settle();
      if (kind === 'union') {
        filterBy.update(sport('run'));
        await settle();
      }
      expect(client.store.state.status).toBe('success');
      expect(Number(client.store.state.values?.n)).toBe(filterStable ? stable : direct);
      client.destroy();
    }
  });
});
