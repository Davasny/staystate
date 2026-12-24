import { describe, expect, expectTypeOf, it } from "vitest";
import { createActorFromSnapshot } from "@/actor.js";
import type {
  Actor,
  Adapter,
  InferContext,
  InferEvents,
  InferStates,
  PayloadForEvent,
  Snapshot,
} from "@/index.js";
import { machine } from "@/machine.js";

describe("Type Inference", () => {
  it("infers states from config keys", () => {
    const m = machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "running" } } },
        running: { on: { stop: { target: "idle" } } },
      },
    });

    expectTypeOf(m._types.states).toEqualTypeOf<"idle" | "running">();
  });

  it("infers events from on keys", () => {
    const m = machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "running" } } },
        running: { on: { stop: { target: "idle" } } },
      },
    });

    expectTypeOf(m._types.events).toEqualTypeOf<"start" | "stop">();
  });

  it("infers multiple events from multiple states", () => {
    const m = machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: {
          on: {
            start: { target: "running" },
            configure: { target: "configuring" },
          },
        },
        running: {
          on: { stop: { target: "idle" }, pause: { target: "paused" } },
        },
        paused: { on: { resume: { target: "running" } } },
        configuring: { on: { done: { target: "idle" } } },
      },
    });

    expectTypeOf(m._types.events).toEqualTypeOf<
      "start" | "configure" | "stop" | "pause" | "resume" | "done"
    >();
  });

  it("types actor.nextEvents as a readonly machine event union", () => {
    const m = machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "running" } } },
        running: { on: { stop: { target: "idle" } } },
      },
    });

    const snapshot: Snapshot<Record<string, never>, "idle" | "running"> = {
      id: "actor-1",
      state: "idle",
      errorMessage: "",
      context: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const adapter: Adapter<Record<string, never>, "idle" | "running"> = {
      load: async () => null,
      create: async (_id, state, context) => ({
        id: "actor-1",
        state,
        errorMessage: "",
        context,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      save: async () => undefined,
    };

    const actor = createActorFromSnapshot(snapshot, m, adapter);

    expectTypeOf(actor.nextEvents).toEqualTypeOf<
      readonly ("start" | "stop")[]
    >();
  });

  it("infers context type from generic", () => {
    type MyContext = { count: number; name: string };

    const m = machine<MyContext>().define({
      initial: "idle",
      states: {
        idle: {},
      },
    });

    expectTypeOf(m._types.context).toEqualTypeOf<MyContext>();
  });

  it("enforces initial state must be one of defined states", () => {
    // This should compile fine
    machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: {},
        running: {},
      },
    });

    // Type-only below: runtime validation would throw (see machine.test.ts).
    return;
    // biome-ignore lint/correctness/noUnreachable: type-only case checked by tsc
    machine<Record<string, never>>().define({
      // @ts-expect-error - "invalid" is not a valid state
      initial: "invalid",
      states: {
        idle: {},
        running: {},
      },
    });
  });

  it("enforces transition target must be one of defined states", () => {
    // This should compile fine
    machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "running" } } },
        running: {},
      },
    });

    // Type-only below: runtime validation would throw (see machine.test.ts).
    return;
    // biome-ignore lint/correctness/noUnreachable: type-only case checked by tsc
    machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: {
          // @ts-expect-error - "nonexistent" is not a defined state
          on: { start: { target: "nonexistent" } },
        },
        running: {},
      },
    });
  });

  it("enforces entry state must have onSuccess", () => {
    type NameContext = { name: string };

    // This should compile fine
    machine<NameContext>().define({
      initial: "idle",
      states: {
        idle: { on: { activate: { target: "activating" } } },
        activating: {
          entry: (ctx, event: { name: string }) => {
            const result: NameContext = { ...ctx, name: event.name };
            return result;
          },
          onSuccess: { target: "active" },
        },
        active: {},
      },
    });

    machine<NameContext>().define({
      initial: "idle",
      states: {
        idle: { on: { activate: { target: "activating" } } },
        // @ts-expect-error - entry without onSuccess should error
        activating: {
          entry: (ctx: NameContext, event: { name: string }) => {
            const result: NameContext = { ...ctx, name: event.name };
            return result;
          },
          // Missing onSuccess
        },
        active: {},
      },
    });
  });

  it("allows entry state without onError (onError is optional)", () => {
    type NameContext = { name: string };

    // This should compile fine - onError is optional
    const m = machine<NameContext>().define({
      initial: "idle",
      states: {
        idle: { on: { activate: { target: "activating" } } },
        activating: {
          entry: (ctx, event: { name: string }) => {
            const result: NameContext = { ...ctx, name: event.name };
            return result;
          },
          onSuccess: { target: "active" },
          // No onError - should be fine
        },
        active: {},
      },
    });

    // onError is optional, so accessing it at runtime should return undefined
    // Using type assertion since narrow inference doesn't include onError
    expect(
      (m.config.states.activating as { onError?: unknown }).onError,
    ).toBeUndefined();
  });

  it("rejects invalid targets inside onSuccess guarded arrays", () => {
    type NameContext = { name: string };

    // Type-only: runtime validation would throw (see machine.test.ts).
    return;
    // biome-ignore lint/correctness/noUnreachable: type-only case checked by tsc
    machine<NameContext>().define({
      initial: "idle",
      states: {
        idle: { on: { activate: { target: "activating" } } },
        activating: {
          entry: (ctx, event: { name: string }) => {
            const result: NameContext = { ...ctx, name: event.name };
            return result;
          },
          onSuccess: [
            {
              guard: (ctx) => ctx.name.length > 0,
              target: "active",
            },
            {
              // @ts-expect-error - invalid onSuccess guarded target
              target: "does_not_exist",
            },
          ],
        },
        active: {},
      },
    });
  });

  it("allows async entry with only ctx parameter alongside guarded onSuccess", () => {
    type Context = {
      orgId: string;
      ksefExpected: boolean;
      stripeInvoiceId: string;
      wFirmaInvoiceId: string | null;
      status: "pending" | "done";
      retries: number;
    };

    machine<Context>().define({
      initial: "checking",
      states: {
        checking: {
          entry: async (ctx) => ({
            ...ctx,
            status: "done" as const,
          }),
          onSuccess: [
            {
              guard: (ctx) => ctx.status === "done",
              target: "done",
            },
            { target: "checking" },
          ],
          onError: { target: "failed" },
        },
        done: {},
        failed: {},
      },
    });
  });

  it("send/can payload arity follows entry and guard payloads", () => {
    type Ctx = { n: number };
    const free = machine<Ctx>().define({
      initial: "a",
      states: {
        a: { on: { go: { target: "b" } } },
        b: { entry: (ctx) => ctx, onSuccess: { target: "c" } },
        c: {},
      },
    });
    const req = machine<Ctx>().define({
      initial: "a",
      states: {
        a: {
          on: {
            go: { target: "b" },
            activate: [
              {
                guard: (_ctx, p: { code: string }) => p.code === "go",
                target: "active",
              },
              { target: "blocked" },
            ],
            defaulted: [
              {
                guard: (_ctx, p: { code: string } = { code: "go" }) =>
                  p.code === "go",
                target: "active",
              },
              { target: "blocked" },
            ],
            charge: [
              {
                guard: (_ctx, p: { name: string }) => p.name.length > 0,
                target: "charging",
              },
              { target: "blocked" },
            ],
            plain: { target: "blocked" },
          },
        },
        b: {
          entry: (ctx, _event: { amount: number }) => ctx,
          onSuccess: { target: "c" },
        },
        charging: {
          entry: (ctx, _event: { name: string; amount: number }) => ctx,
          onSuccess: { target: "d" },
        },
        c: { on: { go: { target: "d" } } },
        active: {},
        blocked: {},
        d: {},
      },
    });

    const cases = (
      freeActor: Actor<Ctx, "a" | "b" | "c", "go", typeof free.config.states>,
      reqActor: Actor<
        Ctx,
        "a" | "b" | "c" | "d" | "active" | "blocked" | "charging",
        "go" | "activate" | "defaulted" | "charge" | "plain",
        typeof req.config.states
      >,
    ) => {
      freeActor.send("go");
      reqActor.send("go", { amount: 1 });
      reqActor.send("activate", { code: "go" });
      reqActor.send("defaulted", { code: "go" });
      reqActor.send("charge", { name: "x", amount: 5 });
      reqActor.can("plain");
      // @ts-expect-error - payload-free event takes no payload
      freeActor.send("go", { amount: 1 });
      // @ts-expect-error - entry payload required
      reqActor.send("go");
      // @ts-expect-error - guard payload required for plain targets
      reqActor.send("activate");
      // @ts-expect-error - guard payload required despite its default
      reqActor.send("defaulted");
      // @ts-expect-error - plain fallback must not leak undefined
      reqActor.send("activate", undefined);
      // @ts-expect-error - guard annotation does not widen entry payload
      reqActor.send("charge", { name: "x" });
      // @ts-expect-error - plain event takes no payload
      reqActor.can("plain", { code: "go" });
    };
    void cases;
  });

  it("rejects guard payloads incompatible with the event payload", () => {
    type Ctx = { n: number };

    machine<Ctx>().define({
      initial: "a",
      states: {
        // @ts-expect-error - unannotated guard payload is unknown
        a: { on: { go: [{ guard: (_c, p) => p.amount > 0, target: "b" }] } },
        b: {
          entry: (ctx, _event: { amount: number }) => ctx,
          onSuccess: { target: "c" },
        },
        c: {},
      },
    });

    // @ts-expect-error - guard payload { invoiceId } rejects the whole union
    machine<Ctx>().define({
      initial: "a",
      states: {
        a: {
          on: {
            begin: [
              {
                guard: (_c, p: { invoiceId: string }) => p.invoiceId.length > 0,
                target: "i",
              },
              { target: "c" },
            ],
          },
        },
        i: {
          entry: (ctx, _event: { invoiceId: string }) => ctx,
          onSuccess: { target: "d" },
        },
        c: {
          entry: (ctx, _event: { customerId: string }) => ctx,
          onSuccess: { target: "d" },
        },
        d: {},
      },
    });
  });

  it("rejects chained and initial entries that require a payload", () => {
    type Ctx = { n: number };
    const payloadEntry = (ctx: Ctx, _event: { amount: number }) => ctx;

    // @ts-expect-error - onSuccess target entry requires a payload
    machine<Ctx>().define({
      initial: "a",
      states: {
        a: { on: { go: { target: "b" } } },
        b: { entry: payloadEntry, onSuccess: { target: "c" } },
        c: { entry: payloadEntry, onSuccess: { target: "d" } },
        d: {},
      },
    });

    // @ts-expect-error - onError target entry requires a payload
    machine<Ctx>().define({
      initial: "a",
      states: {
        a: { on: { go: { target: "b" } } },
        b: {
          entry: (ctx) => ctx,
          onSuccess: { target: "d" },
          onError: { target: "c" },
        },
        c: { entry: payloadEntry, onSuccess: { target: "d" } },
        d: {},
      },
    });

    // @ts-expect-error - initial entry requires a payload
    machine<Ctx>().define({
      initial: "b",
      states: {
        b: { entry: payloadEntry, onSuccess: { target: "c" } },
        c: {},
      },
    });
  });

  it("infers payload type from entry function", () => {
    type MyContext = { name: string; count: number };

    const m = machine<MyContext>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "starting" } } },
        starting: {
          entry: (ctx, event: { name: string; count: number }) => {
            const result: MyContext = {
              ...ctx,
              name: event.name,
              count: event.count,
            };
            return result;
          },
          onSuccess: { target: "running" },
        },
        running: {},
      },
    });

    // The payload for "start" event should be { name: string; count: number }
    // because "start" transitions to "starting" which has an entry expecting that payload
    type StartPayload = PayloadForEvent<typeof m.config.states, "start">;
    expectTypeOf<StartPayload>().toEqualTypeOf<{
      name: string;
      count: number;
    }>();
  });

  it("infers undefined payload for events leading to states without entry", () => {
    const m = machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "running" } } },
        running: { on: { stop: { target: "idle" } } }, // No entry
      },
    });

    // The payload for "start" should be undefined since "running" has no entry
    type StartPayload = PayloadForEvent<typeof m.config.states, "start">;
    expectTypeOf<StartPayload>().toEqualTypeOf<undefined>();

    // The payload for "stop" should be undefined since "idle" has no entry
    type StopPayload = PayloadForEvent<typeof m.config.states, "stop">;
    expectTypeOf<StopPayload>().toEqualTypeOf<undefined>();
  });

  it("infers payload types for guarded event transitions", () => {
    type MyContext = { name: string; attempts: number };

    const m = machine<MyContext>().define({
      initial: "idle",
      states: {
        idle: {
          on: {
            start: [
              {
                guard: (ctx, payload: { name: string; attempts: number }) => {
                  const typedContext: MyContext = ctx;
                  return payload.attempts > typedContext.attempts;
                },
                target: "starting",
              },
              { target: "starting" },
            ],
          },
        },
        starting: {
          entry: (ctx, event: { name: string; attempts: number }) => ({
            ...ctx,
            name: event.name,
            attempts: event.attempts,
          }),
          onSuccess: [
            {
              guard: (ctx) => {
                expectTypeOf(ctx).toEqualTypeOf<MyContext>();
                return ctx.attempts > 0;
              },
              target: "running",
            },
            { target: "idle" },
          ],
          onError: [
            {
              guard: (_ctx, error) => {
                expectTypeOf(error).toEqualTypeOf<unknown>();
                return error instanceof Error;
              },
              target: "failed",
            },
          ],
        },
        running: {},
        failed: {},
      },
    });

    type StartPayload = PayloadForEvent<typeof m.config.states, "start">;
    expectTypeOf<StartPayload>().toEqualTypeOf<{
      name: string;
      attempts: number;
    }>();
  });

  it("allows onActorError and types error as unknown", () => {
    type MyContext = { error: string | null };

    machine<MyContext>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "starting" } } },
        starting: {
          entry: (ctx, _event: Record<string, never>) => ctx,
          onSuccess: { target: "done" },
          onError: { target: "failed" },
        },
        done: {},
        failed: {},
      },
      onActorError: ({ id, state, error, context }) => {
        expectTypeOf(id).toEqualTypeOf<string>();
        expectTypeOf(state).toEqualTypeOf<string>();
        expectTypeOf(error).toEqualTypeOf<unknown>();
        expectTypeOf(context).toEqualTypeOf<MyContext>();
      },
    });
  });

  it("allows onError guarded branches without context mutation", () => {
    type MyContext = { error: string | null };

    machine<MyContext>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "starting" } } },
        starting: {
          entry: (ctx, _event: Record<string, never>) => ctx,
          onSuccess: { target: "done" },
          onError: [
            {
              guard: (_ctx, error) => error instanceof Error,
              target: "failed",
            },
          ],
        },
        done: {},
        failed: {},
      },
    });
  });

  it("rejects updateContext in transitions", () => {
    type MyContext = { value: string };

    machine<MyContext>().define({
      initial: "idle",
      states: {
        idle: {
          on: {
            start: [
              {
                target: "starting",
                // @ts-expect-error - updateContext is no longer supported
                updateContext: (ctx: MyContext) => ctx,
              },
            ],
          },
        },
        starting: {
          entry: (ctx, _event: Record<string, never>) => ctx,
          onSuccess: [
            {
              target: "done",
              // @ts-expect-error - updateContext is no longer supported
              updateContext: (ctx: MyContext) => ctx,
            },
          ],
          onError: { target: "failed" },
        },
        done: {},
        failed: {},
      },
    });
  });

  it("infers union payloads when guarded branches target different entry payloads", () => {
    type MyContext = { status: string };

    const m = machine<MyContext>().define({
      initial: "idle",
      states: {
        idle: {
          on: {
            begin: [
              {
                guard: (
                  _ctx,
                  payload: { invoiceId: string } | { customerId: string },
                ) => {
                  return "invoiceId" in payload;
                },
                target: "invoice_flow",
              },
              { target: "customer_flow" },
            ],
          },
        },
        invoice_flow: {
          entry: (ctx, event: { invoiceId: string }) => ({
            ...ctx,
            status: event.invoiceId,
          }),
          onSuccess: { target: "done" },
        },
        customer_flow: {
          entry: (ctx, event: { customerId: string }) => ({
            ...ctx,
            status: event.customerId,
          }),
          onSuccess: { target: "done" },
        },
        done: {},
      },
    });

    type BeginPayload = PayloadForEvent<typeof m.config.states, "begin">;
    expectTypeOf<BeginPayload>().toEqualTypeOf<
      { invoiceId: string } | { customerId: string }
    >();
  });
});

