import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * Windows cannot rename a folder that a process runs in. The change counter of an AI thread runs
 * git in the merge folder for half a minute at a time, so it steps aside while that folder moves.
 */
interface LongRead {
  readonly folder: string;
  readonly stop: Deferred.Deferred<void>;
}

const longReads = new Set<LongRead>();
/** The folders that are moving, each with what ends the wait for it. */
const moves = new Map<string, Deferred.Deferred<void>>();

const folderKey = (folder: string) =>
  folder.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();

/** Both take no lock and write nothing, so they can be stopped and run again. */
const isLongRead = (args: ReadonlyArray<string>) =>
  args.includes("diff-index") || args.includes("--porcelain=2");

const stopAndRepeat = <A, E, R>(
  folder: string,
  read: Effect.Effect<A, E, R>,
  repeat: Effect.Effect<A, E, R>,
) =>
  Effect.suspend(() => {
    const entry: LongRead = { folder, stop: Deferred.makeUnsafe<void>() };
    longReads.add(entry);
    return read.pipe(
      Effect.asSome,
      Effect.raceFirst(Deferred.await(entry.stop).pipe(Effect.as(Option.none<A>()))),
      Effect.ensuring(Effect.sync(() => longReads.delete(entry))),
      Effect.flatMap(Option.match({ onNone: () => repeat, onSome: Effect.succeed })),
    );
  });

/** Every git command of the server passes here. It waits only for a folder that is moving. */
export const yieldToFolderMove = <A, E, R>(
  input: { readonly cwd: string; readonly args: ReadonlyArray<string> },
  execution: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.suspend(() => {
    const folder = folderKey(input.cwd);
    const move = moves.get(folder);
    const again = Effect.suspend(() => yieldToFolderMove(input, execution));
    if (move !== undefined) return Deferred.await(move).pipe(Effect.andThen(again));
    return isLongRead(input.args) ? stopAndRepeat(folder, execution, again) : execution;
  });

/** Stops the long reads in the folder and holds every new git command there until `move` ends. */
export const holdReadsDuring = <A, E, R>(folder: string, move: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const key = folderKey(folder);
      const ended = Deferred.makeUnsafe<void>();
      moves.set(key, ended);
      for (const read of longReads) {
        if (read.folder === key) Deferred.doneUnsafe(read.stop, Effect.void);
      }
      return { key, ended };
    }),
    () => move,
    ({ key, ended }) =>
      Effect.sync(() => {
        moves.delete(key);
        Deferred.doneUnsafe(ended, Effect.void);
      }),
  );
