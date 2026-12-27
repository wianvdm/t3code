import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { Pins } from "@t3tools/contracts/plusplus/upstreamMerge";
import { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { SEAM_REGISTRY_PATH, type SeamRegistry, serializeRegistry } from "../seamRegistry.ts";
import { upstreamSyncCommand } from "./cli.ts";
import { EXPECTED_REMOTES, git, LOCKFILE_PATH, runGit, upstreamReleaseRef } from "./core.ts";
import { ScriptOutput } from "./events.ts";

const TAG = "v9.9.9";
const BRANCH = `sync/upstream-${TAG}`;
const TEXT = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
const LOCKFILE = "lockfileVersion: '9.0'\n";
const CONFLICT_PATH = "packages/area/conflict.txt";
const IMPORTER = 'import { added } from "./added.ts";\n\nexport const used = added;\n';
const RECORD_NAME = "upstream-sync.resolver.json";
const HOOKS = ["post-checkout", "pre-merge-commit", "prepare-commit-msg", "post-index-change"];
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

// Longer than the 260 characters Windows allows without core.longpaths.
const LONG_NAME = `${"d".repeat(130)}/${"f".repeat(130)}`;
// The shared test setup and the user can turn core.longpaths on, which would hide that the code has
// to do it.
const PLAIN_GIT = {
  GIT_CONFIG_COUNT: "0",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

/** Null removes the file. */
type Files = Readonly<Record<string, string | null>>;

interface Repository {
  /** The merge folder: a linked worktree at the pinned base. */
  readonly folder: string;
  readonly checkout: string;
  readonly pins: Pins;
}

const decodeScriptEvent = Schema.decodeSync(Schema.fromJsonString(ScriptEvent));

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

// The fixture's own git has to write the long path too, on a machine without the setting. Passed per
// command, so that it reaches no repository config that `prepare` would read.
const fixtureGit = (cwd: string, args: ReadonlyArray<string>) =>
  git(cwd, ["-c", "core.longpaths=true", ...args]);

const commitFiles = Effect.fn("prepare.test.commitFiles")(function* (cwd: string, files: Files) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(cwd, name);
    if (text === null) {
      yield* fs.remove(target);
      continue;
    }
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, text);
  }
  yield* fixtureGit(cwd, ["add", "--all"]);
  yield* fixtureGit(cwd, ["commit", "--message", "change"]);
  return (yield* fixtureGit(cwd, ["rev-parse", "HEAD"])).trim();
});