describe("Exported Infer Type Utilities", () => {
  it("InferStates produces correct state union", () => {
    const m = machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "loading" } } },
        loading: {
          on: { succeed: { target: "success" }, fail: { target: "error" } },
        },
        success: { on: { reset: { target: "idle" } } },
        error: { on: { reset: { target: "idle" } } },
      },
    });

    type States = InferStates<typeof m>;
    expectTypeOf<States>().toEqualTypeOf<
      "idle" | "loading" | "success" | "error"
    >();
  });

  it("InferEvents produces correct event union", () => {
    const m = machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "loading" } } },
        loading: {
          on: { succeed: { target: "success" }, fail: { target: "error" } },
        },
        success: { on: { reset: { target: "idle" } } },
        error: { on: { reset: { target: "idle" } } },
      },
    });

    type Events = InferEvents<typeof m>;
    expectTypeOf<Events>().toEqualTypeOf<
      "start" | "succeed" | "fail" | "reset"
    >();
  });

  it("InferContext produces correct context type", () => {
    type MyContext = { count: number; name: string };

    const m = machine<MyContext>().define({
      initial: "idle",
      states: {
        idle: {},
      },
    });

    type Context = InferContext<typeof m>;
    expectTypeOf<Context>().toEqualTypeOf<MyContext>();
  });

  it("InferStates equals machine._types.states", () => {
    const m = machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "running" } } },
        running: { on: { stop: { target: "idle" } } },
      },
    });

    type InferredStates = InferStates<typeof m>;
    type TypesStates = typeof m._types.states;

    expectTypeOf<InferredStates>().toEqualTypeOf<TypesStates>();
  });

  it("InferEvents equals machine._types.events", () => {
    const m = machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "running" } } },
        running: { on: { stop: { target: "idle" } } },
      },
    });

    type InferredEvents = InferEvents<typeof m>;
    type TypesEvents = typeof m._types.events;

    expectTypeOf<InferredEvents>().toEqualTypeOf<TypesEvents>();
  });

  it("InferContext equals machine._types.context", () => {
    type MyContext = { count: number; name: string };

    const m = machine<MyContext>().define({
      initial: "idle",
      states: {
        idle: {},
      },
    });

    type InferredContext = InferContext<typeof m>;
    type TypesContext = typeof m._types.context;

    expectTypeOf<InferredContext>().toEqualTypeOf<TypesContext>();
  });

  it("Edge case: single state with no events", () => {
    const m = machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: {},
      },
    });

    type States = InferStates<typeof m>;
    type Events = InferEvents<typeof m>;

    expectTypeOf<States>().toEqualTypeOf<"idle">();
    expectTypeOf<Events>().toEqualTypeOf<never>();
  });

  it("Edge case: complex context with optional and nested fields", () => {
    type ComplexContext = {
      user: { id: string; name?: string };
      settings?: { theme: string };
    };

    const m = machine<ComplexContext>().define({
      initial: "idle",
      states: {
        idle: {},
      },
    });

    type Context = InferContext<typeof m>;
    expectTypeOf<Context>().toEqualTypeOf<ComplexContext>();
  });
});
