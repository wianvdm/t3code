import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { SEAM_REGISTRY_PATH, type SeamRegistry, serializeRegistry } from "../seamRegistry.ts";
import { upstreamSyncCommand } from "./cli.ts";
import { EXPECTED_REMOTES, git, LOCKFILE_PATH, upstreamReleaseRef } from "./core.ts";
import { ScriptOutput } from "./events.ts";
import { readResolverRecord, writeResolverRecord } from "./records.ts";

const TAG = "v9.9.9";
const LOCKFILE = "lockfileVersion: '9.0'\n";
const UPSTREAM_LOCKFILE = `${LOCKFILE}# upstream\n`;
const BREACHED_LOCKFILE = `${LOCKFILE}\npackages:\n  left-pad@1.0.0:\n    resolution: {integrity: sha512-test}\n`;
const RECORD_STOP = {
  stop: 4,
  path: LOCKFILE_PATH,
  reason: "The previous regeneration failed.",
} as const;
const REPOSITORY_CONFIG = `[core]
	repositoryformatversion = 0
	autocrlf = false
[user]
	name = Test
	email = test@example.invalid
[commit]
	gpgsign = false
[remote "origin"]
	url = https://github.com/${EXPECTED_REMOTES.origin}.git
`;

const decodeScriptEvent = Schema.decodeSync(Schema.fromJsonString(ScriptEvent));

const commitFiles = Effect.fn("rebuild.test.commitFiles")(function* (
  cwd: string,
  files: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(cwd, name);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, text);
  }
  yield* git(cwd, ["add", "--all"]);
  yield* git(cwd, ["commit", "--message", "change"]);
  return (yield* git(cwd, ["rev-parse", "HEAD"])).trim();
});

const registryAt = (upstreamRef: string): SeamRegistry => ({
  version: 2,
  upstreamRef,
  features: { generated: { title: "Generated files" } },
  files: {
    [LOCKFILE_PATH]: {
      delta: [1, 0],
      seams: [
        {
          id: "generated.lockfile",
          feature: "generated",
          mechanism: "generated",
          anchor: { file: true },
          fingerprint: "sha256:0000000000000000",
        },
      ],
    },
  },
  siblings: [],
});

/** `releaseLockfile` null: the release has none. */
const makeRepository = Effect.fn("rebuild.test.makeRepository")(function* (
  releaseLockfile: string | null = UPSTREAM_LOCKFILE,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-sync-rebuild-" });
  yield* git(cwd, ["init", "--initial-branch=main"]);
  yield* fs.writeFileString(path.join(cwd, ".git", "config"), REPOSITORY_CONFIG);
  const mergeBaseSha = yield* commitFiles(cwd, { [LOCKFILE_PATH]: LOCKFILE });
  yield* git(cwd, ["switch", "--create", "release"]);
  if (releaseLockfile === null) yield* git(cwd, ["rm", "--quiet", LOCKFILE_PATH]);
  const upstreamSha = yield* commitFiles(
    cwd,
    releaseLockfile === null ? {} : { [LOCKFILE_PATH]: releaseLockfile },
  );
  yield* git(cwd, ["switch", "--create", "fork", mergeBaseSha]);
  yield* commitFiles(cwd, {
    [SEAM_REGISTRY_PATH]: serializeRegistry(registryAt(mergeBaseSha)),
  });
  yield* git(cwd, ["update-ref", upstreamReleaseRef(TAG), upstreamSha]);
  const mergeHead = yield* git(cwd, ["rev-parse", "--git-path", "MERGE_HEAD"]);
  yield* fs.writeFileString(path.resolve(cwd, mergeHead.trim()), `${upstreamSha}\n`);
  return { cwd, upstreamSha };
});

const writeFailedRegenerationRecord = Effect.fn("rebuild.test.writeFailedRegenerationRecord")(
  function* (cwd: string) {
    yield* writeResolverRecord(cwd, {
      paths: {
        [LOCKFILE_PATH]: { index: "100644 stale", halted: false, worktree: "stale" },
      },
      stops: [RECORD_STOP],
      conflicts: [],
    });
  },
);

type PnpmResult = "breach" | "success";

const runCommand = Effect.fn("rebuild.test.runCommand")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  pnpmResult: PnpmResult,
) {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  const lines: Array<string> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command) || command.command !== "pnpm") {
      return native.spawn(command);
    }
    const source = `const fs = require("node:fs"); fs.writeFileSync(".rebuild-test-input", fs.readFileSync(${JSON.stringify(LOCKFILE_PATH)})); fs.writeFileSync(${JSON.stringify(LOCKFILE_PATH)}, ${JSON.stringify(pnpmResult === "success" ? UPSTREAM_LOCKFILE : BREACHED_LOCKFILE)});`;
    return native.spawn(ChildProcess.make(process.execPath, ["-e", source], command.options));
  });
  yield* Command.runWith(upstreamSyncCommand, { version: "0.0.0" })(args).pipe(
    Effect.provideService(ScriptOutput, (line) => Effect.sync(() => void lines.push(line))),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    Effect.exit,
  );
  return lines.map((line) => decodeScriptEvent(line));
});

const runResolve = (cwd: string, pnpmResult: PnpmResult) =>
  runCommand(cwd, ["resolve", "--tag", TAG, "--cwd", cwd, "--events", "v2"], pnpmResult);

const runRebuild = (cwd: string, upstreamSha: string, pnpmResult: PnpmResult) =>
  runCommand(
    cwd,
    ["rebuild", "--target-ref", upstreamSha, "--cwd", cwd, "--events", "v2"],
    pnpmResult,
  );

