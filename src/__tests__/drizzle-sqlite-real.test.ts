import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withDrizzleSQLite } from "@/adapters/drizzle/sqlite.js";
import {
  ActorAlreadyExistsError,
  ActorConflictError,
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
    },
    active: { on: { deactivate: { target: "inactive" } } },
  },
});

function createDb(sqlite: Database.Database) {
  return drizzle(sqlite, { schema: { subscriptionsTable } });
}

describe("withDrizzleSQLite against real SQLite", () => {
  let sqlite: Database.Database;
  let db: ReturnType<typeof createDb>;

  beforeEach(() => {
    entryCalls = 0;
    sqlite = new Database(":memory:");
    sqlite.exec(
      "CREATE TABLE subscriptions (id TEXT PRIMARY KEY, state TEXT NOT NULL, error_message TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, version INTEGER NOT NULL DEFAULT 0, count INTEGER NOT NULL, name TEXT)",
    );
    db = createDb(sqlite);
  });

  afterEach(() => sqlite.close());

  const bound = () =>
    withDrizzleSQLite(testMachine, { db, table: subscriptionsTable });

  async function loadedPair() {
    const bm = bound();
    const first = await bm.getActor("sub_1");
    const stale = await bm.getActor("sub_1");
    if (!first || !stale) throw new Error("expected both actors to load");
    return [first, stale] as const;
  }

  function seed(id: string, state: string, version: number) {
    const now = Math.floor(Date.now() / 1000);
    sqlite
      .prepare("INSERT INTO subscriptions VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, state, "", now, now, version, 0, null);
  }

  it("lifecycle: system columns win, persist/reload, duplicate and unique errors", async () => {
    const bm = bound();
    const actor = await bm.createActor("sub_1", {
      count: 0,
      name: null,
      id: "evil-id",
      state: "active",
      version: 99,
      errorMessage: "hacked",
    } as TestContext);
    const row = sqlite
      .prepare("SELECT state, version FROM subscriptions WHERE id = ?")
      .get("sub_1");
    expect(row).toMatchObject({ state: "inactive", version: 0 });
    await actor.send("activate", { name: "Ada" });
    const reloaded = await bm.getActor("sub_1");
    expect(reloaded?.context).toEqual({ count: 1, name: "Ada" });
    await expect(
      bm.createActor("sub_1", { count: 9, name: "evil" }),
    ).rejects.toThrow(ActorAlreadyExistsError);
    sqlite.exec("CREATE UNIQUE INDEX unique_name ON subscriptions(name)");
    const error = await bm
      .createActor("sub_2", { count: 0, name: "Ada" })
      .catch((caught: unknown) => caught);
    expect(error).not.toBeInstanceOf(ActorAlreadyExistsError);
    expect((error as Error).message).toMatch(/UNIQUE constraint failed/);
  });

  it("stale writers conflict before entry and without overwriting", async () => {
    const bm = bound();
    await bm.createActor("sub_1", { count: 0, name: null });
    const [first, stale] = await loadedPair();
    await first.send("activate", { name: "Ada" });
    await expect(stale.send("activate", { name: "Grace" })).rejects.toThrow(
      ActorConflictError,
    );
    expect(entryCalls).toBe(1);
    const [again, staleAgain] = await loadedPair();
    await again.send("deactivate");
    await expect(staleAgain.send("deactivate")).rejects.toThrow(
      ActorConflictError,
    );
    expect(await bm.getActor("sub_1")).toMatchObject({
      state: "inactive",
      context: { count: 1, name: "Ada" },
    });
  });

  it("loads legacy rows (version default), rejects invalid snapshots", async () => {
    const now = Math.floor(Date.now() / 1000);
    sqlite
      .prepare(
        "INSERT INTO subscriptions (id, state, error_message, created_at, updated_at, count, name) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("legacy-1", "active", "", now, now, 3, "Lin");
    const actor = await bound().getActor("legacy-1");
    expect(actor?.context).toEqual({ count: 3, name: "Lin" });
    await actor?.send("deactivate");
    const row = sqlite
      .prepare("SELECT version FROM subscriptions WHERE id = ?")
      .get("legacy-1") as { version: number };
    expect(row.version).toBe(1);
    seed("ghost-1", "ghost_state", 0);
    seed("unsafe-1", "active", Number.MAX_SAFE_INTEGER + 1);
    const bm = bound();
    await expect(bm.getActor("ghost-1")).rejects.toThrow(InvalidSnapshotError);
    await expect(bm.getActor("unsafe-1")).rejects.toThrow(/safe integer/);
  });
});
