import { rowsToIPC, settle } from '@nozzleio/test-support/duckdb';
/**
 * The current-request guarantee: only the response to the most recent
 * main-query request writes to the store. A controllable connector holds
 * each query open so response order and supersession can be driven exactly.
 */
import { Coordinator, Param, QueryError, Selection, clausePoint } from '@uwdata/mosaic-core';
import type { ArrowQueryRequest, Connector, ExecQueryRequest } from '@uwdata/mosaic-core';
import { Query, eq, literal, sql } from '@uwdata/mosaic-sql';
import type { FilterExpr } from '@uwdata/mosaic-sql';
import { describe, expect, test } from 'vitest';

import { createSparklineClient, createValuesClient } from '../src/index';
import type { DataClientStatus, ValuesClient } from '../src/index';

interface Deferred {
  sql: string;
  resolve: (rows: Array<Record<string, unknown>>) => void;
  reject: (error: Error) => void;
}

interface ControlledDb {
  coordinator: Coordinator;
  /** Every request that reached the connector, in submission order. */
  requests: Array<Deferred>;
  /** The promise of every `coordinator.query()` call, to cancel it by. */
  issued: Array<Promise<unknown>>;
  /** Most recent request whose SQL contains `needle`. */
  find: (needle: string) => Deferred;
}

function createControlledDb(): ControlledDb {
  const requests: Array<Deferred> = [];
  const connector = {
    query(request: ArrowQueryRequest | ExecQueryRequest) {
      return new Promise<Uint8Array>((resolve, reject) => {
        requests.push({
          sql: request.sql,
          resolve: (rows) => resolve(rowsToIPC(rows)),
          reject,
        });
      });
    },
  } as Connector;
  const coordinator = new Coordinator(connector, {
    logger: null,
    consolidate: false,
    cache: false,
    preagg: { enabled: false },
  });
  const issued: Array<Promise<unknown>> = [];
  const query = coordinator.query.bind(coordinator);
  coordinator.query = (...args) => {
    const result = query(...args);
    issued.push(result);
    return result;
  };
  return {
    coordinator,
    requests,
    issued,
    find: (needle) => {
      const match = [...requests].reverse().find((r) => r.sql.includes(needle));
      if (!match) {
        throw new Error(`no request matching ${needle}`);
      }
      return match;
    },
  };
}

interface Totals extends Record<string, unknown> {
  total: number;
}

interface Snapshot {
  status: DataClientStatus;
  total: number | undefined;
}

/** Record every distinct store transition for order-sensitive assertions. */
function recordTransitions(client: ValuesClient<Totals>): Array<Snapshot> {
  const log: Array<Snapshot> = [];
  const push = () => {
    const { status, values } = client.store.state;
    const total = values?.total;
    const last = log[log.length - 1];
    if (last && last.status === status && last.total === total) {
      return;
    }
    log.push({ status, total });
  };
  push();
  client.store.subscribe(push);
  return log;
}

function totalsQuery(where: FilterExpr) {
  return Query.from('t')
    .select({ total: literal(1) })
    .where(where);
}

const swimClause = () => clausePoint('sport', 'swim', { source: {} });

