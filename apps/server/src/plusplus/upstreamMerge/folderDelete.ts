// oxlint-disable effecttsgo/node-builtin-import -- Runs in its own process, and Electron needs its unpatched fs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Runtime from "effect/Runtime";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import { Argument, Command } from "effect/cli";

export const DELETE_SET_ASIDE_FOLDER = "__delete-set-aside-merge-folder";

/** The command deletes without asking, so it takes no other folder. */
const SET_ASIDE_NAME = /.-upstream-sync-v\d+\.\d+\.\d+\.removing-./u;
/** A virus scanner lets go of a file within seconds. Anything longer waits for the next start. */
const HELD_RETRY = { schedule: Schedule.exponential("1 second"), times: 3 };

/** `message` names the first path that is left and why, `count` how many could not go. */
export class FolderRemains extends Schema.TaggedError<FolderRemains>()("FolderRemains", {
  message: Schema.String,
  count: Schema.Int,
}) {
  // The command prints one line itself, and the server reads that.
  override readonly [Runtime.errorReported] = false;
}

// Electron's `node:fs` treats an `.asar` file as a folder and never unlinks it.
const unpatchedFs = () =>
  (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ?? NodeFS;

/** An earlier process may still be deleting the same folder. */
const isMissing = (cause: unknown) =>
  cause instanceof Error && "code" in cause && cause.code === "ENOENT";

/** Deletes all it can and returns why the rest stayed. Links go as links: nothing follows them. */
const sweep = (folder: string): ReadonlyArray<string> => {
  const fs = unpatchedFs();
  const failures: string[] = [];

  const attempt = (work: () => void) => {
    try {
      work();
    } catch (cause) {
      if (!isMissing(cause)) failures.push(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const deleteDirectory = (directory: string) => {
    const failuresBefore = failures.length;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const child = NodePath.join(directory, entry.name);
      attempt(() => (entry.isDirectory() ? deleteDirectory(child) : fs.unlinkSync(child)));
    }
    if (failures.length === failuresBefore) fs.rmdirSync(directory);
  };

  attempt(() => {
    if (!fs.lstatSync(folder).isDirectory()) {
      throw new Error(`'${folder}' is a link or a file, not a folder.`);
    }
    deleteDirectory(folder);
  });
  return failures;
};

const sweepOrFail = Effect.fnUntraced(function* (folder: string) {
  const [first, ...others] = yield* Effect.sync(() => sweep(folder));
  if (first === undefined) return;
  return yield* new FolderRemains({ message: first, count: others.length + 1 });
});

/**
 * Deletes a merge folder that was already renamed aside, in place. What is gone stays gone when
 * the process is killed, so the next start goes on where this one stopped, under the same name.
 */
export const deleteSetAsideFolder = Effect.fn("FolderDelete.deleteSetAsideFolder")(function* (
  folder: string,
) {
  if (!NodePath.isAbsolute(folder) || !SET_ASIDE_NAME.test(NodePath.basename(folder))) {
    return yield* new FolderRemains({
      message: `'${folder}' is not a merge folder that was set aside.`,
      count: 1,
    });
  }
  yield* sweepOrFail(folder).pipe(Effect.retry(HELD_RETRY));
});

export const deleteSetAsideFolderCommand = Command.make(DELETE_SET_ASIDE_FOLDER, {
  folder: Argument.String("folder"),
}).pipe(
  Command.unlisted,
  Command.withHandler(({ folder }) =>
    deleteSetAsideFolder(folder).pipe(
      Effect.tapError(({ message, count }) =>
        Console.error(
          count === 1 ? `error: ${message}` : `error: ${message} (and ${count - 1} more)`,
        ),
      ),
    ),
  ),
);
