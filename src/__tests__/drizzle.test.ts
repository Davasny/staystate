import { integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDrizzleAdapter } from "@/adapters/drizzle/core.js";
import { withDrizzlePg } from "@/adapters/drizzle/pg.js";
import {
  ActorAlreadyExistsError,
  ActorConflictError,
  AdapterConfigError,
} from "@/errors.js";
import { machine } from "@/machine.js";

// Define a test table
const subscriptionsTable = pgTable("subscriptions", {
  id: uuid().primaryKey(),
  state: text().notNull(),
  errorMessage: text().notNull(),
  createdAt: timestamp().notNull(),
  updatedAt: timestamp().notNull(),
  version: integer().notNull().default(0),
  count: integer().notNull(),
  name: text(),
});

// Type for the test context
type TestContext = {
  count: number;
  name: string | null;
};

let entryCalls = 0;

// Test machine
const testMachine = machine<TestContext>().define({
  initial: "inactive",
  states: {
    inactive: { on: { activate: { target: "activating" } } },
    activating: {
      entry: (ctx, event: { name: string }) => {
        entryCalls += 1;
        const result: TestContext = {
          ...ctx,
          name: event.name,
          count: ctx.count + 1,
        };
        return result;
      },
      onSuccess: { target: "active" },
      onError: { target: "failed" },
    },
    active: { on: { deactivate: { target: "inactive" } } },
    failed: { on: { retry: { target: "activating" } } },
  },
});

const pgUniqueError = (constraint: string) =>
  Object.assign(
    new Error(`duplicate key value violates unique constraint "${constraint}"`),
    { code: "23505" },
  );
const returningRows = (rows: unknown[]) =>
  Object.assign(Promise.resolve(), { returning: () => Promise.resolve(rows) });

// Mock database helper
function createMockDb() {
  const storage: Map<string, Record<string, unknown>> = new Map();
  let insertedData: Record<string, unknown> | null = null;
  let updatedData: { set: Record<string, unknown>; id: string } | null = null;

  const mockDb = {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockImplementation(() => ({
          limit: vi.fn().mockImplementation(() => {
            // Extract ID from the last call
            const whereCall = mockDb.select().from().where;
            // For simplicity, we'll track the ID differently
            return Promise.resolve([]);
          }),
        })),
      }),
    }),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockImplementation((data: Record<string, unknown>) => {
        const id = data["id"] as string;
        if (storage.has(id)) throw pgUniqueError("subscriptions_pkey");
        insertedData = data;
        storage.set(id, data);
        return Promise.resolve();
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockImplementation((data: Record<string, unknown>) => ({
        where: vi.fn().mockImplementation(() => {
          updatedData = { set: data, id: "" };
          return returningRows([{ id: "sub_123" }]);
        }),
      })),
    }),
    // Helper to get inserted/updated data for assertions
    _getInserted: () => insertedData,
    _getUpdated: () => updatedData,
    _storage: storage,
  };

  // More sophisticated mock that tracks IDs
  let lastQueriedId: string | null = null;

  mockDb.select = vi.fn().mockReturnValue({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockImplementation((condition: unknown) => {
        // Try to extract ID from the condition
        // In real implementation this would parse the eq() call
        // For testing, we'll use a simpler approach
        return {
          limit: vi.fn().mockImplementation(() => {
            if (lastQueriedId && storage.has(lastQueriedId)) {
              return Promise.resolve([storage.get(lastQueriedId)]);
            }
            return Promise.resolve([]);
          }),
        };
      }),
    }),
  });

  // Expose a way to set the query ID for testing
  (mockDb as Record<string, unknown>)["_setQueryId"] = (id: string) => {
    lastQueriedId = id;
  };

  return mockDb;
}