describe('current-request guarantee', () => {
  test('an older selection response arriving first is dropped; the store stays pending until the newest answers', async () => {
    const db = createControlledDb();
    const filterBy = Selection.intersect();
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      filterBy,
      query: ({ where }) => totalsQuery(where),
    });
    const log = recordTransitions(client);
    await settle(0);
    expect(db.requests).toHaveLength(1);

    filterBy.update(swimClause());
    await settle(0);
    expect(db.requests).toHaveLength(2);
    expect(client.store.state.status).toBe('pending');

    // Old response (FIFO: request 0 is the unfiltered one) lands first.
    db.requests[0]!.resolve([{ total: 6 }]);
    await settle(0);
    expect(client.store.state.status).toBe('pending');
    expect(client.store.state.values).toBeUndefined();

    db.requests[1]!.resolve([{ total: 4 }]);
    await settle(0);
    expect(client.store.state.status).toBe('success');
    expect(client.store.state.values).toEqual({ total: 4 });
    // The stale total never reached the store.
    expect(log.some((s) => s.total === 6)).toBe(false);

    client.destroy();
  });

  test('a newer response that the connector answers first still wins; the older one never shows', async () => {
    const db = createControlledDb();
    const filterBy = Selection.intersect();
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      filterBy,
      query: ({ where }) => totalsQuery(where),
    });
    const log = recordTransitions(client);
    await settle(0);

    filterBy.update(swimClause());
    await settle(0);
    expect(db.requests).toHaveLength(2);

    // The coordinator holds the newer result until the older settles, so the
    // client sees old then new — and must still only publish new.
    db.requests[1]!.resolve([{ total: 4 }]);
    await settle(0);
    expect(client.store.state.status).toBe('pending');

    db.requests[0]!.resolve([{ total: 6 }]);
    await settle(0);
    expect(client.store.state.status).toBe('success');
    expect(client.store.state.values).toEqual({ total: 4 });
    expect(log.some((s) => s.total === 6)).toBe(false);

    client.destroy();
  });

  test('a superseded request that fails does not surface its error', async () => {
    const db = createControlledDb();
    const filterBy = Selection.intersect();
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      filterBy,
      query: ({ where }) => totalsQuery(where),
    });
    await settle(0);

    filterBy.update(swimClause());
    await settle(0);
    expect(db.requests).toHaveLength(2);

    db.requests[0]!.reject(new Error('boom'));
    await settle(0);
    expect(client.store.state.status).toBe('pending');
    expect(client.store.state.error).toBeNull();

    db.requests[1]!.resolve([{ total: 4 }]);
    await settle(0);
    expect(client.store.state.status).toBe('success');
    expect(client.store.state.values).toEqual({ total: 4 });

    client.destroy();
  });

  test('the newest request failing surfaces once the older one has answered, whose result is dropped', async () => {
    const db = createControlledDb();
    const filterBy = Selection.intersect();
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      filterBy,
      query: ({ where }) => totalsQuery(where),
    });
    const log = recordTransitions(client);
    await settle(0);

    filterBy.update(swimClause());
    await settle(0);
    expect(db.requests).toHaveLength(2);

    // The coordinator delivers a client's errors in request order, like its
    // results: the newer failure waits for the older request.
    db.find('swim').reject(new Error('boom'));
    await settle(0);
    expect(client.store.state.status).toBe('pending');
    expect(client.store.state.error).toBeNull();

    db.requests[0]!.resolve([{ total: 6 }]);
    await settle(0);
    expect(client.store.state.status).toBe('error');
    expect(client.store.state.error).toBeInstanceOf(QueryError);
    expect((client.store.state.error as QueryError).sql).toContain('swim');
    expect(client.store.state.values).toBeUndefined();
    expect(log.some((s) => s.total === 6)).toBe(false);

    client.destroy();
  });

  test('a Param change supersedes an in-flight request before its coalesced query is issued', async () => {
    const db = createControlledDb();
    const limit = new Param(1);
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      params: { limit },
      query: () =>
        Query.from('t')
          .select({ total: literal(1) })
          .where(eq('n', literal(limit.value))),
    });
    const log = recordTransitions(client);
    await settle(0);
    expect(db.requests).toHaveLength(1);

    // Synchronously after the Param change the flush has not fired yet, but
    // the store already waits on the coming request: the old response, which
    // lands (microtasks) before the flush (macrotask), must not show.
    limit.update(2);
    expect(client.store.state.status).toBe('pending');
    db.requests[0]!.resolve([{ total: 1 }]);
    await settle(0);
    expect(db.requests).toHaveLength(2);
    expect(client.store.state.status).toBe('pending');
    expect(log.some((s) => s.status === 'success')).toBe(false);

    db.requests[1]!.resolve([{ total: 2 }]);
    await settle(0);
    expect(client.store.state.status).toBe('success');
    expect(client.store.state.values).toEqual({ total: 2 });

    client.destroy();
  });

  describe('queries interpolating a live Param', () => {
    // `sql` interpolation embeds the Param itself (a ParamNode), so the built
    // query object re-renders with the Param's *current* value whenever it is
    // stringified — unlike `literal(param.value)`, which snapshots the value.
    function paramClient(db: ControlledDb, limit: Param<number>) {
      return createValuesClient<Totals>({
        coordinator: db.coordinator,
        params: { limit },
        query: () =>
          Query.from('t')
            .select({ total: literal(1) })
            .where(sql`n = ${limit}`),
      });
    }

    test('an older request failing after the Param changed is dropped', async () => {
      const db = createControlledDb();
      const limit = new Param(1);
      const client = paramClient(db, limit);
      const log = recordTransitions(client);
      await settle(0);
      expect(db.requests).toHaveLength(1);

      limit.update(2);
      await settle(0);
      expect(db.requests).toHaveLength(2);
      expect(db.requests[0]!.sql).toContain('n = 1');
      expect(db.requests[1]!.sql).toContain('n = 2');

      // The older request fails while the newer is still open.
      db.requests[0]!.reject(new Error('boom'));
      await settle(0);
      expect(client.store.state.status).toBe('pending');
      expect(client.store.state.error).toBeNull();

      db.requests[1]!.resolve([{ total: 2 }]);
      await settle(0);
      expect(client.store.state.status).toBe('success');
      expect(client.store.state.values).toEqual({ total: 2 });
      expect(client.store.state.lastQuery).toContain('n = 2');
      expect(log.some((s) => s.status === 'error')).toBe(false);

      client.destroy();
    });

    test('an older request cancelled after the Param changed is dropped', async () => {
      const db = createControlledDb();
      const limit = new Param(1);
      const client = paramClient(db, limit);
      const log = recordTransitions(client);
      await settle(0);
      expect(db.requests).toHaveLength(1);

      limit.update(2);
      await settle(0);
      expect(db.requests).toHaveLength(2);

      // Cancel the older request; its rejection is delivered first.
      expect(db.issued).toHaveLength(2);
      db.coordinator.cancel([db.issued[0]!]);
      await settle(0);
      expect(client.store.state.status).toBe('pending');
      expect(client.store.state.error).toBeNull();

      db.requests[1]!.resolve([{ total: 2 }]);
      await settle(0);
      expect(client.store.state.status).toBe('success');
      expect(client.store.state.values).toEqual({ total: 2 });
      expect(log.some((s) => s.status === 'error')).toBe(false);

      client.destroy();
    });

    test('the newer request failing still surfaces, and its error carries the newer SQL', async () => {
      const db = createControlledDb();
      const limit = new Param(1);
      const client = paramClient(db, limit);
      await settle(0);

      limit.update(2);
      await settle(0);
      expect(db.requests).toHaveLength(2);

      db.requests[1]!.reject(new Error('boom'));
      db.requests[0]!.resolve([{ total: 1 }]);
      await settle(0);
      expect(client.store.state.status).toBe('error');
      const error = client.store.state.error;
      expect(error).toBeInstanceOf(QueryError);
      expect((error as QueryError).sql).toContain('n = 2');
      expect(client.store.state.values).toBeUndefined();

      client.destroy();
    });

    test('a request queued behind other work is sent with its build-time SQL', async () => {
      const db = createControlledDb();
      // An open exec of raw SQL may write any table, so the query manager holds
      // the client's requests back; they are only rendered for sending after
      // the Param changed.
      void db.coordinator.exec('SELECT 1');
      expect(db.requests).toHaveLength(1);
      const limit = new Param(1);
      const client = paramClient(db, limit);
      await settle(0);

      limit.update(2);
      await settle(0);
      expect(db.requests).toHaveLength(1);

      // Once the exec is done, both reads go out together.
      db.requests[0]!.resolve([]);
      await settle(0);
      expect(db.requests).toHaveLength(3);
      expect(db.requests[1]!.sql).toContain('n = 1');
      expect(db.requests[2]!.sql).toContain('n = 2');

      db.requests[1]!.resolve([{ total: 1 }]);
      await settle(0);
      expect(client.store.state.status).toBe('pending');

      db.requests[2]!.resolve([{ total: 2 }]);
      await settle(0);
      expect(client.store.state.status).toBe('success');
      expect(client.store.state.values).toEqual({ total: 2 });

      client.destroy();
    });
  });

  test('refetch() supersedes the in-flight request', async () => {
    const db = createControlledDb();
    // The query factory is held by latest-ref, so the refetch builds new SQL
    // and reaches the connector as a second request.
    let total = 1;
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      query: () => Query.from('t').select({ total: literal(total) }),
    });
    await settle(0);
    expect(db.requests).toHaveLength(1);

    total = 2;
    const refetch = client.refetch();
    await settle(0);
    expect(db.requests).toHaveLength(2);

    db.requests[0]!.resolve([{ total: 1 }]);
    await settle(0);
    expect(client.store.state.status).toBe('pending');

    db.requests[1]!.resolve([{ total: 2 }]);
    await refetch;
    expect(client.store.state.status).toBe('success');
    expect(client.store.state.values).toEqual({ total: 2 });

    client.destroy();
  });

  test('a refetch with identical SQL joins the in-flight request and settles once', async () => {
    // Mosaic's QueryManager shares one connector request between
    // concurrent requests for the same SQL; both completions carry the same
    // rows, so the superseded one is dropped and the current one settles.
    const db = createControlledDb();
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      query: () => Query.from('t').select({ total: literal(1) }),
    });
    const log = recordTransitions(client);
    await settle(0);
    expect(db.requests).toHaveLength(1);

    const refetch = client.refetch();
    await settle(0);
    expect(db.requests).toHaveLength(1);
    expect(client.store.state.status).toBe('pending');

    db.requests[0]!.resolve([{ total: 1 }]);
    await refetch;
    expect(client.store.state.status).toBe('success');
    expect(client.store.state.values).toEqual({ total: 1 });
    expect(log.filter((s) => s.status === 'success')).toHaveLength(1);

    client.destroy();
  });

  test('an empty round (buildQuery → null) is final; a late result for the prior request is dropped', async () => {
    const db = createControlledDb();
    const client = createSparklineClient({
      coordinator: db.coordinator,
      from: 't',
      key: 'k',
      x: { column: 'x' },
      y: { agg: 'count' },
      inputs: { keys: [1] },
    });
    await settle(0);
    expect(db.requests).toHaveLength(1);

    client.setInputs({ keys: [] });
    await settle(0);
    expect(db.requests).toHaveLength(1);
    expect(client.store.state.status).toBe('success');
    expect(client.store.state.series.size).toBe(0);

    db.requests[0]!.resolve([{ __key__: 1, __x__: 1, __y__: 3 }]);
    await settle(0);
    expect(client.store.state.series.size).toBe(0);
    expect(client.store.state.lastQuery).toBeNull();

    client.destroy();
  });

  test('a lone unsuperseded request still lands', async () => {
    const db = createControlledDb();
    const client = createValuesClient<Totals>({
      coordinator: db.coordinator,
      query: () => Query.from('t').select({ total: literal(1) }),
    });
    await settle(0);
    db.requests[0]!.resolve([{ total: 1 }]);
    await settle(0);
    expect(client.store.state.status).toBe('success');
    expect(client.store.state.values).toEqual({ total: 1 });
    client.destroy();
  });
});

