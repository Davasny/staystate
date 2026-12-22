import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withDrizzleSQLite } from "@/adapters/drizzle/sqlite.js";
import {
  ActorAlreadyExistsError,
  ActorConflictError,
  AdapterConfigError,
  InvalidSnapshotError,
} from "@/errors.js";
import { machine } from "@/machine.js";

const subscriptionsTable = sqliteTable("subscriptions", {
  id: text("id").primaryKey(),
  state: text("state").notNull(),
  errorMessage: text("error_message").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
  version: integer("version").notNull().default(0),
  count: integer("count").notNull(),
  name: text("name"),
});

type TestContext = { count: number; name: string | null };

let entryCalls = 0;
const testMachine = machine<TestContext>().define({
  initial: "inactive",
  states: {
    inactive: { on: { activate: { target: "activating" } } },
    activating: {
      entry: (ctx, event: { name: string }) => {
        entryCalls += 1;
        return { ...ctx, name: event.name, count: ctx.count + 1 };
      },
      onSuccess: { target: "active" },
      onError: { target: "failed" },
    },
    active: { on: { deactivate: { target: "inactive" } } },
    failed: { on: { retry: { target: "activating" } } },
  },
});

function createDb(sqlite: Database.Database) {
  return drizzle(sqlite, { schema: { subscriptionsTable } });
}

