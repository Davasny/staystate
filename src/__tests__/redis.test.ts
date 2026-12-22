import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  RedisAdapter,
  type RedisClientLike,
  withRedis,
} from "@/adapters/redis/index.js";
import {
  ActorAlreadyExistsError,
  ActorConflictError,
  AdapterConfigError,
  InvalidSnapshotError,
} from "@/errors.js";
import { machine } from "@/machine.js";
import type { Snapshot } from "@/types.js";

/**
 * In-memory Redis fake honouring the Lua create-if-absent and
 * compare-and-swap script semantics (synchronously, so the
 * check-and-set is atomic). The script shape selects the operation:
 * the create script checks EXISTS, the CAS script takes
 * [expectedVersion, newValue].
 */
function createMockRedisClient(store: Map<string, string>): RedisClientLike {
  return {
    get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    eval: vi.fn(
      (script: string, options: { keys: string[]; arguments: string[] }) => {
        const key = options.keys[0] as string;
        if (script.includes("EXISTS")) {
          if (store.has(key)) {
            return Promise.resolve(0);
          }
          store.set(key, options.arguments[0] as string);
          return Promise.resolve("OK");
        }
        const [expectedRaw, newValue] = options.arguments as [string, string];
        const current = store.get(key);
        if (current === undefined) {
          return Promise.resolve(-1);
        }
        let decoded: { version?: unknown };
        try {
          decoded = JSON.parse(current) as { version?: unknown };
        } catch {
          return Promise.resolve(-2);
        }
        if (!decoded || typeof decoded !== "object") {
          return Promise.resolve(-2);
        }
        const version =
          typeof decoded.version === "number" ? decoded.version : undefined;
        if (decoded.version !== undefined && version === undefined) {
          return Promise.resolve(-2);
        }
        const actual = version ?? 0;
        if (actual !== Number(expectedRaw)) {
          return Promise.resolve(actual);
        }
        store.set(key, newValue);
        return Promise.resolve("OK");
      },
    ),
  };
}