describe("withDrizzleSQLite()", () => {
  let mockDb: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    entryCalls = 0;
    mockDb = createMockDb();
  });

  function withUpdate(whereImpl: () => unknown) {
    const db = {
      ...mockDb,
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockImplementation(() => ({
          where: vi.fn().mockImplementation(whereImpl),
        })),
      }),
    };
    return withDrizzlePg(testMachine, { db, table: subscriptionsTable });
  }

  describe("createActor()", () => {
    it("creates a new actor with initial state and context", async () => {
      const boundMachine = withDrizzlePg(testMachine, {
        db: mockDb,
        table: subscriptionsTable,
      });

      const actor = await boundMachine.createActor("sub_123", {
        count: 0,
        name: null,
      });

      expect(actor.id).toBe("sub_123");
      expect(actor.state).toBe("inactive");
      expect(actor.context).toEqual({ count: 0, name: null });
    });

    it("persists the new actor via db.insert", async () => {
      const boundMachine = withDrizzlePg(testMachine, {
        db: mockDb,
        table: subscriptionsTable,
      });

      await boundMachine.createActor("sub_123", { count: 0, name: null });

      expect(mockDb.insert).toHaveBeenCalled();
      const inserted = mockDb._getInserted();
      expect(inserted).toMatchObject({
        id: "sub_123",
        state: "inactive",
        errorMessage: "",
        version: 0,
        count: 0,
        name: null,
      });
      expect(inserted?.["createdAt"]).toBeInstanceOf(Date);
      expect(inserted?.["updatedAt"]).toBeInstanceOf(Date);
    });

    it("throws ActorAlreadyExistsError if actor exists", async () => {
      // Pre-populate storage
      mockDb._storage.set("sub_123", {
        id: "sub_123",
        state: "inactive",
        errorMessage: "",
        count: 0,
        name: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      (mockDb as unknown as { _setQueryId: (id: string) => void })._setQueryId(
        "sub_123",
      );

      const boundMachine = withDrizzlePg(testMachine, {
        db: mockDb,
        table: subscriptionsTable,
      });

      await expect(
        boundMachine.createActor("sub_123", { count: 0, name: null }),
      ).rejects.toThrow(ActorAlreadyExistsError);
      await expect(
        boundMachine.createActor("sub_123", { count: 0, name: null }),
      ).rejects.toThrow('Actor with id "sub_123" already exists');
    });
  });

  describe("getActor()", () => {
    it("returns null when actor does not exist", async () => {
      const boundMachine = withDrizzlePg(testMachine, {
        db: mockDb,
        table: subscriptionsTable,
      });

      (mockDb as unknown as { _setQueryId: (id: string) => void })._setQueryId(
        "nonexistent",
      );
      const actor = await boundMachine.getActor("nonexistent");

      expect(actor).toBeNull();
    });

    it("returns actor when it exists", async () => {
      // Pre-populate storage
      mockDb._storage.set("sub_123", {
        id: "sub_123",
        state: "active",
        errorMessage: "",
        count: 5,
        name: "TestActor",
        createdAt: new Date("2024-01-01"),
        updatedAt: new Date("2024-01-02"),
      });
      (mockDb as unknown as { _setQueryId: (id: string) => void })._setQueryId(
        "sub_123",
      );

      const boundMachine = withDrizzlePg(testMachine, {
        db: mockDb,
        table: subscriptionsTable,
      });

      const actor = await boundMachine.getActor("sub_123");

      expect(actor).not.toBeNull();
      expect(actor?.id).toBe("sub_123");
      expect(actor?.state).toBe("active");
      expect(actor?.context).toEqual({ count: 5, name: "TestActor" });
      expect(actor?.nextEvents).toEqual(["deactivate"]);
    });
  });

  describe("Actor persistence", () => {
    it("persists state changes after send()", async () => {
      // Create a fresh mock with proper tracking
      const updateCalls: Array<{ set: Record<string, unknown> }> = [];

      const trackingMockDb = {
        ...mockDb,
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation((data: Record<string, unknown>) => ({
            where: vi.fn().mockImplementation(() => {
              updateCalls.push({ set: data });
              return returningRows([{ id: "sub_persist" }]);
            }),
          })),
        }),
      };

      const boundMachine = withDrizzlePg(testMachine, {
        db: trackingMockDb,
        table: subscriptionsTable,
      });

      const actor = await boundMachine.createActor("sub_persist", {
        count: 0,
        name: null,
      });
      const newActor = await actor.send("activate", { name: "NewName" });

      expect(newActor.state).toBe("active");
      expect(newActor.context.name).toBe("NewName");
      expect(updateCalls).toHaveLength(2);
      // Write-ahead: entering state persisted before the entry runs
      expect(updateCalls[0]?.set).toMatchObject({
        state: "activating",
        errorMessage: "",
        version: 1,
        name: null,
        count: 0,
      });
      expect(updateCalls[1]?.set).toMatchObject({
        state: "active",
        errorMessage: "",
        version: 2,
        name: "NewName",
        count: 1,
      });
    });

    it("no row proof refuses and empty RETURNING conflicts, both before entry", async () => {
      const unverifiable = await withUpdate(() =>
        Promise.resolve(),
      ).createActor("sub_1", { count: 0, name: null });
      await expect(
        unverifiable.send("activate", { name: "Ada" }),
      ).rejects.toThrow(AdapterConfigError);
      const empty = await withUpdate(() => returningRows([])).createActor(
        "sub_2",
        { count: 0, name: null },
      );
      await expect(empty.send("activate", { name: "Ada" })).rejects.toThrow(
        ActorConflictError,
      );
      expect(entryCalls).toBe(0);
    });

    it("run() counts verify, and zero conflicts before entry", async () => {
      const runResult = (changes: number) => () =>
        Object.assign(Promise.resolve(), {
          run: () => Promise.resolve({ changes }),
        });
      const ok = await withUpdate(runResult(1)).createActor("sub_ok", {
        count: 0,
        name: null,
      });
      expect((await ok.send("activate", { name: "Ada" })).state).toBe("active");
      const stale = await withUpdate(runResult(0)).createActor("sub_stale", {
        count: 0,
        name: null,
      });
      await expect(stale.send("activate", { name: "Grace" })).rejects.toThrow(
        ActorConflictError,
      );
      expect(entryCalls).toBe(1);
    });
  });
});

