import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { Check } from "@t3tools/contracts/plusplus/upstreamMerge";
import { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  SEAM_REGISTRY_PATH,
  type SeamRegistry,
  serializeRegistry,
  SYNC_HISTORY_PATH,
  SYNC_STATS_PATH,
} from "../seamRegistry.ts";
import { upstreamSyncCommand } from "./cli.ts";
import { EXPECTED_REMOTES, git, UPSTREAM_URL, upstreamReleaseRef } from "./core.ts";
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
const PASSING_OVERLAY_SCRIPT = "process.exit(0);\n";
const FAILING_OVERLAY_SCRIPT =
  'console.error("apps/web: overlay key is stale");\nprocess.exit(1);\n';
const LEAK_PATH = "docs/upstream-link.md";
const LEAK_LINE = `${"Download every release from the upstream project page. ".repeat(3)}${UPSTREAM_URL.replace(/\.git$/, "")}`;
const UNKNOWN_TABLE = "orchestration_v2_projection_unknown_to_the_fork";
const RELEASE_COMMAND = `gh workflow disable release.yml -R ${EXPECTED_REMOTES.origin}`;

type Files = Readonly<Record<string, string>>;

interface MergeSides {
  readonly upstream?: Files;
  readonly fork?: Files;
  readonly workflows?: SeamRegistry["workflows"];
}

const writeFiles = Effect.fn("verify.test.writeFiles")(function* (cwd: string, files: Files) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [name, text] of Object.entries(files)) {
    const target = path.join(cwd, name);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, text);
  }
});

const commitFiles = Effect.fn("verify.test.commitFiles")(function* (cwd: string, files: Files) {
  yield* writeFiles(cwd, files);
  yield* git(cwd, ["add", "--all"]);
  yield* git(cwd, ["commit", "--message", "change"]);
  return (yield* git(cwd, ["rev-parse", "HEAD"])).trim();
});

// A pending merge of an upstream release into a fork that carries its own files only.
const makePendingMerge = Effect.fn("verify.test.makePendingMerge")(function* (sides: MergeSides) {
  const fs = yield* FileSystem.FileSystem;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-sync-verify-" });
  yield* git(cwd, ["init", "--initial-branch=main"]);
  yield* fs.writeFileString(`${cwd}/.git/config`, REPOSITORY_CONFIG);
  const mergeBaseSha = yield* commitFiles(cwd, { "shared.txt": "base\n" });
  yield* git(cwd, ["switch", "--create", "release"]);
  const upstreamSha = yield* commitFiles(cwd, { "upstream.txt": "upstream\n", ...sides.upstream });
  yield* git(cwd, ["switch", "--create", "fork", mergeBaseSha]);
  const registry: SeamRegistry = {
    version: 2,
    upstreamRef: mergeBaseSha,
    features: {},
    files: {},
    siblings: [],
    ...(sides.workflows === undefined ? {} : { workflows: sides.workflows }),
  };
  const baseSha = yield* commitFiles(cwd, {
    [SEAM_REGISTRY_PATH]: serializeRegistry(registry),
    "fork.txt": "fork\n",
    "scripts/plusplus-i18n.ts": PASSING_OVERLAY_SCRIPT,
    ...sides.fork,
  });
  yield* git(cwd, ["update-ref", upstreamReleaseRef(TAG), upstreamSha]);
  yield* git(cwd, ["merge", "--no-commit", "--no-ff", "release"]);
  return { cwd, baseSha, upstreamSha };
});

// Stands in for gh, which no test reaches.
const fakeGh = Effect.fn("verify.test.fakeGh")(function* (executable: string, script: string) {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  return ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command) || command.command !== "gh") {
      return native.spawn(command);
    }
    return native.spawn(ChildProcess.make(executable, ["-e", script], { extendEnv: true }));
  });
});

const fakeForge = (listing: string) =>
  fakeGh(process.execPath, `process.stdout.write(${JSON.stringify(listing)})`);

const failingForge = (exitCode: number, stderr: string) =>
  fakeGh(
    process.execPath,
    `process.stderr.write(${JSON.stringify(stderr)}); process.exitCode = ${exitCode};`,
  );

const decodeScriptEvent = Schema.decodeSync(Schema.fromJsonString(ScriptEvent));

