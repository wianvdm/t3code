import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { SEAM_REGISTRY_PATH, type SeamRegistry, serializeRegistry } from "../seamRegistry.ts";
import { upstreamSyncCommand } from "./cli.ts";
import { EXPECTED_REMOTES, git, upstreamReleaseRef } from "./core.ts";
import { ScriptOutput } from "./events.ts";
import { finishUpstreamSync } from "./finish.ts";
import { verifyUpstreamSync } from "./verify.ts";

const TAG = "v9.9.9";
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

const commitFile = Effect.fn("finish.test.commitFile")(function* (
  cwd: string,
  file: { readonly name: string; readonly text: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = path.join(cwd, file.name);
  yield* fs.makeDirectory(path.dirname(target), { recursive: true });
  yield* fs.writeFileString(target, file.text);
  yield* git(cwd, ["add", "--all"]);
  yield* git(cwd, ["commit", "--message", file.name]);
  return (yield* git(cwd, ["rev-parse", "HEAD"])).trim();
});

const makePendingMerge = Effect.fn("finish.test.makePendingMerge")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-sync-finish-" });
  yield* git(cwd, ["init", "--initial-branch=main"]);
  yield* fs.writeFileString(`${cwd}/.git/config`, REPOSITORY_CONFIG);
  const mergeBaseSha = yield* commitFile(cwd, { name: "shared.txt", text: "base\n" });
  yield* git(cwd, ["switch", "--create", "release"]);
  const upstreamSha = yield* commitFile(cwd, { name: "upstream.txt", text: "upstream\n" });
  yield* git(cwd, ["switch", "--create", "fork", mergeBaseSha]);
  const registry: SeamRegistry = {
    version: 2,
    upstreamRef: mergeBaseSha,
    features: {},
    files: {},
    siblings: [],
  };
  const baseSha = yield* commitFile(cwd, {
    name: SEAM_REGISTRY_PATH,
    text: serializeRegistry(registry),
  });
  yield* git(cwd, ["update-ref", upstreamReleaseRef(TAG), upstreamSha]);
  yield* git(cwd, ["merge", "--no-commit", "--no-ff", "release"]);
  return { cwd, baseSha, upstreamSha };
});

// Answers for gh, which no test reaches, and keeps the commands' text off the test output.
const offline = <A, E, R>(work: Effect.Effect<A, E, R>) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, (native) =>
    work.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          native.spawn(
            ChildProcess.isStandardCommand(command) && command.command === "gh"
              ? ChildProcess.make(process.execPath, ["-e", ""])
              : command,
          ),
        ),
      ),
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: () => {},
        error: () => {},
      }),
    ),
  );

const headOf = (cwd: string) => Effect.map(git(cwd, ["rev-parse", "HEAD"]), (text) => text.trim());

