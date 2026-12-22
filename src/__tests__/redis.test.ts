import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  RedisAdapter,
  type RedisClientLike,
  withRedis,
} from "@/adapters/redis/index.js";
import {
  ActorAlreadyExistsError,
  ActorConflictError,
  InvalidSnapshotError,
} from "@/errors.js";
import { machine } from "@/machine.js";
import type { Snapshot } from "@/types.js";

/**
 * In-memory Redis fake honouring SET NX and the Lua compare-and-swap
 * script semantics (synchronously, so the check-and-set is atomic).
 */
function createMockRedisClient(store: Map<string, string>): RedisClientLike {
  return {
    get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
    set: vi.fn((key: string, value: string, options?: { NX?: boolean }) => {
      if (options?.NX && store.has(key)) {
        return Promise.resolve(null);
      }
      store.set(key, value);
      return Promise.resolve("OK");
    }),
    eval: vi.fn(
      (_script: string, options: { keys: string[]; arguments: string[] }) => {
        const key = options.keys[0] as string;
        const [expectedRaw, newValue] = options.arguments as [string, string];
        const current = store.get(key);
        if (current === undefined) {
          return Promise.resolve(-1);
        }
        const decoded = JSON.parse(current) as { version?: number };
        const version = decoded.version ?? 0;
        if (version !== Number(expectedRaw)) {
          return Promise.resolve(version);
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

      expect(mockClient.set).toHaveBeenCalledTimes(1);
      expect(mockClient.set).toHaveBeenCalledWith(
        "test-1",
        expect.any(String),
        {
          NX: true,
        },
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
    it("updates existing snapshot", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      const createdAt = new Date("2024-01-01T00:00:00.000Z");
      const updatedAt = new Date("2024-01-02T00:00:00.000Z");

      const snapshot: Snapshot<TestContext, TestStates> = {
        id: "test-1",
        state: "running",
        errorMessage: "",
        context: { count: 10, name: "updated" },
        createdAt,
        updatedAt,
      };

      await adapter.save(snapshot);

      expect(mockClient.set).toHaveBeenCalledWith("test-1", expect.any(String));

      // Verify stored JSON
      const storedJson = store.get("test-1");
      expect(storedJson).toBeDefined();
      const stored = JSON.parse(storedJson!);
      expect(stored.id).toBe("test-1");
      expect(stored.state).toBe("running");
      expect(stored.context).toEqual({ count: 10, name: "updated" });
      expect(stored.createdAt).toBe(createdAt.toISOString());
      expect(stored.updatedAt).toBe(updatedAt.toISOString());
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

    it("still detects stale writers with a minimal client (check-then-set fallback)", async () => {
      const fallbackStore = new Map<string, string>();
      const minimalClient: RedisClientLike = {
        get: vi.fn((key: string) =>
          Promise.resolve(fallbackStore.get(key) ?? null),
        ),
        set: vi.fn((key: string, value: string, options?: { NX?: boolean }) => {
          if (options?.NX && fallbackStore.has(key)) {
            return Promise.resolve(null);
          }
          fallbackStore.set(key, value);
          return Promise.resolve("OK");
        }),
      };

      const boundMachine = withRedis(subscriptionMachine, {
        client: minimalClient,
      });
      const created = await boundMachine.createActor("sub_123", { plan: null });
      const stale = await boundMachine.getActor("sub_123");
      if (!stale) {
        throw new Error("expected actor to load");
      }

      await created.send("activate", { plan: "pro" });
      await expect(
        stale.send("activate", { plan: "enterprise" }),
      ).rejects.toThrow(ActorConflictError);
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
