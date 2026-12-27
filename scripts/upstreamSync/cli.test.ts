import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { Command } from "effect/cli";
import { ChildProcessSpawner } from "effect/process";

import { upstreamSyncCommand } from "./cli.ts";
import { git, runProcess, upstreamReleaseRef } from "./core.ts";
import { IsV2Run, runGate, ScriptEvent, ScriptOutput } from "./events.ts";

const TAG = "v9.9.9";
const ENTRY_PATH = ["..", "upstream-sync.ts"] as const;
const ABSENT_PACKAGE = "t3-absent";

const failedProcess = (output: { readonly stdout?: string; readonly stderr?: string }) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(1)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(1) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.make(new TextEncoder().encode(output.stdout ?? "")),
    stderr: Stream.make(new TextEncoder().encode(output.stderr ?? "")),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const decodeScriptEvent = Schema.decodeSync(Schema.fromJsonString(ScriptEvent));

const eventsOf = (stdout: string) => {
  assert.isTrue(stdout.endsWith("\n"), `stdout does not end in a line: ${stdout}`);
  return stdout
    .slice(0, -1)
    .split("\n")
    .map((line) => decodeScriptEvent(line));
};

const runEntry = Effect.fn("cli.test.runEntry")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const path = yield* Path.Path;
  const entry = path.join(import.meta.dirname, ...ENTRY_PATH);
  return yield* runProcess(cwd, { command: process.execPath, args: [entry, ...args] });
});

const commitFile = Effect.fn("cli.test.commitFile")(function* (
  cwd: string,
  file: { readonly name: string; readonly text: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(path.join(cwd, file.name), file.text);
  yield* git(cwd, ["add", file.name]);
  yield* git(cwd, ["commit", "--message", file.name]);
  return (yield* git(cwd, ["rev-parse", "HEAD"])).trim();
});

const makeRepository = Effect.fn("cli.test.makeRepository")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-sync-cli-" });
  yield* git(cwd, ["init", "--initial-branch=main"]);
  yield* git(cwd, ["config", "user.name", "Test"]);
  yield* git(cwd, ["config", "user.email", "test@example.invalid"]);
  yield* git(cwd, ["config", "commit.gpgsign", "false"]);
  yield* git(cwd, ["config", "core.autocrlf", "false"]);
  return cwd;
});

