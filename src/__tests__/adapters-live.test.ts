import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/node-postgres";
import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { createClient } from "redis";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withDrizzlePg } from "@/adapters/drizzle/pg.js";
import { withRedis } from "@/adapters/redis/index.js";
import { ActorAlreadyExistsError, ActorConflictError } from "@/errors.js";
import { machine } from "@/machine.js";
import type { BoundMachine } from "@/types.js";

/**
 * Opt-in live integration tests against real Redis and PostgreSQL servers.
 *
 * Both suites are skipped unless their dedicated test URL is set explicitly:
 *
 *   MACHIN_LIVE_REDIS_URL=redis://127.0.0.1:6379/0
 *   MACHIN_LIVE_PG_URL=postgres://127.0.0.1:5432/machin_live_test
 *   pnpm vitest run src/__tests__/adapters-live.test.ts
 *
 * Safety: actor ids are unique per run (and prefixed for Redis keys), the
 * PostgreSQL suite only ever touches one uniquely-named temporary table,
 * everything is cleaned up in `afterAll`, and the PostgreSQL database name
 * must contain "test" so a production URL cannot be used by accident.
 */

type TestContext = { count: number; name: string | null };
type TestStates = "inactive" | "activating" | "active";
type TestEvents = "activate" | "deactivate";

let entryCalls = 0;

const testMachine = machine<TestContext>().define({
  initial: "inactive",
  states: {
    inactive: { on: { activate: { target: "activating" } } },
    activating: {
      entry: async (ctx, event: { name: string }) => {
        entryCalls += 1;
        // Keep the write-ahead claim window open so the competing send
        // overlaps this entry instead of merely running after it.
        await new Promise((resolve) => setTimeout(resolve, 30));
        return { ...ctx, name: event.name, count: ctx.count + 1 };
      },
      onSuccess: { target: "active" },
    },
    active: { on: { deactivate: { target: "inactive" } } },
  },
});

type TestBound = BoundMachine<
  TestContext,
  TestStates,
  TestEvents,
  (typeof testMachine)["config"]["states"]
>;

