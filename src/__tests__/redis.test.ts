import { beforeEach, describe, expect, it } from "vitest";
import {
  RedisAdapter,
  type RedisClientLike,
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

type Ctx = { count: number; name: string };
type States = "idle" | "running";
const ctxA: Ctx = { count: 0, name: "a" };

interface Opts {
  abortWatchError?: boolean;
  beforeExec?: () => void | Promise<void>;
  errorDuringExec?: Error;
  errorOnConnect?: Error;
  errorOnWatch?: Error;
  execReply?: unknown;
  failClose?: Error;
  failConnect?: Error;
  failExec?: Error;
}

interface Conn {
  calls: { close: number; quit: number; watch: number };
  set(k: string, v: string, o?: { NX?: true }): Promise<string | null>;
  get(k: string): Promise<string | null>;
  watch(k: string): Promise<string>;
  multi(): RedisMultiLike;
  duplicate(): Conn;
  on(e: string, l: (err: unknown) => void): void;
  connect(): Promise<void>;
  close(): Promise<void>;
  quit(): Promise<string>;
}

// Minimal in-memory Redis: shared store, per-connection WATCH state,
// queued MULTI writes; emitting "error" with no listener throws.
function fake(store = new Map<string, string>(), opts: Opts = {}) {
  const conns: Conn[] = [];
  const make = (): Conn => {
    const watched = new Map<string, string | null>();
    let queued: Array<{ key: string; value: string }> = [];
    const listeners: Array<(err: unknown) => void> = [];
    const calls = { close: 0, quit: 0, watch: 0 };
    const emit = (err: unknown): void => {
      if (listeners.length === 0) throw err;
      for (const l of listeners) l(err);
    };
    const tx: RedisMultiLike = {
      set: (key, value) => {
        queued.push({ key, value });
        return tx;
      },
      exec: async () => {
        if (opts.beforeExec) await opts.beforeExec();
        if (opts.failExec) throw opts.failExec;
        if ("execReply" in opts) {
          watched.clear();
          queued = [];
          return opts.execReply;
        }
        for (const [key, atWatch] of watched) {
          if ((store.get(key) ?? null) !== atWatch) {
            watched.clear();
            queued = [];
            if (opts.abortWatchError) {
              const err = new Error(
                "One (or more) of the watched keys has been changed",
              );
              err.name = "WatchError";
              throw err;
            }
            return null;
          }
        }
        if (opts.errorDuringExec) emit(opts.errorDuringExec);
        const replies = queued.map(({ key, value }) => {
          store.set(key, value);
          return "OK";
        });
        watched.clear();
        queued = [];
        return replies;
      },
    };
    const conn: Conn = {
      calls,
      get: async (k) => store.get(k) ?? null,
      set: async (k, v, o) => {
        if (o?.NX && store.has(k)) return null;
        store.set(k, v);
        return "OK";
      },
      watch: async (k) => {
        calls.watch += 1;
        watched.set(k, store.get(k) ?? null);
        if (opts.errorOnWatch) emit(opts.errorOnWatch);
        return "OK";
      },
      multi: () => tx,
      duplicate: () => make(),
      on: (_e, l) => {
        listeners.push(l);
      },
      connect: async () => {
        if (opts.errorOnConnect) emit(opts.errorOnConnect);
        if (opts.failConnect) throw opts.failConnect;
      },
      close: async () => {
        calls.close += 1;
        if (opts.failClose) throw opts.failClose;
      },
      quit: async () => {
        calls.quit += 1;
        return "OK";
      },
    };
    conns.push(conn);
    return conn;
  };
  return { client: make(), conns, store };
}

function setup(opts: Opts = {}, validStates?: readonly string[]) {
  const f = fake(new Map(), opts);
  const adapter = new RedisAdapter<Ctx, States>({
    client: f.client,
    ...(validStates ? { validStates } : {}),
  });
  return { ...f, adapter };
}

function createOne(adapter: RedisAdapter<Ctx, States>) {
  return adapter.create("test-1", "idle", ctxA);
}

function stored(id: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id,
    state: "idle",
    errorMessage: "",
    context: ctxA,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-02T00:00:00.000Z",
    version: 0,
    ...over,
  });
}

function snap(
  over: Partial<Snapshot<Ctx, States>> = {},
): Snapshot<Ctx, States> {
  return {
    id: "test-1",
    state: "idle",
    errorMessage: "",
    context: ctxA,
    createdAt: new Date(),
    updatedAt: new Date(),
    version: 0,
    ...over,
  };
}