const makeRepository = Effect.fn("prepare.test.makeRepository")(function* (sides: {
  readonly base: Files;
  readonly upstream: Files;
  readonly fork: Files;
  readonly registry?: Pick<SeamRegistry, "renameSimilarity">;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-sync-prepare-" });
  const checkout = path.join(root, "checkout");
  const folder = path.join(root, "merge");
  yield* fs.makeDirectory(checkout);
  yield* fixtureGit(checkout, ["init", "--initial-branch=main"]);
  yield* fs.writeFileString(path.join(checkout, ".git", "config"), REPOSITORY_CONFIG);
  const mergeBaseSha = yield* commitFiles(checkout, { [LOCKFILE_PATH]: LOCKFILE, ...sides.base });
  yield* fixtureGit(checkout, ["switch", "--create", "release"]);
  const upstreamSha = yield* commitFiles(checkout, {
    [LOCKFILE_PATH]: `${LOCKFILE}# upstream\n`,
    ...sides.upstream,
  });
  yield* fixtureGit(checkout, ["switch", "--create", "fork", mergeBaseSha]);
  const baseSha = yield* commitFiles(checkout, {
    [LOCKFILE_PATH]: `${LOCKFILE}# fork\n`,
    [SEAM_REGISTRY_PATH]: serializeRegistry({ ...registryAt(mergeBaseSha), ...sides.registry }),
    ...sides.fork,
  });
  yield* fixtureGit(checkout, ["worktree", "add", "-b", BRANCH, folder, baseSha]);
  return { folder, checkout, pins: { baseSha, upstreamSha, mergeBaseSha } } satisfies Repository;
});

// Git conflicts in the area package, and merges `merged.txt` clean although the registry does not
// know the fork's edit. A rule moves the fork's `added.ts` aside, with its importer.
const makeOpenRepository = () =>
  makeRepository({
    base: {
      "packages/area/package.json": '{ "name": "@demo/area" }\n',
      [CONFLICT_PATH]: TEXT,
      "merged.txt": TEXT,
    },
    upstream: {
      [CONFLICT_PATH]: TEXT.replace("one", "one-upstream"),
      "merged.txt": TEXT.replace("one", "one-upstream"),
      "added.ts": "export const added = 'upstream';\n",
      ".github/workflows/deploy.yml": "on: push\n",
    },
    fork: {
      [CONFLICT_PATH]: TEXT.replace("one", "one-fork"),
      "merged.txt": TEXT.replace("seven", "seven-fork"),
      "added.ts": "export const added = 'fork';\n",
      "importer.ts": IMPORTER,
    },
  });

const makeCleanRepository = () =>
  makeRepository({
    base: { "shared.txt": TEXT },
    upstream: { "shared.txt": TEXT.replace("one", "one-upstream") },
    fork: { "fork.txt": "fork\n" },
  });

const pinArguments = ({ baseSha, upstreamSha, mergeBaseSha }: Pins) => [
  "--base-sha",
  baseSha,
  "--upstream-sha",
  upstreamSha,
  "--merge-base-sha",
  mergeBaseSha,
];

type Spawn = ChildProcessSpawner.ChildProcessSpawner["Service"]["spawn"];
type Killed = (commandLine: string) => boolean;

interface RunOptions {
  readonly args?: ReadonlyArray<string>;
  /** Ends the run instead of starting the first command this matches. */
  readonly killedAt?: Killed;
  /** Stands in for pnpm, which no test starts. By default it is not installed. */
  readonly pnpm?: string;
}

const runPrepare = Effect.fn("prepare.test.runPrepare")(function* (
  repository: Repository,
  options: RunOptions = {},
) {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  const log: Array<ScriptEvent | string> = [];
  let pnpmEnvironment: ChildProcess.CommandOptions["env"];
  const spawn: Spawn = (command) => {
    if (!ChildProcess.isStandardCommand(command)) return native.spawn(command);
    const commandLine = [command.command, ...command.args].join(" ");
    if (options.killedAt?.(commandLine)) return Effect.interrupt;
    log.push(commandLine);
    const env = { ...command.options.env, ...PLAIN_GIT };
    if (command.command === "git") {
      return native.spawn(ChildProcess.make("git", command.args, { ...command.options, env }));
    }
    pnpmEnvironment = command.options.env;
    return native.spawn(
      ChildProcess.make(options.pnpm ?? "t3-not-installed", ["--version"], command.options),
    );
  };
  yield* Command.runWith(upstreamSyncCommand, { version: "0.0.0" })([
    "prepare",
    "--cwd",
    repository.folder,
    "--tag",
    TAG,
    "--events",
    "v2",
    ...(options.args ?? pinArguments(repository.pins)),
  ]).pipe(
    Effect.provideService(ScriptOutput, (line) =>
      Effect.sync(() => void log.push(decodeScriptEvent(line))),
    ),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn)),
    Effect.exit,
  );
  const events = log.filter((entry) => typeof entry !== "string");
  return {
    log,
    commands: log.filter((entry) => typeof entry === "string"),
    results: events.filter((event) => event._tag !== "progress"),
    last: events.at(-1),
    pnpmEnvironment,
  };
});

const recordPathOf = ({ folder }: Repository) =>
  git(folder, ["rev-parse", "--git-path", RECORD_NAME]).pipe(Effect.map((text) => text.trim()));

const folderState = Effect.fn("prepare.test.folderState")(function* (repository: Repository) {
  const { folder } = repository;
  const fs = yield* FileSystem.FileSystem;
  return {
    index: yield* git(folder, ["ls-files", "--stage"]),
    changes: yield* git(folder, ["diff"]),
    mergeHead: (yield* git(folder, ["rev-parse", "MERGE_HEAD"])).trim(),
    record: yield* fs.readFileString(yield* recordPathOf(repository)),
  };
});

const itemsIn = (events: ReadonlyArray<ScriptEvent>) =>
  events.flatMap((event) => (event._tag === "item" ? [event.item] : []));