const runSuffix = `${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;

async function settlePair<T>(
  first: Promise<T>,
  second: Promise<T>,
): Promise<{ winner: Awaited<T>; error: unknown }> {
  const results = await Promise.allSettled([first, second]);
  const fulfilled = results.filter(
    (result): result is PromiseFulfilledResult<Awaited<T>> =>
      result.status === "fulfilled",
  );
  const rejected = results.filter(
    (result): result is PromiseRejectedResult => result.status === "rejected",
  );
  expect(fulfilled).toHaveLength(1);
  expect(rejected).toHaveLength(1);
  const winner = fulfilled[0]?.value;
  const error = rejected[0]?.reason;
  if (winner === undefined) {
    throw new Error("expected exactly one promise to fulfill");
  }
  return { winner, error };
}

async function expectConcurrentCreate(
  machineA: TestBound,
  machineB: TestBound,
  id: string,
): Promise<void> {
  const { winner, error } = await settlePair(
    machineA.createActor(id, { count: 1, name: "first" }),
    machineB.createActor(id, { count: 2, name: "second" }),
  );

  expect(error).toBeInstanceOf(ActorAlreadyExistsError);
  expect(winner.state).toBe("inactive");

  const reloaded = await machineB.getActor(id);
  expect(reloaded?.state).toBe("inactive");
  expect(reloaded?.context).toEqual(winner.context);
}

async function expectCompetingSends(
  machineA: TestBound,
  machineB: TestBound,
  id: string,
): Promise<void> {
  await machineA.createActor(id, { count: 0, name: null });

  const first = await machineA.getActor(id);
  const second = await machineB.getActor(id);
  if (!first || !second) {
    throw new Error("expected both actors to load");
  }

  // Both actors hold the same stored version. The first write-ahead save
  // claims the next version before its entry runs, so the competing send
  // must conflict before its entry can execute.
  const { winner, error } = await settlePair(
    first.send("activate", { name: "Ada" }),
    second.send("activate", { name: "Grace" }),
  );

  expect(error).toBeInstanceOf(ActorConflictError);
  expect(entryCalls).toBe(1);
  expect(winner.state).toBe("active");
  expect(winner.context.count).toBe(1);
  expect(["Ada", "Grace"]).toContain(winner.context.name);

  const reloaded = await machineB.getActor(id);
  expect(reloaded?.state).toBe("active");
  expect(reloaded?.context).toEqual(winner.context);

  if (!reloaded) {
    throw new Error("expected actor to reload");
  }

  // Conflict-and-reload: the reloaded actor can send again, and its entry
  // runs exactly once more.
  const deactivated = await reloaded.send("deactivate");
  expect(deactivated.state).toBe("inactive");
  expect(deactivated.context.count).toBe(1);

  const reactivated = await deactivated.send("activate", { name: "Lin" });
  expect(reactivated.state).toBe("active");
  expect(reactivated.context).toEqual({ count: 2, name: "Lin" });
  expect(entryCalls).toBe(2);

  const final = await machineA.getActor(id);
  expect(final?.state).toBe("active");
  expect(final?.context).toEqual({ count: 2, name: "Lin" });
}

const redisUrl = process.env.MACHIN_LIVE_REDIS_URL;

describe.skipIf(!redisUrl)("live Redis adapter (opt-in)", () => {
  async function connectRedis(url: string) {
    return createClient({ url })
      .on("error", () => undefined)
      .connect();
  }

  type RedisClient = Awaited<ReturnType<typeof connectRedis>>;

  let clientA: RedisClient | undefined;
  let clientB: RedisClient | undefined;
  let machineA: TestBound | undefined;
  let machineB: TestBound | undefined;
  const usedIds: string[] = [];

  function uniqueId(label: string): string {
    const id = `machin:live-test:${runSuffix}:${label}:${randomUUID()}`;
    usedIds.push(id);
    return id;
  }

  // Shared one-shot barrier for save transactions: the GET inside each
  // save's WATCH → GET → MULTI/EXEC sequence waits until both competing
  // saves have read the same stored version, so the two transactions
  // genuinely overlap and one EXEC must abort — instead of the loser
  // merely noticing the newer version at GET time after the winner
  // already committed. Later saves pass straight through.
  const saveBarrier = (() => {
    let arrivals = 0;
    let tripped = false;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return async function waitForBothSaves(): Promise<void> {
      if (tripped) {
        return;
      }
      arrivals += 1;
      if (arrivals === 2) {
        tripped = true;
        release();
      }
      await gate;
    };
  })();

  function withSaveGetBarrier(client: RedisClient): RedisClient {
    return {
      get: (key: string) => client.get(key),
      set: (key: string, value: string, options?: { NX?: true }) =>
        client.set(key, value, options),
      duplicate: () => {
        const duplicate = client.duplicate();
        const originalGet = duplicate.get.bind(duplicate);
        Object.defineProperty(duplicate, "get", {
          value: async (key: string) => {
            const value = await originalGet(key);
            await saveBarrier();
            return value;
          },
        });
        return duplicate;
      },
    } as unknown as RedisClient;
  }

  beforeEach(() => {
    entryCalls = 0;
  });

  beforeAll(async () => {
    if (!redisUrl) {
      throw new Error("MACHIN_LIVE_REDIS_URL is not set");
    }
    clientA = await connectRedis(redisUrl);
    clientB = await connectRedis(redisUrl);
    machineA = withRedis(testMachine, {
      client: withSaveGetBarrier(clientA),
    });
    machineB = withRedis(testMachine, {
      client: withSaveGetBarrier(clientB),
    });
  }, 30_000);

  afterAll(async () => {
    try {
      if (clientA && usedIds.length > 0) {
        await clientA.del(usedIds);
      }
    } finally {
      for (const client of [clientA, clientB]) {
        if (!client) {
          continue;
        }
        try {
          await client.quit();
        } catch {
          client.destroy();
        }
      }
    }
  }, 30_000);

  function boundMachines(): { a: TestBound; b: TestBound } {
    if (!machineA || !machineB) {
      throw new Error("live Redis machines were not initialized");
    }
    return { a: machineA, b: machineB };
  }

  it("concurrent createActor calls produce exactly one actor", async () => {
    const { a, b } = boundMachines();
    await expectConcurrentCreate(a, b, uniqueId("create"));
  });

  it("competing sends conflict before entry, then reload and resend works", async () => {
    const { a, b } = boundMachines();
    await expectCompetingSends(a, b, uniqueId("sends"));
  });
});

const pgUrl = process.env.MACHIN_LIVE_PG_URL;

describe.skipIf(!pgUrl)("live PostgreSQL adapter (opt-in)", () => {
  const tableName = `machin_live_${runSuffix.replace(/[^a-z0-9]/gi, "_")}`;
  const liveTable = pgTable(tableName, {
    id: text("id").primaryKey(),
    state: text("state").$type<TestStates>().notNull(),
    errorMessage: text("errorMessage").notNull(),
    createdAt: timestamp("createdAt").notNull(),
    updatedAt: timestamp("updatedAt").notNull(),
    version: integer("version").notNull().default(0),
    count: integer("count").notNull(),
    name: text("name"),
  });

  function createPgDb(connection: string) {
    return drizzle({ connection });
  }

  type PgDb = ReturnType<typeof createPgDb>;

  let rawPool: Pool | undefined;
  let dbA: PgDb | undefined;
  let dbB: PgDb | undefined;
  let machineA: TestBound | undefined;
  let machineB: TestBound | undefined;

  function uniqueId(label: string): string {
    return `live-${runSuffix}-${label}-${randomUUID()}`;
  }

  beforeEach(() => {
    entryCalls = 0;
  });

  beforeAll(async () => {
    if (!pgUrl) {
      throw new Error("MACHIN_LIVE_PG_URL is not set");
    }
    const database = decodeURIComponent(
      new URL(pgUrl).pathname.replace(/^\//, ""),
    );
    if (!/test/i.test(database)) {
      throw new Error(
        `MACHIN_LIVE_PG_URL database "${database}" must be a dedicated test ` +
          'database (its name must contain "test"); refusing to run against it.',
      );
    }

    rawPool = new Pool({ connectionString: pgUrl });
    await rawPool.query(`
      CREATE TABLE "${tableName}" (
        "id" text PRIMARY KEY,
        "state" text NOT NULL,
        "errorMessage" text NOT NULL,
        "createdAt" timestamp NOT NULL,
        "updatedAt" timestamp NOT NULL,
        "version" integer NOT NULL DEFAULT 0,
        "count" integer NOT NULL,
        "name" text
      )
    `);

    dbA = createPgDb(pgUrl);
    dbB = createPgDb(pgUrl);
    machineA = withDrizzlePg(testMachine, { db: dbA, table: liveTable });
    machineB = withDrizzlePg(testMachine, { db: dbB, table: liveTable });
  }, 30_000);

  afterAll(async () => {
    try {
      if (rawPool) {
        await rawPool.query(`DROP TABLE IF EXISTS "${tableName}"`);
      }
    } finally {
      await rawPool?.end().catch(() => undefined);
      await dbA?.$client.end().catch(() => undefined);
      await dbB?.$client.end().catch(() => undefined);
    }
  }, 30_000);

  function boundMachines(): { a: TestBound; b: TestBound } {
    if (!machineA || !machineB) {
      throw new Error("live PostgreSQL machines were not initialized");
    }
    return { a: machineA, b: machineB };
  }

  it("concurrent createActor calls produce exactly one row", async () => {
    const { a, b } = boundMachines();
    await expectConcurrentCreate(a, b, uniqueId("create"));
  });

  it("competing sends conflict before entry, then reload and resend works", async () => {
    const { a, b } = boundMachines();
    await expectCompetingSends(a, b, uniqueId("sends"));
  });
});