describe("RedisAdapter", () => {
  it("load: null when missing; legacy snapshots get defaults and hydrated dates", async () => {
    const { adapter, store } = setup();
    expect(await adapter.load("nope")).toBeNull();

    store.set(
      "legacy-1",
      stored("legacy-1", { errorMessage: undefined, version: undefined }),
    );
    const loaded = await adapter.load("legacy-1");
    expect(loaded?.context).toEqual(ctxA);
    expect(loaded?.createdAt).toBeInstanceOf(Date);
    expect(loaded?.updatedAt.toISOString()).toBe("2024-01-02T00:00:00.000Z");
    expect(loaded?.errorMessage).toBe("");
    expect(loaded?.version).toBe(0);
  });

  it("load/save reject malformed JSON, unknown states, and unsafe versions", async () => {
    const { adapter, store } = setup({}, ["idle", "running"]);
    store.set("bad-json", "{not json");
    store.set("bad-state", stored("bad-state", { state: "ghost" }));
    store.set(
      "unsafe",
      stored("unsafe", { version: Number.MAX_SAFE_INTEGER + 1 }),
    );
    store.set("fractional", stored("fractional", { version: 1.5 }));

    for (const id of ["bad-json", "bad-state", "unsafe", "fractional"]) {
      await expect(adapter.load(id)).rejects.toThrow(InvalidSnapshotError);
    }
    await expect(
      adapter.save(snap({ id: "bad-json", version: 1 })),
    ).rejects.toThrow(InvalidSnapshotError);
    expect(store.get("bad-json")).toBe("{not json");
  });

  it("create is atomic: second create fails, first snapshot untouched", async () => {
    const { adapter, store } = setup();
    const created = await createOne(adapter);
    expect(created.version).toBe(0);

    await expect(
      adapter.create("test-1", "idle", { count: 1, name: "b" }),
    ).rejects.toThrow(ActorAlreadyExistsError);
    expect(JSON.parse(store.get("test-1") ?? "{}").context).toEqual(ctxA);
  });

  it("save commits the successor version; stale, version-0, and unsafe writes conflict", async () => {
    const { adapter, store } = setup();
    const created = await createOne(adapter);
    await adapter.save(
      snap({
        state: "running",
        version: 1,
        context: { count: 1, name: "winner" },
      }),
    );
    const winner = store.get("test-1");

    await expect(adapter.save(snap({ version: 1 }))).rejects.toThrow(
      ActorConflictError,
    );
    await expect(adapter.save({ ...created })).rejects.toThrow(
      ActorConflictError,
    );
    for (const version of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(adapter.save({ ...created, version })).rejects.toThrow(
        /safe integer/,
      );
    }
    expect(store.get("test-1")).toBe(winner);
  });

  it("legacy version-less save upgrades exactly once", async () => {
    const { adapter, store } = setup();
    store.set("legacy-1", stored("legacy-1", { version: undefined }));
    const legacy: Snapshot<Ctx, States> = {
      id: "legacy-1",
      state: "running",
      errorMessage: "",
      context: { count: 2, name: "new" },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    await adapter.save(legacy);
    expect(JSON.parse(store.get("legacy-1") ?? "{}").version).toBe(1);
    await expect(adapter.save(legacy)).rejects.toThrow(ActorConflictError);
    expect(JSON.parse(store.get("legacy-1") ?? "{}").context).toEqual({
      count: 2,
      name: "new",
    });
  });

  it("aborted EXEC (null or WatchError) conflicts with the actual version, never replays", async () => {
    for (const abortWatchError of [false, true]) {
      const competing = stored("test-1", {
        state: "running",
        version: 1,
        context: { count: 99, name: "winner" },
      });
      const { adapter, conns, store } = setup({
        abortWatchError,
        beforeExec: () => void store.set("test-1", competing),
      });
      await createOne(adapter);

      const err = await adapter
        .save(snap({ version: 1, context: { count: 1, name: "loser" } }))
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ActorConflictError);
      expect((err as ActorConflictError).expectedVersion).toBe(0);
      expect((err as ActorConflictError).actualVersion).toBe(1);
      expect(store.get("test-1")).toBe(competing);
      expect(conns.at(-1)?.calls.close).toBe(1);
    }
  });

  it("operational and cleanup failures propagate without writing or masking; isolated connection still released", async () => {
    const ok = setup({ failClose: new Error("close boom") });
    const created = await createOne(ok.adapter);
    await ok.adapter.save({ ...created, state: "running", version: 1 });
    expect(ok.conns.at(-1)?.calls.quit).toBe(1);

    for (const opts of [
      { failClose: new Error("close boom"), failExec: new Error("exec boom") },
      { failConnect: new Error("connect boom") },
    ] satisfies Opts[]) {
      const { adapter, conns, store } = setup(opts);
      const c = await createOne(adapter);
      const before = store.get("test-1");
      await expect(
        adapter.save({ ...c, state: "running", version: 1 }),
      ).rejects.toThrow(/boom/);
      expect(store.get("test-1")).toBe(before);
      expect(conns.at(-1)?.calls.close).toBe(1);
    }
  });

  it("error events: during WATCH aborts, before WATCH is tolerated, during EXEC voids OK", async () => {
    const watched = setup({ errorOnWatch: new Error("dropped during watch") });
    const w = await createOne(watched.adapter);
    const wBefore = watched.store.get("test-1");
    await expect(
      watched.adapter.save({ ...w, state: "running", version: 1 }),
    ).rejects.toThrow("dropped during watch");
    expect(watched.store.get("test-1")).toBe(wBefore);
    expect(watched.conns.at(-1)?.calls.close).toBe(1);

    const transient = setup({ errorOnConnect: new Error("transient reset") });
    const t = await createOne(transient.adapter);
    await transient.adapter.save({ ...t, state: "running", version: 1 });
    expect((await transient.adapter.load("test-1"))?.version).toBe(1);

    const exec = setup({ errorDuringExec: new Error("dropped during exec") });
    const e = await createOne(exec.adapter);
    await expect(
      exec.adapter.save({ ...e, state: "running", version: 1 }),
    ).rejects.toThrow("dropped during exec");
    expect(exec.conns.at(-1)?.calls.close).toBe(1);
  });

  it("rejects unverifiable EXEC replies instead of treating them as commits", async () => {
    for (const execReply of ["OK", [], [null], undefined] as unknown[]) {
      const { adapter, store } = setup({ execReply });
      const created = await createOne(adapter);
      const before = store.get("test-1");
      await expect(
        adapter.save({ ...created, state: "running", version: 1 }),
      ).rejects.toThrow(/Unexpected Redis reply/);
      expect(store.get("test-1")).toBe(before);
    }
  });

  it("refuses duplicate() returning the shared client, without using or closing it", async () => {
    const { adapter, client, store } = setup();
    client.duplicate = () => client;
    const created = await createOne(adapter);
    const before = store.get("test-1");

    await expect(
      adapter.save({ ...created, state: "running", version: 1 }),
    ).rejects.toThrow(AdapterConfigError);
    expect(store.get("test-1")).toBe(before);
    expect(client.calls.watch).toBe(0);
    expect(client.calls.close).toBe(0);
  });

  it("validation: rejects non-JSON-safe contexts and writes from get/set-only clients", async () => {
    const { adapter, store } = setup();
    const circular: Record<string, unknown> = { count: 0, name: "x" };
    circular.self = circular;
    const bad = [
      { count: 0, name: new Date() },
      circular,
      { count: 10n, name: "x" },
    ] as unknown as Ctx[];

    for (const [index, context] of bad.entries()) {
      await expect(
        adapter.create(`bad-${index}`, "idle", context),
      ).rejects.toThrow(/JSON-safe/);
      expect(store.has(`bad-${index}`)).toBe(false);
    }

    const gsStore = new Map<string, string>();
    let setCalls = 0;
    const gsClient = {
      get: async (k: string) => gsStore.get(k) ?? null,
      set: async () => {
        setCalls += 1;
        return "OK";
      },
    } as unknown as RedisClientLike;
    const gsAdapter = new RedisAdapter<Ctx, States>({ client: gsClient });

    await expect(gsAdapter.create("test-1", "idle", ctxA)).rejects.toThrow(
      AdapterConfigError,
    );
    await expect(gsAdapter.save(snap({ version: 1 }))).rejects.toThrow(
      AdapterConfigError,
    );
    expect(setCalls).toBe(0);
    expect(await gsAdapter.load("test-1")).toBeNull();
  });
});