describe("upstream-sync finish", () => {
  it.live("adopts the commit of a run that was interrupted right after committing", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makePendingMerge();
      const options = { tag: TAG, cwd };
      yield* verifyUpstreamSync(options);
      yield* git(cwd, ["commit", "--no-edit"]);
      const committed = yield* headOf(cwd);

      yield* finishUpstreamSync(options);

      assert.strictEqual(yield* headOf(cwd), committed);
    }).pipe(offline, Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const decodeScriptEvent = Schema.decodeSync(Schema.fromJsonString(ScriptEvent));

type Merge = Effect.Success<ReturnType<typeof makePendingMerge>>;

const runScript = Effect.fn("finish.test.runScript")(function* (
  { cwd, baseSha, upstreamSha }: Merge,
  args: ReadonlyArray<string>,
) {
  const events: Array<ScriptEvent> = [];
  const [command = "", ...flags] = args;
  yield* Command.runWith(upstreamSyncCommand, { version: "0.0.0" })([
    command,
    ...flags,
    "--base-sha",
    baseSha,
    "--upstream-sha",
    upstreamSha,
    "--tag",
    TAG,
    "--cwd",
    cwd,
    "--events",
    "v2",
  ]).pipe(
    Effect.provideService(ScriptOutput, (line) =>
      Effect.sync(() => void events.push(decodeScriptEvent(line))),
    ),
    Effect.exit,
  );
  return {
    checks: events.flatMap((event) => (event._tag === "check" ? [event.check] : [])),
    commits: events.flatMap((event) => (event._tag === "committed" ? [event.sha] : [])),
  };
});

const stageFile = Effect.fn("finish.test.stageFile")(function* (cwd: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(path.join(cwd, name), `${name}\n`);
  yield* git(cwd, ["add", name]);
});

// Each grafts line is a commit and the parents git then pretends it has.
const writeGraft = Effect.fn("finish.test.writeGraft")(function* (
  cwd: string,
  line: ReadonlyArray<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(`${cwd}/.git/info`, { recursive: true });
  yield* fs.writeFileString(`${cwd}/.git/info/grafts`, `${line.join(" ")}\n`);
});

const parentsOf = (cwd: string) =>
  git(cwd, ["rev-list", "--parents", "-n", "1", "HEAD"]).pipe(
    Effect.map((text) => text.trim().split(" ").slice(1)),
  );

const statesOf = (checks: ReadonlyArray<{ readonly id: string; readonly state: string }>) =>
  checks.map((check) => [check.id, check.state]);

describe("upstream-sync finish on a committed merge", () => {
  it.live("keeps a commit with another tree and reports it once that tree is verified", () =>
    Effect.gen(function* () {
      const merge = yield* makePendingMerge();
      const { cwd } = merge;
      yield* runScript(merge, ["verify"]);
      yield* stageFile(cwd, "external.txt");
      yield* git(cwd, ["commit", "--no-edit"]);
      const external = yield* headOf(cwd);

      const refused = yield* runScript(merge, ["finish"]);
      assert.deepStrictEqual(statesOf(refused.checks), [["merge-state", "failed"]]);
      assert.include(refused.checks[0]!.findings[0]!.message, "the staged tree changed");
      assert.strictEqual(yield* headOf(cwd), external);

      yield* runScript(merge, ["verify"]);
      const adopted = yield* runScript(merge, ["finish"]);
      assert.deepStrictEqual(adopted.commits, [external]);
    }).pipe(offline, Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("amends a verified fix only when asked", () =>
    Effect.gen(function* () {
      const merge = yield* makePendingMerge();
      const { cwd, baseSha, upstreamSha } = merge;
      yield* runScript(merge, ["verify"]);
      yield* git(cwd, ["commit", "--no-edit"]);
      const committed = yield* headOf(cwd);
      yield* stageFile(cwd, "fix.txt");
      yield* runScript(merge, ["verify"]);
      const unasked = yield* runScript(merge, ["finish"]);
      assert.include(unasked.checks[0]!.findings[0]!.message, "--amend");
      assert.strictEqual(yield* headOf(cwd), committed);

      const amended = yield* runScript(merge, ["finish", "--amend"]);
      assert.deepStrictEqual(amended.commits, [yield* headOf(cwd)]);
      assert.deepStrictEqual(yield* parentsOf(cwd), [baseSha, upstreamSha]);
      assert.strictEqual((yield* git(cwd, ["show", "HEAD:fix.txt"])).trim(), "fix.txt");
    }).pipe(offline, Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("takes a commit that left MERGE_HEAD behind as committed, and no other MERGE_HEAD", () =>
    Effect.gen(function* () {
      const merge = yield* makePendingMerge();
      const { cwd, baseSha, upstreamSha } = merge;
      const fs = yield* FileSystem.FileSystem;
      const mergeHead = `${cwd}/.git/MERGE_HEAD`;
      yield* runScript(merge, ["verify"]);
      yield* git(cwd, ["commit", "--no-edit"]);
      const committed = yield* headOf(cwd);
      yield* fs.writeFileString(mergeHead, `${upstreamSha}\n`);

      const verified = yield* runScript(merge, ["verify", "--stage", "state"]);
      const finished = yield* runScript(merge, ["finish"]);

      assert.deepStrictEqual(statesOf(verified.checks), [
        ["merge-state", "passed"],
        ["seam-refresh", "passed"],
      ]);
      assert.deepStrictEqual(finished.commits, [committed]);
      // Removing it is the server's job: the script only adopts.
      assert.strictEqual(yield* fs.readFileString(mergeHead), `${upstreamSha}\n`);

      yield* fs.writeFileString(mergeHead, `${baseSha}\n`);
      const refused = yield* runScript(merge, ["verify", "--stage", "state"]);
      assert.deepStrictEqual(statesOf(refused.checks), [
        ["merge-state", "failed"],
        ["seam-refresh", "skipped"],
      ]);
    }).pipe(offline, Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("does not adopt the verified commit under a staged change that was not verified", () =>
    Effect.gen(function* () {
      const merge = yield* makePendingMerge();
      const { cwd } = merge;
      yield* runScript(merge, ["verify"]);
      yield* git(cwd, ["commit", "--no-edit"]);
      const committed = yield* headOf(cwd);
      yield* stageFile(cwd, "later.txt");

      const plain = yield* runScript(merge, ["finish"]);
      const amending = yield* runScript(merge, ["finish", "--amend"]);

      for (const refused of [plain, amending]) {
        assert.deepStrictEqual(statesOf(refused.checks), [["merge-state", "failed"]]);
        assert.include(refused.checks[0]!.findings[0]!.message, "the staged tree changed");
        assert.deepStrictEqual(refused.commits, []);
      }
      assert.strictEqual(yield* headOf(cwd), committed);
    }).pipe(offline, Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reads the parents of the commit itself, not of a replacement for it", () =>
    Effect.gen(function* () {
      const merge = yield* makePendingMerge();
      const { cwd, baseSha, upstreamSha } = merge;
      yield* runScript(merge, ["verify"]);
      const tree = (yield* git(cwd, ["write-tree"])).trim();
      const commitTree = (parents: ReadonlyArray<string>) =>
        git(cwd, [
          "commit-tree",
          tree,
          ...parents.flatMap((parent) => ["-p", parent]),
          "-m",
          "merge",
        ]).pipe(Effect.map((text) => text.trim()));
      const single = yield* commitTree([baseSha]);
      yield* git(cwd, ["update-ref", "HEAD", single]);
      yield* (yield* FileSystem.FileSystem).remove(`${cwd}/.git/MERGE_HEAD`);
      yield* git(cwd, ["replace", single, yield* commitTree([baseSha, upstreamSha])]);

      const finished = yield* runScript(merge, ["finish"]);

      assert.deepStrictEqual(statesOf(finished.checks), [["merge-state", "failed"]]);
      assert.deepStrictEqual(finished.commits, []);
    }).pipe(offline, Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reads the parents of the commit itself, not those of a grafts line", () =>
    Effect.gen(function* () {
      const merge = yield* makePendingMerge();
      const { cwd, baseSha, upstreamSha } = merge;
      yield* runScript(merge, ["verify"]);
      const tree = (yield* git(cwd, ["write-tree"])).trim();
      const single = (yield* git(cwd, ["commit-tree", tree, "-p", baseSha, "-m", "merge"])).trim();
      yield* git(cwd, ["update-ref", "HEAD", single]);
      yield* (yield* FileSystem.FileSystem).remove(`${cwd}/.git/MERGE_HEAD`);
      yield* writeGraft(cwd, [single, baseSha, upstreamSha]);

      const finished = yield* runScript(merge, ["finish"]);

      assert.deepStrictEqual(statesOf(finished.checks), [["merge-state", "failed"]]);
      assert.deepStrictEqual(finished.commits, []);
    }).pipe(offline, Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("takes no parent from a line that an encoding smuggled into the header", () =>
    Effect.gen(function* () {
      const merge = yield* makePendingMerge();
      const { cwd, baseSha, upstreamSha } = merge;
      yield* runScript(merge, ["verify"]);
      yield* (yield* FileSystem.FileSystem).remove(`${cwd}/.git/MERGE_HEAD`);
      const encoding = `i18n.commitEncoding=UTF-8\nparent ${upstreamSha}`;
      yield* git(cwd, ["-c", encoding, "commit", "--message", "ordinary"]);
      const raw = yield* git(cwd, ["cat-file", "commit", "HEAD"]);
      assert.include(raw, `parent ${upstreamSha}\n`);
      assert.deepStrictEqual(yield* parentsOf(cwd), [baseSha]);

      const finished = yield* runScript(merge, ["finish"]);

      assert.deepStrictEqual(statesOf(finished.checks), [["merge-state", "failed"]]);
      assert.deepStrictEqual(finished.commits, []);
    }).pipe(offline, Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("amends with the commit's own parents under a grafts line", () =>
    Effect.gen(function* () {
      const merge = yield* makePendingMerge();
      const { cwd, baseSha, upstreamSha } = merge;
      yield* runScript(merge, ["verify"]);
      yield* git(cwd, ["commit", "--no-edit"]);
      yield* writeGraft(cwd, [yield* headOf(cwd), baseSha]);
      yield* stageFile(cwd, "fix.txt");
      yield* runScript(merge, ["verify"]);

      const amended = yield* runScript(merge, ["finish", "--amend"]);

      assert.deepStrictEqual(amended.commits, [yield* headOf(cwd)]);
      const raw = yield* git(cwd, ["cat-file", "commit", "HEAD"]);
      assert.include(raw, `parent ${baseSha}\nparent ${upstreamSha}\n`);
    }).pipe(offline, Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("changes nothing when HEAD is neither the merge nor its base", () =>
    Effect.gen(function* () {
      const merge = yield* makePendingMerge();
      const { cwd } = merge;
      yield* git(cwd, ["commit", "--no-edit"]);
      yield* git(cwd, ["commit", "--allow-empty", "--message", "on top"]);
      const head = yield* headOf(cwd);

      const verified = yield* runScript(merge, ["verify", "--stage", "state"]);
      const finished = yield* runScript(merge, ["finish", "--amend"]);

      assert.deepStrictEqual(statesOf(verified.checks), [
        ["merge-state", "failed"],
        ["seam-refresh", "skipped"],
      ]);
      assert.deepStrictEqual(statesOf(finished.checks), [["merge-state", "failed"]]);
      assert.strictEqual(yield* headOf(cwd), head);
      assert.strictEqual((yield* git(cwd, ["status", "--porcelain"])).trim(), "");
    }).pipe(offline, Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
