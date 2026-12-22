import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  RedisAdapter,
  type RedisClientLike,
  type RedisIsolatedClientLike,
  type RedisMultiLike,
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

interface MockConnection extends RedisIsolatedClientLike {
  set(
    key: string,
    value: string,
    options?: { NX?: true },
  ): Promise<string | null>;
  duplicate(): MockConnection;
  on(event: string, listener: (error: unknown) => void): unknown;
  emitError(error: unknown): void;
  connect(): Promise<unknown>;
  close(): Promise<void>;
  quit(): Promise<string>;
  destroy(): void;
}

interface MockRedisOptions {
  /** EXEC rejects with a watch error instead of resolving `null`. */
  abortWithWatchError?: boolean;
  /** Runs inside every EXEC, before the watched-key check. */
  beforeExec?: () => void | Promise<void>;
  failConnect?: Error;
  failExec?: Error;
  failClose?: Error;
  /** Emit this error (EventEmitter-style) while connecting. */
  errorOnConnect?: Error;
  /** Emit this error while WATCH is in flight, then still reply OK. */
  errorOnWatch?: Error;
  /** Emit this error during EXEC, then still apply and reply ["OK"]. */
  errorDuringExec?: Error;
  /**
   * When present as a key, EXEC resolves with this value instead of
   * applying the queued writes (unverifiable-reply scenarios).
   */
  execReply?: unknown;
}

/**
 * In-memory Redis fake with per-connection WATCH state, mirroring a
 * real server: `SET … NX` on any connection is atomic; `watch` records
 * the value each key had at watch time on that connection only; `exec`
 * applies the queued writes only if no watched key changed since, and
 * otherwise aborts (resolving `null`, or rejecting with a watch error
 * when `abortWithWatchError` is set — both shapes occur in real
 * clients). `duplicate()` mints a fresh connection sharing the store,
 * like the official client. Every connection is recorded in
 * `connections` (index 0 is the shared/main client) so tests can assert
 * that WATCH/MULTI only ever happen on isolated connections and that
 * they are always closed. `"error"` listeners registered via `on` are
 * invoked by `emitError` (and by the `errorOnConnect` / `errorOnWatch`
 * / `errorDuringExec` options); emitting with no listener throws, like
 * a real EventEmitter.
 */
function createMockRedisClient(
  store: Map<string, string>,
  options: MockRedisOptions = {},
): { client: RedisClientLike; connections: MockConnection[] } {
  const connections: MockConnection[] = [];

  function createConnection(): MockConnection {
    const watched = new Map<string, string | null>();
    let queued: Array<{ key: string; value: string }> = [];
    const errorListeners: Array<(error: unknown) => void> = [];
    // Mirror EventEmitter semantics: an "error" event with no listener
    // throws (and would crash a real process if uncaught).
    const emitError = (error: unknown): void => {
      if (errorListeners.length === 0) {
        throw error;
      }
      for (const listener of errorListeners) {
        listener(error);
      }
    };

    const transaction: RedisMultiLike = {
      set: vi.fn((key: string, value: string) => {
        queued.push({ key, value });
        return transaction;
      }),
      exec: vi.fn(async () => {
        if (options.beforeExec) {
          await options.beforeExec();
        }
        if (options.failExec) {
          throw options.failExec;
        }
        if ("execReply" in options) {
          watched.clear();
          queued = [];
          return options.execReply;
        }
        for (const [key, valueAtWatch] of watched) {
          if ((store.get(key) ?? null) !== valueAtWatch) {
            watched.clear();
            queued = [];
            if (options.abortWithWatchError) {
              const error = new Error(
                "One (or more) of the watched keys has been changed",
              );
              error.name = "WatchError";
              throw error;
            }
            return null;
          }
        }
        if (options.errorDuringExec) {
          emitError(options.errorDuringExec);
        }
        const results = queued.map(({ key, value }) => {
          store.set(key, value);
          return "OK";
        });
        watched.clear();
        queued = [];
        return results;
      }),
    };

    const connection: MockConnection = {
      get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
      set: vi.fn((key: string, value: string, setOptions?: { NX?: true }) => {
        if (setOptions?.NX && store.has(key)) {
          return Promise.resolve(null);
        }
        store.set(key, value);
        return Promise.resolve("OK");
      }),
      watch: vi.fn((key: string) => {
        watched.set(key, store.get(key) ?? null);
        if (options.errorOnWatch) {
          emitError(options.errorOnWatch);
        }
        return Promise.resolve("OK");
      }),
      unwatch: vi.fn(() => {
        watched.clear();
        return Promise.resolve("OK");
      }),
      multi: vi.fn(() => transaction),
      duplicate: vi.fn(() => createConnection()),
      on: vi.fn((event: string, listener: (error: unknown) => void) => {
        if (event === "error") {
          errorListeners.push(listener);
        }
        return undefined;
      }),
      emitError: (error: unknown) => emitError(error),
      connect: vi.fn(async () => {
        if (options.errorOnConnect) {
          emitError(options.errorOnConnect);
        }
        if (options.failConnect) {
          throw options.failConnect;
        }
      }),
      close: vi.fn(() =>
        options.failClose
          ? Promise.reject(options.failClose)
          : Promise.resolve(),
      ),
      quit: vi.fn(() => Promise.resolve("OK")),
      destroy: vi.fn(() => undefined),
    };
    connections.push(connection);
    return connection;
  }

  return { client: createConnection(), connections };
}

