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

import { SEAM_REGISTRY_PATH, type SeamRegistry, serializeRegistry } from "../seamRegistry.ts";
import { upstreamSyncCommand } from "./cli.ts";
import { EXPECTED_REMOTES, git, upstreamReleaseRef } from "./core.ts";
import { ScriptOutput } from "./events.ts";
import { finishUpstreamSync } from "./finish.ts";
import { verifyUpstreamSync } from "./verify.ts";

const TAG = "v9.9.9";
// Each test spawns git many times, which is slow on a loaded Windows machine.
const SLOW = 240_000;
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
const LEAK_LINE = `${"Download every release from the upstream project page. ".repeat(3)}https://github.com/pingdotgg/t3code`;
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
const fakeForge = Effect.fn("verify.test.fakeForge")(function* (listing: string) {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  return ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command) || command.command !== "gh") {
      return native.spawn(command);
    }
    return native.spawn(
      ChildProcess.make(process.execPath, ["-e", "process.stdout.write(process.env.FORGE)"], {
        env: { FORGE: listing },
        extendEnv: true,
      }),
    );
  });
});

const decodeScriptEvent = Schema.decodeSync(Schema.fromJsonString(ScriptEvent));

const runVerify = Effect.fn("verify.test.runVerify")(function* (
  cwd: string,
  args: ReadonlyArray<string> = [],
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
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, yield* fakeForge("")),
    Effect.provideService(Console.Console, { ...globalThis.console, error: () => {} }),
    Effect.exit,
  );
  const checks = events.flatMap((event) => (event._tag === "check" ? [event.check] : []));
  return { exit, events, checks };
});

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
  it.live(
    "reports three broken independent gates in one pass",
    () =>
      Effect.gen(function* () {
        const { cwd } = yield* makePendingMerge(leakingMerge);

        const run = yield* runVerify(cwd);

        const failed = run.checks.filter((check) => check.state === "failed");
        assert.deepStrictEqual(
          failed.map((check) => [check.id, check.findings.length > 0]),
          [
            ["projection-table-set", true],
            ["identity-scan", true],
            ["i18n-overlay", true],
          ],
        );
        assert.strictEqual(checkOf(run.checks, "lockfile-scope").state, "passed");
        assert.deepStrictEqual(run.events.at(-1), { _tag: "done" });
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    SLOW,
  );

  it.live(
    "keeps path, line and the whole text of a long failure",
    () =>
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
    SLOW,
  );

  it.live(
    "passes with the command to run for a workflow GitHub does not know yet",
    () =>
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
    SLOW,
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
) {
  const lines: Array<string> = [];
  yield* operation({ tag: TAG, cwd, events: "jsonl" }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, yield* fakeForge("")),
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: (...args: ReadonlyArray<unknown>) => void lines.push(args.join(" ")),
      error: () => {},
    }),
    Effect.exit,
  );
  return lines;
});

describe("upstream-sync --events jsonl", () => {
  it.live(
    "keeps the lines of a passing verify and finish",
    () =>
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
    SLOW,
  );

  it.live(
    "keeps the lines of a verify that stops at a gate and of a drifted finish",
    () =>
      Effect.gen(function* () {
        const broken = yield* makePendingMerge({
          fork: { "scripts/plusplus-i18n.ts": FAILING_OVERLAY_SCRIPT },
        });
        const drifted = yield* makePendingMerge({});
        yield* runJsonl(verifyUpstreamSync, drifted.cwd);
        const verifiedTree = (yield* git(drifted.cwd, ["write-tree"])).trim();
        yield* writeFiles(drifted.cwd, { "fork.txt": "revised\n" });
        yield* git(drifted.cwd, ["add", "fork.txt"]);

        const verified = yield* runJsonl(verifyUpstreamSync, broken.cwd);
        const finished = yield* runJsonl(finishUpstreamSync, drifted.cwd);

        const stagedTree = (yield* git(drifted.cwd, ["write-tree"])).trim();
        assert.deepStrictEqual(verified, [
          ...PASSED_VERIFY_LINES.slice(0, 5),
          `{"_tag":"gateResult","gate":"i18n-overlay","status":"failed","detail":"i18n overlay gate (halt ④): the merge of ${TAG} leaves the ++ i18n overlay out of step with the source."}`,
        ]);
        assert.deepStrictEqual(finished, [
          `{"_tag":"gateResult","gate":"finish-state","status":"failed","detail":"The pending merge no longer matches the verified resolution: the staged tree changed from ${verifiedTree} to ${stagedTree}. Run verify --tag ${TAG} again before finish."}`,
        ]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    SLOW,
  );
});

const RECORD_PATHS = {
  state: ".git/upstream-sync.state.json",
  verified: ".git/upstream-sync.verified.json",
};

describe("upstream-sync verify records", () => {
  it.live(
    "trusts only a whole record of the same script version",
    () =>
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
        assert.deepStrictEqual(saved.checks, first.checks);

        const record = yield* fs.readFileString(verifiedPath);
        const legacy = record.replace(/"scriptVersion":"[^"]*",/, "");
        assert.notStrictEqual(legacy, record);
        for (const unusable of [legacy, record.slice(0, record.length / 2)]) {
          yield* fs.writeFileString(verifiedPath, unusable);
          const again = yield* gates();
          assert.notDeepEqual(again.checks, first.checks);
          assert.isTrue(again.checks.every((check) => check.state === "passed"));
        }

        yield* fs.writeFileString(path.join(cwd, RECORD_PATHS.state), "{");
        const unchecked = yield* gates();
        assert.deepStrictEqual(unchecked.checks, []);
        const last = unchecked.events.at(-1);
        assert.ok(last?._tag === "failed");
        assert.include(last.lines.join("\n"), "--stage state");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    SLOW,
  );
});
