import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { holdReadsDuring, yieldToFolderMove } from "./folderReads.ts";

const FOLDER = "C:\\work\\repo-upstream-sync-v1.2.3";
const COUNT_CHANGES = ["diff-index", "-M", "--numstat", "HEAD", "--"];

it.effect("a move stops the long read in its folder, and git there goes on after it", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    const moving = yield* Deferred.make<void>();
    const reading = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    // The first run never ends by itself, like a count over 34,000 changed files.
    const count = Effect.suspend(() => {
      events.push("count");
      return events.length === 1
        ? Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
          )
        : Effect.succeed("counted");
    });
    const read = yield* Effect.forkChild(
      yieldToFolderMove({ cwd: FOLDER, args: COUNT_CHANGES }, count),
    );
    yield* Deferred.await(reading);

    const move = yield* Effect.forkChild(
      holdReadsDuring(`${FOLDER.replaceAll("\\", "/")}/`, Deferred.await(moving)),
      { startImmediately: true },
    );
    const status = yield* Effect.forkChild(
      yieldToFolderMove(
        { cwd: FOLDER, args: ["status"] },
        Effect.sync(() => events.push("status")),
      ),
      { startImmediately: true },
    );
    yield* yieldToFolderMove(
      { cwd: "C:\\work\\repo", args: ["status"] },
      Effect.sync(() => events.push("other folder")),
    );
    yield* Deferred.await(stopped);
    events.push("moved");
    yield* Deferred.succeed(moving, undefined);
    yield* Fiber.join(move);
    yield* Fiber.join(status);

    expect(yield* Fiber.join(read)).toBe("counted");
    expect(events.slice(0, 3)).toEqual(["count", "other folder", "moved"]);
    expect(events.slice(3).toSorted()).toEqual(["count", "status"]);
  }),
);
