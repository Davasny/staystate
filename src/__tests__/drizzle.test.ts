import { integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDrizzleAdapter } from "@/adapters/drizzle/core.js";
import { withDrizzlePg } from "@/adapters/drizzle/pg.js";
import {
  ActorAlreadyExistsError,
  ActorConflictError,
  AdapterConfigError,
  InvalidSnapshotError,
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
        if (storage.has(id)) {
          throw Object.assign(
            new Error(
              'duplicate key value violates unique constraint "subscriptions_pkey"',
            ),
            { code: "23505" },
          );
        }
        insertedData = data;
        storage.set(id, data);
        return Promise.resolve();
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockImplementation((data: Record<string, unknown>) => ({
        where: vi.fn().mockImplementation(() => {
          updatedData = { set: data, id: "" };
          // RETURNING reports the matched row, like a real pg driver.
          return Object.assign(Promise.resolve(), {
            returning: vi.fn(() => Promise.resolve([{ id: "sub_123" }])),
          });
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
              return Object.assign(Promise.resolve(), {
                returning: vi.fn(() =>
                  Promise.resolve([{ id: "sub_persist" }]),
                ),
              });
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

    it("an update with no affected-row proof refuses before the entry runs", async () => {
      const unverifiableMockDb = {
        ...mockDb,
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation(() => ({
            // No returning(), no run(): affected rows cannot be verified.
            where: vi.fn().mockImplementation(() => Promise.resolve()),
          })),
        }),
      };
      const boundMachine = withDrizzlePg(testMachine, {
        db: unverifiableMockDb,
        table: subscriptionsTable,
      });

      const actor = await boundMachine.createActor("sub_1", {
        count: 0,
        name: null,
      });
      await expect(actor.send("activate", { name: "Ada" })).rejects.toThrow(
        AdapterConfigError,
      );
      expect(entryCalls).toBe(0);
    });

    it("an empty RETURNING is a conflict before the entry runs", async () => {
      const staleMockDb = {
        ...mockDb,
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation(() => ({
            where: vi.fn().mockImplementation(() =>
              Object.assign(Promise.resolve(), {
                returning: vi.fn(() => Promise.resolve([])),
              }),
            ),
          })),
        }),
      };
      const boundMachine = withDrizzlePg(testMachine, {
        db: staleMockDb,
        table: subscriptionsTable,
      });

      const actor = await boundMachine.createActor("sub_1", {
        count: 0,
        name: null,
      });
      await expect(actor.send("activate", { name: "Ada" })).rejects.toThrow(
        ActorConflictError,
      );
      expect(entryCalls).toBe(0);
    });

    it("accepts a verified run() affected-row count, and conflicts on zero", async () => {
      const runMockDb = (changes: number) => ({
        ...mockDb,
        update: vi.fn().mockReturnValue({
          set: vi.fn().mockImplementation(() => ({
            where: vi.fn().mockImplementation(() =>
              Object.assign(Promise.resolve(), {
                run: vi.fn(() => Promise.resolve({ changes })),
              }),
            ),
          })),
        }),
      });

      const okMachine = withDrizzlePg(testMachine, {
        db: runMockDb(1),
        table: subscriptionsTable,
      });
      const actor = await okMachine.createActor("sub_ok", {
        count: 0,
        name: null,
      });
      const activated = await actor.send("activate", { name: "Ada" });
      expect(activated.state).toBe("active");
      expect(entryCalls).toBe(1);

      entryCalls = 0;
      const staleMachine = withDrizzlePg(testMachine, {
        db: runMockDb(0),
        table: subscriptionsTable,
      });
      const staleActor = await staleMachine.createActor("sub_stale", {
        count: 0,
        name: null,
      });
      await expect(
        staleActor.send("activate", { name: "Grace" }),
      ).rejects.toThrow(ActorConflictError);
      expect(entryCalls).toBe(0);
    });

    it("a unique context column failure is not ActorAlreadyExistsError", async () => {
      const uniqueNameMockDb = {
        ...mockDb,
        insert: vi.fn().mockReturnValue({
          values: vi.fn(async () => {
            throw Object.assign(
              new Error(
                'duplicate key value violates unique constraint "subscriptions_name_key"',
              ),
              { code: "23505" },
            );
          }),
        }),
      };
      (mockDb as unknown as { _setQueryId: (id: string) => void })._setQueryId(
        "sub_fresh",
      );
      const boundMachine = withDrizzlePg(testMachine, {
        db: uniqueNameMockDb,
        table: subscriptionsTable,
      });

      const error: unknown = await boundMachine
        .createActor("sub_fresh", { count: 0, name: "Ada" })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ActorAlreadyExistsError);
      expect((error as Error).message).toMatch(/name_key/);
    });
  });
});

describe("DrizzleAdapter.save() version guards", () => {
  let mockDb: ReturnType<typeof createMockDb>;

  beforeEach(() => {
    mockDb = createMockDb();
  });

  function directAdapter() {
    return createDrizzleAdapter<TestContext, string, typeof subscriptionsTable>(
      { db: mockDb, table: subscriptionsTable },
    );
  }

  const baseSnapshot = {
    id: "sub_1",
    state: "active" as const,
    errorMessage: "",
    context: { count: 1, name: "Ada" },
    createdAt: new Date("2024-01-01"),
    updatedAt: new Date("2024-01-02"),
  };

  it("version 0 cannot overwrite or reset the stored row", async () => {
    const adapter = directAdapter();

    await expect(adapter.save({ ...baseSnapshot, version: 0 })).rejects.toThrow(
      ActorConflictError,
    );
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("rejects unsafe-integer versions before updating", async () => {
    const adapter = directAdapter();

    for (const version of [Number.MAX_SAFE_INTEGER + 1, 1.5, -1]) {
      await expect(adapter.save({ ...baseSnapshot, version })).rejects.toThrow(
        /safe integer/,
      );
    }
    expect(mockDb.update).not.toHaveBeenCalled();
  });

  it("legacy save without a version writes version 1 against version 0", async () => {
    const adapter = directAdapter();

    await adapter.save(baseSnapshot);

    expect(mockDb._getUpdated()?.set).toMatchObject({ version: 1 });
  });

  it("load rejects stored versions that are not safe integers", async () => {
    mockDb._storage.set("sub_unsafe", {
      id: "sub_unsafe",
      state: "active",
      errorMessage: "",
      count: 0,
      name: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      version: Number.MAX_SAFE_INTEGER + 1,
    });
    (mockDb as unknown as { _setQueryId: (id: string) => void })._setQueryId(
      "sub_unsafe",
    );
    const boundMachine = withDrizzlePg(testMachine, {
      db: mockDb,
      table: subscriptionsTable,
    });

    await expect(boundMachine.getActor("sub_unsafe")).rejects.toThrow(
      InvalidSnapshotError,
    );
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

  it("rejects tables missing required system columns at bind time", () => {
    const incompleteTable = pgTable("incomplete", {
      id: uuid().primaryKey(),
      state: text().notNull(),
      createdAt: timestamp().notNull(),
      updatedAt: timestamp().notNull(),
      count: integer().notNull(),
      name: text(),
    });

    expect(() =>
      withDrizzlePg(
        testMachine,
        // Bypass the compile-time system-column check to exercise the
        // runtime validation (JavaScript callers, casts).
        { db: createMockDb(), table: incompleteTable } as never,
      ),
    ).toThrow(AdapterConfigError);
    expect(() =>
      withDrizzlePg(testMachine, {
        db: createMockDb(),
        table: incompleteTable,
      } as never),
    ).toThrow(/missing required system column/);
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