describe("RedisAdapter", () => {
  type TestContext = { count: number; name: string };
  type TestStates = "idle" | "running";

  let mockClient: RedisClientLike;
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map();
    mockClient = createMockRedisClient(store);
  });

  describe("load()", () => {
    it("returns null for missing key", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      const result = await adapter.load("non-existent");

      expect(result).toBeNull();
      expect(mockClient.get).toHaveBeenCalledWith("non-existent");
    });

    it("returns snapshot with hydrated Dates", async () => {
      const createdAt = new Date("2024-01-01T00:00:00.000Z");
      const updatedAt = new Date("2024-01-02T00:00:00.000Z");

      const storedSnapshot = {
        id: "test-1",
        state: "idle",
        errorMessage: "",
        context: { count: 5, name: "test" },
        createdAt: createdAt.toISOString(),
        updatedAt: updatedAt.toISOString(),
      };
      store.set("test-1", JSON.stringify(storedSnapshot));

      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      const result = await adapter.load("test-1");

      expect(result).not.toBeNull();
      expect(result?.id).toBe("test-1");
      expect(result?.state).toBe("idle");
      expect(result?.context).toEqual({ count: 5, name: "test" });
      expect(result?.createdAt).toBeInstanceOf(Date);
      expect(result?.updatedAt).toBeInstanceOf(Date);
      expect(result?.createdAt.toISOString()).toBe(createdAt.toISOString());
      expect(result?.updatedAt.toISOString()).toBe(updatedAt.toISOString());
      // Snapshots stored before versions existed load as version 0.
      expect(result?.version).toBe(0);
    });

    it("loads older snapshots missing errorMessage and version with defaults", async () => {
      store.set(
        "legacy-1",
        JSON.stringify({
          id: "legacy-1",
          state: "idle",
          context: { count: 1, name: "old" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      );

      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });
      const result = await adapter.load("legacy-1");

      expect(result?.errorMessage).toBe("");
      expect(result?.version).toBe(0);
    });

    it("rejects malformed JSON and unknown states on load", async () => {
      store.set("bad-json", "{not json");
      store.set(
        "bad-state",
        JSON.stringify({
          id: "bad-state",
          state: "ghost",
          errorMessage: "",
          context: { count: 0, name: "x" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          version: 3,
        }),
      );

      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
        validStates: ["idle", "running"],
      });

      await expect(adapter.load("bad-json")).rejects.toThrow(
        InvalidSnapshotError,
      );
      await expect(adapter.load("bad-state")).rejects.toThrow(/unknown state/);
      await expect(adapter.load("bad-state")).rejects.toThrow(
        InvalidSnapshotError,
      );
    });

    it("rejects stored versions that are not safe integers", async () => {
      store.set(
        "unsafe-version",
        JSON.stringify({
          id: "unsafe-version",
          state: "idle",
          errorMessage: "",
          context: { count: 0, name: "x" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          version: Number.MAX_SAFE_INTEGER + 1,
        }),
      );
      store.set(
        "fractional-version",
        JSON.stringify({
          id: "fractional-version",
          state: "idle",
          errorMessage: "",
          context: { count: 0, name: "x" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          version: 1.5,
        }),
      );

      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      await expect(adapter.load("unsafe-version")).rejects.toThrow(
        /safe integer/,
      );
      await expect(adapter.load("fractional-version")).rejects.toThrow(
        InvalidSnapshotError,
      );
    });
  });

  describe("concurrency", () => {
    it("create is atomic create-if-absent", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      await adapter.create("test-1", "idle", { count: 0, name: "a" });
      await expect(
        adapter.create("test-1", "idle", { count: 1, name: "b" }),
      ).rejects.toThrow(ActorAlreadyExistsError);
      // The first snapshot is untouched.
      const loaded = await adapter.load("test-1");
      expect(loaded?.context).toEqual({ count: 0, name: "a" });
    });

    it("save rejects stale versions with ActorConflictError", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      const created = await adapter.create("test-1", "idle", {
        count: 0,
        name: "a",
      });
      expect(created.version).toBe(0);

      await adapter.save({ ...created, state: "running", version: 1 });
      await expect(
        adapter.save({ ...created, state: "idle", version: 1 }),
      ).rejects.toThrow(ActorConflictError);

      const loaded = await adapter.load("test-1");
      expect(loaded?.state).toBe("running");
      expect(loaded?.version).toBe(1);
    });

    it("save with version 0 cannot overwrite or reset the stored snapshot", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });
      const created = await adapter.create("test-1", "idle", {
        count: 0,
        name: "a",
      });
      const storedBefore = store.get("test-1");
      vi.mocked(mockClient.eval).mockClear();

      await expect(
        adapter.save({ ...created, context: { count: 99, name: "evil" } }),
      ).rejects.toThrow(ActorConflictError);
      expect(mockClient.eval).not.toHaveBeenCalled();
      expect(store.get("test-1")).toBe(storedBefore);
    });

    it("save rejects unsafe-integer versions before touching Redis", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });
      const created = await adapter.create("test-1", "idle", {
        count: 0,
        name: "a",
      });
      vi.mocked(mockClient.eval).mockClear();

      for (const version of [Number.MAX_SAFE_INTEGER + 1, 1.5, -1]) {
        await expect(adapter.save({ ...created, version })).rejects.toThrow(
          /safe integer/,
        );
      }
      expect(mockClient.eval).not.toHaveBeenCalled();
    });

    it("legacy save without a version CAS-upgrades a version-less stored snapshot exactly once", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });
      store.set(
        "legacy-1",
        JSON.stringify({
          id: "legacy-1",
          state: "idle",
          errorMessage: "",
          context: { count: 1, name: "old" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        }),
      );

      const legacySnapshot: Snapshot<TestContext, TestStates> = {
        id: "legacy-1",
        state: "running",
        errorMessage: "",
        context: { count: 2, name: "new" },
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      await adapter.save(legacySnapshot);
      expect(JSON.parse(store.get("legacy-1")!).version).toBe(1);

      // The same version-less snapshot is now stale and must not overwrite.
      await expect(
        adapter.save({ ...legacySnapshot, context: { count: 3, name: "x" } }),
      ).rejects.toThrow(ActorConflictError);
      expect(
        (JSON.parse(store.get("legacy-1")!) as { context: TestContext })
          .context,
      ).toEqual({ count: 2, name: "new" });
    });

    it("propagates eval failures instead of falling back to a non-atomic write", async () => {
      const failingClient: RedisClientLike = {
        get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
        eval: vi.fn(() => Promise.reject(new Error("redis connection lost"))),
      };
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: failingClient,
      });

      await expect(
        adapter.create("test-1", "idle", { count: 0, name: "a" }),
      ).rejects.toThrow("redis connection lost");
      expect(store.has("test-1")).toBe(false);

      store.set(
        "test-2",
        JSON.stringify({
          id: "test-2",
          state: "idle",
          errorMessage: "",
          context: { count: 0, name: "a" },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          version: 0,
        }),
      );
      const storedBefore = store.get("test-2");
      const loaded = await adapter.load("test-2");
      await expect(
        adapter.save({ ...loaded!, state: "running", version: 1 }),
      ).rejects.toThrow("redis connection lost");
      expect(store.get("test-2")).toBe(storedBefore);
    });

    it("save against a corrupt stored value throws InvalidSnapshotError", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });
      store.set("corrupt-1", "{not json");

      await expect(
        adapter.save({
          id: "corrupt-1",
          state: "running",
          errorMessage: "",
          context: { count: 1, name: "x" },
          createdAt: new Date(),
          updatedAt: new Date(),
          version: 1,
        }),
      ).rejects.toThrow(InvalidSnapshotError);
      expect(store.get("corrupt-1")).toBe("{not json");
    });

    it("rejects contexts that are not JSON-safe instead of corrupting them", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      await expect(
        adapter.create("date-1", "idle", {
          count: 0,
          name: new Date(),
        } as unknown as TestContext),
      ).rejects.toThrow(/JSON-safe/);
      expect(store.has("date-1")).toBe(false);

      const circular: Record<string, unknown> = { count: 0, name: "x" };
      circular["self"] = circular;
      await expect(
        adapter.create("circ-1", "idle", circular as unknown as TestContext),
      ).rejects.toThrow(/JSON-safe/);

      await expect(
        adapter.create("bigint-1", "idle", {
          count: 10n,
          name: "x",
        } as unknown as TestContext),
      ).rejects.toThrow(/JSON-safe/);
    });
  });

  describe("create()", () => {
    it("stores snapshot as JSON", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      const snapshot = await adapter.create("test-1", "idle", {
        count: 0,
        name: "new",
      });

      // Creation is a single atomic Lua create-if-absent.
      expect(mockClient.eval).toHaveBeenCalledTimes(1);
      expect(mockClient.eval).toHaveBeenCalledWith(
        expect.stringContaining("EXISTS"),
        { keys: ["test-1"], arguments: [expect.any(String)] },
      );

      // Verify stored JSON
      const storedJson = store.get("test-1");
      expect(storedJson).toBeDefined();
      const stored = JSON.parse(storedJson!);
      expect(stored.id).toBe("test-1");
      expect(stored.state).toBe("idle");
      expect(stored.context).toEqual({ count: 0, name: "new" });

      // Verify returned snapshot
      expect(snapshot.id).toBe("test-1");
      expect(snapshot.state).toBe("idle");
      expect(snapshot.context).toEqual({ count: 0, name: "new" });
      expect(snapshot.createdAt).toBeInstanceOf(Date);
      expect(snapshot.updatedAt).toBeInstanceOf(Date);
    });

    it("sets createdAt and updatedAt to same time", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      const before = new Date();
      const snapshot = await adapter.create("test-1", "idle", {
        count: 0,
        name: "new",
      });
      const after = new Date();

      expect(snapshot.createdAt.getTime()).toBeGreaterThanOrEqual(
        before.getTime(),
      );
      expect(snapshot.createdAt.getTime()).toBeLessThanOrEqual(after.getTime());
      expect(snapshot.createdAt.getTime()).toBe(snapshot.updatedAt.getTime());
    });
  });

  describe("save()", () => {
    it("updates an existing legacy (version-less) snapshot exactly once", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      const createdAt = new Date("2024-01-01T00:00:00.000Z");
      const updatedAt = new Date("2024-01-02T00:00:00.000Z");
      store.set(
        "test-1",
        JSON.stringify({
          id: "test-1",
          state: "idle",
          errorMessage: "",
          context: { count: 0, name: "old" },
          createdAt: createdAt.toISOString(),
          updatedAt: createdAt.toISOString(),
        }),
      );

      const snapshot: Snapshot<TestContext, TestStates> = {
        id: "test-1",
        state: "running",
        errorMessage: "",
        context: { count: 10, name: "updated" },
        createdAt,
        updatedAt,
      };

      await adapter.save(snapshot);

      const storedJson = store.get("test-1");
      expect(storedJson).toBeDefined();
      const stored = JSON.parse(storedJson!);
      expect(stored.id).toBe("test-1");
      expect(stored.state).toBe("running");
      expect(stored.context).toEqual({ count: 10, name: "updated" });
      expect(stored.version).toBe(1);
      expect(stored.createdAt).toBe(createdAt.toISOString());
      expect(stored.updatedAt).toBe(updatedAt.toISOString());
    });

    it("refuses writes from a get/set-only client before writing anything", async () => {
      const set = vi.fn((_key: string, _value: string) =>
        Promise.resolve("OK"),
      );
      const getOnlyClient = {
        get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
        set,
      };
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: getOnlyClient as unknown as RedisClientLike,
      });

      await expect(
        adapter.create("test-1", "idle", { count: 0, name: "a" }),
      ).rejects.toThrow(AdapterConfigError);
      await expect(
        adapter.create("test-1", "idle", { count: 0, name: "a" }),
      ).rejects.toThrow(/eval/);
      await expect(
        adapter.save({
          id: "test-1",
          state: "running",
          errorMessage: "",
          context: { count: 1, name: "a" },
          createdAt: new Date(),
          updatedAt: new Date(),
          version: 1,
        }),
      ).rejects.toThrow(AdapterConfigError);
      expect(set).not.toHaveBeenCalled();
      expect(store.has("test-1")).toBe(false);

      // Loads still work with a get-only client.
      expect(await adapter.load("test-1")).toBeNull();
    });
  });
});

