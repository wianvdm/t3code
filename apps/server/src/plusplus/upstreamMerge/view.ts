import type {
  Access,
  Changed,
  Release,
  Run,
  RunDelta,
  Snapshot,
  UnreadableFile,
} from "@t3tools/contracts/plusplus/upstreamMerge";

import { type AgentStatus, notBuiltFailure } from "./modules.ts";

const notBuilt = (): never => {
  throw notBuiltFailure;
};

/** A closed run is no run. `unreadable` is left out when empty. */
export const snapshotOf: (state: {
  readonly access: Access;
  readonly release: Release;
  readonly run: Run | null;
  readonly unreadable: ReadonlyArray<UnreadableFile>;
}) => Snapshot = notBuilt;

/** The changed fields of a saved change, always with `updatedAt`. */
export const runDelta: (before: Run, after: Run) => RunDelta = notBuilt;

/**
 * The event for a saved run. It holds the full run when `before` is null or another run, and when an
 * item is gone, because a delta cannot remove one.
 */
export const savedRunEvent: (before: Run | null, after: Run) => Changed = notBuilt;

/** An event that saved nothing in `run`, which gives the revision. */
export const unsavedEvent: (
  run: Run | null,
  change: Pick<Changed, "release" | "access"> & { readonly run?: Pick<RunDelta, "progress"> },
) => Changed = notBuilt;

export const agentStatus: (run: Run) => AgentStatus = notBuilt;