describe("prepare with pinned commits", () => {
  it.effect("merges the pins and streams what stays open, without fetch, switch or install", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repository = yield* makeOpenRepository();
      const { folder, checkout, pins } = repository;
      const moved = (yield* git(checkout, [
        "commit-tree",
        `${pins.upstreamSha}^{tree}`,
        "-p",
        pins.upstreamSha,
        "-m",
        "moved",
      ])).trim();
      yield* git(checkout, ["update-ref", "refs/remotes/origin/main", moved]);
      yield* git(checkout, ["update-ref", upstreamReleaseRef(TAG), moved]);
      const hooksRan = path.join(checkout, "..", "hooks-ran");
      yield* fs.makeDirectory(path.join(checkout, ".git", "hooks"), { recursive: true });
      for (const hook of HOOKS) {
        yield* fs.writeFileString(
          path.join(checkout, ".git", "hooks", hook),
          `#!/bin/sh\necho ${hook} >> '${hooksRan.replaceAll("\\", "/")}'\n`,
          { mode: 0o755 },
        );
      }

      const { log, commands, results, pnpmEnvironment } = yield* runPrepare(repository);

      assert.deepStrictEqual(log[0], {
        _tag: "progress",
        label: "Checking the merge folder",
        done: 0,
        total: 6,
      });
      const blobAt = (sha: string, file: string) =>
        git(folder, ["rev-parse", `${sha}:${file}`]).pipe(Effect.map((text) => text.trim()));
      const items = itemsIn(results);
      assert.deepStrictEqual(
        items.map(({ path: file, kind, area, canRebuild }) => ({ file, kind, area, canRebuild })),
        [
          { file: "merged.txt", kind: "both-changed", area: "merged.txt", canRebuild: undefined },
          { file: CONFLICT_PATH, kind: "both-changed", area: "@demo/area", canRebuild: undefined },
          { file: LOCKFILE_PATH, kind: "generated", area: LOCKFILE_PATH, canRebuild: true },
        ],
      );
      assert.deepStrictEqual(items[1]?.inputs, {
        base: yield* blobAt(pins.mergeBaseSha, CONFLICT_PATH),
        ours: yield* blobAt(pins.baseSha, CONFLICT_PATH),
        theirs: yield* blobAt(pins.upstreamSha, CONFLICT_PATH),
      });
      const [noted, check, done, ...rest] = results.slice(items.length);
      assert.deepStrictEqual(noted, { _tag: "noted", count: 1 });
      assert.ok(check?._tag === "check");
      assert.strictEqual(check.check.state, "failed");
      assert.deepStrictEqual(
        check.check.findings?.map((finding) => finding.path),
        [".github/workflows/deploy.yml"],
      );
      assert.deepStrictEqual([done, ...rest], [{ _tag: "done", files: 5 }]);

      assert.strictEqual((yield* folderState(repository)).mergeHead, pins.upstreamSha);
      assert.strictEqual((yield* git(folder, ["rev-parse", "HEAD"])).trim(), pins.baseSha);
      const messageFile = (yield* git(folder, ["rev-parse", "--git-path", "MERGE_MSG"])).trim();
      assert.match(
        yield* fs.readFileString(messageFile),
        /^Merge tag 'v9\.9\.9' into sync\/upstream-v9\.9\.9\n/,
      );
      assert.deepStrictEqual(
        commands.filter((command) => !command.startsWith("git ")),
        ["pnpm install --offline --lockfile-only"],
      );
      assert.deepStrictEqual(
        commands.filter((command) => / (?:fetch|pull|switch|branch|worktree) /.test(command)),
        [],
      );
      // pnpm looks up the version the repository pins, and corepack downloads it, before --offline.
      assert.include(pnpmEnvironment, {
        HTTP_PROXY: "http://127.0.0.1:9",
        HTTPS_PROXY: "http://127.0.0.1:9",
        NO_PROXY: "",
        COREPACK_ENABLE_NETWORK: "0",
      });
      assert.isFalse(yield* fs.exists(hooksRan));
      // An empty hooks path is the root of the drive.
      assert.deepStrictEqual(
        commands.filter(
          (command) =>
            command.startsWith("git ") && !command.includes(" core.hooksPath=/dev/null "),
        ),
        [],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a release without open files is a success", () =>
    Effect.gen(function* () {
      const repository = yield* makeCleanRepository();

      const { results } = yield* runPrepare(repository, { pnpm: process.execPath });

      assert.deepStrictEqual(
        results.map((event) => (event._tag === "check" ? event.check.state : event)),
        [{ _tag: "noted", count: 0 }, "passed", { _tag: "done", files: 2 }],
      );
      assert.strictEqual(
        yield* git(repository.folder, ["show", `:${LOCKFILE_PATH}`]),
        `${LOCKFILE}# upstream\n`,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const killPoints: ReadonlyArray<{ readonly name: string; readonly killedAt: Killed }> = [
    { name: "while it stages", killedAt: (line) => line.includes("--index-info") },
    { name: "between staging and recording", killedAt: (line) => line.startsWith("pnpm ") },
  ];
  it.effect.each(killPoints)("killed $name, it goes on to the same result", ({ killedAt }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repository = yield* makeOpenRepository();
      const whole = yield* runPrepare(repository);
      const expected = yield* folderState(repository);
      yield* git(repository.folder, ["reset", "--hard"]);

      const killed = yield* runPrepare(repository, { killedAt });
      // A kill can also cut off the file the resolver was writing.
      yield* fs.writeFileString(path.join(repository.folder, "importer.ts"), "import {");
      const continued = yield* runPrepare(repository);

      assert.deepStrictEqual(killed.last, { _tag: "failed", code: "cancelled", lines: [] });
      assert.strictEqual(itemsIn(whole.results).length, 3);
      assert.deepStrictEqual(continued.results, whole.results);
      assert.deepStrictEqual(yield* folderState(repository), expected);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("killed while it writes the record, it goes on to the same files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const repository = yield* makeOpenRepository();
      const whole = yield* runPrepare(repository);
      const { record, ...expected } = yield* folderState(repository);
      yield* fs.writeFileString(yield* recordPathOf(repository), record.slice(0, 40));

      const continued = yield* runPrepare(repository);

      assert.deepStrictEqual(continued.results, whole.results);
      const { record: _record, ...state } = yield* folderState(repository);
      assert.deepStrictEqual(state, expected);
      // The finished record is readable again, so a next run changes nothing.
      const again = yield* runPrepare(repository);
      assert.deepStrictEqual(again.results, whole.results);
      assert.notInclude(again.commands.join("\n"), "pnpm");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a conflict in a file the fork renamed names the contents of all three sides", () =>
    Effect.gen(function* () {
      const repository = yield* makeRepository({
        base: { "old.txt": TEXT },
        upstream: { "old.txt": TEXT.replace("one", "one-upstream") },
        fork: { "old.txt": null, "new.txt": TEXT.replace("one", "one-fork") },
      });
      const { folder, pins } = repository;
      const blobAt = (object: string) =>
        git(folder, ["rev-parse", object]).pipe(Effect.map((text) => text.trim()));
      const inputs = {
        base: yield* blobAt(`${pins.mergeBaseSha}:old.txt`),
        ours: yield* blobAt(`${pins.baseSha}:new.txt`),
        theirs: yield* blobAt(`${pins.upstreamSha}:old.txt`),
      };

      yield* runPrepare(repository, { killedAt: (line) => line.startsWith("pnpm ") });
      const continued = yield* runPrepare(repository);
      const again = yield* runPrepare(repository);

      for (const { results } of [continued, again]) {
        const item = itemsIn(results).find((entry) => entry.path === "new.txt");
        assert.deepStrictEqual(item?.inputs, inputs);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("reads a renamed file's old contents at the registry's rename similarity", () =>
    Effect.gen(function* () {
      const [oldName, newName] = ["before.txt", "after.txt"];
      const linesOf = (side: string, from: number, to: number) =>
        Array.from(
          { length: to - from },
          (_, index) => `${side} line number ${from + index}\n`,
        ).join("");
      const original = linesOf("base", 0, 10);
      const repository = yield* makeRepository({
        base: { [oldName]: original },
        // Three of ten lines stay: a rename at 20 percent, two different files at 50.
        upstream: { [oldName]: null, [newName]: linesOf("base", 0, 3) + linesOf("new!", 3, 10) },
        fork: { [oldName]: original.replace("number 1", "of the fork 1") },
        registry: { renameSimilarity: 20 },
      });
      const { folder, pins } = repository;
      const blobAt = (object: string) =>
        git(folder, ["rev-parse", object]).pipe(Effect.map((text) => text.trim()));

      const { results } = yield* runPrepare(repository, { pnpm: process.execPath });

      const item = results.flatMap((event) =>
        event._tag === "item" && event.item.path === newName ? [event.item] : [],
      )[0];
      assert.deepStrictEqual(item?.inputs, {
        base: yield* blobAt(`${pins.mergeBaseSha}:${oldName}`),
        ours: yield* blobAt(`${pins.baseSha}:${oldName}`),
        theirs: yield* blobAt(`${pins.upstreamSha}:${newName}`),
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("merges a path longer than Windows allows by default", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repository = yield* makeRepository({
        base: { "shared.txt": TEXT },
        upstream: { [LONG_NAME]: "upstream\n" },
        fork: { "fork.txt": "fork\n" },
      });

      const { last } = yield* runPrepare(repository, { pnpm: process.execPath });

      assert.deepStrictEqual(last, { _tag: "done", files: 2 });
      assert.strictEqual(
        yield* fs.readFileString(path.join(repository.folder, LONG_NAME)),
        "upstream\n",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a finished run lists the same files again and leaves later edits alone", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repository = yield* makeOpenRepository();
      const first = yield* runPrepare(repository);
      yield* fs.writeFileString(path.join(repository.folder, CONFLICT_PATH), "by hand\n");
      yield* git(repository.folder, ["add", CONFLICT_PATH]);
      const edited = yield* folderState(repository);

      const second = yield* runPrepare(repository);

      assert.deepStrictEqual(second.results, first.results);
      assert.deepStrictEqual(yield* folderState(repository), edited);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a merge git refuses keeps git's fatal line", () =>
    Effect.gen(function* () {
      const repository = yield* makeCleanRepository();
      const { folder, pins } = repository;
      const unrelated = (yield* git(folder, [
        "commit-tree",
        `${pins.upstreamSha}^{tree}`,
        "-m",
        "unrelated",
      ])).trim();

      const { last } = yield* runPrepare(repository, {
        args: pinArguments({ ...pins, upstreamSha: unrelated }),
      });

      assert.deepStrictEqual(last, {
        _tag: "failed",
        code: "git",
        lines: ["fatal: refusing to merge unrelated histories"],
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses incomplete pins and a folder in any other state, and merges nothing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repository = yield* makeCleanRepository();
      const { folder, pins } = repository;
      const refusal = Effect.fn("prepare.test.refusal")(function* (args?: ReadonlyArray<string>) {
        const { last } = yield* runPrepare(repository, args === undefined ? {} : { args });
        assert.ok(last?._tag === "failed");
        return last.lines;
      });

      const incomplete = [
        "Pass --base-sha, --upstream-sha and --merge-base-sha together, each a full commit SHA.",
      ];
      assert.deepStrictEqual(yield* refusal(["--base-sha", pins.baseSha]), incomplete);
      assert.deepStrictEqual(
        yield* refusal(pinArguments({ ...pins, upstreamSha: "release" })),
        incomplete,
      );
      assert.deepStrictEqual(
        yield* refusal(pinArguments({ ...pins, baseSha: pins.mergeBaseSha })),
        ["The merge folder is not at the commit this merge started from."],
      );
      const stray = path.join(folder, "stray.txt");
      yield* fs.writeFileString(stray, "stray\n");
      assert.deepStrictEqual(yield* refusal(), [
        "The working tree must be clean before prepare:",
        "?? stray.txt",
      ]);
      yield* fs.remove(stray);
      const pending = yield* runGit(folder, ["rev-parse", "--verify", "MERGE_HEAD"]);
      assert.notStrictEqual(pending.exitCode, 0);

      const other = (yield* git(folder, [
        "commit-tree",
        `${pins.upstreamSha}^{tree}`,
        "-p",
        pins.mergeBaseSha,
        "-m",
        "other",
      ])).trim();
      yield* runGit(folder, ["merge", "--no-commit", "--no-ff", other]);
      assert.deepStrictEqual(yield* refusal(), [
        "The merge folder is merging something other than this release.",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