describe("withRedis", () => {
  type SubCtx = { plan: string | null };

  let entryCalls = 0;
  const subscriptionMachine = machine<SubCtx>().define({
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

  let client: RedisClientLike;
  let store: Map<string, string>;

  beforeEach(() => {
    entryCalls = 0;
    const f = fake();
    client = f.client;
    store = f.store;
  });

  it("createActor/getActor round-trip and send persists to Redis", async () => {
    const bound = withRedis(subscriptionMachine, { client });
    expect(await bound.getActor("missing")).toBeNull();

    const actor = await bound.createActor("sub_123", { plan: null });
    expect(actor.state).toBe("inactive");
    await expect(bound.createActor("sub_123", { plan: null })).rejects.toThrow(
      ActorAlreadyExistsError,
    );
    expect((await bound.getActor("sub_123"))?.nextEvents).toEqual(["activate"]);

    const activated = await actor.send("activate", { plan: "pro" });
    expect(activated.state).toBe("active");
    const storedSnap = JSON.parse(store.get("sub_123") ?? "{}");
    expect(storedSnap.context.plan).toBe("pro");
    expect((await bound.getActor("sub_123"))?.state).toBe("active");
  });

  it("a stale actor conflicts before its entry runs again", async () => {
    const bound = withRedis(subscriptionMachine, { client });
    await bound.createActor("sub_123", { plan: null });
    const first = await bound.getActor("sub_123");
    const second = await bound.getActor("sub_123");
    if (!first || !second) throw new Error("expected both actors to load");

    await first.send("activate", { plan: "pro" });
    await expect(
      second.send("activate", { plan: "enterprise" }),
    ).rejects.toThrow(ActorConflictError);
    expect(entryCalls).toBe(1);
    expect((await bound.getActor("sub_123"))?.context.plan).toBe("pro");
  });
});