const lockfileRecord = Effect.fn("rebuild.test.lockfileRecord")(function* (cwd: string) {
  const record = yield* readResolverRecord(cwd, TAG);
  return record.paths[LOCKFILE_PATH]!;
});

describe("lockfile regeneration recovery", () => {
  it.effect("keeps a failed regeneration stopped until a rebuild succeeds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { cwd } = yield* makeRepository();
      yield* writeFailedRegenerationRecord(cwd);

      const failedResolve = yield* runResolve(cwd, "breach");
      assert.ok(failedResolve[0]?._tag === "failed");
      assert.include(
        failedResolve[0].lines.join("\n"),
        "install changed packages outside ++ scope",
      );
      assert.isTrue((yield* lockfileRecord(cwd)).halted);
      assert.strictEqual(yield* git(cwd, ["show", `:${LOCKFILE_PATH}`]), UPSTREAM_LOCKFILE);

      yield* fs.writeFileString(path.join(cwd, LOCKFILE_PATH), "hand edited\n");
      const editedResolve = yield* runResolve(cwd, "breach");
      assert.ok(editedResolve[0]?._tag === "failed");
      assert.include(
        editedResolve[0].lines.join("\n"),
        "install changed packages outside ++ scope",
      );
      assert.notInclude(editedResolve[0].lines.join("\n"), "edited in the working tree");
      assert.isTrue((yield* lockfileRecord(cwd)).halted);

      yield* git(cwd, ["add", LOCKFILE_PATH]);
      const stagedResolve = yield* runResolve(cwd, "breach");
      assert.ok(stagedResolve[0]?._tag === "failed");
      assert.notInclude(stagedResolve[0].lines.join("\n"), "staged by hand");
      assert.isTrue((yield* lockfileRecord(cwd)).halted);

      yield* runResolve(cwd, "success");
      assert.isFalse((yield* lockfileRecord(cwd)).halted);
      assert.strictEqual(yield* git(cwd, ["show", `:${LOCKFILE_PATH}`]), UPSTREAM_LOCKFILE);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a rebuild failure stopped and clears it only after success", () =>
    Effect.gen(function* () {
      const { cwd, upstreamSha } = yield* makeRepository();
      yield* writeResolverRecord(cwd, {
        paths: {
          [LOCKFILE_PATH]: { index: "100644 stale", halted: true, worktree: "stale" },
        },
        stops: [RECORD_STOP],
        conflicts: [],
      });

      const failedRebuild = yield* runRebuild(cwd, upstreamSha, "breach");
      assert.deepStrictEqual(failedRebuild, [
        {
          _tag: "failed",
          code: "tool",
          lines: ["install changed packages outside ++ scope: packages/left-pad@1.0.0"],
        },
      ]);
      assert.isTrue((yield* lockfileRecord(cwd)).halted);
      assert.strictEqual(yield* git(cwd, ["show", `:${LOCKFILE_PATH}`]), LOCKFILE);

      const succeeded = yield* runRebuild(cwd, upstreamSha, "success");
      assert.deepStrictEqual(succeeded, [{ _tag: "done" }]);
      assert.isFalse((yield* lockfileRecord(cwd)).halted);
      assert.strictEqual(yield* git(cwd, ["show", `:${LOCKFILE_PATH}`]), UPSTREAM_LOCKFILE);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("starts regeneration from the target lockfile bytes, not the file on disk", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { cwd, upstreamSha } = yield* makeRepository();
      yield* fs.writeFileString(path.join(cwd, LOCKFILE_PATH), "hand edited\n");
      yield* git(cwd, ["add", LOCKFILE_PATH]);
      yield* writeResolverRecord(cwd, {
        paths: {
          [LOCKFILE_PATH]: { index: "100644 stale", halted: true, worktree: "stale" },
        },
        stops: [RECORD_STOP],
        conflicts: [],
      });

      const events = yield* runRebuild(cwd, upstreamSha, "success");

      assert.deepStrictEqual(events, [{ _tag: "done" }]);
      assert.strictEqual(
        yield* fs.readFileString(path.join(cwd, ".rebuild-test-input")),
        UPSTREAM_LOCKFILE,
      );
      assert.strictEqual(yield* git(cwd, ["show", `:${LOCKFILE_PATH}`]), UPSTREAM_LOCKFILE);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rebuilds for a release that has no lockfile", () =>
    Effect.gen(function* () {
      const { cwd, upstreamSha } = yield* makeRepository(null);

      const events = yield* runRebuild(cwd, upstreamSha, "success");

      assert.deepStrictEqual(events, [{ _tag: "done" }]);
      assert.strictEqual(yield* git(cwd, ["show", `:${LOCKFILE_PATH}`]), UPSTREAM_LOCKFILE);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses an unfinished resolver record and asks for a rebuilt merge", () =>
    Effect.gen(function* () {
      const { cwd, upstreamSha } = yield* makeRepository();
      yield* writeResolverRecord(cwd, {
        paths: {
          [LOCKFILE_PATH]: { index: "100644 stale", halted: true, worktree: "stale" },
        },
        conflicts: [],
      });

      const events = yield* runRebuild(cwd, upstreamSha, "success");

      assert.deepStrictEqual(events, [
        {
          _tag: "failed",
          code: "tool",
          lines: [
            "The resolver record is incomplete. Rebuild the merge with prepare before rebuilding the lockfile.",
          ],
        },
      ]);
      assert.isTrue((yield* lockfileRecord(cwd)).halted);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