describe("withDrizzleSQLite against a real SQLite database", () => {
  let sqlite: Database.Database;
  let db: ReturnType<typeof createDb>;

  beforeEach(() => {
    entryCalls = 0;
    sqlite = new Database(":memory:");
    sqlite.exec(`
      CREATE TABLE subscriptions (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        error_message TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 0,
        count INTEGER NOT NULL,
        name TEXT
      )
    `);
    db = createDb(sqlite);
  });

  afterEach(() => {
    sqlite.close();
  });

  function bound() {
    return withDrizzleSQLite(testMachine, { db, table: subscriptionsTable });
  }

  it("persists create, transitions, and reloads across instances", async () => {
    const machineA = bound();
    const actor = await machineA.createActor("sub_1", { count: 0, name: null });
    expect(actor.state).toBe("inactive");

    const activated = await actor.send("activate", { name: "Ada" });
    expect(activated.state).toBe("active");
    expect(activated.context).toEqual({ count: 1, name: "Ada" });

    const machineB = bound();
    const reloaded = await machineB.getActor("sub_1");
    expect(reloaded?.state).toBe("active");
    expect(reloaded?.context).toEqual({ count: 1, name: "Ada" });
    expect(reloaded?.nextEvents).toEqual(["deactivate"]);
  });

  it("duplicate createActor rejects with ActorAlreadyExistsError (atomic insert)", async () => {
    const boundMachine = bound();
    await boundMachine.createActor("sub_1", { count: 0, name: null });

    await expect(
      boundMachine.createActor("sub_1", { count: 99, name: "evil" }),
    ).rejects.toThrow(ActorAlreadyExistsError);

    const reloaded = await boundMachine.getActor("sub_1");
    expect(reloaded?.context).toEqual({ count: 0, name: null });
  });

  it("a stale actor conflicts before its entry runs a second time", async () => {
    const boundMachine = bound();
    await boundMachine.createActor("sub_1", { count: 0, name: null });

    const first = await boundMachine.getActor("sub_1");
    const stale = await boundMachine.getActor("sub_1");
    if (!first || !stale) {
      throw new Error("expected both actors to load");
    }

    await first.send("activate", { name: "Ada" });
    expect(entryCalls).toBe(1);

    await expect(stale.send("activate", { name: "Grace" })).rejects.toThrow(
      ActorConflictError,
    );
    expect(entryCalls).toBe(1);

    const reloaded = await boundMachine.getActor("sub_1");
    expect(reloaded?.state).toBe("active");
    expect(reloaded?.context).toEqual({ count: 1, name: "Ada" });
  });

  it("a stale simple transition conflicts without overwriting", async () => {
    const boundMachine = bound();
    const actor = await boundMachine.createActor("sub_1", {
      count: 1,
      name: "Ada",
    });
    await actor.send("activate", { name: "Ada" });

    const first = await boundMachine.getActor("sub_1");
    const stale = await boundMachine.getActor("sub_1");
    if (!first || !stale) {
      throw new Error("expected both actors to load");
    }

    await first.send("deactivate");
    await expect(stale.send("deactivate")).rejects.toThrow(ActorConflictError);

    const reloaded = await boundMachine.getActor("sub_1");
    expect(reloaded?.state).toBe("inactive");
    expect(reloaded?.context.count).toBe(2);
  });

  it("loads rows written before the version column value was set (default 0)", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    sqlite
      .prepare(
        `INSERT INTO subscriptions
           (id, state, error_message, created_at, updated_at, count, name)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("legacy-1", "active", "", nowSeconds, nowSeconds, 3, "Lin");

    const boundMachine = bound();
    const actor = await boundMachine.getActor("legacy-1");
    expect(actor?.state).toBe("active");
    expect(actor?.context).toEqual({ count: 3, name: "Lin" });

    // A transition from the legacy row still works and bumps the version.
    const next = await actor?.send("deactivate");
    expect(next?.state).toBe("inactive");

    const row = sqlite
      .prepare("SELECT version FROM subscriptions WHERE id = ?")
      .get("legacy-1") as { version: number };
    expect(row.version).toBe(1);
  });

  it("getActor rejects rows whose state is not in the machine", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    sqlite
      .prepare(
        `INSERT INTO subscriptions
           (id, state, error_message, created_at, updated_at, version, count, name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("ghost-1", "ghost_state", "", nowSeconds, nowSeconds, 0, 0, null);

    const boundMachine = bound();
    await expect(boundMachine.getActor("ghost-1")).rejects.toThrow(
      InvalidSnapshotError,
    );
    await expect(boundMachine.getActor("ghost-1")).rejects.toThrow(
      /unknown state "ghost_state"/,
    );
  });

  it("context values cannot override system columns at create time", async () => {
    const boundMachine = bound();
    const actor = await boundMachine.createActor("sub_1", {
      count: 0,
      name: null,
      // Smuggled system fields (JavaScript callers / casts).
      id: "evil-id",
      state: "active",
      version: 99,
      errorMessage: "hacked",
    } as TestContext);

    expect(actor.id).toBe("sub_1");
    expect(actor.state).toBe("inactive");

    const row = sqlite
      .prepare("SELECT * FROM subscriptions WHERE id = ?")
      .get("sub_1") as Record<string, unknown>;
    expect(row.state).toBe("inactive");
    expect(row.version).toBe(0);
    expect(row.error_message).toBe("");
  });

  it("concurrent sends from two loaded actors: exactly one wins, entry runs once", async () => {
    const boundMachine = bound();
    await boundMachine.createActor("sub_1", { count: 0, name: null });
    const first = await boundMachine.getActor("sub_1");
    const second = await boundMachine.getActor("sub_1");
    if (!first || !second) {
      throw new Error("expected both actors to load");
    }

    const results = await Promise.allSettled([
      first.send("activate", { name: "Ada" }),
      second.send("activate", { name: "Grace" }),
    ]);

    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((r) => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
      ActorConflictError,
    );
    expect(entryCalls).toBe(1);
  });

  it("a unique context column failure is not ActorAlreadyExistsError", async () => {
    sqlite.exec(`
      CREATE TABLE unique_subscriptions (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL,
        error_message TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 0,
        count INTEGER NOT NULL,
        name TEXT UNIQUE
      )
    `);
    const uniqueNameTable = sqliteTable("unique_subscriptions", {
      id: text("id").primaryKey(),
      state: text("state").notNull(),
      errorMessage: text("error_message").notNull(),
      createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
      updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
      version: integer("version").notNull().default(0),
      count: integer("count").notNull(),
      name: text("name"),
    });
    const boundMachine = withDrizzleSQLite(testMachine, {
      db,
      table: uniqueNameTable,
    });

    await boundMachine.createActor("sub_1", { count: 0, name: "Ada" });

    const error: unknown = await boundMachine
      .createActor("sub_2", { count: 0, name: "Ada" })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ActorAlreadyExistsError);
    expect((error as Error).message).toMatch(/UNIQUE constraint failed/);

    // The original row is untouched.
    const reloaded = await boundMachine.getActor("sub_1");
    expect(reloaded?.context.name).toBe("Ada");
  });

  it("getActor rejects rows whose version is not a safe integer", async () => {
    const nowSeconds = Math.floor(Date.now() / 1000);
    sqlite
      .prepare(
        `INSERT INTO subscriptions
           (id, state, error_message, created_at, updated_at, version, count, name)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "unsafe-1",
        "active",
        "",
        nowSeconds,
        nowSeconds,
        Number.MAX_SAFE_INTEGER + 1,
        0,
        null,
      );

    const boundMachine = bound();
    await expect(boundMachine.getActor("unsafe-1")).rejects.toThrow(
      InvalidSnapshotError,
    );
    await expect(boundMachine.getActor("unsafe-1")).rejects.toThrow(
      /safe integer/,
    );
  });

  it("rejects a table missing the version system column at bind time", () => {
    const incompleteTable = sqliteTable("subscriptions", {
      id: text("id").primaryKey(),
      state: text("state").notNull(),
      errorMessage: text("error_message").notNull(),
      createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
      updatedAt: integer("updated_at", { mode: "timestamp" }).notNull(),
      count: integer("count").notNull(),
      name: text("name"),
    });

    expect(() =>
      withDrizzleSQLite(testMachine, { db, table: incompleteTable } as never),
    ).toThrow(AdapterConfigError);
    expect(() =>
      withDrizzleSQLite(testMachine, { db, table: incompleteTable } as never),
    ).toThrow(/version/);
  });
});
