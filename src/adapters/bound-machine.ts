import { createActorFromSnapshot, runInitialEntry } from "@/actor.js";
import { InvalidSnapshotError } from "@/errors.js";
import type {
  Actor,
  Adapter,
  BoundMachine,
  MachineDefinition,
} from "@/types.js";

/** Shared bound-machine logic for the built-in adapters. */
export class BoundMachineImpl<
  TContext,
  TStates extends string,
  TEvents extends string,
  TStateNodes,
> implements BoundMachine<TContext, TStates, TEvents, TStateNodes>
{
  private readonly machineDefinition: MachineDefinition<
    TContext,
    TStates,
    TEvents,
    TStateNodes
  >;
  private readonly adapter: Adapter<TContext, TStates>;

  constructor(
    machineDefinition: MachineDefinition<
      TContext,
      TStates,
      TEvents,
      TStateNodes
    >,
    adapter: Adapter<TContext, TStates>,
  ) {
    this.machineDefinition = machineDefinition;
    this.adapter = adapter;
  }

  async createActor(
    id: string,
    context: TContext,
  ): Promise<Actor<TContext, TStates, TEvents, TStateNodes>> {
    const snapshot = await this.adapter.create(
      id,
      this.machineDefinition.config.initial,
      context,
    );

    const actor = createActorFromSnapshot(
      snapshot,
      this.machineDefinition,
      this.adapter,
    );

    // Only creation runs initial entry; hydration never replays it.
    return runInitialEntry(actor);
  }

  async getActor(
    id: string,
  ): Promise<Actor<TContext, TStates, TEvents, TStateNodes> | null> {
    const snapshot = await this.adapter.load(id);
    if (!snapshot) {
      return null;
    }

    if (
      !Object.hasOwn(
        this.machineDefinition.config.states as Record<string, unknown>,
        snapshot.state,
      )
    ) {
      throw new InvalidSnapshotError(
        `Snapshot for actor "${id}" has unknown state "${String(snapshot.state)}"`,
      );
    }

    return createActorFromSnapshot(
      snapshot,
      this.machineDefinition,
      this.adapter,
    );
  }
}