describe("DrizzleAdapter.save() version guards", () => {
  let mockDb: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    mockDb = createMockDb();
  });

  it("version 0 conflicts and unsafe versions reject before updating; legacy writes 1", async () => {
    const adapter = createDrizzleAdapter<
      TestContext,
      string,
      typeof subscriptionsTable
    >({ db: mockDb, table: subscriptionsTable });
    const base = {
      id: "sub_1",
      state: "active" as const,
      errorMessage: "",
      context: { count: 1, name: "Ada" },
      createdAt: new Date("2024-01-01"),
      updatedAt: new Date("2024-01-02"),
    };
    await expect(adapter.save({ ...base, version: 0 })).rejects.toThrow(
      ActorConflictError,
    );
    for (const version of [Number.MAX_SAFE_INTEGER + 1, 1.5, -1]) {
      await expect(adapter.save({ ...base, version })).rejects.toThrow(
        /safe integer/,
      );
    }
    expect(mockDb.update).not.toHaveBeenCalled();
    await adapter.save(base);
    expect(mockDb._getUpdated()?.set).toMatchObject({ version: 1 });
  });
});

describe("Type validation", () => {
  it("accepts matching context and table types", () => {
    // This should compile without errors
    const _boundMachine = withDrizzlePg(testMachine, {
      db: createMockDb(),
      table: subscriptionsTable,
    });

    expect(_boundMachine).toBeDefined();
  });

  it("rejects a table missing the version column at compile time", () => {
    const noVersionTable = pgTable("no_version", {
      id: uuid().primaryKey(),
      state: text().notNull(),
      errorMessage: text().notNull(),
      createdAt: timestamp().notNull(),
      updatedAt: timestamp().notNull(),
      count: integer().notNull(),
      name: text(),
    });
    expect(() =>
      // @ts-expect-error missing the required version system column
      withDrizzlePg(testMachine, { db: createMockDb(), table: noVersionTable }),
    ).toThrow(AdapterConfigError);
  });

  // Type-level test: mismatched context should produce error
  // This is tested in types.test.ts
});
