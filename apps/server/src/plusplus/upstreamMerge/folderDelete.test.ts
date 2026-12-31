// oxlint-disable effecttsgo/node-builtin-import -- Real folders, junctions and a held handle are what is under test.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { deleteSetAsideFolder } from "./folderDelete.ts";

const IS_WINDOWS = HostProcess.Platform.defaultValue() === "win32";
const NAME = "repo-upstream-sync-v1.2.3.removing-3f2b8c1e-9a47-4d0b-8e65-1c7a2f94d3b6";
const SENTINEL_TEXT = "outside the merge folder";
/** Longer than every retry together. */
const ALL_RETRIES = "1 minute";

const unlinkLinks = (directory: string) => {
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    const child = NodePath.join(directory, entry.name);
    if (entry.isSymbolicLink()) NodeFS.unlinkSync(child);
    else if (entry.isDirectory()) unlinkLinks(child);
  }
};

const makeFixture = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-folder-delete-")),
    );
    const outside = NodePath.join(root, "outside");
    const sentinel = NodePath.join(outside, "sentinel.txt");
    const parent = NodePath.join(root, "parent");
    const folder = NodePath.join(parent, NAME);
    NodeFS.mkdirSync(outside);
    NodeFS.writeFileSync(sentinel, SENTINEL_TEXT);
    NodeFS.mkdirSync(NodePath.join(folder, "packages", "deep"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(folder, ".git"), "gitdir: elsewhere\n");
    NodeFS.writeFileSync(NodePath.join(folder, "packages", "deep", "file.txt"), "x");
    return { root, outside, sentinel, parent, folder };
  }),
  ({ root }) =>
    Effect.sync(() => {
      unlinkLinks(root);
      NodeFS.rmSync(root, { recursive: true, force: true });
    }),
);

/** The answer of a delete that gives up, after every retry. */
const remainsOf = Effect.fnUntraced(function* (folder: string) {
  const deletion = yield* Effect.forkChild(Effect.flip(deleteSetAsideFolder(folder)));
  yield* TestClock.adjust(ALL_RETRIES);
  return yield* Fiber.join(deletion);
});

const link = (target: string, at: string) => NodeFS.symlinkSync(target, at, "junction");

it.effect("removes links without touching what they point to", () =>
  Effect.gen(function* () {
    const { root, outside, sentinel, parent, folder } = yield* makeFixture;
    link(outside, NodePath.join(folder, "outside"));
    link(folder, NodePath.join(folder, "packages", "loop"));
    link(NodePath.join(root, "gone"), NodePath.join(folder, "dangling"));

    yield* deleteSetAsideFolder(folder);

    expect(NodeFS.readdirSync(parent)).toEqual([]);
    expect(NodeFS.readFileSync(sentinel, "utf8")).toBe(SENTINEL_TEXT);
  }),
);

it.effect("refuses a link and any folder that was not set aside", () =>
  Effect.gen(function* () {
    const { outside, sentinel, parent, folder } = yield* makeFixture;
    const linked = `${folder}.removing-Ab3dE9`;
    link(outside, linked);
    const live = NodePath.join(parent, "repo-upstream-sync-v1.2.3");
    NodeFS.mkdirSync(live);

    for (const target of [linked, live, outside, NAME]) {
      expect((yield* remainsOf(target)).message).toContain(target);
    }

    expect(NodeFS.readFileSync(sentinel, "utf8")).toBe(SENTINEL_TEXT);
    expect(NodeFS.readdirSync(parent).toSorted()).toEqual(
      [NodePath.basename(live), NAME, NodePath.basename(linked)].toSorted(),
    );
  }),
);

// A handle opened without sharing is the lock only Windows has.
const HOLD_FILE_SCRIPT = [
  "$handle = [System.IO.File]::Open($env:T3_HELD_FILE, 'Open', 'Read', 'None')",
  "[Console]::Out.WriteLine('ready')",
  "$null = [Console]::In.ReadLine()",
  "$handle.Close()",
].join("; ");

const holdFile = (file: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      NodeChildProcess.spawn(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", HOLD_FILE_SCRIPT],
        {
          env: { ...HostProcess.Environment.defaultValue(), T3_HELD_FILE: file },
          stdio: ["pipe", "pipe", "ignore"],
          windowsHide: true,
        },
      ),
    ),
    (holder) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            if (holder.exitCode !== null) return resolve();
            holder.once("exit", () => resolve());
            holder.stdin.end("\n");
          }),
      ),
  ).pipe(
    Effect.tap((holder) =>
      Effect.promise(
        () => new Promise<void>((resolve) => holder.stdout.once("data", () => resolve())),
      ),
    ),
  );

it.effect.runIf(IS_WINDOWS)("a held file keeps only itself, and goes once it is let go", () =>
  Effect.gen(function* () {
    const { parent, folder } = yield* makeFixture;
    const held = NodePath.join(folder, "packages", "deep", "file.txt");

    yield* Effect.gen(function* () {
      yield* holdFile(held);
      const { count, message } = yield* remainsOf(folder);
      expect(count).toBe(1);
      expect(message).toContain(held);
      expect(NodeFS.readdirSync(folder)).toEqual(["packages"]);
    }).pipe(Effect.scoped);

    yield* deleteSetAsideFolder(folder);
    expect(NodeFS.readdirSync(parent)).toEqual([]);
  }),
);
