import { MachineDefinitionError } from "./errors.js";
import type {
  ActorErrorHandler,
  InferEventsFromStateNodes,
  InputStateNode,
  MachineDefinition,
  ValidatedMachineConfig,
} from "./types.js";

/**
 * Creates a state machine definition with explicit context type.
 *
 * @returns A builder to define the machine configuration
 *
 * @example
 * ```ts
 * type MyContext = { count: number };
 *
 * const myMachine = machine<MyContext>().define({
 *   initial: "idle",
 *   states: {
 *     idle: { on: { start: { target: "running" } } },
 *     running: { on: { stop: { target: "idle" } } },
 *   },
 * });
 *
 * // Context is provided at actor creation time:
 * const actor = await boundMachine.createActor("my-id", { count: 0 });
 * ```
 */
export function machine<TContext>(): {
  define<
    const TStateNodes extends Record<string, InputStateNode<TContext>>,
    const TInitial extends keyof TStateNodes & string,
  >(
    config: ValidatedMachineConfig<TContext, TStateNodes, TInitial> extends {
      __error: string;
    }
      ? ValidatedMachineConfig<TContext, TStateNodes, TInitial>
      : {
          initial: TInitial;
          states: TStateNodes;
          onActorError?: ActorErrorHandler<
            TContext,
            keyof TStateNodes & string
          >;
        },
  ): MachineDefinition<
    TContext,
    keyof TStateNodes & string,
    InferEventsFromStateNodes<TStateNodes> & string,
    TStateNodes
  >;
} {
  return {
    define(config) {
      validateMachineConfig(config);
      return {
        config: config as {
          initial: string;
          states: Record<string, InputStateNode<TContext>>;
          onActorError?: ActorErrorHandler<TContext, string>;
        },
        _types: {} as {
          context: TContext;
          states: string;
          events: string;
        },
        // biome-ignore lint/suspicious/noExplicitAny: Return type is properly typed via function signature
      } as any;
    },
  };
}

type RuntimeTransition =
  | { target?: unknown; guard?: unknown }
  | readonly { target?: unknown; guard?: unknown }[];

function validateTransitionTargets(
  transition: RuntimeTransition | undefined,
  where: string,
  stateNames: ReadonlySet<string>,
): void {
  if (transition === undefined) {
    return;
  }

  const branches = Array.isArray(transition) ? transition : [transition];
  if (branches.length === 0) {
    throw new MachineDefinitionError(
      `${where} must not be an empty array of transition branches`,
    );
  }

  for (const branch of branches) {
    if (!branch || typeof branch !== "object") {
      throw new MachineDefinitionError(`${where} branches must be objects`);
    }
    if (branch.guard !== undefined && typeof branch.guard !== "function") {
      throw new MachineDefinitionError(`${where} guard must be a function`);
    }
    if (typeof branch.target !== "string" || !stateNames.has(branch.target)) {
      throw new MachineDefinitionError(
        `${where} targets unknown state "${String(branch.target)}"`,
      );
    }
  }
}

/**
 * Runtime counterpart of the compile-time checks in
 * `ValidatedMachineConfig`: unknown transition targets (including inside
 * `on` arrays) and malformed definitions reachable from JavaScript or type
 * assertions fail loudly here instead of being silently ignored at send
 * time. Entry payload requirements for initial/chained entries are a
 * type-level contract — at runtime those entries are called with
 * `undefined`, as documented.
 */
function validateMachineConfig(config: {
  initial: string;
  states: Record<
    string,
    {
      on?: Record<string, RuntimeTransition> | undefined;
      entry?: unknown;
      onSuccess?: RuntimeTransition | undefined;
      onError?: RuntimeTransition | undefined;
    }
  >;
}): void {
  if (!config || typeof config !== "object") {
    throw new MachineDefinitionError("Machine config must be an object");
  }

  const states = config.states;
  if (!states || typeof states !== "object" || Array.isArray(states)) {
    throw new MachineDefinitionError("Machine config states must be an object");
  }

  const stateNames = new Set(Object.keys(states));
  if (stateNames.size === 0) {
    throw new MachineDefinitionError(
      "Machine config must define at least one state",
    );
  }

  if (typeof config.initial !== "string" || !stateNames.has(config.initial)) {
    throw new MachineDefinitionError(
      `Initial state "${String(config.initial)}" is not one of the defined states: ${[...stateNames].join(", ")}`,
    );
  }

  for (const [stateName, stateConfig] of Object.entries(states)) {
    if (!stateConfig || typeof stateConfig !== "object") {
      throw new MachineDefinitionError(
        `State "${stateName}" config must be an object`,
      );
    }

    if (
      stateConfig.entry !== undefined &&
      typeof stateConfig.entry !== "function"
    ) {
      throw new MachineDefinitionError(
        `State "${stateName}" entry must be a function`,
      );
    }

    if (stateConfig.on !== undefined) {
      if (
        typeof stateConfig.on !== "object" ||
        stateConfig.on === null ||
        Array.isArray(stateConfig.on)
      ) {
        throw new MachineDefinitionError(
          `State "${stateName}" on must be an object mapping events to transitions`,
        );
      }
      for (const [event, transition] of Object.entries(stateConfig.on)) {
        validateTransitionTargets(
          transition,
          `Transition "${event}" in state "${stateName}"`,
          stateNames,
        );
      }
    }

    validateTransitionTargets(
      stateConfig.onSuccess,
      `onSuccess in state "${stateName}"`,
      stateNames,
    );
    validateTransitionTargets(
      stateConfig.onError,
      `onError in state "${stateName}"`,
      stateNames,
    );
  }
}
