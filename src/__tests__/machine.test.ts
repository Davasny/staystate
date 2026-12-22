import { describe, expect, it } from "vitest";
import { machine } from "@/machine.js";

describe("machine()", () => {
  it("creates a machine definition with valid config", () => {
    type CountContext = { count: number };

    const m = machine<CountContext>().define({
      initial: "idle",
      states: {
        idle: { on: { start: { target: "running" } } },
        running: { on: { stop: { target: "idle" } } },
      },
    });

    expect(m.config.initial).toBe("idle");
    expect(m.config.states).toHaveProperty("idle");
    expect(m.config.states).toHaveProperty("running");
  });

  it("creates a machine with entry functions", () => {
    type NameContext = { name: string };

    const m = machine<NameContext>().define({
      initial: "inactive",
      states: {
        inactive: { on: { activate: { target: "activating" } } },
        activating: {
          entry: (ctx, event: { name: string }) => {
            const result: NameContext = { ...ctx, name: event.name };
            return result;
          },
          onSuccess: { target: "active" },
          onError: { target: "failed" },
        },
        active: { on: { deactivate: { target: "inactive" } } },
        failed: { on: { retry: { target: "activating" } } },
      },
    });

    expect(m.config.initial).toBe("inactive");
    expect(m.config.states.activating.entry).toBeDefined();
    expect(m.config.states.activating.onSuccess?.target).toBe("active");
    expect(m.config.states.activating.onError?.target).toBe("failed");
  });

  it("creates a machine with async entry functions", () => {
    type DataContext = { data: string | null };

    const m = machine<DataContext>().define({
      initial: "idle",
      states: {
        idle: { on: { fetch: { target: "loading" } } },
        loading: {
          entry: async (ctx, _event: { url: string }) => {
            // Simulate async operation
            const result: DataContext = { ...ctx, data: "loaded" };
            return result;
          },
          onSuccess: { target: "success" },
          onError: { target: "error" },
        },
        success: { on: { reset: { target: "idle" } } },
        error: { on: { retry: { target: "loading" } } },
      },
    });

    expect(m.config.states.loading?.entry).toBeDefined();
  });

  it("allows states without any transitions", () => {
    const m = machine<Record<string, never>>().define({
      initial: "terminal",
      states: {
        terminal: {}, // No `on`, no `entry`
      },
    });

    expect(m.config.states.terminal).toEqual({});
  });

  it("allows multiple events in a single state", () => {
    const m = machine<Record<string, never>>().define({
      initial: "idle",
      states: {
        idle: {
          on: {
            start: { target: "running" },
            configure: { target: "configuring" },
          },
        },
        running: { on: { stop: { target: "idle" } } },
        configuring: { on: { done: { target: "idle" } } },
      },
    });

    expect(m.config.states.idle.on).toHaveProperty("start");
    expect(m.config.states.idle.on).toHaveProperty("configure");
  });

  it("allows self-transitions", () => {
    type CountContext = { count: number };

    const m = machine<CountContext>().define({
      initial: "counting",
      states: {
        counting: {
          on: { increment: { target: "counting" } }, // Self-transition
        },
      },
    });

    expect(m.config.states.counting.on?.increment.target).toBe("counting");
  });

  it("throws on an unknown initial state", () => {
    expect(() =>
      machine<Record<string, never>>().define({
        // @ts-expect-error - "missing" is not a defined state
        initial: "missing",
        states: { idle: {} },
      }),
    ).toThrow(/Initial state "missing" is not one of the defined states/);
  });

  it("throws on unknown onSuccess and onError targets", () => {
    type Ctx = { n: number };

    expect(() =>
      machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { go: { target: "working" } } },
          working: {
            entry: (ctx) => ctx,
            // @ts-expect-error - "missing" is not a defined state
            onSuccess: { target: "missing" },
          },
        },
      }),
    ).toThrow(/onSuccess in state "working" targets unknown state "missing"/);

    expect(() =>
      machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { go: { target: "working" } } },
          working: {
            entry: (ctx) => ctx,
            onSuccess: { target: "done" },
            // @ts-expect-error - "missing" is not a defined state
            onError: { target: "missing" },
          },
          done: {},
        },
      }),
    ).toThrow(/onError in state "working" targets unknown state "missing"/);
  });

  it("throws on malformed transitions and entries", () => {
    type Ctx = { n: number };

    expect(() =>
      machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { go: [] } },
          running: {},
        },
      }),
    ).toThrow(/must not be an empty array/);

    expect(() =>
      machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: {
            on: {
              go: [
                {
                  // @ts-expect-error - guard must be a function
                  guard: "yes",
                  target: "running",
                },
              ],
            },
          },
          running: {},
        },
      }),
    ).toThrow(/guard must be a function/);

    expect(() =>
      machine<Ctx>().define({
        initial: "idle",
        states: {
          idle: { on: { go: { target: "working" } } },
          working: {
            // @ts-expect-error - entry must be a function
            entry: 42,
            onSuccess: { target: "done" },
          },
          done: {},
        },
      }),
    ).toThrow(/State "working" entry must be a function/);
  });
});
