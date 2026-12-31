import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";

import { SEAM_REGISTRY_PATH, type SeamRegistry, serializeRegistry } from "../seamRegistry.ts";
import { applyResolution, classifyUpstreamPaths, recordIntendedResolution } from "./apply.ts";
import { upstreamSyncCommand } from "./cli.ts";
import {
  EXPECTED_REMOTES,
  git,
  REGISTRY_TOO_NEW_MESSAGE,
  runGit,
  storedOriginUrl,
  UpstreamSyncError,
  upstreamReleaseRef,
} from "./core.ts";
import { ScriptOutput } from "./events.ts";
import type { PathDecision } from "../upstreamResolver.ts";
import { resolveUpstreamSync } from "./resolve.ts";

const TAG = "v9.9.9";
const TEXT = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
const HAND_STAGED = "staged by hand";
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

const registryAt = (upstreamRef: string): SeamRegistry => ({
  version: 2,
  upstreamRef,
  features: {},
  files: {},
  siblings: [],
});

const commitFiles = Effect.fn("trial.test.commitFiles")(function* (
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

// `conflict.txt` and `added.txt` conflict in git, and a rule settles only the second. Git merges
// `merged.txt` clean, but the fork's edit is not in the registry, so the rules stop there.
const makeRepository = Effect.fn("trial.test.makeRepository")(function* (
  registryText: (upstreamRef: string) => string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-sync-trial-" });
  yield* git(cwd, ["init", "--initial-branch=main"]);
  yield* fs.writeFileString(path.join(cwd, ".git", "config"), REPOSITORY_CONFIG);
  const mergeBase = yield* commitFiles(cwd, { "conflict.txt": TEXT, "merged.txt": TEXT });
  yield* git(cwd, ["switch", "--create", "release"]);
  const upstreamSha = yield* commitFiles(cwd, {
    "conflict.txt": TEXT.replace("one", "one-upstream"),
    "merged.txt": TEXT.replace("one", "one-upstream"),
    "added.txt": "upstream\n",
    "upstream.txt": "upstream\n",
  });
  yield* git(cwd, ["update-ref", upstreamReleaseRef(TAG), upstreamSha]);
  yield* git(cwd, ["switch", "--create", "fork", mergeBase]);
  const baseSha = yield* commitFiles(cwd, {
    "conflict.txt": TEXT.replace("one", "one-fork"),
    "merged.txt": TEXT.replace("seven", "seven-fork"),
    "added.txt": "fork\n",
    [SEAM_REGISTRY_PATH]: registryText(mergeBase),
  });
  // The checkout is not at the base, as in a real check.
  yield* git(cwd, ["switch", "main"]);
  return { cwd, baseSha, upstreamSha };
});

const makeValidRepository = () =>
  makeRepository((upstreamRef) => serializeRegistry(registryAt(upstreamRef)));

const runTrial = Effect.fn("trial.test.runTrial")(function* (cwd: string) {
  const lines: Array<string> = [];
  yield* Command.runWith(upstreamSyncCommand, { version: "0.0.0" })([
    "trial",
    "--cwd",
    cwd,
    "--tag",
    TAG,
    "--base-ref",
    "fork",
    "--events",
    "v2",
  ]).pipe(
    Effect.provideService(ScriptOutput, (line) => Effect.sync(() => void lines.push(line))),
    Effect.exit,
  );
  return lines.map((line) => decodeScriptEvent(line));
});

const repositoryState = Effect.fn("trial.test.repositoryState")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return {
    refs: yield* git(cwd, ["for-each-ref"]),
    head: yield* git(cwd, ["symbolic-ref", "HEAD"]),
    worktrees: yield* git(cwd, ["worktree", "list", "--porcelain"]),
    config: yield* fs.readFileString(path.join(cwd, ".git", "config")),
    index: [...(yield* fs.readFile(path.join(cwd, ".git", "index")))],
    gitFolder: (yield* fs.readDirectory(path.join(cwd, ".git"))).toSorted(),
    files: (yield* fs.readDirectory(cwd)).toSorted(),
  };
});

