import { beforeEach, describe, expect, it, vi } from "vitest";
import { createActorFromSnapshot, runInitialEntry } from "@/actor.js";
import {
  ActorConflictError,
  InvalidSnapshotError,
  MachineDefinitionError,
} from "@/errors.js";
import { machine } from "@/machine.js";
import type { Adapter, MachineDefinition, Snapshot } from "@/types.js";

describe("Actor", () => {
  // Simple machine for basic tests
  type SimpleContext = { count: number };
  const simpleMachine = machine<SimpleContext>().define({
    initial: "idle",
    states: {
      idle: { on: { start: { target: "running" } } },
      running: { on: { stop: { target: "idle" } } },
    },
  });

  // Machine with entry functions
  type EntryContext = { name: string; count: number };
  const entryMachine = machine<EntryContext>().define({
    initial: "inactive",
    states: {
      inactive: { on: { activate: { target: "activating" } } },
      activating: {
        entry: (ctx, event: { name: string }) => {
          const result: EntryContext = {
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

  // Machine with async entry
  type AsyncContext = { data: string | null };
  const asyncMachine = machine<AsyncContext>().define({
    initial: "idle",
    states: {
      idle: { on: { fetch: { target: "loading" } } },
      loading: {
        entry: async (ctx, event: { url: string }) => {
          // Simulate async operation
          await new Promise((resolve) => setTimeout(resolve, 10));
          const result: AsyncContext = {
            ...ctx,
            data: `loaded from ${event.url}`,
          };
          return result;
        },
        onSuccess: { target: "success" },
        onError: { target: "error" },
      },
      success: { on: { reset: { target: "idle" } } },
      error: { on: { retry: { target: "loading" } } },
    },
  });

  // Machine with entry that throws
  type ErrorContext = { error: string | null };
  const errorMachine = machine<ErrorContext>().define({
    initial: "idle",
    states: {
      idle: { on: { process: { target: "processing" } } },
      processing: {
        entry: (_ctx, event: { shouldFail: boolean }) => {
          if (event.shouldFail) {
            throw new Error("Processing failed");
          }
          const result: ErrorContext = { error: null };
          return result;
        },
        onSuccess: { target: "done" },
        onError: { target: "failed" },
      },
      done: {},
      failed: { on: { retry: { target: "processing" } } },
    },
  });

  let mockAdapter: Adapter<unknown, string>;
  let savedSnapshots: Snapshot<unknown, string>[];

  beforeEach(() => {
    savedSnapshots = [];
    mockAdapter = {
      load: vi.fn(),
      create: vi.fn(),
      save: vi.fn().mockImplementation((snapshot) => {
        savedSnapshots.push(snapshot);
        return Promise.resolve();
      }),
    };
  });

  describe("send() with simple transitions", () => {
    it("transitions to target state on valid event", async () => {
      const snapshot: Snapshot<SimpleContext, "idle" | "running"> = {
        id: "test-1",
        state: "idle",
        errorMessage: "",
        context: { count: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        simpleMachine,
        mockAdapter as Adapter<SimpleContext, "idle" | "running">,
      );

      expect(actor.state).toBe("idle");

      const newActor = await actor.send("start");

      expect(newActor.state).toBe("running");
      expect(newActor.id).toBe("test-1");
    });

    it("returns same actor on unhandled event (no-op)", async () => {
      const snapshot: Snapshot<SimpleContext, "idle" | "running"> = {
        id: "test-1",
        state: "idle",
        errorMessage: "",
        context: { count: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        simpleMachine,
        mockAdapter as Adapter<SimpleContext, "idle" | "running">,
      );

      // "stop" is not handled in "idle" state
      const sameActor = await actor.send("stop");

      expect(sameActor).toBe(actor);
      expect(sameActor.state).toBe("idle");
      expect(mockAdapter.save).not.toHaveBeenCalled();
    });

    it("persists state change via adapter", async () => {
      const snapshot: Snapshot<SimpleContext, "idle" | "running"> = {
        id: "test-1",
        state: "idle",
        errorMessage: "",
        context: { count: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        simpleMachine,
        mockAdapter as Adapter<SimpleContext, "idle" | "running">,
      );

      await actor.send("start");

      expect(mockAdapter.save).toHaveBeenCalledTimes(1);
      expect(savedSnapshots[0]?.state).toBe("running");
    });
  });

  describe("send() with entry functions", () => {
    it("executes entry function and updates context", async () => {
      const snapshot: Snapshot<
        EntryContext,
        "inactive" | "activating" | "active" | "failed"
      > = {
        id: "test-2",
        state: "inactive",
        errorMessage: "",
        context: { name: "", count: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        entryMachine,
        mockAdapter as Adapter<
          EntryContext,
          "inactive" | "activating" | "active" | "failed"
        >,
      );

      const newActor = await actor.send("activate", { name: "MyActor" });

      // Should be in "active" state (onSuccess target)
      expect(newActor.state).toBe("active");
      expect(newActor.context.name).toBe("MyActor");
      expect(newActor.context.count).toBe(1);
    });

    it("transitions to onSuccess target after successful entry", async () => {
      const snapshot: Snapshot<
        EntryContext,
        "inactive" | "activating" | "active" | "failed"
      > = {
        id: "test-2",
        state: "inactive",
        errorMessage: "",
        context: { name: "", count: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        entryMachine,
        mockAdapter as Adapter<
          EntryContext,
          "inactive" | "activating" | "active" | "failed"
        >,
      );

      const newActor = await actor.send("activate", { name: "Test" });

      expect(newActor.state).toBe("active");
    });

    it("transitions to onError target when entry throws", async () => {
      const snapshot: Snapshot<
        ErrorContext,
        "idle" | "processing" | "done" | "failed"
      > = {
        id: "test-3",
        state: "idle",
        errorMessage: "",
        context: { error: null },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        errorMachine,
        mockAdapter as Adapter<
          ErrorContext,
          "idle" | "processing" | "done" | "failed"
        >,
      );

      const newActor = await actor.send("process", { shouldFail: true });

      expect(newActor.state).toBe("failed");
    });

    it("stores thrown entry error message on the actor snapshot", async () => {
      type Context = { result: string | null };

      const m = machine<Context>().define({
        initial: "idle",
        states: {
          idle: { on: { process: { target: "processing" } } },
          processing: {
            entry: () => {
              throw new Error("boom");
            },
            onSuccess: { target: "done" },
            onError: {
              target: "failed",
            },
          },
          done: {},
          failed: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "test-error-context-1",
          state: "idle",
          errorMessage: "",
          context: { result: null },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<
          Context,
          "idle" | "processing" | "done" | "failed"
        >,
      );

      const newActor = await actor.send("process");

      expect(newActor.state).toBe("failed");
      expect(newActor.context).toEqual({ result: null });
      expect(savedSnapshots[0]?.errorMessage).toBe("");
      expect(savedSnapshots[1]?.errorMessage).toBe("boom");
    });

    it("stores error message when a guarded onError branch matches", async () => {
      type Context = { retryable: boolean };

      const m = machine<Context>().define({
        initial: "idle",
        states: {
          idle: { on: { process: { target: "processing" } } },
          processing: {
            entry: (_ctx, event: { code: string }) => {
              throw new Error(event.code);
            },
            onSuccess: { target: "done" },
            onError: [
              {
                guard: (_ctx, error) =>
                  error instanceof Error && error.message === "retryable",
                target: "retryable_failed",
              },
              {
                target: "failed",
              },
            ],
          },
          done: {},
          retryable_failed: {},
          failed: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "test-error-context-2",
          state: "idle",
          errorMessage: "",
          context: { retryable: false },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<
          Context,
          "idle" | "processing" | "done" | "retryable_failed" | "failed"
        >,
      );

      const newActor = await actor.send("process", { code: "retryable" });

      expect(newActor.state).toBe("retryable_failed");
      expect(savedSnapshots[0]?.errorMessage).toBe("");
      expect(savedSnapshots[1]?.errorMessage).toBe("retryable");
      expect(newActor.context).toEqual({ retryable: false });
    });

    it("re-throws when no onError branch matches (entry state still persisted)", async () => {
      type Context = { error: string | null };

      const m = machine<Context>().define({
        initial: "idle",
        states: {
          idle: { on: { process: { target: "processing" } } },
          processing: {
            entry: () => {
              throw new Error("fatal");
            },
            onSuccess: { target: "done" },
            onError: [
              {
                guard: (_ctx, error) =>
                  error instanceof Error && error.message === "retryable",
                target: "failed",
              },
            ],
          },
          done: {},
          failed: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "test-error-context-3",
          state: "idle",
          errorMessage: "",
          context: { error: null },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<
          Context,
          "idle" | "processing" | "done" | "failed"
        >,
      );

      await expect(actor.send("process")).rejects.toThrow("fatal");
      // Write-ahead: the entering state is persisted even when the entry fails fatal
      expect(mockAdapter.save).toHaveBeenCalledTimes(1);
      expect(savedSnapshots[0]?.state).toBe("processing");
      expect(actor.context).toEqual({ error: null });
    });

    it("calls onActorError with a payload of id, failed entry state, error, and original context", async () => {
      type Context = { error: string | null };
      const onActorError = vi.fn();

      const m = machine<Context>().define({
        initial: "idle",
        states: {
          idle: { on: { process: { target: "processing" } } },
          processing: {
            entry: () => {
              throw new Error("observed");
            },
            onSuccess: { target: "done" },
            onError: {
              target: "failed",
            },
          },
          done: {},
          failed: {},
        },
        onActorError,
      });

      const originalContext = { error: null };
      const actor = createActorFromSnapshot(
        {
          id: "test-error-hook-1",
          state: "idle",
          errorMessage: "",
          context: originalContext,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<
          Context,
          "idle" | "processing" | "done" | "failed"
        >,
      );

      const newActor = await actor.send("process");

      expect(newActor.context.error).toBe(null);
      expect(savedSnapshots[0]?.errorMessage).toBe("");
      expect(savedSnapshots[1]?.errorMessage).toBe("observed");
      expect(onActorError).toHaveBeenCalledTimes(1);
      expect(onActorError.mock.calls[0]?.[0]).toEqual({
        id: "test-error-hook-1",
        state: "processing",
        error: expect.any(Error),
        context: originalContext,
      });
    });

    it("swallows onActorError exceptions and continues the onError transition", async () => {
      type Context = { error: string | null };

      const m = machine<Context>().define({
        initial: "idle",
        states: {
          idle: { on: { process: { target: "processing" } } },
          processing: {
            entry: () => {
              throw new Error("entry failed");
            },
            onSuccess: { target: "done" },
            onError: {
              target: "failed",
            },
          },
          done: {},
          failed: {},
        },
        onActorError: () => {
          throw new Error("logger failed");
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "test-error-hook-2",
          state: "idle",
          errorMessage: "",
          context: { error: null },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<
          Context,
          "idle" | "processing" | "done" | "failed"
        >,
      );

      const newActor = await actor.send("process");

      expect(newActor.state).toBe("failed");
      expect(newActor.context.error).toBe(null);
      expect(savedSnapshots[0]?.errorMessage).toBe("");
      expect(savedSnapshots[1]?.errorMessage).toBe("entry failed");
    });

    it("transitions to onSuccess when entry succeeds", async () => {
      const snapshot: Snapshot<
        ErrorContext,
        "idle" | "processing" | "done" | "failed"
      > = {
        id: "test-3",
        state: "idle",
        errorMessage: "",
        context: { error: null },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        errorMachine,
        mockAdapter as Adapter<
          ErrorContext,
          "idle" | "processing" | "done" | "failed"
        >,
      );

      const newActor = await actor.send("process", { shouldFail: false });

      expect(newActor.state).toBe("done");
    });
  });

  describe("send() with async entry functions", () => {
    it("handles async entry function", async () => {
      const snapshot: Snapshot<
        AsyncContext,
        "idle" | "loading" | "success" | "error"
      > = {
        id: "test-4",
        state: "idle",
        errorMessage: "",
        context: { data: null },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        asyncMachine,
        mockAdapter as Adapter<
          AsyncContext,
          "idle" | "loading" | "success" | "error"
        >,
      );

      const newActor = await actor.send("fetch", {
        url: "https://example.com",
      });

      expect(newActor.state).toBe("success");
      expect(newActor.context.data).toBe("loaded from https://example.com");
    });
  });

  describe("nextEvents", () => {
    it("returns unguarded events for the current state", () => {
      const snapshot: Snapshot<SimpleContext, "idle" | "running"> = {
        id: "test-next-events-1",
        state: "idle",
        errorMessage: "",
        context: { count: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        simpleMachine,
        mockAdapter as Adapter<SimpleContext, "idle" | "running">,
      );

      expect(actor.nextEvents).toEqual(["start"]);
    });

    it("hides context-only guarded events that do not match; can() filters", () => {
      type GuardedContext = { enabled: boolean };

      const activateGuard = vi.fn((ctx: GuardedContext) => ctx.enabled);

      const guardedMachine = machine<GuardedContext>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              activate: [
                {
                  guard: activateGuard,
                  target: "active",
                },
              ],
              disable: { target: "disabled" },
            },
          },
          active: {},
          disabled: {},
        },
      });

      const disabledActor = createActorFromSnapshot(
        {
          id: "test-next-events-2",
          state: "idle",
          errorMessage: "",
          context: { enabled: false },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        guardedMachine,
        mockAdapter as Adapter<GuardedContext, "idle" | "active" | "disabled">,
      );

      const enabledActor = createActorFromSnapshot(
        {
          id: "test-next-events-3",
          state: "idle",
          errorMessage: "",
          context: { enabled: true },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        guardedMachine,
        mockAdapter as Adapter<GuardedContext, "idle" | "active" | "disabled">,
      );

      // Construction/hydration is lazy: no guard runs until first access.
      expect(activateGuard).not.toHaveBeenCalled();
      expect(disabledActor.nextEvents).toEqual(["disable"]);
      expect(activateGuard).toHaveBeenCalledTimes(1);
      expect(enabledActor.nextEvents).toEqual(["activate", "disable"]);
      expect(activateGuard).toHaveBeenCalledTimes(2);
      // The frozen result is cached per actor: re-reading does not re-run.
      expect(disabledActor.nextEvents).toBe(disabledActor.nextEvents);
      expect(activateGuard).toHaveBeenCalledTimes(2);

      // can() is the precise, guard-evaluating check.
      expect(disabledActor.can("activate")).toBe(false);
      expect(enabledActor.can("activate")).toBe(true);
      expect(disabledActor.can("disable")).toBe(true);
    });

    it("keeps payload guards as candidates without calling them without a payload", () => {
      type Ctx = { enabled: boolean };

      // `requiredGuard` dereferences its payload: calling it with
      // `undefined` would throw. `optionalGuard` would return false.
      // Neither may run for `nextEvents`; both stay candidates.
      const requiredGuard = vi.fn(
        (_ctx: Ctx, payload: { code: string }) => payload.code === "go",
      );
      const optionalGuard = vi.fn(
        (_ctx: Ctx, payload: { code: string }) => payload?.code === "go",
      );

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              required: [{ guard: requiredGuard, target: "active" }],
              optional: [{ guard: optionalGuard, target: "active" }],
            },
          },
          active: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "test-next-events-payload",
          state: "idle",
          errorMessage: "",
          context: { enabled: true },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "active">,
      );

      expect(requiredGuard).not.toHaveBeenCalled();
      expect(optionalGuard).not.toHaveBeenCalled();
      expect(actor.nextEvents).toEqual(["required", "optional"]);
      expect(requiredGuard).not.toHaveBeenCalled();
      expect(optionalGuard).not.toHaveBeenCalled();

      // can(event, payload) is the exact check for payload candidates.
      expect(actor.can("required", { code: "go" })).toBe(true);
      expect(actor.can("required", { code: "no" })).toBe(false);
      expect(actor.can("optional", { code: "go" })).toBe(true);
      expect(actor.can("optional", { code: "no" })).toBe(false);
    });

    it("evaluates defaulted payload guards at their default on access", () => {
      type Ctx = { enabled: boolean };

      const defaultedGuard = vi.fn(
        (_ctx: Ctx, payload: { code: string } = { code: "go" }) =>
          payload.code === "go",
      );
      const defaultMissGuard = vi.fn(
        (_ctx: Ctx, payload: { code: string } = { code: "no" }) =>
          payload.code === "go",
      );

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              defaulted: [{ guard: defaultedGuard, target: "active" }],
              defaultMiss: [{ guard: defaultMissGuard, target: "active" }],
            },
          },
          active: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "test-next-events-defaulted",
          state: "idle",
          errorMessage: "",
          context: { enabled: true },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "active">,
      );

      // Lazy: nothing runs at construction. `Function.length` is 1 for a
      // defaulted second parameter, so both guards are evaluated with
      // `undefined` on access (their defaults apply): the common
      // default-matches guard is preserved, while `defaultMiss` is the
      // documented tradeoff — hidden here even though can() passes it.
      expect(defaultedGuard).not.toHaveBeenCalled();
      expect(defaultMissGuard).not.toHaveBeenCalled();
      expect(actor.nextEvents).toEqual(["defaulted"]);
      expect(defaultedGuard).toHaveBeenCalledTimes(1);
      expect(defaultMissGuard).toHaveBeenCalledTimes(1);

      const canDefaulted = actor.can as unknown as (
        event: "defaulted" | "defaultMiss",
        payload?: { code: string },
      ) => boolean;
      expect(canDefaulted("defaulted")).toBe(true);
      expect(canDefaulted("defaulted", undefined)).toBe(true);
      expect(canDefaulted("defaultMiss")).toBe(false);
      expect(canDefaulted("defaultMiss", { code: "go" })).toBe(true);
    });

    it("includes fallback and matching branches, omits all-false context branches", () => {
      type Ctx = { enabled: boolean };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              blocked: [
                { guard: (ctx) => ctx.enabled, target: "done" },
                { guard: (ctx) => ctx.enabled, target: "active" },
              ],
              matching: [
                { guard: (ctx) => ctx.enabled, target: "done" },
                { guard: (ctx) => !ctx.enabled, target: "active" },
              ],
              fallback: [
                { guard: (ctx) => ctx.enabled, target: "done" },
                { target: "active" },
              ],
              plain: { target: "active" },
            },
          },
          active: {},
          done: {},
        },
      });

      const makeActor = (enabled: boolean) =>
        createActorFromSnapshot(
          {
            id: `test-next-events-branches-${String(enabled)}`,
            state: "idle",
            errorMessage: "",
            context: { enabled },
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          m,
          mockAdapter as Adapter<Ctx, "idle" | "active" | "done">,
        );

      expect(makeActor(false).nextEvents).toEqual([
        "matching",
        "fallback",
        "plain",
      ]);
      expect(makeActor(true).nextEvents).toEqual([
        "blocked",
        "matching",
        "fallback",
        "plain",
      ]);
    });

    it("keeps throwing context guards as candidates without throwing from hydration or access", () => {
      type Ctx = { count: number };

      const throwingGuard = vi.fn((ctx: Ctx) => {
        ctx.count = 999;
        throw new Error("guard exploded");
      });

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              boom: [{ guard: throwingGuard, target: "done" }],
              ok: { target: "done" },
            },
          },
          done: {},
        },
      });

      // Hydration never evaluates the guard, so it cannot throw here.
      const actor = createActorFromSnapshot(
        {
          id: "test-next-events-throwing",
          state: "idle",
          errorMessage: "",
          context: { count: 1 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "done">,
      );

      expect(throwingGuard).not.toHaveBeenCalled();
      // Access keeps the event as a candidate and does not throw; the
      // guard's mutation hit only its cloned context.
      expect(actor.nextEvents).toEqual(["boom", "ok"]);
      expect(actor.context).toEqual({ count: 1 });
      // can() remains the precise check and still propagates the throw.
      expect(() => actor.can("boom")).toThrow("guard exploded");
      expect(actor.context).toEqual({ count: 1 });
    });

    it("freezes nextEvents at runtime", () => {
      const actor = createActorFromSnapshot(
        {
          id: "test-next-events-frozen",
          state: "idle",
          errorMessage: "",
          context: { count: 0 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        simpleMachine,
        mockAdapter as Adapter<SimpleContext, "idle" | "running">,
      );

      const firstRead = actor.nextEvents;
      expect(Object.isFrozen(firstRead)).toBe(true);
      expect(actor.nextEvents).toBe(firstRead);
      expect(() => (firstRead as string[]).push("stop")).toThrow(TypeError);
      expect(actor.nextEvents).toBe(firstRead);
      expect(actor.nextEvents).toEqual(["start"]);
    });

    it("omits empty event names from nextEvents", () => {
      type Ctx = { n: number };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              "": { target: "done" },
              go: { target: "done" },
            },
          },
          done: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "test-next-events-empty-name",
          state: "idle",
          errorMessage: "",
          context: { n: 0 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "done">,
      );

      expect(actor.nextEvents).toEqual(["go"]);
    });

    it("includes payload-required events by name", () => {
      const snapshot: Snapshot<
        EntryContext,
        "inactive" | "activating" | "active" | "failed"
      > = {
        id: "test-next-events-4",
        state: "inactive",
        errorMessage: "",
        context: { name: "", count: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        entryMachine,
        mockAdapter as Adapter<
          EntryContext,
          "inactive" | "activating" | "active" | "failed"
        >,
      );

      expect(actor.nextEvents).toEqual(["activate"]);
    });

    it("returns an empty array when the current state has no outgoing events", () => {
      const snapshot: Snapshot<SimpleContext, "idle" | "running"> = {
        id: "test-next-events-5",
        state: "running",
        errorMessage: "",
        context: { count: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        simpleMachine,
        mockAdapter as Adapter<SimpleContext, "idle" | "running">,
      );

      expect(actor.nextEvents).toEqual(["stop"]);

      const terminalMachine = machine<Record<string, never>>().define({
        initial: "done",
        states: {
          done: {},
        },
      });

      const terminalActor = createActorFromSnapshot(
        {
          id: "test-next-events-6",
          state: "done",
          errorMessage: "",
          context: {},
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        terminalMachine,
        mockAdapter as Adapter<Record<string, never>, "done">,
      );

      expect(terminalActor.nextEvents).toEqual([]);
    });

    it("refreshes nextEvents on the new immutable actor returned by send", async () => {
      const snapshot: Snapshot<SimpleContext, "idle" | "running"> = {
        id: "test-next-events-7",
        state: "idle",
        errorMessage: "",
        context: { count: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        simpleMachine,
        mockAdapter as Adapter<SimpleContext, "idle" | "running">,
      );

      const nextActor = await actor.send("start");

      expect(actor.nextEvents).toEqual(["start"]);
      expect(nextActor.nextEvents).toEqual(["stop"]);
    });

    it("refreshes nextEvents for the returned actor's new context, leaving the old actor unchanged", async () => {
      type Ctx = { enabled: boolean };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              enable: [
                { guard: (ctx) => ctx.enabled, target: "blocked" },
                { target: "enabling" },
              ],
              activate: [{ guard: (ctx) => ctx.enabled, target: "done" }],
            },
          },
          enabling: {
            entry: (ctx) => ({ ...ctx, enabled: true }),
            onSuccess: { target: "idle" },
          },
          blocked: {},
          done: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "test-next-events-refresh-context",
          state: "idle",
          errorMessage: "",
          context: { enabled: false },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "enabling" | "blocked" | "done">,
      );

      // `activate` is hidden while disabled; `enable` survives via its
      // unguarded fallback branch.
      expect(actor.nextEvents).toEqual(["enable"]);

      const nextActor = await actor.send("enable");

      expect(nextActor.state).toBe("idle");
      expect(nextActor.context).toEqual({ enabled: true });
      expect(nextActor.nextEvents).toEqual(["enable", "activate"]);
      expect(actor.nextEvents).toEqual(["enable"]);
      expect(actor.context).toEqual({ enabled: false });
    });
  });

  describe("Actor immutability", () => {
    it("send returns a new Actor instance", async () => {
      const snapshot: Snapshot<SimpleContext, "idle" | "running"> = {
        id: "test-1",
        state: "idle",
        errorMessage: "",
        context: { count: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        simpleMachine,
        mockAdapter as Adapter<SimpleContext, "idle" | "running">,
      );

      const newActor = await actor.send("start");

      expect(newActor).not.toBe(actor);
      expect(actor.state).toBe("idle"); // Original unchanged
      expect(newActor.state).toBe("running");
    });

    it("preserves createdAt from original snapshot", async () => {
      const originalCreatedAt = new Date("2024-01-01");
      const snapshot: Snapshot<SimpleContext, "idle" | "running"> = {
        id: "test-1",
        state: "idle",
        errorMessage: "",
        context: { count: 0 },
        createdAt: originalCreatedAt,
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        simpleMachine,
        mockAdapter as Adapter<SimpleContext, "idle" | "running">,
      );

      await actor.send("start");

      expect(savedSnapshots[0]?.createdAt).toEqual(originalCreatedAt);
    });

    it("updates updatedAt on each transition", async () => {
      const originalUpdatedAt = new Date("2024-01-01");
      const snapshot: Snapshot<SimpleContext, "idle" | "running"> = {
        id: "test-1",
        state: "idle",
        errorMessage: "",
        context: { count: 0 },
        createdAt: new Date(),
        updatedAt: originalUpdatedAt,
      };

      const actor = createActorFromSnapshot(
        snapshot,
        simpleMachine,
        mockAdapter as Adapter<SimpleContext, "idle" | "running">,
      );

      const beforeSend = new Date();
      await actor.send("start");
      const afterSend = new Date();

      const savedUpdatedAt = savedSnapshots[0]?.updatedAt;
      expect(savedUpdatedAt).toBeDefined();
      expect(savedUpdatedAt?.getTime()).toBeGreaterThanOrEqual(
        beforeSend.getTime(),
      );
      expect(savedUpdatedAt?.getTime()).toBeLessThanOrEqual(
        afterSend.getTime(),
      );
    });
  });

  describe("Edge cases", () => {
    it("handles entry that returns same context", async () => {
      type ValueContext = { value: number };

      const sameContextMachine = machine<ValueContext>().define({
        initial: "a",
        states: {
          a: { on: { go: { target: "b" } } },
          b: {
            entry: (ctx, _event: Record<string, never>) => ctx, // Return same context
            onSuccess: { target: "c" },
          },
          c: {},
        },
      });

      const snapshot: Snapshot<ValueContext, "a" | "b" | "c"> = {
        id: "test-5",
        state: "a",
        errorMessage: "",
        context: { value: 42 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        sameContextMachine,
        mockAdapter as Adapter<ValueContext, "a" | "b" | "c">,
      );

      const newActor = await actor.send("go", {});

      expect(newActor.state).toBe("c");
      expect(newActor.context.value).toBe(42);
    });

    it("re-throws error when no onError is defined", async () => {
      const noOnErrorMachine = machine<Record<string, never>>().define({
        initial: "idle",
        states: {
          idle: { on: { fail: { target: "failing" } } },
          failing: {
            entry: () => {
              throw new Error("Intentional error");
            },
            onSuccess: { target: "done" },
            // No onError
          },
          done: {},
        },
      });

      const snapshot: Snapshot<
        Record<string, never>,
        "idle" | "failing" | "done"
      > = {
        id: "test-6",
        state: "idle",
        errorMessage: "",
        context: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        noOnErrorMachine,
        mockAdapter as Adapter<
          Record<string, never>,
          "idle" | "failing" | "done"
        >,
      );

      await expect(actor.send("fail")).rejects.toThrow("Intentional error");
    });

    it("handles self-transitions and re-runs entry", async () => {
      type CountContext = { count: number };

      const selfTransitionMachine = machine<CountContext>().define({
        initial: "counting",
        states: {
          counting: {
            on: { increment: { target: "incrementing" } },
          },
          incrementing: {
            entry: (ctx, _event: Record<string, never>) => {
              const result: CountContext = { count: ctx.count + 1 };
              return result;
            },
            onSuccess: { target: "counting" },
          },
        },
      });

      const snapshot: Snapshot<CountContext, "counting" | "incrementing"> = {
        id: "test-7",
        state: "counting",
        errorMessage: "",
        context: { count: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const actor = createActorFromSnapshot(
        snapshot,
        selfTransitionMachine,
        mockAdapter as Adapter<CountContext, "counting" | "incrementing">,
      );

      let currentActor = await actor.send("increment", {});
      expect(currentActor.state).toBe("counting");
      expect(currentActor.context.count).toBe(1);

      currentActor = await currentActor.send("increment", {});
      expect(currentActor.state).toBe("counting");
      expect(currentActor.context.count).toBe(2);
    });
  });

  describe("Chained and initial entries", () => {
    it("runs payload-free entries chained via onSuccess within one send", async () => {
      type Ctx = { log: string[] };

      const m = machine<Ctx>().define({
        initial: "start",
        states: {
          start: { on: { go: { target: "first" } } },
          first: {
            entry: (ctx, event: { label: string }) => ({
              log: [...ctx.log, `first:${event.label}`],
            }),
            onSuccess: { target: "second" },
          },
          second: {
            entry: (ctx) => ({ log: [...ctx.log, "second"] }),
            onSuccess: { target: "done" },
          },
          done: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "chain-1",
          state: "start",
          errorMessage: "",
          context: { log: [] },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "start" | "first" | "second" | "done">,
      );

      const result = await actor.send("go", { label: "x" });

      expect(result.state).toBe("done");
      expect(result.context.log).toEqual(["first:x", "second"]);
      // Write-ahead before each entry, then the final snapshot; each save
      // carries the next version (the snapshot had none, i.e. version 0).
      expect(savedSnapshots.map((s) => s.state)).toEqual([
        "first",
        "second",
        "done",
      ]);
      expect(savedSnapshots.map((s) => s.version)).toEqual([1, 2, 3]);
    });

    it("runs a payload-free entry chained via onError", async () => {
      type Ctx = { recovered: boolean };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { go: { target: "failing" } } },
          failing: {
            entry: () => {
              throw new Error("nope");
            },
            onSuccess: { target: "done" },
            onError: { target: "recovering" },
          },
          recovering: {
            entry: (_ctx) => ({ recovered: true }),
            onSuccess: { target: "done" },
          },
          done: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "chain-2",
          state: "idle",
          errorMessage: "",
          context: { recovered: false },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "failing" | "recovering" | "done">,
      );

      const result = await actor.send("go");

      expect(result.state).toBe("done");
      expect(result.context.recovered).toBe(true);
      expect(savedSnapshots.map((s) => s.state)).toEqual([
        "failing",
        "recovering",
        "done",
      ]);
    });

    it("rejects the first repeated automatic entry state before repeating save or entry", async () => {
      type Ctx = { n: number };
      let calls = 0;

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { go: { target: "a" } } },
          a: {
            entry: (ctx) => {
              calls += 1;
              return ctx;
            },
            onSuccess: { target: "b" },
          },
          b: {
            entry: (ctx) => {
              calls += 1;
              return ctx;
            },
            onSuccess: { target: "a" },
          },
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "chain-3",
          state: "idle",
          errorMessage: "",
          context: { n: 0 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "a" | "b">,
      );

      await expect(actor.send("go")).rejects.toThrow(
        /Entry chain repeated state "a"/,
      );
      // a and b each ran (and were write-ahead saved) exactly once; the
      // repeat of "a" is rejected before its save or entry runs again.
      expect(calls).toBe(2);
      expect(savedSnapshots.map((s) => s.state)).toEqual(["a", "b"]);
    });

    it("rejects an automatic self-loop before repeating its entry side effect", async () => {
      type Ctx = { payments: number };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { pay: { target: "charging" } } },
          charging: {
            entry: (ctx) => ({ payments: ctx.payments + 1 }),
            onSuccess: { target: "charging" },
          },
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "chain-self-loop",
          state: "idle",
          errorMessage: "",
          context: { payments: 0 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "charging">,
      );

      await expect(actor.send("pay")).rejects.toThrow(
        /Entry chain repeated state "charging"/,
      );
      // The payment entry ran once, not up to the 100-step cap.
      expect(savedSnapshots.map((s) => s.state)).toEqual(["charging"]);
    });

    it("still runs explicit event self-transitions once per send", async () => {
      type Ctx = { calls: number; done: boolean };

      const m = machine<Ctx>().define({
        initial: "counting",
        states: {
          counting: {
            entry: (ctx) => ({ ...ctx, calls: ctx.calls + 1 }),
            on: { ping: { target: "counting" } },
            onSuccess: [{ guard: (ctx) => ctx.done, target: "done" }],
          },
          done: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "chain-explicit-self",
          state: "counting",
          errorMessage: "",
          context: { calls: 0, done: false },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "counting" | "done">,
      );

      expect(actor.can("ping")).toBe(true);

      const first = await actor.send("ping");
      expect(first.state).toBe("counting");
      expect(first.context.calls).toBe(1);

      const second = await first.send("ping");
      expect(second.state).toBe("counting");
      expect(second.context.calls).toBe(2);
    });

    it("runInitialEntry runs the initial payload-free entry and chains", async () => {
      type Ctx = { ready: boolean };
      let calls = 0;

      const m = machine<Ctx>().define({
        initial: "boot",
        states: {
          boot: {
            entry: (_ctx) => {
              calls += 1;
              return { ready: true };
            },
            onSuccess: { target: "ready" },
          },
          ready: {},
        },
      });

      const created = createActorFromSnapshot(
        {
          id: "chain-4",
          state: "boot",
          errorMessage: "",
          context: { ready: false },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "boot" | "ready">,
      );

      // Hydration alone never replays the entry.
      expect(calls).toBe(0);

      const result = await runInitialEntry(created);

      expect(result.state).toBe("ready");
      expect(result.context.ready).toBe(true);
      expect(calls).toBe(1);
    });
  });

  describe("Context isolation", () => {
    it("does not leak entry mutations when the entry throws", async () => {
      type Ctx = { count: number; nested: { flag: boolean } };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { go: { target: "working" } } },
          working: {
            entry: (ctx) => {
              ctx.count = 999;
              ctx.nested.flag = true;
              throw new Error("boom");
            },
            onSuccess: { target: "done" },
            onError: { target: "failed" },
          },
          done: {},
          failed: {},
        },
      });

      const originalContext: Ctx = { count: 1, nested: { flag: false } };
      const actor = createActorFromSnapshot(
        {
          id: "iso-1",
          state: "idle",
          errorMessage: "",
          context: originalContext,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "working" | "done" | "failed">,
      );

      const result = await actor.send("go");

      expect(result.state).toBe("failed");
      expect(result.context).toEqual({ count: 1, nested: { flag: false } });
      expect(actor.context).toEqual({ count: 1, nested: { flag: false } });
      expect(originalContext).toEqual({ count: 1, nested: { flag: false } });
    });

    it("does not let callers mutate actor state through actor.context", async () => {
      type Ctx = { count: number };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { bump: { target: "bumping" } } },
          bumping: {
            entry: (ctx) => ({ count: ctx.count + 1 }),
            onSuccess: { target: "idle" },
          },
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "iso-2",
          state: "idle",
          errorMessage: "",
          context: { count: 5 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "bumping">,
      );

      actor.context.count = 999;

      const result = await actor.send("bump");
      expect(result.context.count).toBe(6);
      expect(actor.context.count).toBe(5);
    });

    it("guards cannot mutate the working context", async () => {
      type Ctx = { count: number };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              go: [
                {
                  guard: (ctx) => {
                    ctx.count = 999;
                    return false;
                  },
                  target: "other",
                },
                { target: "done" },
              ],
            },
          },
          other: {},
          done: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "iso-3",
          state: "idle",
          errorMessage: "",
          context: { count: 1 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "other" | "done">,
      );

      const result = await actor.send("go");

      expect(result.state).toBe("done");
      expect(result.context.count).toBe(1);
    });

    it("preserves cycles and supported values in cyclic payload clones", async () => {
      type Ctx = {
        label: string;
        cyclic: boolean;
        whenIsDate: boolean;
        cloned: boolean;
        mapSize: number;
        setHas: boolean;
      };
      type Payload = {
        label: string;
        when: Date;
        lookup: Map<string, number>;
        tags: Set<string>;
        self?: Payload;
      };

      const when = new Date("2024-01-01T00:00:00.000Z");
      const lookup = new Map([["k", 42]]);
      const tags = new Set(["a"]);
      const payload: Payload = { label: "x", when, lookup, tags };
      payload.self = payload;

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { go: { target: "working" } } },
          working: {
            entry: (_ctx, event: Payload) => ({
              label: event.label,
              cyclic: event.self === event,
              whenIsDate:
                event.when instanceof Date &&
                event.when.getTime() === when.getTime(),
              cloned:
                event.when !== when &&
                event.lookup !== lookup &&
                event.tags !== tags,
              mapSize: event.lookup.get("k") ?? -1,
              setHas: event.tags.has("a"),
            }),
            onSuccess: { target: "done" },
          },
          done: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "iso-cycle",
          state: "idle",
          errorMessage: "",
          context: {
            label: "",
            cyclic: false,
            whenIsDate: false,
            cloned: false,
            mapSize: 0,
            setHas: false,
          },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "working" | "done">,
      );

      const result = await actor.send("go", payload);

      expect(result.context).toEqual({
        label: "x",
        cyclic: true,
        whenIsDate: true,
        cloned: true,
        mapSize: 42,
        setHas: true,
      });
      expect(payload.self).toBe(payload);
    });

    it("clones __proto__ payload keys as own data without corrupting prototypes", async () => {
      type Ctx = { hasOwn: boolean; protoClean: boolean; label: string };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { go: { target: "working" } } },
          working: {
            entry: (_ctx, event: Record<string, unknown>) => ({
              hasOwn: Object.hasOwn(event, "__proto__"),
              protoClean:
                Object.getPrototypeOf(event) === Object.prototype &&
                ({} as Record<string, unknown>).polluted === undefined,
              label: String(event.label ?? ""),
            }),
            onSuccess: { target: "done" },
          },
          done: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "iso-proto",
          state: "idle",
          errorMessage: "",
          context: { hasOwn: false, protoClean: false, label: "" },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "working" | "done">,
      );

      const payload = JSON.parse(
        '{"__proto__":{"polluted":true},"label":"safe"}',
      ) as Record<string, unknown>;

      const result = await actor.send("go", payload);

      expect(result.context).toEqual({
        hasOwn: true,
        protoClean: true,
        label: "safe",
      });
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });
  });

  describe("Guard failures vs entry failures, observers, can(), errorMessage", () => {
    it("propagates onSuccess guard exceptions without onError or onActorError", async () => {
      type Ctx = { n: number };
      const onActorError = vi.fn();

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { go: { target: "working" } } },
          working: {
            entry: (ctx) => ctx,
            onSuccess: [
              {
                guard: () => {
                  throw new Error("guard exploded");
                },
                target: "done",
              },
            ],
            onError: { target: "failed" },
          },
          done: {},
          failed: {},
        },
        onActorError,
      });

      const actor = createActorFromSnapshot(
        {
          id: "guard-1",
          state: "idle",
          errorMessage: "",
          context: { n: 0 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "working" | "done" | "failed">,
      );

      await expect(actor.send("go")).rejects.toThrow("guard exploded");
      expect(onActorError).not.toHaveBeenCalled();
      // Only the write-ahead entering state was persisted.
      expect(savedSnapshots.map((s) => s.state)).toEqual(["working"]);
    });

    it("swallows a rejecting async onActorError and still handles onError", async () => {
      type Ctx = { n: number };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { go: { target: "working" } } },
          working: {
            entry: () => {
              throw new Error("entry failed");
            },
            onSuccess: { target: "done" },
            onError: { target: "failed" },
          },
          done: {},
          failed: {},
        },
        onActorError: async () => {
          throw new Error("logger rejected");
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "guard-2",
          state: "idle",
          errorMessage: "",
          context: { n: 0 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "working" | "done" | "failed">,
      );

      const result = await actor.send("go");

      expect(result.state).toBe("failed");
      expect(result.errorMessage).toBe("entry failed");
      expect(savedSnapshots.at(-1)?.errorMessage).toBe("entry failed");
    });

    it("can() evaluates guards with and without payloads", async () => {
      type Ctx = { enabled: boolean };

      // The guard payload is the target entry's payload: `active` requires
      // `{ code }`, so `can`/`send` require it too — no arity guessing.
      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              activate: [
                {
                  guard: (ctx, payload: { code: string }) =>
                    ctx.enabled && payload.code === "go",
                  target: "active",
                },
              ],
              plain: { target: "blocked" },
            },
          },
          active: {
            entry: (ctx, _event: { code: string }) => ctx,
            onSuccess: { target: "activated" },
          },
          activated: {},
          blocked: {},
        },
      });

      type States = "idle" | "active" | "activated" | "blocked";
      const disabled = createActorFromSnapshot(
        {
          id: "can-1",
          state: "idle",
          errorMessage: "",
          context: { enabled: false },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, States>,
      );
      const enabled = createActorFromSnapshot(
        {
          id: "can-2",
          state: "idle",
          errorMessage: "",
          context: { enabled: true },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, States>,
      );

      expect(enabled.can("activate", { code: "go" })).toBe(true);
      expect(enabled.can("activate", { code: "no" })).toBe(false);
      expect(disabled.can("activate", { code: "go" })).toBe(false);
      expect(disabled.can("plain")).toBe(true);
      // `activate` is a payload guard, so it stays a candidate in both
      // contexts; can() above is the precise context+payload filter.
      expect(enabled.nextEvents).toEqual(["activate", "plain"]);
      expect(disabled.nextEvents).toEqual(["activate", "plain"]);
      // can() performs no persistence
      expect(mockAdapter.save).not.toHaveBeenCalled();

      const sent = await enabled.send("activate", { code: "go" });
      expect(sent.state).toBe("activated");
      expect(sent.can("activate", { code: "go" })).toBe(false);
    });

    it("nextEvents omits context-only events whose guard rejects the current context; can() agrees", () => {
      type Ctx = { enabled: boolean };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              go: [
                {
                  guard: (ctx) => ctx.enabled,
                  target: "done",
                },
              ],
            },
          },
          done: {},
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "can-3",
          state: "idle",
          errorMessage: "",
          context: { enabled: false },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "done">,
      );

      expect(actor.nextEvents).toEqual([]);
      expect(actor.can("go")).toBe(false);
    });

    it("treats inherited event names as unhandled, but honours own toString events", async () => {
      type Ctx = { n: number };

      const m = machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { start: { target: "running" } } },
          running: {
            on: {
              toString: { target: "idle" },
              constructor: { target: "idle" },
            },
          },
        },
      });

      const actor = createActorFromSnapshot(
        {
          id: "inherited-1",
          state: "idle",
          errorMessage: "",
          context: { n: 0 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        mockAdapter as Adapter<Ctx, "idle" | "running">,
      );

      // `toString`/`constructor` are known events (handled in `running`)
      // but only inherited from Object.prototype on `idle`'s `on` map.
      expect(actor.can("toString")).toBe(false);
      expect(actor.can("constructor")).toBe(false);
      expect(await actor.send("toString")).toBe(actor);
      expect(await actor.send("constructor")).toBe(actor);
      expect(mockAdapter.save).not.toHaveBeenCalled();

      const running = await actor.send("start");
      expect(running.can("toString")).toBe(true);
      expect((await running.send("toString")).state).toBe("idle");

      const runningAgain = await actor.send("start");
      expect((await runningAgain.send("constructor")).state).toBe("idle");
    });

    it("rejects snapshots whose state is not in the machine", () => {
      expect(() =>
        createActorFromSnapshot(
          {
            id: "bad-1",
            state: "nonexistent",
            errorMessage: "",
            context: { n: 0 },
            createdAt: new Date(),
            updatedAt: new Date(),
          } as Snapshot<unknown, string>,
          simpleMachine as unknown as MachineDefinition<
            unknown,
            string,
            never,
            unknown
          >,
          mockAdapter,
        ),
      ).toThrow(InvalidSnapshotError);
    });

    it("send rejects unknown targets from hand-built definitions", async () => {
      type Ctx = { n: number };

      const handBuilt = {
        config: {
          initial: "idle",
          states: {
            idle: { on: { go: { target: "ghost" } } },
            done: {},
          },
        },
        _types: {},
      } as unknown as MachineDefinition<Ctx, "idle" | "done", "go", unknown>;

      const actor = createActorFromSnapshot(
        {
          id: "bad-2",
          state: "idle",
          errorMessage: "",
          context: { n: 0 },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        handBuilt,
        mockAdapter as Adapter<Ctx, "idle" | "done">,
      );

      await expect(actor.send("go")).rejects.toThrow(MachineDefinitionError);
      expect(mockAdapter.save).not.toHaveBeenCalled();
    });
  });

  describe("Interrupted entries, stale claims, persistence failure", () => {
    type Ctx = { n: number };
    type States = "idle" | "working" | "done";

    let entryCalls = 0;
    let shouldFail = false;

    const m = machine<Ctx>().define({
      initial: "idle",
      states: {
        idle: { on: { go: { target: "working" } } },
        working: {
          entry: (ctx) => {
            entryCalls += 1;
            if (shouldFail) {
              throw new Error("interrupted");
            }
            return { n: ctx.n + 1 };
          },
          on: { recover: { target: "done" } },
          onSuccess: { target: "done" },
        },
        done: {},
      },
    });

    const idleSnapshot = (id: string): Snapshot<Ctx, States> => ({
      id,
      state: "idle",
      errorMessage: "",
      context: { n: 0 },
      createdAt: new Date(),
      updatedAt: new Date(),
      version: 0,
    });

    beforeEach(() => {
      entryCalls = 0;
      shouldFail = false;
    });

    it("does not replay an interrupted entry on hydration; recovery is manual", async () => {
      shouldFail = true;
      const actor = createActorFromSnapshot(
        idleSnapshot("recover-1"),
        m,
        mockAdapter as Adapter<Ctx, States>,
      );

      await expect(actor.send("go")).rejects.toThrow("interrupted");
      expect(entryCalls).toBe(1);
      // Write-ahead persisted the entering state before the entry ran.
      expect(savedSnapshots.map((s) => [s.state, s.version])).toEqual([
        ["working", 1],
      ]);

      const hydrated = createActorFromSnapshot(
        savedSnapshots[0] as Snapshot<Ctx, States>,
        m,
        mockAdapter as Adapter<Ctx, States>,
      );
      expect(hydrated.state).toBe("working");
      expect(entryCalls).toBe(1); // not replayed

      const recovered = await hydrated.send("recover");
      expect(recovered.state).toBe("done");
      expect(entryCalls).toBe(1);
    });

    it("a stale actor conflicts on the write-ahead save, before entry side effects", async () => {
      let stored = idleSnapshot("stale-1");
      const casAdapter: Adapter<Ctx, States> = {
        load: vi.fn(async () => stored),
        create: vi.fn(async () => stored),
        save: vi.fn(async (snapshot) => {
          const expectedVersion = (snapshot.version ?? 0) - 1;
          if (stored.version !== expectedVersion) {
            throw new ActorConflictError(
              snapshot.id,
              expectedVersion,
              stored.version,
            );
          }
          stored = { ...snapshot, context: { ...snapshot.context } };
        }),
      };

      const first = createActorFromSnapshot(
        idleSnapshot("stale-1"),
        m,
        casAdapter,
      );
      const stale = createActorFromSnapshot(
        idleSnapshot("stale-1"),
        m,
        casAdapter,
      );

      await first.send("go");
      expect(entryCalls).toBe(1);
      expect(stored).toMatchObject({ state: "done", version: 2 });

      await expect(stale.send("go")).rejects.toThrow(ActorConflictError);
      expect(entryCalls).toBe(1); // entry never ran for the stale actor
      expect(stored).toMatchObject({ state: "done", version: 2 });
    });

    it("does not run entry when persisting the entering state fails", async () => {
      const failingAdapter: Adapter<Ctx, States> = {
        load: vi.fn(async () => null),
        create: vi.fn(async () => idleSnapshot("disk-1")),
        save: vi.fn(async () => {
          throw new Error("disk full");
        }),
      };
      const actor = createActorFromSnapshot(
        idleSnapshot("disk-1"),
        m,
        failingAdapter,
      );

      await expect(actor.send("go")).rejects.toThrow("disk full");
      expect(entryCalls).toBe(0);
    });
  });
});