describe("withRedis", () => {
  type SubscriptionContext = { plan: string | null };

  const subscriptionMachine = machine<SubscriptionContext>().define({
    initial: "inactive",
    states: {
      inactive: { on: { activate: { target: "activating" } } },
      activating: {
        entry: (ctx, event: { plan: string }) => ({ ...ctx, plan: event.plan }),
        onSuccess: { target: "active" },
      },
      active: { on: { cancel: { target: "inactive" } } },
    },
  });

  let mockClient: RedisClientLike;
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map();
    mockClient = createMockRedisClient(store);
  });

  describe("createActor()", () => {
    it("creates a new actor and stores in Redis", async () => {
      const boundMachine = withRedis(subscriptionMachine, {
        client: mockClient,
      });

      const actor = await boundMachine.createActor("sub_123", { plan: null });

      expect(actor.id).toBe("sub_123");
      expect(actor.state).toBe("inactive");
      expect(actor.context).toEqual({ plan: null });
      expect(store.has("sub_123")).toBe(true);
    });

    it("throws ActorAlreadyExistsError if actor exists", async () => {
      const boundMachine = withRedis(subscriptionMachine, {
        client: mockClient,
      });

      await boundMachine.createActor("sub_123", { plan: null });

      await expect(
        boundMachine.createActor("sub_123", { plan: null }),
      ).rejects.toThrow(ActorAlreadyExistsError);
    });
  });

  describe("getActor()", () => {
    it("returns null for non-existent actor", async () => {
      const boundMachine = withRedis(subscriptionMachine, {
        client: mockClient,
      });

      const actor = await boundMachine.getActor("non-existent");

      expect(actor).toBeNull();
    });

    it("returns existing actor", async () => {
      const boundMachine = withRedis(subscriptionMachine, {
        client: mockClient,
      });

      await boundMachine.createActor("sub_123", { plan: null });
      const actor = await boundMachine.getActor("sub_123");

      expect(actor).not.toBeNull();
      expect(actor?.id).toBe("sub_123");
      expect(actor?.state).toBe("inactive");
      expect(actor?.nextEvents).toEqual(["activate"]);
    });
  });

  describe("Actor transitions with Redis persistence", () => {
    it("persists state changes to Redis", async () => {
      const boundMachine = withRedis(subscriptionMachine, {
        client: mockClient,
      });

      const actor = await boundMachine.createActor("sub_123", { plan: null });
      const activatedActor = await actor.send("activate", { plan: "pro" });

      expect(activatedActor.state).toBe("active");
      expect(activatedActor.context.plan).toBe("pro");

      // Verify persisted in Redis
      const storedJson = store.get("sub_123");
      expect(storedJson).toBeDefined();
      const stored = JSON.parse(storedJson!);
      expect(stored.state).toBe("active");
      expect(stored.context.plan).toBe("pro");
    });

    it("reloaded actor has correct state", async () => {
      const boundMachine = withRedis(subscriptionMachine, {
        client: mockClient,
      });

      const actor = await boundMachine.createActor("sub_123", { plan: null });
      await actor.send("activate", { plan: "enterprise" });

      // Reload actor from Redis
      const reloaded = await boundMachine.getActor("sub_123");

      expect(reloaded?.state).toBe("active");
      expect(reloaded?.context.plan).toBe("enterprise");
    });
  });

  describe("Stale writers", () => {
    it("a stale actor conflicts before its entry runs again", async () => {
      let entryCalls = 0;
      const countingMachine = machine<SubscriptionContext>().define({
        initial: "inactive",
        states: {
          inactive: { on: { activate: { target: "activating" } } },
          activating: {
            entry: (ctx, event: { plan: string }) => {
              entryCalls += 1;
              return { ...ctx, plan: event.plan };
            },
            onSuccess: { target: "active" },
          },
          active: { on: { cancel: { target: "inactive" } } },
        },
      });

      const boundMachine = withRedis(countingMachine, { client: mockClient });
      await boundMachine.createActor("sub_123", { plan: null });
      const first = await boundMachine.getActor("sub_123");
      const second = await boundMachine.getActor("sub_123");
      if (!first || !second) {
        throw new Error("expected both actors to load");
      }

      await first.send("activate", { plan: "pro" });
      expect(entryCalls).toBe(1);

      await expect(
        second.send("activate", { plan: "enterprise" }),
      ).rejects.toThrow(ActorConflictError);
      // The stale write was rejected at the write-ahead save, before the
      // entry's side effects could run a second time.
      expect(entryCalls).toBe(1);

      const reloaded = await boundMachine.getActor("sub_123");
      expect(reloaded?.state).toBe("active");
      expect(reloaded?.context.plan).toBe("pro");
    });

    it("requires eval on the client instead of a non-atomic fallback", async () => {
      const set = vi.fn((_key: string, _value: string) =>
        Promise.resolve("OK"),
      );
      const getSetOnlyClient = {
        get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
        set,
      };

      const boundMachine = withRedis(subscriptionMachine, {
        client: getSetOnlyClient as unknown as RedisClientLike,
      });

      await expect(
        boundMachine.createActor("sub_123", { plan: null }),
      ).rejects.toThrow(AdapterConfigError);
      expect(set).not.toHaveBeenCalled();
      expect(store.has("sub_123")).toBe(false);
    });

    it("concurrent sends from two loaded actors: exactly one wins, entry runs once", async () => {
      let entryCalls = 0;
      const countingMachine = machine<SubscriptionContext>().define({
        initial: "inactive",
        states: {
          inactive: { on: { activate: { target: "activating" } } },
          activating: {
            entry: (ctx, event: { plan: string }) => {
              entryCalls += 1;
              return { ...ctx, plan: event.plan };
            },
            onSuccess: { target: "active" },
          },
          active: { on: { cancel: { target: "inactive" } } },
        },
      });

      const boundMachine = withRedis(countingMachine, { client: mockClient });
      await boundMachine.createActor("sub_123", { plan: null });
      const first = await boundMachine.getActor("sub_123");
      const second = await boundMachine.getActor("sub_123");
      if (!first || !second) {
        throw new Error("expected both actors to load");
      }

      const results = await Promise.allSettled([
        first.send("activate", { plan: "pro" }),
        second.send("activate", { plan: "enterprise" }),
      ]);

      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.filter((r) => r.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        ActorConflictError,
      );
      expect(entryCalls).toBe(1);

      const reloaded = await boundMachine.getActor("sub_123");
      expect(reloaded?.state).toBe("active");
      expect(["pro", "enterprise"]).toContain(reloaded?.context.plan);
    });

    it("concurrent creates: exactly one wins", async () => {
      const boundMachine = withRedis(subscriptionMachine, {
        client: mockClient,
      });

      const results = await Promise.allSettled([
        boundMachine.createActor("sub_race", { plan: null }),
        boundMachine.createActor("sub_race", { plan: "pro" }),
      ]);

      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const rejected = results.filter((r) => r.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        ActorAlreadyExistsError,
      );
    });

    it("getActor rejects snapshots with unknown states", async () => {
      store.set(
        "ghost-1",
        JSON.stringify({
          id: "ghost-1",
          state: "ghost",
          errorMessage: "",
          context: { plan: null },
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          version: 0,
        }),
      );

      const boundMachine = withRedis(subscriptionMachine, {
        client: mockClient,
      });

      await expect(boundMachine.getActor("ghost-1")).rejects.toThrow(
        InvalidSnapshotError,
      );
    });
  });
});