describe("upstream-sync --events v2", () => {
  it.effect("a git failure ends with one failed line holding git's fatal: text", () =>
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      yield* commitFile(cwd, { name: "fork.txt", text: "fork\n" });
      yield* git(cwd, ["switch", "--orphan", "release"]);
      yield* commitFile(cwd, { name: "release.txt", text: "release\n" });
      yield* git(cwd, ["update-ref", upstreamReleaseRef(TAG), "HEAD"]);

      const run = yield* runEntry(cwd, [
        "trial",
        "--tag",
        TAG,
        "--base-ref",
        "main",
        "--events",
        "v2",
      ]);

      assert.notStrictEqual(run.exitCode, 0);
      assert.deepStrictEqual(eventsOf(run.stdout), [
        {
          _tag: "failed",
          code: "git",
          lines: ["fatal: refusing to merge unrelated histories"],
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a git failure wrapped by the command keeps code git", () =>
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      yield* commitFile(cwd, {
        name: "package.json",
        text: `{"name":"probe","version":"1.0.0"}\n`,
      });

      const run = yield* runEntry(cwd, ["rebuild", "--target-ref", "main", "--events", "v2"]);

      assert.notStrictEqual(run.exitCode, 0);
      const [failed, ...rest] = eventsOf(run.stdout);
      assert.ok(failed?._tag === "failed");
      assert.strictEqual(failed.code, "git");
      assert.strictEqual(failed.lines.length, 1);
      assert.match(failed.lines[0]!, /^fatal: path 'plusplus\/seams\.json' /);
      assert.deepStrictEqual(rest, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a successful trial ends with trial then done", () =>
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      yield* commitFile(cwd, { name: "shared.txt", text: "base\n" });
      yield* git(cwd, ["switch", "--create", "release"]);
      yield* commitFile(cwd, { name: "shared.txt", text: "release\n" });
      const upstreamSha = yield* commitFile(cwd, { name: "added.txt", text: "added\n" });
      yield* git(cwd, ["update-ref", upstreamReleaseRef(TAG), "HEAD"]);
      yield* git(cwd, ["switch", "main"]);
      const baseSha = yield* commitFile(cwd, { name: "shared.txt", text: "fork\n" });

      const run = yield* runEntry(cwd, [
        "trial",
        "--tag",
        TAG,
        "--base-ref",
        "main",
        "--events",
        "v2",
      ]);

      assert.strictEqual(run.exitCode, 0, run.stderr);
      const [trial, ...rest] = eventsOf(run.stdout);
      assert.ok(trial?._tag === "trial");
      const { durationMs, ...facts } = trial;
      assert.isAtLeast(durationMs, 0);
      assert.deepStrictEqual(facts, {
        _tag: "trial",
        baseSha,
        upstreamSha,
        commits: 2,
        filesChanged: 2,
        filesBoth: 1,
        estimate: 1,
      });
      assert.deepStrictEqual(rest, [{ _tag: "done" }]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a rebuild failure reports its reasons", () =>
    Effect.gen(function* () {
      const cwd = yield* makeRepository();
      yield* commitFile(cwd, {
        name: "package.json",
        text: `{"name":"probe","version":"1.0.0","dependencies":{"${ABSENT_PACKAGE}":"1.0.0"}}\n`,
      });

      const run = yield* runEntry(cwd, ["rebuild", "--target-ref", "main", "--events", "v2"]);

      assert.notStrictEqual(run.exitCode, 0);
      assert.deepStrictEqual(eventsOf(run.stdout), [
        {
          _tag: "failed",
          code: "tool",
          lines: [
            `Make these packages available in pnpm's offline store, then Re-run: ${ABSENT_PACKAGE}@1.0.0`,
          ],
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a command's console output off stdout", () =>
    Effect.gen(function* () {
      const cwd = yield* makeRepository();

      const run = yield* runEntry(cwd, ["resolve-outcome", "--events", "v2"]);

      assert.notStrictEqual(run.exitCode, 0);
      const [failed, ...rest] = eventsOf(run.stdout);
      assert.ok(failed?._tag === "failed");
      assert.strictEqual(failed.code, "tool");
      assert.match(failed.lines.join("\n"), /^Dry-run outcome: /);
      assert.deepStrictEqual(rest, []);
      assert.include(run.stderr, '"outcome"');
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  const runWithSpawner = (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) => {
    const lines: Array<string> = [];
    const run = Command.runWith(upstreamSyncCommand, { version: "0.0.0" })([
      "rebuild",
      "--target-ref",
      "main",
      "--events",
      "v2",
    ]).pipe(
      Effect.provideService(ScriptOutput, (line) => Effect.sync(() => void lines.push(line))),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    return { run, lines };
  };

  it.effect("an interrupted run ends with failed, code cancelled", () =>
    Effect.gen(function* () {
      const spawned = yield* Deferred.make<void>();
      const { run, lines } = runWithSpawner(
        ChildProcessSpawner.make(() =>
          Deferred.succeed(spawned, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      );
      const fiber = yield* Effect.forkChild(run);
      yield* Deferred.await(spawned);

      yield* Fiber.interrupt(fiber);

      assert.deepStrictEqual(
        lines.map((line) => decodeScriptEvent(line)),
        [{ _tag: "failed", code: "cancelled", lines: [] }],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("a defect ends with failed, code tool", () =>
    Effect.gen(function* () {
      const { run, lines } = runWithSpawner(
        ChildProcessSpawner.make(() => Effect.die(new Error("first line\nsecond line"))),
      );

      yield* Effect.exit(run);

      assert.deepStrictEqual(
        lines.map((line) => decodeScriptEvent(line)),
        [{ _tag: "failed", code: "tool", lines: ["first line", "second line"] }],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  const failedGitLines = (output: Parameters<typeof failedProcess>[0]) =>
    Effect.gen(function* () {
      const { run, lines } = runWithSpawner(
        ChildProcessSpawner.make(() => Effect.succeed(failedProcess(output))),
      );

      yield* Effect.exit(run);

      const [failed, ...rest] = lines.map((line) => decodeScriptEvent(line));
      assert.ok(failed?._tag === "failed");
      assert.strictEqual(failed.code, "git");
      assert.deepStrictEqual(rest, []);
      return failed.lines;
    }).pipe(Effect.provide(NodeServices.layer));

  it.effect("a git failure with only stdout text keeps that text", () =>
    Effect.gen(function* () {
      const lines = yield* failedGitLines({ stdout: "merge stopped\n" });

      assert.deepStrictEqual(lines, ["merge stopped"]);
    }),
  );

  it.effect("a git failure without output reports the command and its exit code", () =>
    Effect.gen(function* () {
      const lines = yield* failedGitLines({});

      assert.strictEqual(lines.length, 1);
      assert.match(lines[0]!, /^git .+ exited with code 1$/);
    }),
  );

  it.effect("keeps the indented lines under a git error: line", () =>
    Effect.gen(function* () {
      const lines = yield* failedGitLines({
        stderr:
          "error: Your local changes would be overwritten:\n\ta.txt\n\tb.txt\nPlease commit them.\n",
      });

      assert.deepStrictEqual(lines, [
        "error: Your local changes would be overwritten:",
        "\ta.txt",
        "\tb.txt",
      ]);
    }),
  );

  it.effect("a warning on stderr does not hide git's stdout", () =>
    Effect.gen(function* () {
      const lines = yield* failedGitLines({
        stderr: "warning: inexact rename detection was skipped\n",
        stdout: "CONFLICT (content): Merge conflict in a.txt\n",
      });

      assert.deepStrictEqual(lines, [
        "warning: inexact rename detection was skipped",
        "CONFLICT (content): Merge conflict in a.txt",
      ]);
    }),
  );

  const failedByDefect = (message: string) =>
    Effect.gen(function* () {
      const { run, lines } = runWithSpawner(
        ChildProcessSpawner.make(() => Effect.die(new Error(message))),
      );

      yield* Effect.exit(run);

      const [failed, ...rest] = lines.map((line) => decodeScriptEvent(line));
      assert.ok(failed?._tag === "failed");
      assert.deepStrictEqual(rest, []);
      return { code: failed.code, lines: failed.lines };
    }).pipe(Effect.provide(NodeServices.layer));

  it.effect("a git failure behind a prefix keeps code git and drops the prefix", () =>
    Effect.gen(function* () {
      const scan = yield* failedByDefect(
        "identity-scan: git grep -I exited with code 128: fatal: bad revision",
      );
      const merge = yield* failedByDefect(
        "The clean merge of v9.9.9 failed integrity verification: git diff exited with code 1.",
      );

      assert.deepStrictEqual(scan, { code: "git", lines: ["fatal: bad revision"] });
      assert.deepStrictEqual(merge, { code: "git", lines: ["git diff exited with code 1"] });
    }),
  );

  it.effect("a sentence that mentions a git exit code stays tool", () =>
    Effect.gen(function* () {
      const message = "Retry: the log says git status exited with code 1: see above";

      const failed = yield* failedByDefect(message);

      assert.deepStrictEqual(failed, { code: "tool", lines: [message] });
    }),
  );

  it.effect("a failure of 130 unmerged files lists all of them", () =>
    Effect.gen(function* () {
      const unmerged = Array.from({ length: 130 }, (_, index) => `packages/unmerged/${index}.ts`);
      const reported = ["Unmerged files remain:", ...unmerged];

      const failed = yield* failedByDefect(reported.join("\n"));

      assert.deepStrictEqual(failed, { code: "tool", lines: reported });
    }),
  );

  it.effect("cuts a report above 1 MiB, keeping the first and the last lines", () =>
    Effect.gen(function* () {
      const reported = Array.from(
        { length: 500 },
        (_, index) => `fatal: ${index} ${"x".repeat(3_000)}`,
      );

      const lines = yield* failedGitLines({ stderr: reported.join("\n") });

      assert.strictEqual(lines.length, 101);
      assert.strictEqual(lines[50], "[400 lines omitted]");
      assert.match(lines[0]!, /^fatal: 0 x+ \[\d+ characters omitted\] x+$/);
      assert.match(lines[100]!, /^fatal: 499 x/);
    }),
  );

  it.effect("bounds the length of a failed line, keeping its start and end", () =>
    Effect.gen(function* () {
      const middle = "x".repeat(5_000_000);

      const lines = yield* failedGitLines({ stderr: `fatal: start ${middle} end` });

      assert.strictEqual(lines.length, 1);
      assert.isAtMost(lines[0]!.length, 2_100);
      assert.match(lines[0]!, /^fatal: start x+ \[\d+ characters omitted\] x+ end$/);
    }),
  );

  it.effect("reports a gate as progress before running it", () =>
    Effect.gen(function* () {
      const written: Array<string> = [];
      const record = (text: string) => Effect.sync(() => void written.push(text));

      yield* runGate({}, "identity-scan", record("checked")).pipe(
        Effect.provideService(ScriptOutput, record),
        Effect.provideService(IsV2Run, true),
      );

      assert.deepStrictEqual(written, ['{"_tag":"progress","label":"identity-scan"}', "checked"]);
    }),
  );
});