describe('cancellation of the current request', () => {
  function totalsClient(db: ControlledDb): ValuesClient<Totals> {
    return createValuesClient<Totals>({
      coordinator: db.coordinator,
      query: () => Query.from('t').select({ total: literal(1) }),
    });
  }

  test('coordinator.cancel() keeps the store pending without an error; the next trigger settles it', async () => {
    const db = createControlledDb();
    const client = totalsClient(db);
    const log = recordTransitions(client);
    await settle(0);
    expect(db.requests).toHaveLength(1);
    expect(client.store.state.status).toBe('pending');

    expect(db.issued).toHaveLength(1);
    db.coordinator.cancel([db.issued[0]!]);
    await settle(0);
    expect(client.store.state.status).toBe('pending');
    expect(client.store.state.error).toBeNull();

    // `coordinator.query()` defaults the per-request `cache` flag to true, so
    // even with the coordinator's result cache off the query manager joins
    // the refetch's identical SQL to the still-open connector request
    // (its `inflight` map) instead of issuing a second one.
    const refetch = client.refetch();
    await settle(0);
    expect(db.requests).toHaveLength(1);
    db.requests[0]!.resolve([{ total: 1 }]);
    await refetch;
    expect(client.store.state.status).toBe('success');
    expect(client.store.state.values).toEqual({ total: 1 });
    expect(log.some((s) => s.status === 'error')).toBe(false);

    client.destroy();
  });

  test('coordinator.clear({ clients: false }) keeps the store pending without an error', async () => {
    const db = createControlledDb();
    const client = totalsClient(db);
    const log = recordTransitions(client);
    await settle(0);
    expect(db.requests).toHaveLength(1);

    db.coordinator.clear({ clients: false });
    await settle(0);
    expect(client.store.state.status).toBe('pending');
    expect(client.store.state.error).toBeNull();

    // Still connected: the next trigger re-queries and settles the store.
    // `clear()` aborts the open connector request and drops it from the query
    // manager's `inflight` map, so the refetch issues a fresh request instead
    // of joining the aborted one.
    expect(db.coordinator.clients.has(client.mosaicClient)).toBe(true);
    const refetch = client.refetch();
    await settle(0);
    expect(db.requests).toHaveLength(2);
    expect(db.requests[1]!.sql).toBe(db.requests[0]!.sql);
    db.requests[1]!.resolve([{ total: 1 }]);
    await refetch;
    expect(client.store.state.status).toBe('success');
    expect(log.some((s) => s.status === 'error')).toBe(false);

    client.destroy();
  });

  test('coordinator.clear({ clients: true }) keeps the store pending without an error', async () => {
    const db = createControlledDb();
    const client = totalsClient(db);
    const log = recordTransitions(client);
    await settle(0);
    expect(db.requests).toHaveLength(1);

    db.coordinator.clear({ clients: true });
    await settle(0);
    expect(client.store.state.status).toBe('pending');
    expect(client.store.state.error).toBeNull();
    expect(log.some((s) => s.status === 'error')).toBe(false);
    // The client is disconnected, so no later trigger reaches it: it stays
    // pending until destroyed.
    expect(db.coordinator.clients.has(client.mosaicClient)).toBe(false);

    client.destroy();
  });

  test('a cancellation leaves a prior error in place rather than clearing or replacing it', async () => {
    const db = createControlledDb();
    const client = totalsClient(db);
    await settle(0);
    db.requests[0]!.reject(new Error('boom'));
    await settle(0);
    expect(client.store.state.status).toBe('error');
    const failure = client.store.state.error;
    expect(failure).toBeInstanceOf(QueryError);

    void client.refetch();
    await settle(0);
    expect(client.store.state.status).toBe('pending');

    db.coordinator.clear({ clients: false });
    await settle(0);
    expect(client.store.state.status).toBe('pending');
    expect(client.store.state.error).toBe(failure);

    client.destroy();
  });

  test('a genuine failure of the current request still surfaces as an error', async () => {
    const db = createControlledDb();
    const client = totalsClient(db);
    await settle(0);
    db.requests[0]!.reject(new Error('Canceled by the database'));
    await settle(0);
    expect(client.store.state.status).toBe('error');
    expect(client.store.state.error).toBeInstanceOf(QueryError);

    client.destroy();
  });
});
