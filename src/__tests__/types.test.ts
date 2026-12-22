import { describe, expect, expectTypeOf, it } from "vitest";
import { createActorFromSnapshot } from "@/actor.js";
import type {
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

    expect(() =>
      machine<Record<string, never>>().define({
        // @ts-expect-error - "invalid" is not a valid state
        initial: "invalid",
        states: {
          idle: {},
          running: {},
        },
      }),
    ).toThrow(/Initial state "invalid" is not one of the defined states/);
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

    // Unknown `on` targets (single and array forms) are rejected at
    // compile time and at runtime.
    expect(() =>
      machine<Record<string, never>>().define({
        initial: "idle",
        states: {
          idle: {
            // @ts-expect-error - "nonexistent" is not a defined state
            on: { start: { target: "nonexistent" } },
          },
          running: {},
        },
      }),
    ).toThrow(/targets unknown state "nonexistent"/);

    expect(() =>
      machine<Record<string, never>>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              // @ts-expect-error - "nonexistent" is not a defined state
              start: [{ target: "running" }, { target: "nonexistent" }],
            },
          },
          running: {},
        },
      }),
    ).toThrow(/targets unknown state "nonexistent"/);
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

    expect(() =>
      machine<NameContext>().define({
        initial: "idle",
        states: {
          idle: { on: { activate: { target: "activating" } } },
          activating: {
            entry: (ctx, event: { name: string }) => {
              const result: NameContext = { ...ctx, name: event.name };
              return result;
            },
            // @ts-expect-error - invalid onSuccess guarded target
            onSuccess: [
              {
                guard: (ctx) => ctx.name.length > 0,
                target: "active",
              },
              {
                target: "does_not_exist",
              },
            ],
          },
          active: {},
        },
      }),
    ).toThrow(/targets unknown state "does_not_exist"/);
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

  it("payload-free entries take no send payload; payload entries require theirs", async () => {
    type Ctx = { n: number };

    const freeMachine = machine<Ctx>().define({
      initial: "a",
      states: {
        a: { on: { go: { target: "b" } } },
        b: { entry: (ctx) => ctx, onSuccess: { target: "c" } },
        c: {},
      },
    });
    const throwingMachine = machine<Ctx>().define({
      initial: "a",
      states: {
        a: { on: { go: { target: "b" } } },
        b: {
          entry: () => {
            throw new Error("x");
          },
          onSuccess: { target: "c" },
          onError: { target: "c" },
        },
        c: {},
      },
    });
    const requiredMachine = machine<Ctx>().define({
      initial: "a",
      states: {
        a: { on: { go: { target: "b" } } },
        b: {
          entry: (ctx, event: { amount: number }) => ({
            ...ctx,
            n: event.amount,
          }),
          onSuccess: { target: "c" },
        },
        c: { on: { go: { target: "d" } } },
        d: {},
      },
    });

    const adapter: Adapter<Ctx, string> = {
      load: async () => null,
      create: async (_id, state, context) => ({
        id: "x",
        state: state as string,
        errorMessage: "",
        context,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      save: async () => undefined,
    };
    const snapshot = {
      id: "x",
      state: "a",
      errorMessage: "",
      context: { n: 0 },
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const freeActor = createActorFromSnapshot(
      snapshot as Snapshot<Ctx, "a" | "b" | "c">,
      freeMachine,
      adapter as Adapter<Ctx, "a" | "b" | "c">,
    );
    const throwingActor = createActorFromSnapshot(
      snapshot as Snapshot<Ctx, "a" | "b" | "c">,
      throwingMachine,
      adapter as Adapter<Ctx, "a" | "b" | "c">,
    );
    const requiredActor = createActorFromSnapshot(
      snapshot as Snapshot<Ctx, "a" | "b" | "c" | "d">,
      requiredMachine,
      adapter as Adapter<Ctx, "a" | "b" | "c" | "d">,
    );

    // Payload-free entries (1-arg and 0-arg) send with no payload argument.
    const freeResult = await freeActor.send("go");
    expect(freeResult.state).toBe("c");
    await throwingActor.send("go");
    expect(throwingActor.can("go")).toBe(true);

    // The same event name also targets a plain state ("d") from "c"; the
    // payload is still required and `undefined` is not a valid payload.
    const requiredResult = await requiredActor.send("go", { amount: 7 });
    expect(requiredResult.context.n).toBe(7);
    expect(requiredActor.can("go", { amount: 1 })).toBe(true);

    // Negative cases: checked by tsc, never invoked.
    async function _negativeCases(): Promise<void> {
      // @ts-expect-error - payload-free event takes no second argument
      await freeActor.send("go", { amount: 1 });
      // @ts-expect-error - payload is required
      await requiredActor.send("go");
      // @ts-expect-error - undefined is not the required payload
      await requiredActor.send("go", undefined);
      // @ts-expect-error - wrong payload shape
      await requiredActor.send("go", { amount: "x" });
      // @ts-expect-error - can() also requires the payload
      requiredActor.can("go");
      // @ts-expect-error - can() arity matches send(): no payload here
      freeActor.can("go", { amount: 1 });
      // @ts-expect-error - can() also rejects the wrong payload shape
      requiredActor.can("go", { amount: "x" });
    }
    void _negativeCases;
  });

  it("rejects guard payloads that access unknown properties", () => {
    type Ctx = { n: number };

    machine<Ctx>().define({
      initial: "a",
      states: {
        a: {
          on: {
            go: [
              {
                // @ts-expect-error - annotated payload has no "bogus" prop
                guard: (_ctx, payload: { amount: number }) => payload.bogus > 0,
                target: "b",
              },
            ],
          },
        },
        b: {
          entry: (ctx, event: { amount: number }) => ({
            ...ctx,
            n: event.amount,
          }),
          onSuccess: { target: "c" },
        },
        c: {},
      },
    });

    machine<Ctx>().define({
      initial: "a",
      states: {
        a: {
          on: {
            go: [
              {
                // @ts-expect-error - guard payload is unknown unless annotated
                guard: (_ctx, payload) => payload.amount > 0,
                target: "b",
              },
            ],
          },
        },
        b: {
          entry: (ctx, event: { amount: number }) => ({
            ...ctx,
            n: event.amount,
          }),
          onSuccess: { target: "c" },
        },
        c: {},
      },
    });

    // Same typo check when the guarded branch targets a plain state.
    machine<Ctx>().define({
      initial: "a",
      states: {
        a: {
          on: {
            go: [
              {
                // @ts-expect-error - annotated payload has no "bogus" prop
                guard: (_ctx, payload: { amount: number }) => payload.bogus > 0,
                target: "c",
              },
            ],
          },
        },
        c: {},
      },
    });

    // The annotated guard payload must accept the target entry payload:
    // the same payload is passed to both.
    machine<Ctx>().define({
      initial: "a",
      states: {
        a: {
          on: {
            // @ts-expect-error - guard payload { wrong } does not accept entry payload { amount }
            go: [
              {
                guard: (_ctx, payload: { wrong: number }) => payload.wrong > 0,
                target: "b",
              },
            ],
          },
        },
        b: {
          entry: (ctx, event: { amount: number }) => ({
            ...ctx,
            n: event.amount,
          }),
          onSuccess: { target: "c" },
        },
        c: {},
      },
    });

    // A guard evaluated for a mixed-branch event must accept the whole
    // event payload union, not only its own branch's entry payload: it
    // also runs when the caller sends the other branch's payload.
    // @ts-expect-error - guard payload { invoiceId } does not accept the whole union { invoiceId } | { customerId }
    machine<Ctx>().define({
      initial: "a",
      states: {
        a: {
          on: {
            begin: [
              {
                guard: (_ctx, payload: { invoiceId: string }) =>
                  payload.invoiceId.length > 0,
                target: "invoice_flow",
              },
              { target: "customer_flow" },
            ],
          },
        },
        invoice_flow: {
          entry: (ctx, event: { invoiceId: string }) => ({
            ...ctx,
            n: event.invoiceId.length,
          }),
          onSuccess: { target: "done" },
        },
        customer_flow: {
          entry: (ctx, event: { customerId: string }) => ({
            ...ctx,
            n: event.customerId.length,
          }),
          onSuccess: { target: "done" },
        },
        done: {},
      },
    });
  });

  it("payload-guarded transitions to plain states require the annotated payload", async () => {
    type Ctx = { enabled: boolean };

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
              { target: "blocked" },
            ],
            plain: { target: "blocked" },
          },
        },
        active: {},
        blocked: {},
      },
    });

    // The annotated guard payload drives arity even though neither target
    // has an entry; the plain fallback branch does not leak `undefined`.
    expectTypeOf<
      PayloadForEvent<typeof m.config.states, "activate">
    >().toEqualTypeOf<{ code: string }>();
    expectTypeOf<
      PayloadForEvent<typeof m.config.states, "plain">
    >().toEqualTypeOf<undefined>();

    const adapter: Adapter<Ctx, "idle" | "active" | "blocked"> = {
      load: async () => null,
      create: async (_id, state, context) => ({
        id: "x",
        state,
        errorMessage: "",
        context,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      save: async () => undefined,
    };
    const makeActor = (enabled: boolean) =>
      createActorFromSnapshot(
        {
          id: "x",
          state: "idle",
          errorMessage: "",
          context: { enabled },
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        m,
        adapter,
      );

    const enabled = makeActor(true);
    expect(enabled.can("activate", { code: "go" })).toBe(true);
    expect(enabled.can("activate", { code: "no" })).toBe(true); // fallback
    expect(enabled.can("plain")).toBe(true);
    expect((await enabled.send("activate", { code: "go" })).state).toBe(
      "active",
    );
    expect((await makeActor(true).send("activate", { code: "no" })).state).toBe(
      "blocked",
    );

    // Negative cases: checked by tsc, never invoked.
    async function _negativeCases(): Promise<void> {
      // @ts-expect-error - annotated guard payload is required
      await enabled.send("activate");
      // @ts-expect-error - undefined is not the annotated payload
      await enabled.send("activate", undefined);
      // @ts-expect-error - wrong annotated payload shape
      await enabled.send("activate", { code: 1 });
      // @ts-expect-error - can() matches send() arity
      enabled.can("activate");
      // @ts-expect-error - plain event takes no payload
      enabled.can("plain", { code: "go" });
    }
    void _negativeCases;
  });

  it("extracts the declared payload from guards with defaulted parameters", () => {
    type Ctx = { enabled: boolean };

    const m = machine<Ctx>().define({
      initial: "idle",
      states: {
        idle: {
          on: {
            activate: [
              {
                guard: (_ctx, payload: { code: string } = { code: "go" }) =>
                  payload.code === "go",
                target: "active",
              },
              { target: "blocked" },
            ],
          },
        },
        active: {},
        blocked: {},
      },
    });

    // The second parameter's declared type is the guard-only payload,
    // even though it has a runtime default.
    expectTypeOf<
      PayloadForEvent<typeof m.config.states, "activate">
    >().toEqualTypeOf<{ code: string }>();
  });

  it("a wider guard annotation does not widen the entry payload", async () => {
    type Ctx = { label: string; amount: number };

    const m = machine<Ctx>().define({
      initial: "idle",
      states: {
        idle: {
          on: {
            charge: [
              {
                // Guard accepts a supertype of the entry payload...
                guard: (_ctx, payload: { name: string }) =>
                  payload.name.length > 0,
                target: "charging",
              },
              { target: "blocked" },
            ],
          },
        },
        charging: {
          entry: (_ctx, event: { name: string; amount: number }) => ({
            label: event.name,
            amount: event.amount,
          }),
          onSuccess: { target: "done" },
        },
        blocked: {},
        done: {},
      },
    });

    // ...but send still requires the full entry payload, not the guard's.
    expectTypeOf<
      PayloadForEvent<typeof m.config.states, "charge">
    >().toEqualTypeOf<{ name: string; amount: number }>();

    const adapter: Adapter<Ctx, "idle" | "charging" | "blocked" | "done"> = {
      load: async () => null,
      create: async (_id, state, context) => ({
        id: "x",
        state,
        errorMessage: "",
        context,
        createdAt: new Date(),
        updatedAt: new Date(),
      }),
      save: async () => undefined,
    };
    const actor = createActorFromSnapshot(
      {
        id: "x",
        state: "idle",
        errorMessage: "",
        context: { label: "", amount: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      m,
      adapter,
    );

    expect(actor.can("charge", { name: "x", amount: 5 })).toBe(true);
    const charged = await actor.send("charge", { name: "x", amount: 5 });
    expect(charged.state).toBe("done");
    expect(charged.context).toEqual({ label: "x", amount: 5 });

    // Negative cases: checked by tsc, never invoked.
    async function _negativeCases(): Promise<void> {
      // @ts-expect-error - amount is required by the entry payload
      await actor.send("charge", { name: "x" });
      // @ts-expect-error - amount must be a number
      await actor.send("charge", { name: "x", amount: "5" });
      // @ts-expect-error - can() matches send(): amount is required
      actor.can("charge", { name: "x" });
    }
    void _negativeCases;
  });

  it("rejects chained and initial entries that require a payload", () => {
    type Ctx = { n: number };

    // @ts-expect-error - onSuccess target "c" has an entry requiring a payload; chained entries run without one
    machine<Ctx>().define({
      initial: "a",
      states: {
        a: { on: { go: { target: "b" } } },
        b: {
          entry: (ctx, event: { amount: number }) => ({
            ...ctx,
            n: event.amount,
          }),
          onSuccess: { target: "c" },
        },
        c: {
          entry: (ctx, _event: { other: string }) => ({ ...ctx, n: ctx.n }),
          onSuccess: { target: "d" },
        },
        d: {},
      },
    });

    // @ts-expect-error - onError target "c" has an entry requiring a payload; chained entries run without one
    machine<Ctx>().define({
      initial: "a",
      states: {
        a: { on: { go: { target: "b" } } },
        b: {
          entry: (ctx) => ctx,
          onSuccess: { target: "d" },
          onError: { target: "c" },
        },
        c: {
          entry: (ctx, event: { other: string }) => ({
            ...ctx,
            n: event.other.length,
          }),
          onSuccess: { target: "d" },
        },
        d: {},
      },
    });

    // @ts-expect-error - initial state "b" has an entry requiring a payload; initial entries run without one
    machine<Ctx>().define({
      initial: "b",
      states: {
        b: {
          entry: (ctx, event: { amount: number }) => ({
            ...ctx,
            n: event.amount,
          }),
          onSuccess: { target: "c" },
        },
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