describe("upstream-sync trial", () => {
  it.effect("counts what the rules leave open, twice the same, and writes nothing", () =>
    Effect.gen(function* () {
      const { cwd, baseSha, upstreamSha } = yield* makeValidRepository();
      const before = yield* repositoryState(cwd);

      const first = yield* runTrial(cwd);
      const second = yield* runTrial(cwd);

      for (const [trial, ...rest] of [first, second]) {
        assert.ok(trial?._tag === "trial");
        const { durationMs: _durationMs, ...facts } = trial;
        assert.deepStrictEqual(facts, {
          _tag: "trial",
          baseSha,
          upstreamSha,
          commits: 1,
          filesChanged: 4,
          filesBoth: 3,
          estimate: 2,
        });
        assert.deepStrictEqual(rest, [{ _tag: "done" }]);
      }
      assert.deepStrictEqual(yield* repositoryState(cwd), before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("counts a file upstream renamed once, as the rules check it", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makeValidRepository();
      yield* git(cwd, ["switch", "release"]);
      yield* git(cwd, ["mv", "merged.txt", "moved.txt"]);
      const renamed = yield* commitFiles(cwd, {});
      yield* git(cwd, ["update-ref", upstreamReleaseRef(TAG), renamed]);

      const [trial] = yield* runTrial(cwd);

      assert.ok(trial?._tag === "trial");
      assert.deepStrictEqual([trial.filesChanged, trial.filesBoth], [4, 3]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a registry from a newer app asks for an update, a broken one keeps its error", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makeRepository(() => '{ "version": 99, "rows": [] }\n');
      const newerEvents = yield* runTrial(cwd);
      yield* git(cwd, ["switch", "fork"]);
      yield* commitFiles(cwd, { [SEAM_REGISTRY_PATH]: '{ "version": 2 }\n' });
      const [brokenEvent] = yield* runTrial(cwd);

      assert.include(REGISTRY_TOO_NEW_MESSAGE, "update the app");
      assert.deepStrictEqual(newerEvents, [
        { _tag: "failed", code: "tool", lines: [REGISTRY_TOO_NEW_MESSAGE] },
      ]);
      assert.ok(brokenEvent?._tag === "failed");
      assert.match(brokenEvent.lines[0] ?? "", /^the seam registry is not valid: /);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("unrelated histories keep git's fatal line", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makeValidRepository();
      yield* git(cwd, ["switch", "--orphan", "unrelated"]);
      const unrelated = yield* commitFiles(cwd, { "unrelated.txt": "unrelated\n" });
      yield* git(cwd, ["update-ref", upstreamReleaseRef(TAG), unrelated]);

      assert.deepStrictEqual(yield* runTrial(cwd), [
        {
          _tag: "failed",
          code: "git",
          lines: ["fatal: refusing to merge unrelated histories"],
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const takeUpstream = (path: string): PathDecision => ({
  path,
  class: "seamed",
  rule: "take upstream",
  action: { _tag: "TakeUpstream", text: "not read: git checks the file out" },
  seamResults: [],
  stops: [],
  flags: [],
});

/** The paths of each `git checkout <ref> --` the effect starts. */
const checkoutsFrom = Effect.fn("trial.test.checkoutsFrom")(function* <A, E, R>(
  ref: string,
  effect: Effect.Effect<A, E, R>,
) {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  const checkouts: Array<ReadonlyArray<string>> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    if (ChildProcess.isStandardCommand(command)) {
      const start = command.args.indexOf("checkout");
      if (start >= 0 && command.args[start + 1] === ref) {
        checkouts.push(command.args.slice(start + 3).filter((arg) => typeof arg === "string"));
      }
    }
    return native.spawn(command);
  });
  yield* effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
  return checkouts;
});

describe("taking upstream's file", () => {
  it.effect("leaves only a file that already has upstream's content and mode", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { cwd, upstreamSha } = yield* makeValidRepository();
      // So that only the staged mode differs, on every platform.
      yield* git(cwd, ["config", "core.filemode", "false"]);
      const [same, otherMode, edited] = ["upstream.txt", "merged.txt", "conflict.txt"] as const;
      yield* git(cwd, ["checkout", upstreamSha, "--", same, otherMode, edited]);
      yield* git(cwd, ["update-index", "--chmod=+x", otherMode]);
      yield* fs.writeFileString(path.join(cwd, edited), HAND_STAGED);

      const checkouts = yield* checkoutsFrom(
        upstreamSha,
        applyResolution(cwd, {
          decisions: [same, otherMode, edited].map(takeUpstream),
          targetRef: upstreamSha,
        }),
      );

      assert.deepStrictEqual(checkouts, [[otherMode, edited]]);
      assert.match(yield* git(cwd, ["ls-files", "--stage", "--", otherMode]), /^100644 /);
      assert.strictEqual(
        yield* fs.readFileString(path.join(cwd, edited)),
        TEXT.replace("one", "one-upstream"),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("the stored origin url", () => {
  it.effect("is the first of several, the one a fetch uses", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makeValidRepository();
      yield* git(cwd, ["config", "--add", "remote.origin.url", "https://example.invalid/b.git"]);

      assert.strictEqual(
        yield* storedOriginUrl(cwd),
        `https://github.com/${EXPECTED_REMOTES.origin}.git`,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("a resolver run killed before it recorded the result", () => {
  const killedRun = Effect.fn("trial.test.killedRun")(function* () {
    const { cwd, upstreamSha } = yield* makeValidRepository();
    yield* git(cwd, ["switch", "fork"]);
    yield* runGit(cwd, ["merge", "--no-commit", "--no-ff", upstreamSha]);
    const registry = registryAt((yield* git(cwd, ["rev-parse", "main"])).trim());
    const decisions = yield* classifyUpstreamPaths(cwd, { registry, targetRef: upstreamSha });
    yield* recordIntendedResolution(cwd, { decisions, targetRef: upstreamSha, kept: {} });
    return { cwd, resolution: { decisions, targetRef: upstreamSha } };
  });

  const resolveAgain = Effect.fn("trial.test.resolveAgain")(function* (cwd: string) {
    const lines: Array<string> = [];
    const error = yield* resolveUpstreamSync({ cwd, tag: TAG, events: "jsonl" }).pipe(
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (...args: ReadonlyArray<unknown>) => void lines.push(args.join(" ")),
      }),
      Effect.flip,
    );
    assert.instanceOf(error, UpstreamSyncError);
    return { stops: error.stops?.map((entry) => entry.path), output: lines.join("\n") };
  });

  const assertNoHandEdit = Effect.fn("trial.test.assertNoHandEdit")(function* (cwd: string) {
    const { stops, output } = yield* resolveAgain(cwd);
    assert.notInclude(output, HAND_STAGED);
    assert.notInclude(output, "edited in the working tree");
    assert.includeMembers(stops ?? [], ["conflict.txt", "merged.txt"]);
  });

  it.effect("after staging: the resolver's own index change is not a hand edit", () =>
    Effect.gen(function* () {
      const { cwd, resolution } = yield* killedRun();
      yield* applyResolution(cwd, resolution);

      yield* assertNoHandEdit(cwd);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "before staging: git's merged text is no hand edit until a person stages it later",
    () =>
      Effect.gen(function* () {
        const { cwd } = yield* killedRun();
        yield* assertNoHandEdit(cwd);

        yield* git(cwd, ["add", "merged.txt"]);
        const { stops, output } = yield* resolveAgain(cwd);

        assert.include(output, HAND_STAGED);
        assert.notInclude(stops ?? [], "merged.txt");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