const runVerify = Effect.fn("verify.test.runVerify")(function* (
  cwd: string,
  args: ReadonlyArray<string> = [],
  forge: ReturnType<typeof fakeGh> = fakeForge(""),
) {
  const events: Array<ScriptEvent> = [];
  const exit = yield* Command.runWith(upstreamSyncCommand, { version: "0.0.0" })([
    "verify",
    "--tag",
    TAG,
    "--cwd",
    cwd,
    "--events",
    "v2",
    ...args,
  ]).pipe(
    Effect.provideService(ScriptOutput, (line) =>
      Effect.sync(() => void events.push(decodeScriptEvent(line))),
    ),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, yield* forge),
    Effect.provideService(Console.Console, { ...globalThis.console, error: () => {} }),
    Effect.exit,
  );
  const checks = events.flatMap((event) => (event._tag === "check" ? [event.check] : []));
  return { exit, events, checks };
});

// Gates run side by side, so their events arrive in the order they end.
const byId = (checks: ReadonlyArray<Check>) => checks.toSorted((a, b) => a.id.localeCompare(b.id));

const checkOf = (checks: ReadonlyArray<Check>, id: string): Check => {
  const check = checks.find((candidate) => candidate.id === id);
  assert.ok(check !== undefined, `no ${id} check among ${checks.map((entry) => entry.id)}`);
  return check;
};

const leakingMerge = {
  upstream: {
    [LEAK_PATH]: `# Releases\n${LEAK_LINE}\n`,
    "apps/server/src/persistence/Migrations/001_Tables.ts": `CREATE TABLE ${UNKNOWN_TABLE} (id TEXT);\n`,
  },
  fork: { "scripts/plusplus-i18n.ts": FAILING_OVERLAY_SCRIPT },
};

describe("upstream-sync verify --events v2", () => {
  it.live("reports three broken independent gates in one pass", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makePendingMerge(leakingMerge);

      const run = yield* runVerify(cwd);

      const failed = byId(run.checks).filter((check) => check.state === "failed");
      assert.deepStrictEqual(
        failed.map((check) => [check.id, check.findings.length > 0]),
        [
          ["i18n-overlay", true],
          ["identity-scan", true],
          ["projection-table-set", true],
        ],
      );
      assert.strictEqual(checkOf(run.checks, "lockfile-scope").state, "passed");
      assert.deepStrictEqual(run.events.at(-1), { _tag: "done" });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps path, line and the whole text of a long failure", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makePendingMerge(leakingMerge);

      const run = yield* runVerify(cwd);

      const [finding] = checkOf(run.checks, "identity-scan").findings;
      assert.ok(finding !== undefined);
      assert.strictEqual(finding.path, LEAK_PATH);
      assert.strictEqual(finding.line, 2);
      assert.isAbove(finding.message.length, 300);
      assert.include(finding.message, "identityAllowList");
      assert.include(finding.message, SEAM_REGISTRY_PATH);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("passes with the command to run for a workflow GitHub does not know yet", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makePendingMerge({
        workflows: { disabled: ["release.yml"], allowed: [] },
      });

      const run = yield* runVerify(cwd);

      const check = checkOf(run.checks, "workflow-forge");
      assert.strictEqual(check.state, "passed");
      const [finding, ...rest] = check.findings;
      assert.ok(finding !== undefined);
      assert.deepStrictEqual(rest, []);
      assert.strictEqual(finding.userOnly, true);
      assert.deepStrictEqual(finding.commands, [RELEASE_COMMAND]);
      assert.include(finding.message, "after the first push");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

// Installed older apps read these lines, so their bytes must not move.
const PASSED_VERIFY_LINES = [
  ...[
    "projection-table-set",
    "replay-identity",
    "workflow",
    "identity-scan",
    "lockfile-scope",
    "i18n-overlay",
    "workflow-forge",
  ].map((gate) => `{"_tag":"gateResult","gate":"${gate}","status":"passed"}`),
  '{"_tag":"syncReady"}',
];

const runJsonl = Effect.fn("verify.test.runJsonl")(function* (
  operation: typeof verifyUpstreamSync | typeof finishUpstreamSync,
  cwd: string,
  forge: ReturnType<typeof fakeGh> = fakeForge(""),
) {
  const lines: Array<string> = [];
  yield* operation({ tag: TAG, cwd, events: "jsonl" }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, yield* forge),
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: (...args: ReadonlyArray<unknown>) => void lines.push(args.join(" ")),
      error: () => {},
    }),
    Effect.exit,
  );
  return lines;
});

const SIGN_IN_COMMANDS = ["gh auth login", "gh auth status"];
const SIGN_IN_ADVICE = /gh auth login|GH_TOKEN/;
const decodeGateStop = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      detail: Schema.String,
      action: Schema.Struct({ commands: Schema.Array(Schema.String) }),
    }),
  ),
);