describe("RedisAdapter", () => {
  type TestContext = { count: number; name: string };
  type TestStates = "idle" | "running";

  let mockClient: RedisClientLike;
  let connections: MockConnection[];
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map();
    ({ client: mockClient, connections } = createMockRedisClient(store));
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
      vi.mocked(mockClient.duplicate).mockClear();

      await expect(
        adapter.save({ ...created, context: { count: 99, name: "evil" } }),
      ).rejects.toThrow(ActorConflictError);
      expect(mockClient.duplicate).not.toHaveBeenCalled();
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
      vi.mocked(mockClient.duplicate).mockClear();

      for (const version of [Number.MAX_SAFE_INTEGER + 1, 1.5, -1]) {
        await expect(adapter.save({ ...created, version })).rejects.toThrow(
          /safe integer/,
        );
      }
      expect(mockClient.duplicate).not.toHaveBeenCalled();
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
      const storedAfterSave = store.get("legacy-1");
      if (!storedAfterSave) {
        throw new Error("expected stored legacy snapshot after save");
      }
      expect(JSON.parse(storedAfterSave).version).toBe(1);

      // The same version-less snapshot is now stale and must not overwrite.
      await expect(
        adapter.save({ ...legacySnapshot, context: { count: 3, name: "x" } }),
      ).rejects.toThrow(ActorConflictError);
      const storedAfterConflict = store.get("legacy-1");
      if (!storedAfterConflict) {
        throw new Error("expected stored legacy snapshot after conflict");
      }
      expect(
        (JSON.parse(storedAfterConflict) as { context: TestContext }).context,
      ).toEqual({ count: 2, name: "new" });
    });

    it("save watches only an isolated connection, in WATCH/GET/MULTI order, and closes it", async () => {
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      const created = await adapter.create("test-1", "idle", {
        count: 0,
        name: "a",
      });
      // Creation is a single SET NX on the shared client: no duplicate.
      expect(connections).toHaveLength(1);

      await adapter.save({ ...created, state: "running", version: 1 });

      expect(connections).toHaveLength(2);
      const [main, isolated] = connections;
      if (!main || !isolated) {
        throw new Error("expected main and isolated mock connections");
      }
      expect(main.duplicate).toHaveBeenCalledTimes(1);
      expect(main.watch).not.toHaveBeenCalled();
      expect(main.multi).not.toHaveBeenCalled();
      expect(isolated.connect).toHaveBeenCalledTimes(1);
      expect(isolated.watch).toHaveBeenCalledWith("test-1");
      expect(isolated.multi).toHaveBeenCalledTimes(1);
      expect(isolated.close).toHaveBeenCalledTimes(1);

      const watchOrder = vi.mocked(isolated.watch).mock.invocationCallOrder[0];
      const getOrder = vi.mocked(isolated.get).mock.invocationCallOrder[0];
      const multiOrder = vi.mocked(isolated.multi).mock.invocationCallOrder[0];
      if (
        watchOrder === undefined ||
        getOrder === undefined ||
        multiOrder === undefined
      ) {
        throw new Error("expected watch/get/multi invocation order");
      }
      expect(watchOrder).toBeLessThan(getOrder);
      expect(getOrder).toBeLessThan(multiOrder);
    });

    it("overlapping saves of the same version: exactly one commits, the other conflicts without overwriting", async () => {
      // Delay every EXEC so both saves are inside their transaction
      // window (after WATCH/GET, before EXEC) at the same time.
      const { client: overlapClient } = createMockRedisClient(store, {
        beforeExec: () => new Promise((resolve) => setTimeout(resolve, 10)),
      });
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: overlapClient,
      });

      await adapter.create("test-1", "idle", { count: 0, name: "a" });
      const loaded = await adapter.load("test-1");
      if (!loaded) {
        throw new Error("expected actor to load");
      }

      const firstContext = { count: 1, name: "first" };
      const secondContext = { count: 2, name: "second" };
      const results = await Promise.allSettled([
        adapter.save({ ...loaded, context: firstContext, version: 1 }),
        adapter.save({ ...loaded, context: secondContext, version: 1 }),
      ]);

      expect(
        results.filter((result) => result.status === "fulfilled"),
      ).toHaveLength(1);
      const rejected = results.filter((result) => result.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(
        ActorConflictError,
      );

      const winnerContext =
        results[0]?.status === "fulfilled" ? firstContext : secondContext;
      const storedJson = store.get("test-1");
      if (!storedJson) {
        throw new Error("expected stored snapshot");
      }
      const stored = JSON.parse(storedJson) as {
        context: TestContext;
        version: number;
      };
      expect(stored.version).toBe(1);
      expect(stored.context).toEqual(winnerContext);
    });

    async function runAbortedSave(abortWithWatchError: boolean) {
      const abortStore = new Map<string, string>();
      const competing = JSON.stringify({
        id: "test-1",
        state: "running",
        errorMessage: "",
        context: { count: 99, name: "winner" },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        version: 1,
      });
      const { client, connections: abortConnections } = createMockRedisClient(
        abortStore,
        {
          abortWithWatchError,
          // A competing writer lands between our GET version check and
          // EXEC, invalidating the watched key.
          beforeExec: () => {
            abortStore.set("test-1", competing);
          },
        },
      );
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client,
      });
      const created = await adapter.create("test-1", "idle", {
        count: 0,
        name: "a",
      });

      let caught: unknown;
      try {
        await adapter.save({
          ...created,
          context: { count: 1, name: "loser" },
          version: 1,
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ActorConflictError);
      const conflict = caught as ActorConflictError;
      expect(conflict.expectedVersion).toBe(0);
      expect(conflict.actualVersion).toBe(1);
      // The competing write is untouched: no overwrite, no replay.
      expect(abortStore.get("test-1")).toBe(competing);
      // Exactly one isolated connection for the save — no retry created
      // another — and it was closed.
      expect(abortConnections).toHaveLength(2);
      expect(abortConnections[1]?.close).toHaveBeenCalledTimes(1);
    }

    it("aborted EXEC (null reply) conflicts with the actual version and never replays", async () => {
      await runAbortedSave(false);
    });

    it("aborted EXEC (watch error rejection) conflicts with the actual version and never replays", async () => {
      await runAbortedSave(true);
    });

    it("cleanup failures never mask the save outcome", async () => {
      const cleanupStore = new Map<string, string>();
      const { client, connections: cleanupConnections } = createMockRedisClient(
        cleanupStore,
        {
          failClose: new Error("close boom"),
        },
      );
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client,
      });
      const created = await adapter.create("test-1", "idle", {
        count: 0,
        name: "a",
      });

      // The save committed; the failing close must not fail it, and the
      // next-best release (quit) is attempted instead.
      await adapter.save({ ...created, state: "running", version: 1 });
      const isolated = cleanupConnections.at(-1);
      expect(isolated?.close).toHaveBeenCalledTimes(1);
      expect(isolated?.quit).toHaveBeenCalledTimes(1);

      // A failing save still surfaces its own error, not the cleanup one.
      const { client: failingClient } = createMockRedisClient(cleanupStore, {
        failClose: new Error("close boom"),
        failExec: new Error("exec boom"),
      });
      const failingAdapter = new RedisAdapter<TestContext, TestStates>({
        client: failingClient,
      });
      const created2 = await failingAdapter.create("test-2", "idle", {
        count: 0,
        name: "b",
      });
      await expect(
        failingAdapter.save({ ...created2, state: "running", version: 1 }),
      ).rejects.toThrow("exec boom");
    });

    it("refuses a duplicate() that returns the shared client, without using or closing it", async () => {
      const main = connections[0];
      if (!main) {
        throw new Error("expected the shared mock connection");
      }
      vi.mocked(main.duplicate).mockImplementation(() => main);
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: mockClient,
      });

      const created = await adapter.create("test-1", "idle", {
        count: 0,
        name: "a",
      });
      await expect(
        adapter.save({ ...created, state: "running", version: 1 }),
      ).rejects.toThrow(AdapterConfigError);
      await expect(
        adapter.save({ ...created, state: "running", version: 1 }),
      ).rejects.toThrow(/shared client itself/);

      // The shared connection was neither watched, connected, listened
      // to, nor closed by the refused save attempts.
      expect(main.watch).not.toHaveBeenCalled();
      expect(main.multi).not.toHaveBeenCalled();
      expect(main.connect).not.toHaveBeenCalled();
      expect(main.on).not.toHaveBeenCalled();
      expect(main.close).not.toHaveBeenCalled();
      expect(main.quit).not.toHaveBeenCalled();
      expect(main.destroy).not.toHaveBeenCalled();
      expect(connections).toHaveLength(1);
    });

    it("attaches an error listener to the duplicate before connect and refuses to commit after an error during WATCH", async () => {
      const { client, connections: errorConnections } = createMockRedisClient(
        store,
        {
          errorOnWatch: new Error("socket dropped during watch"),
        },
      );
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client,
      });
      const created = await adapter.create("test-1", "idle", {
        count: 0,
        name: "a",
      });
      const storedBefore = store.get("test-1");

      await expect(
        adapter.save({ ...created, state: "running", version: 1 }),
      ).rejects.toThrow("socket dropped during watch");
      expect(store.get("test-1")).toBe(storedBefore);

      const isolated = errorConnections.at(-1);
      if (!isolated) {
        throw new Error("expected an isolated mock connection");
      }
      expect(isolated.on).toHaveBeenCalledWith("error", expect.any(Function));
      expect(isolated.multi).not.toHaveBeenCalled();
      expect(isolated.close).toHaveBeenCalledTimes(1);
      const onOrder = vi.mocked(isolated.on).mock.invocationCallOrder[0];
      const connectOrder = vi.mocked(isolated.connect).mock
        .invocationCallOrder[0];
      if (onOrder === undefined || connectOrder === undefined) {
        throw new Error("expected on() before connect() on the duplicate");
      }
      expect(onOrder).toBeLessThan(connectOrder);
    });

    it("an error event before the watch neither crashes nor fails an otherwise healthy save", async () => {
      const { client, connections: connectConnections } = createMockRedisClient(
        store,
        {
          errorOnConnect: new Error("transient connect reset"),
        },
      );
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client,
      });
      const created = await adapter.create("test-1", "idle", {
        count: 0,
        name: "a",
      });

      // The mock throws when an error is emitted with no listener, so
      // resolving here proves the adapter attached one before connect.
      await adapter.save({ ...created, state: "running", version: 1 });
      const loaded = await adapter.load("test-1");
      expect(loaded?.state).toBe("running");
      expect(loaded?.version).toBe(1);
      expect(connectConnections.at(-1)?.on).toHaveBeenCalledWith(
        "error",
        expect.any(Function),
      );
    });

    it("an error event during EXEC voids an otherwise OK reply", async () => {
      const { client, connections: execConnections } = createMockRedisClient(
        store,
        {
          errorDuringExec: new Error("socket dropped during exec"),
        },
      );
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client,
      });
      const created = await adapter.create("test-1", "idle", {
        count: 0,
        name: "a",
      });

      await expect(
        adapter.save({ ...created, state: "running", version: 1 }),
      ).rejects.toThrow("socket dropped during exec");
      expect(execConnections.at(-1)?.close).toHaveBeenCalledTimes(1);
    });

    it("rejects unverifiable EXEC replies instead of treating them as commits", async () => {
      for (const execReply of [
        "OK",
        [],
        ["OK", "OK"],
        [null],
        [1],
        undefined,
        {},
      ] as unknown[]) {
        const replyStore = new Map<string, string>();
        const { client } = createMockRedisClient(replyStore, { execReply });
        const adapter = new RedisAdapter<TestContext, TestStates>({
          client,
        });
        const created = await adapter.create("test-1", "idle", {
          count: 0,
          name: "a",
        });
        const storedBefore = replyStore.get("test-1");

        await expect(
          adapter.save({ ...created, state: "running", version: 1 }),
        ).rejects.toThrow(/Unexpected Redis reply/);
        expect(replyStore.get("test-1")).toBe(storedBefore);
      }
    });

    it("propagates connection failures instead of falling back to a non-atomic write", async () => {
      const { client: failingClient, connections: failingConnections } =
        createMockRedisClient(store, {
          failConnect: new Error("redis connection lost"),
        });
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: failingClient,
      });

      // Creation needs no isolated connection and still works…
      await adapter.create("test-1", "idle", { count: 0, name: "a" });
      const storedBefore = store.get("test-1");
      const loaded = await adapter.load("test-1");
      if (!loaded) {
        throw new Error("expected actor to load");
      }

      // …but the save cannot even connect its isolated connection: the
      // operational error propagates, nothing is written, and the
      // half-open duplicate is still released.
      await expect(
        adapter.save({ ...loaded, state: "running", version: 1 }),
      ).rejects.toThrow("redis connection lost");
      expect(store.get("test-1")).toBe(storedBefore);
      const isolated = failingConnections.at(-1);
      expect(isolated?.connect).toHaveBeenCalledTimes(1);
      expect(isolated?.close).toHaveBeenCalledTimes(1);
    });

    it("propagates EXEC failures unchanged and still closes the isolated connection", async () => {
      const { client: failingClient, connections: failingConnections } =
        createMockRedisClient(store, {
          failExec: new Error("redis connection lost"),
        });
      const adapter = new RedisAdapter<TestContext, TestStates>({
        client: failingClient,
      });

      const created = await adapter.create("test-1", "idle", {
        count: 0,
        name: "a",
      });
      const storedBefore = store.get("test-1");

      await expect(
        adapter.save({ ...created, state: "running", version: 1 }),
      ).rejects.toThrow("redis connection lost");
      expect(store.get("test-1")).toBe(storedBefore);
      expect(failingConnections.at(-1)?.close).toHaveBeenCalledTimes(1);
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
      circular.self = circular;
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

      // Creation is a single atomic SET NX on the shared client.
      expect(mockClient.set).toHaveBeenCalledTimes(1);
      expect(mockClient.set).toHaveBeenCalledWith(
        "test-1",
        expect.any(String),
        {
          NX: true,
        },
      );
      expect(mockClient.duplicate).not.toHaveBeenCalled();

      // Verify stored JSON
      const storedJson = store.get("test-1");
      expect(storedJson).toBeDefined();
      if (!storedJson) {
        throw new Error("expected stored snapshot");
      }
      const stored = JSON.parse(storedJson);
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
      if (!storedJson) {
        throw new Error("expected stored snapshot");
      }
      const stored = JSON.parse(storedJson);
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
      ).rejects.toThrow(/duplicate/);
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
    ({ client: mockClient } = createMockRedisClient(store));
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
      if (!storedJson) {
        throw new Error("expected stored snapshot");
      }
      const stored = JSON.parse(storedJson);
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

    it("requires SET NX and duplicate() on the client instead of a non-atomic fallback", async () => {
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
