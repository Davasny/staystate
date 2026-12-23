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

  it("throws on unknown targets and malformed definitions", () => {
    type Ctx = { n: number };
    const defineBad = (config: unknown, pattern: RegExp) =>
      expect(() => machine<Ctx>().define(config as never)).toThrow(pattern);

    defineBad(
      { initial: "missing", states: { idle: {} } },
      /Initial state "missing" is not one of the defined states/,
    );
    defineBad(
      {
        initial: "a",
        states: {
          a: { on: { go: [{ target: "b" }, { target: "missing" }] } },
          b: {},
          c: {},
        },
      },
      /targets unknown state "missing"/,
    );
    defineBad(
      {
        initial: "a",
        states: {
          a: { on: { go: { target: "b" } } },
          b: {
            entry: (ctx: Ctx) => ctx,
            onSuccess: { target: "c" },
            onError: { target: "missing" },
          },
          c: {},
        },
      },
      /onError in state "b" targets unknown state "missing"/,
    );

    defineBad(
      { initial: "a", states: { a: { on: { go: [] } }, b: {} } },
      /must not be an empty array/,
    );
    defineBad(
      {
        initial: "a",
        states: {
          a: { on: { go: [{ guard: "yes", target: "b" }] } },
          b: {},
        },
      },
      /guard must be a function/,
    );
    defineBad(
      {
        initial: "a",
        states: {
          a: { on: { go: { target: "b" } } },
          b: { entry: 42, onSuccess: { target: "c" } },
          c: {},
        },
      },
      /State "b" entry must be a function/,
    );
  });
});