// The finding the page shows and the stop older apps read, for one unreadable GitHub.
const readForgeFailure = Effect.fn("verify.test.readForgeFailure")(function* (
  forge: ReturnType<typeof fakeGh>,
) {
  const { cwd } = yield* makePendingMerge({});
  const lines = yield* runJsonl(verifyUpstreamSync, cwd, forge);
  const run = yield* runVerify(cwd, [], forge);
  const check = checkOf(run.checks, "workflow-forge");
  const [finding] = check.findings;
  assert.ok(finding !== undefined);
  const stopLine = lines.find((line) => line.includes('"gate":"workflow-forge"'));
  assert.ok(stopLine !== undefined);
  return { state: check.state, finding, stop: decodeGateStop(stopLine) };
});

describe("upstream-sync verify, GitHub unreadable", () => {
  it.live("does not ask for a sign-in after a network error", () =>
    Effect.gen(function* () {
      const detail = "error connecting to api.github.com";

      const { state, finding, stop } = yield* readForgeFailure(failingForge(1, detail));

      assert.strictEqual(state, "failed");
      assert.notMatch(finding.message, SIGN_IN_ADVICE);
      assert.notMatch(stop.detail, SIGN_IN_ADVICE);
      assert.include(finding.message, "Check the connection");
      assert.include(finding.message, detail);
      assert.include(stop.detail, detail);
      assert.strictEqual(finding.commands, undefined);
      assert.deepStrictEqual(stop.action.commands, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("says that gh could not be started", () =>
    Effect.gen(function* () {
      const missing = fakeGh("upstream-sync-no-such-gh", "");

      const { state, finding, stop } = yield* readForgeFailure(missing);

      assert.strictEqual(state, "failed");
      assert.notMatch(finding.message, SIGN_IN_ADVICE);
      assert.include(finding.message, "gh could not be started");
      assert.strictEqual(finding.commands, undefined);
      assert.deepStrictEqual(stop.action.commands, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    {
      name: "no login",
      exitCode: 4,
      stderr: "To get started with GitHub CLI, please run:  gh auth login",
    },
    { name: "a rejected token", exitCode: 1, stderr: "gh: Bad credentials (HTTP 401)" },
  ])("offers the sign-in commands for $name", ({ exitCode, stderr }) =>
    Effect.gen(function* () {
      const { state, finding, stop } = yield* readForgeFailure(failingForge(exitCode, stderr));

      assert.strictEqual(state, "failed");
      assert.deepStrictEqual(finding.commands, SIGN_IN_COMMANDS);
      assert.deepStrictEqual(stop.action.commands, SIGN_IN_COMMANDS);
      assert.include(finding.message, stderr);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("upstream-sync --events jsonl", () => {
  it.live("keeps the lines of a passing verify and finish", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makePendingMerge({});

      const verified = yield* runJsonl(verifyUpstreamSync, cwd);
      const finished = yield* runJsonl(finishUpstreamSync, cwd);

      assert.deepStrictEqual(verified, PASSED_VERIFY_LINES);
      assert.deepStrictEqual(finished, [
        '{"_tag":"gateResult","gate":"finish-state","status":"passed"}',
        '{"_tag":"gateResult","gate":"finish-commit","status":"passed"}',
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps the lines of a verify that stops at a gate", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makePendingMerge({
        fork: { "scripts/plusplus-i18n.ts": FAILING_OVERLAY_SCRIPT },
      });

      const verified = yield* runJsonl(verifyUpstreamSync, cwd);

      assert.deepStrictEqual(verified, [
        ...PASSED_VERIFY_LINES.slice(0, 5),
        `{"_tag":"gateResult","gate":"i18n-overlay","status":"failed","detail":"i18n overlay gate (halt ④): the merge of ${TAG} leaves the ++ i18n overlay out of step with the source."}`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("keeps the lines of a drifted finish", () =>
    Effect.gen(function* () {
      const drifted = yield* makePendingMerge({});
      yield* runJsonl(verifyUpstreamSync, drifted.cwd);
      const verifiedTree = (yield* git(drifted.cwd, ["write-tree"])).trim();
      yield* writeFiles(drifted.cwd, { "fork.txt": "revised\n" });
      yield* git(drifted.cwd, ["add", "fork.txt"]);

      const finished = yield* runJsonl(finishUpstreamSync, drifted.cwd);

      const stagedTree = (yield* git(drifted.cwd, ["write-tree"])).trim();
      assert.deepStrictEqual(finished, [
        `{"_tag":"gateResult","gate":"finish-state","status":"failed","detail":"The pending merge no longer matches the verified resolution: the staged tree changed from ${verifiedTree} to ${stagedTree}. Run verify --tag ${TAG} again before finish."}`,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const REFRESHED_PATHS = [SEAM_REGISTRY_PATH, SYNC_HISTORY_PATH, SYNC_STATS_PATH];
// The one stop an older app gets for unstaged registry edits, whatever else is untracked.
const UNSTAGED_REGISTRY_LINE = `{"_tag":"syncHalted","stops":[{"stop":4,"path":"${SEAM_REGISTRY_PATH}","reason":"Stage or revert this path, then Re-run: ${SEAM_REGISTRY_PATH}"}]}`;

describe("upstream-sync --events jsonl beside a repaired state", () => {
  it.live("refuses a seam refresh that was cut before `git add`", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makePendingMerge({});
      yield* runJsonl(verifyUpstreamSync, cwd);
      yield* git(cwd, ["reset", "--quiet", "HEAD", "--", ...REFRESHED_PATHS]);

      const verified = yield* runJsonl(verifyUpstreamSync, cwd);

      assert.deepStrictEqual(verified, [UNSTAGED_REGISTRY_LINE]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("stops at the unstaged registry before it lists an untracked history", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { cwd } = yield* makePendingMerge({});
      const registry = yield* fs.readFileString(`${cwd}/${SEAM_REGISTRY_PATH}`);
      yield* writeFiles(cwd, {
        [SEAM_REGISTRY_PATH]: `${registry}\n`,
        [SYNC_HISTORY_PATH]: '{"version":1,"syncs":[]}\n',
      });

      const verified = yield* runJsonl(verifyUpstreamSync, cwd);

      assert.deepStrictEqual(verified, [UNSTAGED_REGISTRY_LINE]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("finishes after a refresh that was undone since verify", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makePendingMerge({});
      yield* runJsonl(verifyUpstreamSync, cwd);
      yield* git(cwd, ["checkout", "--quiet", "HEAD", "--", SEAM_REGISTRY_PATH]);
      yield* git(cwd, ["rm", "--quiet", "--force", "--", SYNC_HISTORY_PATH, SYNC_STATS_PATH]);

      const finished = yield* runJsonl(finishUpstreamSync, cwd);

      assert.deepStrictEqual(finished, [
        '{"_tag":"gateResult","gate":"finish-state","status":"passed"}',
        '{"_tag":"gateResult","gate":"finish-commit","status":"passed"}',
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("says nothing about a commit it cannot adopt", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makePendingMerge({});
      yield* runJsonl(verifyUpstreamSync, cwd);
      yield* git(cwd, ["commit", "--no-edit"]);
      yield* writeFiles(cwd, { "later.txt": "later\n" });
      yield* git(cwd, ["add", "later.txt"]);
      const head = yield* git(cwd, ["rev-parse", "HEAD"]);

      const finished = yield* runJsonl(finishUpstreamSync, cwd);

      assert.deepStrictEqual(finished, []);
      assert.strictEqual(yield* git(cwd, ["rev-parse", "HEAD"]), head);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const RECORD_PATHS = {
  state: ".git/upstream-sync.state.json",
  verified: ".git/upstream-sync.verified.json",
};

describe("upstream-sync verify records", () => {
  it.live("trusts only a whole record of the same script version", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { cwd } = yield* makePendingMerge({});
      const gates = () => runVerify(cwd, ["--stage", "gates"]);
      const verifiedPath = path.join(cwd, RECORD_PATHS.verified);

      // A run killed between the stages leaves nothing that finish accepts.
      yield* runVerify(cwd, ["--stage", "state"]);
      assert.isFalse(yield* fs.exists(verifiedPath));

      const first = yield* gates();
      const saved = yield* gates();
      assert.deepStrictEqual(byId(saved.checks), byId(first.checks));

      const record = yield* fs.readFileString(verifiedPath);
      const legacy = record.replace(/"scriptVersion":"[^"]*",/, "");
      assert.notStrictEqual(legacy, record);
      for (const unusable of [legacy, record.slice(0, record.length / 2)]) {
        yield* fs.writeFileString(verifiedPath, unusable);
        const again = yield* gates();
        assert.notDeepEqual(byId(again.checks), byId(first.checks));
        assert.isTrue(again.checks.every((check) => check.state === "passed"));
      }

      yield* fs.writeFileString(path.join(cwd, RECORD_PATHS.state), "{");
      const unchecked = yield* gates();
      assert.deepStrictEqual(unchecked.checks, []);
      const last = unchecked.events.at(-1);
      assert.ok(last?._tag === "failed");
      assert.include(last.lines.join("\n"), "--stage state");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

// Holds the index lock over the first run of a git command and lets go before the next one.
const lockedOnce = Effect.fn("verify.test.lockedOnce")(function* (cwd: string, name: string) {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fs = yield* FileSystem.FileSystem;
  const lock = `${cwd}/.git/index.lock`;
  let attempts = 0;
  const spawner = ChildProcessSpawner.make((command) => {
    const isLocked = ChildProcess.isStandardCommand(command) && command.args.includes(name);
    if (!isLocked) return native.spawn(command);
    attempts += 1;
    const turn = attempts === 1 ? fs.writeFileString(lock, "") : fs.remove(lock, { force: true });
    return turn.pipe(Effect.orDie, Effect.andThen(native.spawn(command)));
  });
  return { spawner, attempts: () => attempts };
});

describe("upstream-sync verify recovery", () => {
  it.live("stages a seam refresh that was cut before `git add`, and no other edit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { cwd } = yield* makePendingMerge({});
      const stage = () => runVerify(cwd, ["--stage", "state"]);
      const refreshed = [SEAM_REGISTRY_PATH, SYNC_HISTORY_PATH, SYNC_STATS_PATH];
      // What a kill between writing the files and staging them leaves.
      const cut = () => git(cwd, ["reset", "--quiet", "HEAD", "--", ...refreshed]);
      yield* stage();
      const staged = (yield* git(cwd, ["write-tree"])).trim();
      yield* cut();
      const stats = yield* fs.readFileString(`${cwd}/${SYNC_STATS_PATH}`);
      yield* fs.writeFileString(`${cwd}/${SYNC_STATS_PATH}`, `${stats}\n`);

      const refused = yield* stage();
      yield* fs.writeFileString(`${cwd}/${SYNC_STATS_PATH}`, stats);
      const healed = yield* stage();

      const mergeState = checkOf(refused.checks, "merge-state");
      assert.strictEqual(mergeState.state, "failed");
      assert.deepStrictEqual(
        mergeState.findings.map((finding) => finding.path),
        [SYNC_STATS_PATH],
      );
      assert.deepStrictEqual(
        healed.checks.map((check) => check.state),
        ["passed", "passed"],
      );
      assert.strictEqual((yield* git(cwd, ["write-tree"])).trim(), staged);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("waits out an index lock that another git process holds for a moment", () =>
    Effect.gen(function* () {
      for (const name of ["write-tree", "add"]) {
        const { cwd } = yield* makePendingMerge({});
        const lock = yield* lockedOnce(cwd, name);

        const run = yield* runVerify(cwd, ["--stage", "state"]).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, lock.spawner),
        );

        assert.deepStrictEqual(
          run.checks.map((check) => check.state),
          ["passed", "passed"],
        );
        assert.isAbove(lock.attempts(), 1);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("names an index lock that stays and leaves it in place", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { cwd } = yield* makePendingMerge({});
      yield* fs.writeFileString(`${cwd}/.git/index.lock`, "");

      const run = yield* runVerify(cwd, ["--stage", "state"]);

      const last = run.events.at(-1);
      assert.ok(last?._tag === "failed");
      assert.include(last.lines.join("\n"), "index.lock is held by another git process");
      assert.isTrue(yield* fs.exists(`${cwd}/.git/index.lock`));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("finds a conflict marker when the user's git colours everything", () =>
    Effect.gen(function* () {
      const { cwd } = yield* makePendingMerge({});
      yield* git(cwd, ["config", "color.ui", "always"]);
      yield* writeFiles(cwd, { "marked.txt": "<<<<<<< ours\n=======\n>>>>>>> theirs\n" });
      yield* git(cwd, ["add", "marked.txt"]);

      const run = yield* runVerify(cwd, ["--stage", "state"]);

      const mergeState = checkOf(run.checks, "merge-state");
      assert.strictEqual(mergeState.state, "failed");
      // The whitespace check names marker lines too, so only this wording proves the marker check saw it.
      const found = mergeState.findings.filter((finding) =>
        finding.message.startsWith("Remove the conflict markers"),
      );
      assert.deepStrictEqual(
        found.map((finding) => finding.path),
        ["marked.txt"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
