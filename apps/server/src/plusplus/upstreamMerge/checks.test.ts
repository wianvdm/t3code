// oxlint-disable effecttsgo/node-builtin-import -- A junction is the one link Windows makes without rights, and Effect cannot ask for one.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import { type Check, type Item, type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { isImportantActivity } from "@t3tools/plusplus/upstreamMergeActivity";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Struct from "effect/Struct";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { ProcessRunner } from "../facade.server.ts";
import { MAX_FINDINGS, queuedChecks } from "./checkList.ts";
import { applyResults, lockItems } from "./applyDecisions.ts";
import * as Checks from "./checks.ts";
import * as Decisions from "./decisions.ts";
import { contentOf, savePicks } from "./itemContent.ts";
import { layerChildProcesses } from "./layers.ts";
import { adopt, adoptAccepted, lockedStopSha } from "./outsideMerge.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import {
  ChecksModule,
  DecisionsModule,
  notBuilt,
  type Outcome,
  RunStore,
  Script,
  ScriptFailed,
} from "./modules.ts";
import { settleFromFolder } from "./settleFolder.ts";
import * as Process from "./process.ts";
import { applyOutcome, checkRunCommand } from "./runMachine.ts";
import * as Store from "./runStore.ts";
import { agentStatus } from "./view.ts";

const RUN_ID = "run-1";
const TAG = "v1.2.3";
const AT = "2026-01-01T00:00:00.000Z";
const ALL_CHECKS = 18;
const CHECK = "vp run check";
const NODE_VERSION = "vp node --version";
const INSTALL = "vp i --ignore-scripts --frozen-lockfile";
const REBUILD = "vp pm rebuild esbuild node-pty sharp";
const RELEASE_SMOKE = "vp exec node scripts/release-smoke.ts";
const I18N = "vp exec node scripts/plusplus-i18n.ts";
const TESTS = "vp test run --passWithNoTests --maxWorkers=2 --reporter=verbose";
const BOUNDARIES = "scripts/check-fork-boundaries.ts";
const COMPAT = "check-shared-persistence-compat.cjs";
const HEAVY_IDS = ["check", "typecheck", "tests", "release-smoke"];
const isHeavy = (line: string) =>
  [CHECK, "vp run typecheck", RELEASE_SMOKE].includes(line) || line.startsWith(TESTS);
const CATALOG = "apps/web/src/plusplus/i18n/translations/en.json";
const STATE_IDS = ["merge-state", "seam-refresh"];
const GATE_IDS = [
  "projection-table-set",
  "replay-identity",
  "workflow",
  "identity-scan",
  "lockfile-scope",
  "i18n-overlay",
  "workflow-forge",
];

interface Behaviour {
  /** The exit code of a command; 0 without it. */
  readonly command?: (line: string) => Effect.Effect<number>;
  /** Runs before the events of a script stage. */
  readonly stage?: (stage: string) => Effect.Effect<void>;
  /** Runs before the script reports this check. */
  readonly beforeCheck?: (id: string) => Effect.Effect<void, ScriptFailed>;
  /** Runs after the script reported every check of a stage. */
  readonly afterStage?: (stage: string) => Effect.Effect<void, ScriptFailed>;
  readonly failingGates?: ReadonlyArray<string>;
  /** How many findings a failing gate has; 1 without it. */
  readonly gateFindings?: number;
  /** What each finding of a failing gate says, in place of the name of the gate. */
  readonly gateMessage?: string;
  readonly saved?: (results: ReadonlyArray<Check>) => Effect.Effect<unknown>;
}

interface Fixture {
  readonly checks: ChecksModule["Service"];
  readonly store: RunStore["Service"];
  readonly folder: string;
  readonly behave: (behaviour: Behaviour) => void;
  /** Commands and script stages, in the order they started. */
  readonly calls: ReadonlyArray<string>;
  /** The check results after every saved change. */
  readonly saves: Array<ReadonlyArray<Check>>;
  /** What was appended to the full output. */
  readonly output: ReadonlyArray<string>;
  readonly create: (overrides?: Partial<Run>) => Effect.Effect<Run>;
  /** What the service saves after a pass, ready for the next one. */
  readonly settle: (outcome: Outcome) => Effect.Effect<Run>;
  readonly git: (...args: ReadonlyArray<string>) => Effect.Effect<string>;
  readonly write: (file: string, text: string) => Effect.Effect<void>;
  readonly read: (file: string) => Effect.Effect<string>;
}

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-checks-git-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerStore = (root: string) =>
  Store.layer.pipe(
    Layer.provide(LegacyRuns.layer),
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(root, root),
        layerChildProcesses.pipe(Layer.provide(Process.layer)),
        Digest.layerWebCrypto,
      ),
    ),
  );

const gitAndWrite = Effect.fnUntraced(function* (folder: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const git: Fixture["git"] = (...args) =>
    driver.execute({ operation: "checks.test", cwd: folder, args }).pipe(
      Effect.map(({ stdout }) => stdout.trim()),
      Effect.orDie,
    );
  const write: Fixture["write"] = (file, text) => {
    const target = path.join(folder, file);
    return fileSystem
      .makeDirectory(path.dirname(target), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(target, text)), Effect.orDie);
  };
  return { git, write };
});

/** A merge of `release` into `main` that is staged and not committed. */
const makeMerge = Effect.fnUntraced(function* (folder: string) {
  const { git, write } = yield* gitAndWrite(folder);
  const commit = (file: string) =>
    write(file, `${file}\n`).pipe(
      Effect.andThen(git("add", file)),
      Effect.andThen(git("commit", "--quiet", "-m", file)),
    );
  yield* git("init", "--quiet", "--template=", "--initial-branch=main");
  for (const [key, value] of [
    ["user.email", "test@test.com"],
    ["user.name", "Test"],
    ["commit.gpgsign", "false"],
    ["core.autocrlf", "false"],
  ]) {
    yield* git("config", key!, value!);
  }
  yield* commit("shared.txt");
  const mergeBaseSha = yield* git("rev-parse", "HEAD");
  yield* git("checkout", "--quiet", "-b", "release");
  yield* commit("upstream.txt");
  const upstreamSha = yield* git("rev-parse", "HEAD");
  yield* git("checkout", "--quiet", "main");
  yield* commit("fork.txt");
  const baseSha = yield* git("rev-parse", "HEAD");
  yield* git("merge", "--quiet", "--no-commit", "--no-ff", "release");
  return { baseSha, upstreamSha, mergeBaseSha };
});

const makeTemplate = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const folder = yield* fileSystem.makeTempDirectory({ prefix: "t3-merge-checks-template-" });
  return { folder, pins: yield* makeMerge(folder) };
});

let template: Effect.Success<typeof makeTemplate> | undefined;

/** Every test copies this one merge: making it takes many git processes. */
const sharedTemplate = Effect.suspend(() =>
  template === undefined
    ? makeTemplate.pipe(Effect.tap((made) => Effect.sync(() => void (template = made))))
    : Effect.succeed(template),
);

afterAll(() => {
  if (template !== undefined) NodeFS.rmSync(template.folder, { recursive: true, force: true });
});

const withChecks = <A, E, R>(
  body: (fixture: Fixture) => Effect.Effect<A, E, R>,
  options: { readonly realDecisions?: boolean } = {},
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-merge-checks-" });
    const folder = path.join(root, "folder");
    const { folder: prepared, pins } = yield* sharedTemplate;
    yield* fileSystem.copy(prepared, folder);
    const { git, write } = yield* gitAndWrite(folder);

    let behaviour: Behaviour = {};
    const calls: string[] = [];
    const saves: ReadonlyArray<Check>[] = [];
    const output: string[] = [];
    const findingsOf = (id: string) =>
      Array.from({ length: behaviour.gateFindings ?? 1 }, (_, index) => ({
        path: "fork.txt",
        message: behaviour.gateMessage ?? `${id} broke ${index + 1}`,
      }));

    const layerFakes = Layer.mergeAll(
      Layer.succeed(Process.ProcessRunner, {
        run: (command) =>
          Effect.gen(function* () {
            const line = [command.command, ...command.args].join(" ");
            calls.push(line);
            const exitCode = yield* behaviour.command?.(line) ?? Effect.succeed(0);
            if (exitCode !== 0) {
              yield* command.onStderrLine?.(`${line} broke`) ?? Effect.void;
            }
            return { exitCode, stdoutTail: [], stderrTail: [], errorLines: [] };
          }),
      }),
      Layer.succeed(Script, {
        run: (command, args, { onEvent }) =>
          Effect.gen(function* () {
            const stage = args.at(-1)!;
            calls.push(`${command} ${stage}`);
            yield* behaviour.stage?.(stage) ?? Effect.void;
            if (command === "finish") {
              if (args.includes("--amend")) yield* git("commit", "--quiet", "--amend", "--no-edit");
              const sha = yield* git("rev-parse", "HEAD");
              const tree = yield* git("rev-parse", "HEAD^{tree}");
              const parents = [pins.baseSha, pins.upstreamSha] as const;
              yield* onEvent({ _tag: "committed", sha, parents, tree });
              return {};
            }
            const ids = stage === "state" ? STATE_IDS : GATE_IDS;
            for (const { id, label } of queuedChecks().filter((check) => ids.includes(check.id))) {
              yield* behaviour.beforeCheck?.(id) ?? Effect.void;
              yield* onEvent({ _tag: "progress", label });
              const failed = behaviour.failingGates?.includes(id) === true;
              yield* onEvent({
                _tag: "check",
                check: {
                  id,
                  label,
                  state: failed ? "failed" : "passed",
                  startedAt: AT,
                  endedAt: AT,
                  findings: failed ? findingsOf(id) : [],
                },
              });
            }
            yield* behaviour.afterStage?.(stage) ?? Effect.void;
            return {};
          }),
      }),
      Layer.succeed(DecisionsModule, {
        content: notBuilt,
        decide: notBuilt,
        decideMany: notBuilt,
        reopenForAi: notBuilt,
        reopenForUser: notBuilt,
        reapply: notBuilt,
        settleFromFolder: (run) => Effect.succeed(run),
        lock: (run) => Effect.succeed(run),
      }),
    );
    const layerRecording = Layer.effect(
      RunStore,
      Effect.gen(function* () {
        const store = yield* RunStore;
        return RunStore.of({
          ...store,
          change: (runId, allowed, change) =>
            store.change(runId, allowed, change).pipe(
              Effect.tap((run) => {
                saves.push(run.checks.results);
                return behaviour.saved?.(run.checks.results) ?? Effect.void;
              }),
            ),
          appendOutput: (runId, step, text) => {
            output.push(text);
            return store.appendOutput(runId, step, text);
          },
        });
      }),
    ).pipe(Layer.provide(layerStore(root)));
    const layerChecks = Checks.layer.pipe(
      Layer.provide(options.realDecisions ? Decisions.layer : Layer.empty),
      Layer.provide(layerFakes),
      Layer.provideMerge(layerRecording),
      Layer.provideMerge(ProcessRunner.layer),
    );

    return yield* Effect.gen(function* () {
      const store = yield* RunStore;
      const fact = { state: "unknown" } as const;
      return yield* body({
        checks: yield* ChecksModule,
        store,
        folder,
        behave: (next) => {
          behaviour = next;
        },
        calls,
        saves,
        output,
        git,
        write,
        read: (file) => fileSystem.readFileString(path.join(folder, file)).pipe(Effect.orDie),
        settle: (outcome) =>
          store
            .change(RUN_ID, {}, (current) => ({
              ...current,
              ...("patch" in outcome ? outcome.patch : {}),
              step: "checks",
              status: "running",
            }))
            .pipe(Effect.orDie),
        create: (overrides) =>
          store
            .create({
              version: 2,
              revision: 1,
              runId: RUN_ID,
              projectId: ProjectId.make("project-1"),
              tag: TAG,
              forkCheckoutPath: folder,
              worktreePath: folder,
              branch: "main",
              pins,
              step: "checks",
              status: "running",
              startedAt: AT,
              stepStartedAt: AT,
              updatedAt: AT,
              items: [],
              checks: { state: "running", results: [] },
              facts: {
                "no-conflicts": fact,
                "checks-pass": fact,
                "merge-commit": fact,
                "branch-pushed": fact,
                "pr-open": fact,
                "ci-green": fact,
                "tag-in-main": fact,
              },
              activity: [],
              ...overrides,
            })
            .pipe(Effect.orDie),
      });
    }).pipe(Effect.provide(layerChecks));
  }).pipe(Effect.scoped, Effect.provide(layerGit));

const checksOf = (outcome: Outcome) => {
  if (!("patch" in outcome) || outcome.patch?.checks === undefined) {
    throw new Error("The pass stopped.");
  }
  return outcome.patch.checks;
};

const idsIn = (results: ReadonlyArray<Check>, state: Check["state"]) =>
  results.filter((check) => check.state === state).map((check) => check.id);

const failing = (...lines: ReadonlyArray<string>) => ({
  command: (line: string) => Effect.succeed(lines.includes(line) ? 1 : 0),
});

const lockedItem: Item = {
  path: "upstream.txt",
  kind: "both-changed",
  area: "server",
  title: "Upstream file",
  summary: "Both sides changed it.",
  inputs: { base: null, ours: null, theirs: null },
  changes: [],
  decision: {
    by: "ai",
    choice: "both",
    result: null,
    at: AT,
    skipped: { whole: false, labels: ["one change"] },
  },
  locked: true,
  revision: 3,
};

/** The third gate the fake script reports, and everything after it. */
const LAST_GATES: ReadonlyArray<string> = queuedChecks()
  .map((check) => check.id)
  .filter((id) => GATE_IDS.includes(id))
  .slice(2);
const THIRD_GATE = LAST_GATES[0]!;

const makeHold = Effect.gen(function* () {
  const reached = yield* Deferred.make<void>();
  const released = yield* Deferred.make<void>();
  return {
    reached,
    wait: Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(released))),
    release: Deferred.succeed(released, undefined),
  };
});

describe("install", () => {
  const undecidedLockfile: Item = {
    ...Struct.omit(lockedItem, ["decision", "locked"]),
    path: "pnpm-lock.yaml",
  };

  it.live("installs only once no file it reads is undecided", () =>
    withChecks(({ checks, create, calls, store }) =>
      Effect.gen(function* () {
        const run = yield* create({ items: [undecidedLockfile] });

        expect(yield* checks.install(run)).toEqual(run);
        expect(calls).toEqual([]);

        const settled = yield* store.change(RUN_ID, {}, (current) => ({
          ...current,
          items: [lockedItem],
        }));
        expect(yield* checks.install(settled)).toEqual(settled);
        expect(calls).toEqual([NODE_VERSION, INSTALL, REBUILD]);
      }).pipe(Effect.orDie),
    ),
  );

  it.live("answers a failed install with the run and its finding in the output", () =>
    withChecks(({ checks, create, behave, output }) =>
      Effect.gen(function* () {
        behave(failing(INSTALL));
        const run = yield* create();

        expect(yield* checks.install(run)).toEqual(run);
        expect(output.join("")).toContain(`Install:\n${INSTALL} ended with code 1.`);
      }),
    ),
  );
});

describe("run", () => {
  it.live("reports every failure of one pass and saves each finished check once", () =>
    withChecks(({ checks, create, behave, calls, saves, output }) =>
      Effect.gen(function* () {
        behave({
          ...failing(CHECK, RELEASE_SMOKE),
          failingGates: ["replay-identity"],
          gateFindings: MAX_FINDINGS + 1,
        });

        const outcome = yield* checks.run(yield* create());

        const { state, results } = checksOf(outcome);
        expect(state).toBe("failed");
        expect(idsIn(results, "failed")).toEqual(["check", "release-smoke", "replay-identity"]);
        expect(idsIn(results, "queued")).toEqual([]);
        expect(idsIn(results, "running")).toEqual([]);
        for (const { id, startedAt, endedAt } of results) {
          expect(Date.parse(endedAt!), id).toBeGreaterThanOrEqual(Date.parse(startedAt!));
        }
        const replay = results.find((check) => check.id === "replay-identity")!;
        expect([replay.startedAt, replay.endedAt]).toEqual([AT, AT]);
        expect(replay.findings).toHaveLength(MAX_FINDINGS);
        const printed = output.join("").split("\n");
        expect(printed.filter((line) => line.includes("replay-identity broke"))).toHaveLength(
          MAX_FINDINGS + 1,
        );
        expect(calls.indexOf("verify state")).toBeGreaterThan(calls.indexOf(INSTALL));
        expect(calls.indexOf("verify gates")).toBeGreaterThan(calls.indexOf("verify state"));
        expect(calls.indexOf(CHECK)).toBeGreaterThan(calls.indexOf("verify state"));
        const finished = saves.flatMap((after, index) =>
          after.filter((check, position) => {
            const before = saves[index - 1]?.[position]?.state;
            const waited = before === "queued" || before === "running";
            return waited && check.state !== "queued" && check.state !== "running";
          }),
        );
        expect(finished.map((check) => check.id).toSorted()).toEqual(
          queuedChecks()
            .map((check) => check.id)
            .toSorted(),
        );
      }),
    ),
  );

  it.live("regenerates after the merge state and checks that again when the tree changed", () =>
    withChecks(({ checks, create, behave, calls, git, write }) =>
      Effect.gen(function* () {
        yield* write("scripts/plusplus-i18n.ts", "\n");
        behave({
          command: (line) => {
            if (line === `${I18N} check`) return Effect.succeed(1);
            if (line !== `${I18N} generate`) return Effect.succeed(0);
            return Effect.as(write(CATALOG, "{}\n"), 0);
          },
        });

        const outcome = yield* checks.run(yield* create());

        expect(checksOf(outcome).state).toBe("passed");
        const order = calls.filter((call) => call.startsWith("verify") || call.startsWith(I18N));
        expect(order).toEqual([
          "verify state",
          `${I18N} check`,
          `${I18N} generate`,
          "verify state",
          "verify gates",
        ]);
        expect(yield* git("diff", "--cached", "--name-only")).toContain(CATALOG);
      }),
    ),
  );

  it.live("starts nothing else while the merge state or the translations are written", () =>
    withChecks(({ checks, create, behave, calls, git, write }) =>
      Effect.gen(function* () {
        yield* write("scripts/plusplus-i18n.ts", "\n");
        const state = yield* makeHold;
        const translations = yield* makeHold;
        behave({
          stage: (stage) => (stage === "state" ? state.wait : Effect.void),
          command: (line) =>
            line === `${I18N} check` ? Effect.as(translations.wait, 0) : Effect.succeed(0),
        });
        const pass = yield* Effect.forkChild(checks.run(yield* create()));
        const written = [NODE_VERSION, INSTALL, REBUILD, "verify state"];

        yield* Deferred.await(state.reached);
        // A round trip to git gives anything wrongly started the time to show up.
        yield* git("status");
        expect(calls).toEqual(written);
        yield* state.release;

        yield* Deferred.await(translations.reached);
        yield* git("status");
        expect(calls).toEqual([...written, `${I18N} check`]);
        yield* translations.release;

        expect(checksOf(yield* Fiber.join(pass)).state).toBe("passed");
      }),
    ),
  );

  it.live("fails the gates a broken script left out and still runs the command checks", () =>
    withChecks(({ checks, create, behave }) =>
      Effect.gen(function* () {
        const broken = new ScriptFailed({ code: "tool", lines: ["fatal: gate crashed"] });
        behave({
          beforeCheck: (id) => (id === THIRD_GATE ? Effect.fail(broken) : Effect.void),
        });

        const { state, results } = checksOf(yield* checks.run(yield* create()));

        expect(state).toBe("failed");
        expect(idsIn(results, "failed").toSorted()).toEqual(LAST_GATES.toSorted());
        for (const check of results.filter(({ id }) => LAST_GATES.includes(id))) {
          expect(check.findings).toEqual([{ message: "fatal: gate crashed" }]);
        }
        expect(idsIn(results, "passed")).toHaveLength(ALL_CHECKS - LAST_GATES.length - 2);
        expect(idsIn(results, "skipped")).toEqual(["typecheck", "i18n-regenerate"]);
      }),
    ),
  );

  it.live("stops for a rebuild when the merge lacks what upstream changed", () =>
    withChecks(({ checks, create, behave, calls }) =>
      Effect.gen(function* () {
        const gateMessage = `60 of 61 files that only upstream changed in ${TAG} are still as they were before the merge. Rebuild the merge.`;
        behave({ failingGates: ["merge-state"], gateMessage });
        const run = yield* create();

        const outcome = yield* checks.run(run);

        expect(outcome).toEqual({
          stopped: {
            step: "checks",
            code: "git",
            lines: [gateMessage],
            action: "rebuild",
            hasOutput: true,
          },
        });
        const stopped = applyOutcome(run, outcome, AT);
        expect(checkRunCommand({ name: "rebuild", input: { runId: RUN_ID } }, stopped)).toBeNull();
        expect(calls).toEqual([NODE_VERSION, INSTALL, REBUILD, "verify state"]);
      }),
    ),
  );

  it.effect("fails the gates of a stage that takes too long", () =>
    withChecks(({ checks, create, behave }) =>
      Effect.gen(function* () {
        const othersEnded = yield* Deferred.make<void>();
        const hanging = yield* Deferred.make<void>();
        behave({
          beforeCheck: (id) =>
            id === THIRD_GATE
              ? Deferred.await(othersEnded).pipe(
                  Effect.andThen(Deferred.succeed(hanging, undefined)),
                  Effect.andThen(Effect.never),
                )
              : Effect.void,
          saved: (results) =>
            results.every(
              ({ id, state }) =>
                LAST_GATES.includes(id) || (state !== "queued" && state !== "running"),
            )
              ? Deferred.succeed(othersEnded, undefined)
              : Effect.void,
        });
        const pass = yield* Effect.forkChild(checks.run(yield* create()));
        yield* Deferred.await(hanging);

        yield* TestClock.adjust("30 minutes");

        const { results } = checksOf(yield* Fiber.join(pass));
        expect(idsIn(results, "failed").toSorted()).toEqual(LAST_GATES.toSorted());
        const late = results.find((check) => check.id === THIRD_GATE)!;
        expect(late.findings).toEqual([{ message: "The script took longer than 30m." }]);
      }),
    ),
  );

  it.live.each([
    { stage: "state", last: "seam-refresh", skippedGates: true },
    { stage: "gates", last: "lockfile-scope", skippedGates: false },
  ])("does not pass a $stage stage that breaks after its last result", (broken) =>
    withChecks(({ checks, create, behave, calls, output }) =>
      Effect.gen(function* () {
        const failure = new ScriptFailed({ code: "tool", lines: ["fatal: no record"] });
        behave({
          failingGates: [broken.last],
          afterStage: (stage) => (stage === broken.stage ? Effect.fail(failure) : Effect.void),
        });

        const { state, results } = checksOf(yield* checks.run(yield* create()));

        expect(state).toBe("failed");
        expect(idsIn(results, "failed")).toEqual([broken.last]);
        const last = results.find((check) => check.id === broken.last)!;
        expect(last.findings.map(({ message }) => message)).toEqual([
          "fatal: no record",
          `${broken.last} broke 1`,
        ]);
        const printed = output.join("").split("\n");
        expect(printed.filter((line) => line.includes(`${broken.last} broke 1`))).toHaveLength(1);
        expect(printed.filter((line) => line.includes("fatal: no record"))).toHaveLength(1);
        expect(calls.includes("verify gates")).toBe(!broken.skippedGates);
      }),
    ),
  );

  it.live("never has more than three checks running", () =>
    withChecks(({ checks, create, behave, saves }) =>
      Effect.gen(function* () {
        const arrivals = yield* Queue.unbounded<Deferred.Deferred<void>>();
        const held = Effect.gen(function* () {
          const release = yield* Deferred.make<void>();
          yield* Queue.offer(arrivals, release);
          yield* Deferred.await(release);
        });
        behave({
          command: (line) =>
            line === CHECK || line.startsWith("vp exec node")
              ? Effect.as(held, 0)
              : Effect.succeed(0),
          stage: (stage) => (stage === "gates" ? held : Effect.void),
        });
        const pass = yield* Effect.forkChild(checks.run(yield* create()));

        const release = Queue.take(arrivals).pipe(
          Effect.flatMap((next) => Deferred.succeed(next, undefined)),
          Effect.forever,
        );
        yield* Effect.forkScoped(release);
        yield* Fiber.join(pass);

        const running = saves.map((results) => idsIn(results, "running").length);
        expect(Math.max(...running)).toBe(3);
      }),
    ),
  );

  it.live("runs the heavy checks one at a time, also when each one fails", () =>
    withChecks(({ checks, create, behave, write, git, calls, saves }) =>
      Effect.gen(function* () {
        yield* write("fork.test.ts", "");
        yield* write("packages/plusplus/package.json", '{"scripts":{"typecheck":"tsc"}}');
        yield* git("add", "--all");
        const fork = { ...lockedItem, path: "fork.ts" };
        let heavy = 0;
        let atOnce = 0;
        const boundariesStarted = yield* Deferred.make<void>();
        const compatStarted = yield* Deferred.make<void>();
        const runHeavy = Effect.gen(function* () {
          heavy += 1;
          atOnce = Math.max(atOnce, heavy);
          // Every light command has to start beside the first heavy one.
          yield* Deferred.await(compatStarted);
          yield* Effect.yieldNow;
          heavy -= 1;
          return 1;
        });
        behave({
          command: (line) => {
            if (isHeavy(line)) return runHeavy;
            if (line.includes(BOUNDARIES)) {
              return Deferred.succeed(boundariesStarted, undefined).pipe(Effect.as(0));
            }
            if (!line.includes(COMPAT)) return Effect.succeed(0);
            return Deferred.succeed(compatStarted, undefined).pipe(Effect.as(0));
          },
          stage: (stage) => (stage === "gates" ? Deferred.await(boundariesStarted) : Effect.void),
        });

        const { results } = checksOf(yield* checks.run(yield* create({ items: [fork] })));

        expect(calls.filter(isHeavy)).toEqual([
          "vp run typecheck",
          RELEASE_SMOKE,
          CHECK,
          `${TESTS} fork.test.ts`,
        ]);
        expect(idsIn(results, "failed")).toEqual(["check", "typecheck", "tests", "release-smoke"]);
        expect(atOnce).toBe(1);
        const shown = saves.map((saved) =>
          idsIn(saved, "running").filter((id) => HEAVY_IDS.includes(id)),
        );
        expect(Math.max(...shown.map((ids) => ids.length))).toBe(1);
      }),
    ),
  );

  it.live.each(["cancel", "restart"])("keeps to one heavy check in the pass after a %s", (cut) =>
    withChecks(({ checks, create, behave, store, saves }) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        behave({
          command: (line) =>
            line === CHECK
              ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(0),
        });
        const pass = yield* Effect.forkChild(checks.run(yield* create()));
        yield* Deferred.await(reached);
        const midway = yield* store.get(RUN_ID);
        yield* Fiber.interrupt(pass);
        // A process that dies saves nothing more, so its checks still read as running.
        const next =
          cut === "cancel"
            ? yield* store.get(RUN_ID)
            : yield* store.change(RUN_ID, {}, (current) => ({ ...current, checks: midway.checks }));
        saves.splice(0);

        behave({});
        const { state } = checksOf(yield* checks.run(next));

        expect(state).toBe("passed");
        const shown = saves.map((saved) =>
          idsIn(saved, "running").filter((id) => HEAVY_IDS.includes(id)),
        );
        expect(Math.max(...shown.map((ids) => ids.length))).toBe(1);
      }),
    ),
  );

  it.live("still runs the checks that need only git when the install fails", () =>
    withChecks(({ checks, create, behave, calls }) =>
      Effect.gen(function* () {
        // Without the dependencies the script cannot read the texts of the source.
        behave({ ...failing(INSTALL), failingGates: ["i18n-overlay"] });

        const { state, results } = checksOf(yield* checks.run(yield* create()));

        expect(state).toBe("failed");
        expect(idsIn(results, "failed")).toEqual(["install"]);
        expect(idsIn(results, "skipped")).toEqual([
          "check",
          "typecheck",
          "boundaries",
          "tests",
          "release-smoke",
          "persistence-compat",
          "i18n-regenerate",
          "i18n-overlay",
        ]);
        expect(idsIn(results, "passed")).toContain("context-budget");
        expect(calls).toContain("verify gates");
        expect(calls).not.toContain(CHECK);
      }),
    ),
  );

  it.live("leaves nothing running when cancelled, and the next pass runs everything", () =>
    withChecks(({ checks, create, behave, store }) =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        behave({
          command: (line) =>
            line === CHECK
              ? Deferred.succeed(reached, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(0),
        });
        const run = yield* create({ items: [lockedItem] });
        const pass = yield* Effect.forkChild(checks.run(run));
        yield* Deferred.await(reached);

        yield* Fiber.interrupt(pass);

        const cancelled = yield* store.get(RUN_ID);
        expect(cancelled.checks.state).toBe("not-run");
        expect(idsIn(cancelled.checks.results, "running")).toEqual([]);
        expect(idsIn(cancelled.checks.results, "queued")).toContain("check");

        behave({});
        const again = checksOf(yield* checks.run(cancelled));
        expect(again.state).toBe("passed");
        expect(again.results).toHaveLength(ALL_CHECKS);
        expect(idsIn(again.results, "queued")).toEqual([]);
        expect((yield* store.get(RUN_ID)).items).toEqual([lockedItem]);
      }),
    ),
  );

  it.live("counts a fixed check once, for whoever fixed it", () =>
    withChecks(({ checks, create, behave, settle }) =>
      Effect.gen(function* () {
        behave(failing(CHECK));
        const failed = yield* settle(yield* checks.run(yield* create()));

        behave({});
        const byYou = yield* settle(yield* checks.run(failed, "you"));
        const unchanged = yield* settle(yield* checks.run(byYou, "ai"));
        behave(failing(CHECK));
        const broken = yield* settle(yield* checks.run(unchanged));
        behave({});
        const byAi = yield* settle(yield* checks.run(broken, "ai"));

        expect(byYou.checks.fixed).toEqual({ you: 1, ai: 0 });
        expect(unchanged.checks.fixed).toEqual({ you: 1, ai: 0 });
        expect(broken.checks.fixed).toEqual({ you: 1, ai: 0 });
        expect(byAi.checks.fixed).toEqual({ you: 1, ai: 1 });
      }),
    ),
  );
});

/** A failed pass whose findings name these paths. */
const failedOn = (paths: ReadonlyArray<string>): Partial<Run> => ({
  status: "waiting",
  items: [lockedItem],
  checks: {
    state: "failed",
    results: [
      {
        id: "check",
        label: "Format, lint and types",
        state: "failed",
        findings: paths.map((path) => ({ path, message: "broke" })),
      },
    ],
  },
});

describe("saveFix", () => {
  it.live("refuses a save whose text UTF-8 cannot carry, before changing anything", () =>
    withChecks(({ checks, create, store, folder, git, read }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const run = yield* create(failedOn(["fork.txt"]));
        const originalBlob = yield* store.putBlob(
          RUN_ID,
          new TextEncoder().encode("original blob"),
        );
        const blobs = path.join(
          path.dirname(folder),
          "userdata",
          "plusplus",
          "upstream-merge",
          "runs",
          RUN_ID,
          "blobs",
        );
        const blobsBefore = yield* fileSystem.readDirectory(blobs);

        const failure = yield* checks
          .saveFix(run, [
            { path: "fork.txt", text: "valid fix\n" },
            { path: "upstream.txt", text: "broken \uD800 text\n" },
          ])
          .pipe(Effect.flip);

        expect(failure.code).toBe("invalid_state");
        expect(failure.message).toBe("upstream.txt contains text that UTF-8 cannot carry.");
        expect(yield* store.get(RUN_ID)).toEqual(run);
        expect(yield* fileSystem.readDirectory(blobs)).toEqual(blobsBefore);
        expect(new TextDecoder().decode(yield* store.getBlob(RUN_ID, originalBlob))).toBe(
          "original blob",
        );
        expect(yield* read("fork.txt")).toBe("fork.txt\n");
        expect(yield* read("upstream.txt")).toBe("upstream.txt\n");
        expect(yield* git("show", ":fork.txt")).toBe("fork.txt");
        expect(yield* git("show", ":upstream.txt")).toBe("upstream.txt");
      }),
    ),
  );

  it.live("refuses a save when the file on disk is not UTF-8, before changing anything", () =>
    withChecks(({ checks, create, store, folder, git, read }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const invalid = Uint8Array.of(0x75, 0x70, 0x80, 0x0a);
        yield* fileSystem.writeFile(path.join(folder, "upstream.txt"), invalid);
        const run = yield* create(failedOn(["fork.txt"]));
        const originalBlob = yield* store.putBlob(
          RUN_ID,
          new TextEncoder().encode("original blob"),
        );
        const blobs = path.join(
          path.dirname(folder),
          "userdata",
          "plusplus",
          "upstream-merge",
          "runs",
          RUN_ID,
          "blobs",
        );
        const blobsBefore = yield* fileSystem.readDirectory(blobs);

        const failure = yield* checks
          .saveFix(run, [
            { path: "fork.txt", text: "valid fix\n" },
            { path: "upstream.txt", text: "valid upstream fix\n" },
          ])
          .pipe(Effect.flip);

        expect(failure.code).toBe("invalid_state");
        expect(failure.message).toBe("upstream.txt is not valid UTF-8; edit it outside the app.");
        expect(yield* store.get(RUN_ID)).toEqual(run);
        expect(yield* fileSystem.readDirectory(blobs)).toEqual(blobsBefore);
        expect(new TextDecoder().decode(yield* store.getBlob(RUN_ID, originalBlob))).toBe(
          "original blob",
        );
        expect(yield* read("fork.txt")).toBe("fork.txt\n");
        expect(Array.from(yield* fileSystem.readFile(path.join(folder, "upstream.txt")))).toEqual(
          Array.from(invalid),
        );
        expect(yield* git("show", ":fork.txt")).toBe("fork.txt");
        expect(yield* git("show", ":upstream.txt")).toBe("upstream.txt");
      }),
    ),
  );

  it.live("settles an unmerged file only with a fix that changes it", () =>
    withChecks(({ checks, create, git, read, write }) =>
      Effect.gen(function* () {
        const trees = [yield* git("write-tree")];
        for (const text of ["theirs\n", "ours\n"]) {
          yield* write("fork.txt", text);
          yield* git("add", "fork.txt");
          trees.push(yield* git("write-tree"));
        }
        yield* git("read-tree", "-m", trees[0]!, trees[2]!, trees[1]!);
        const run = yield* create(failedOn(["fork.txt"]));
        const same = [{ path: "fork.txt", text: yield* read("fork.txt") }];

        const refused = yield* checks.saveFix(run, same).pipe(Effect.flip);
        expect(refused.message).toContain("fork.txt is still in conflict");
        expect(yield* git("diff", "--name-only", "--diff-filter=U")).toBe("fork.txt");

        yield* checks.saveFix(run, [{ path: "fork.txt", text: "settled\n" }]);
        expect(yield* git("diff", "--name-only", "--diff-filter=U")).toBe("");
      }),
    ),
  );

  it.live("saves a cut fix as decided and not checked, so it can be repeated", () =>
    withChecks(({ checks, create, store, folder, git, read }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const lock = path.join(folder, ".git", "index.lock");
        const fix = [{ path: "upstream.txt", text: "fixed upstream\n" }];
        yield* fileSystem.writeFileString(lock, "");

        // As when CI failed on a pushed merge: the checks had passed on the tree before the fix.
        const before = failedOn([]);
        const passedBefore = { ...before, checks: { ...before.checks!, state: "passed" as const } };

        const failure = yield* checks.saveFix(yield* create(passedBefore), fix).pipe(Effect.flip);

        expect(failure.message).toContain("index.lock");
        expect(failure.message).toContain("Another git process holds the lock or was cut off.");
        expect(yield* fileSystem.exists(lock)).toBe(true);
        const cut = yield* store.get(RUN_ID);
        expect(cut.checks).toEqual({ ...before.checks, state: "not-run" });
        expect(cut.items[0]!.decision).toMatchObject({ by: "you", choice: "custom" });
        const result = yield* store.getBlob(RUN_ID, cut.items[0]!.decision!.result!);
        expect(new TextDecoder().decode(result)).toBe("fixed upstream\n");

        yield* fileSystem.remove(lock);
        yield* checks.saveFix(cut, fix);
        expect(yield* read("upstream.txt")).toBe("fixed upstream\n");
        expect(yield* git("show", ":upstream.txt")).toBe("fixed upstream");
        expect(yield* git("status", "--porcelain", "--untracked-files=all")).not.toContain("tmp");
      }),
    ),
  );

  it.live("keeps and names the hand edits under a fix, also when the fix is cut off", () =>
    withChecks(({ checks, create, store, folder, git, read, write }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const result = yield* store.putBlob(RUN_ID, new TextEncoder().encode("given\n"));
        const paths = ["staged.txt", "unstaged.txt", "untouched.txt", "same.txt"];
        const decision = { by: "you", choice: "custom", result, at: AT } as const;
        const items = paths.map((file): Item => ({ ...lockedItem, path: file, decision }));
        const run = yield* create({ ...failedOn([]), items });
        for (const file of paths) yield* write(file, "given\n");
        yield* git("add", "-A");
        // Journals them as the app's own.
        yield* applyResults(
          run,
          paths.map((file) => ({ path: file, result })),
        );
        yield* write("staged.txt", "staged by hand\n");
        yield* git("add", "staged.txt");
        yield* write("unstaged.txt", "unstaged by hand\n");
        yield* write("same.txt", "fixed\n");
        const fix = paths.map((file) => ({ path: file, text: "fixed\n" }));

        const journal = path.join(folder, ".git", "upstream-merge-applied.json");
        const applied = yield* fileSystem.readFileString(journal);
        yield* fileSystem.writeFileString(journal, "not json");
        yield* checks.saveFix(run, fix).pipe(Effect.flip);
        expect(yield* store.get(RUN_ID)).toEqual(run);
        expect(yield* read("unstaged.txt")).toBe("unstaged by hand\n");
        yield* fileSystem.writeFileString(journal, applied);

        const lock = path.join(folder, ".git", "index.lock");
        yield* fileSystem.writeFileString(lock, "");
        yield* checks.saveFix(run, fix).pipe(Effect.flip);
        yield* fileSystem.remove(lock);
        const cut = yield* store.get(RUN_ID);
        expect(cut.activity).toHaveLength(1);
        expect(isImportantActivity(cut.activity[0]!.text)).toBe("always");
        const shownIn = Effect.fnUntraced(function* (text = "") {
          const shown: Array<string> = [];
          for (const match of text.matchAll(/(\S+) \(git show ([0-9a-f]+)\)/gu)) {
            shown.push(`${match[1]}: ${yield* git("show", match[2]!)}`);
          }
          return shown;
        });
        expect(yield* shownIn(cut.activity[0]?.text)).toEqual([
          "staged.txt: staged by hand",
          "unstaged.txt: unstaged by hand",
        ]);

        // What the first fix wrote is the app's; the cut left only the index as it was.
        const again = fix.map((file) => ({ ...file, text: "fixed again\n" }));
        const saved = yield* checks.saveFix(cut, again);
        expect(yield* read("staged.txt")).toBe("fixed again\n");
        expect(saved.activity).toHaveLength(2);
        expect(yield* shownIn(saved.activity[1]?.text)).toEqual(["staged.txt: staged by hand"]);
        const last = fix.map((file) => ({ ...file, text: "fixed at last\n" }));
        expect((yield* checks.saveFix(saved, last)).activity).toHaveLength(2);
      }),
    ),
  );

  it.live("leaves failed checks failed after a cut, so the service lets the user save again", () =>
    withChecks(({ checks, create, store, folder }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.writeFileString(path.join(folder, ".git", "index.lock"), "");
        const fix = [{ path: "upstream.txt", text: "fixed upstream\n" }];
        const run = yield* create(failedOn([]));

        yield* checks.saveFix(run, fix).pipe(Effect.flip);

        const cut = yield* store.get(RUN_ID);
        expect(cut.checks).toEqual(run.checks);
        const again = { name: "saveFix", input: { runId: RUN_ID, files: fix } } as const;
        expect(checkRunCommand(again, cut)).toBeNull();
      }),
    ),
  );

  it.live("fixes a tracked file that an ignore rule matches and keeps its mode", () =>
    withChecks(({ checks, create, folder, git, write }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        yield* write(".gitignore", "dist/\n");
        yield* write("dist/kept.js", "old\n");
        yield* git("add", "--force", "dist/kept.js");
        const target = path.join(folder, "dist", "kept.js");
        yield* fileSystem.chmod(target, 0o755);
        const before = (yield* fileSystem.stat(target)).mode;

        yield* checks.saveFix(yield* create(failedOn(["dist/kept.js"])), [
          { path: "dist/kept.js", text: "new\n" },
        ]);

        expect(yield* git("show", ":dist/kept.js")).toBe("new");
        expect((yield* fileSystem.stat(target)).mode).toBe(before);
      }),
    ),
  );

  it.live("stages the fixes and makes the fix of a locked file its result", () =>
    withChecks(({ checks, create, store, folder, git, read }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const fixedUpstream = "\uFEFFfixed upstream \uFFFD\n";
        const run = yield* create(failedOn(["fork.txt", "new.txt"]));

        const saved = yield* checks.saveFix(run, [
          { path: "upstream.txt", text: fixedUpstream },
          { path: "fork.txt", text: "fixed fork\n" },
          { path: "new.txt", text: "new file\n" },
        ]);

        const upstream = yield* fileSystem.readFile(path.join(folder, "upstream.txt"));
        expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(upstream)).toBe(fixedUpstream);
        expect(yield* read("fork.txt")).toBe("fixed fork\n");
        expect(yield* read("new.txt")).toBe("new file\n");
        expect(yield* git("show", ":upstream.txt")).toBe(fixedUpstream.trim());
        expect(yield* git("show", ":fork.txt")).toBe("fixed fork");
        expect(yield* git("show", ":new.txt")).toBe("new file");
        const [item] = saved.items;
        expect(item).toMatchObject({
          revision: 4,
          decision: { by: "you", choice: "custom" },
        });
        const result = yield* store.getBlob(RUN_ID, item!.decision!.result!);
        expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(result)).toBe(fixedUpstream);
      }),
    ),
  );

  it.live("makes the fix of every decided item the user's own result at once", () =>
    withChecks(({ checks, create, git }) =>
      Effect.gen(function* () {
        const theirs = yield* git("rev-parse", "release:upstream.txt");
        const inputs = { base: null, ours: null, theirs };
        const settledByAi: Item = {
          ...Struct.omit(lockedItem, ["locked"]),
          inputs,
          assigned: "ai",
        };
        const picks = yield* savePicks(RUN_ID, new Map([["a", { id: "a", choice: "upstream" }]]));
        const lockedByYou: Item = {
          ...lockedItem,
          path: "fork.txt",
          inputs,
          decision: { ...lockedItem.decision!, by: "you" },
          changes: [{ id: "a", label: "a", line: 1, choice: "upstream", locked: true }],
          picks: picks!,
        };
        const run = yield* create({
          ...failedOn(["fork.txt"]),
          items: [settledByAi, lockedByYou],
        });
        expect(agentStatus(run).counts).toMatchObject({ total: 2, you: 1, ai: 1 });

        const saved = yield* checks.saveFix(run, [
          { path: "upstream.txt", text: "fixed upstream\n" },
          { path: "fork.txt", text: "upstream.txt\nfixed fork\n" },
        ]);

        const [fromAi, fromYou] = saved.items;
        expect((yield* contentOf(saved, "upstream.txt")).result).toBe("fixed upstream\n");
        expect((yield* contentOf(saved, "fork.txt")).result).toBe("upstream.txt\nfixed fork\n");
        expect(fromAi).not.toHaveProperty("assigned");
        expect(fromAi).toMatchObject({
          revision: 4,
          decision: {
            by: "you",
            choice: "custom",
            skipped: { whole: false, labels: ["Upstream added this file"] },
          },
        });
        expect(fromYou!.decision).not.toHaveProperty("skipped");
        expect(fromYou).toMatchObject({ locked: true, changes: lockedByYou.changes, picks });
        expect(agentStatus(saved).counts).toMatchObject({
          total: 2,
          you: 2,
          ai: 0,
          forAi: 0,
          undecided: 0,
        });
      }),
    ),
  );

  it.live("keeps listing a deleted file that was kept, after the user fixed it", () =>
    withChecks(({ checks, create, store, git }) =>
      Effect.gen(function* () {
        const ours = yield* git("rev-parse", "main:fork.txt");
        const result = yield* store.putBlob(RUN_ID, new TextEncoder().encode("fork.txt\n"));
        const skipped = { whole: true, labels: ["Upstream removed this file"] };
        const kept: Item = {
          ...lockedItem,
          path: "fork.txt",
          inputs: { base: ours, ours, theirs: null },
          decision: { by: "you", choice: "ours", result, at: AT, skipped },
        };
        const run = yield* create({ ...failedOn(["fork.txt"]), items: [kept] });

        const saved = yield* checks.saveFix(run, [{ path: "fork.txt", text: "fixed\n" }]);

        expect(saved.items[0]?.decision).toMatchObject({ choice: "custom", skipped });
      }),
    ),
  );

  it.live("regenerates the lockfile once after a cut-off fix of a locked manifest", () =>
    withChecks(({ checks, create, store, folder, git, write }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const files = { "package.json": "old\n", "pnpm-lock.yaml": "old lock\n" };
        const items: Item[] = [];
        for (const [file, text] of Object.entries(files)) {
          yield* write(file, text);
          yield* git("add", file);
          const blob = yield* git("rev-parse", `:${file}`);
          const result = yield* store.putBlob(RUN_ID, new TextEncoder().encode(text));
          const rebuilt = file === "pnpm-lock.yaml";
          items.push({
            ...lockedItem,
            path: file,
            inputs: { base: blob, ours: blob, theirs: blob },
            ...(rebuilt ? { kind: "generated", canRebuild: true } : {}),
            decision: { by: "you", choice: rebuilt ? "rebuild" : "custom", result, at: AT },
          });
        }
        // Git reads the modes of the items' files at the pins.
        yield* git("commit", "--quiet", "-m", "manifest and lockfile");
        const head = yield* git("rev-parse", "HEAD");
        const pins = { baseSha: head, upstreamSha: head, mergeBaseSha: head };
        const run = yield* create({ ...failedOn(["package.json"]), items, pins });
        yield* applyResults(
          run,
          items.map((item) => ({ path: item.path, result: item.decision!.result })),
        );
        let rebuilds = 0;
        const script = Script.of({
          run: (_command, _args, { onEvent }) =>
            Effect.gen(function* () {
              rebuilds += 1;
              yield* write("pnpm-lock.yaml", "rebuilt lock\n");
              yield* git("add", "pnpm-lock.yaml");
              yield* onEvent({ _tag: "done" });
              return {};
            }),
        });
        // The fix is written to the file, and staging it is cut off.
        const lock = path.join(folder, ".git", "index.lock");
        yield* fileSystem.writeFileString(lock, "");
        const fix = [{ path: "package.json", text: "new\n" }];
        yield* checks.saveFix(run, fix).pipe(Effect.flip);
        yield* fileSystem.remove(lock);

        yield* lockItems(yield* store.get(RUN_ID), "all").pipe(
          Effect.flatMap(settleFromFolder),
          Effect.provideService(Script, script),
        );

        expect(rebuilds).toBe(1);
        expect(yield* git("show", ":package.json")).toBe("new");
        expect(yield* git("show", ":pnpm-lock.yaml")).toBe("rebuilt lock");
      }),
    ),
  );

  it.live("refuses all files when one path is unknown, leaves the folder or follows a link", () =>
    withChecks(({ checks, create, folder, read, write, git }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;
        const outside = path.join(path.dirname(folder), "outside");
        yield* fileSystem.makeDirectory(outside);
        NodeFS.symlinkSync(outside, path.join(folder, "away"), "junction");
        NodeFS.symlinkSync(outside, path.join(folder, "link"), "junction");
        const unsafe = [
          "../escape.txt",
          "C:/escape.txt",
          "/escape.txt",
          ".git/config",
          ".GIT./config",
          "away/escape.txt",
          "link",
          "node_modules/.pnpm/pkg/index.js",
          "apps/web/NODE_MODULES./pkg.js",
          "dist/[id].js",
          "twin.txt",
        ];
        yield* write(".gitignore", "dist/\n");
        yield* write("dist/i.js", "tracked\n");
        yield* git("add", "--force", "dist/i.js");
        yield* write("dist/[id].js", "built\n");
        yield* fileSystem.writeFileString(path.join(outside, "store.txt"), "store\n");
        NodeFS.linkSync(path.join(outside, "store.txt"), path.join(folder, "twin.txt"));
        const run = yield* create(failedOn(["fork.txt", ...unsafe]));

        for (const file of [...unsafe, "shared.txt"]) {
          const refusal = yield* checks
            .saveFix(run, [
              { path: "fork.txt", text: "changed\n" },
              { path: file, text: "changed\n" },
            ])
            .pipe(Effect.flip);
          expect(refusal.code, file).toBe("invalid_state");
          expect(refusal.message, file).toContain(file);
        }

        expect(yield* read("fork.txt")).toBe("fork.txt\n");
        expect(yield* fileSystem.readDirectory(outside)).toEqual(["store.txt"]);
        expect(yield* fileSystem.readFileString(path.join(outside, "store.txt"))).toBe("store\n");
      }),
    ),
  );
});

const DECIDED = "decided\n";
const OWN = "the user's own\n";

/** What the service does before a pass. Nothing here rebuilds, so no script runs. */
const lockAll = (run: Run) =>
  lockItems(run, "all").pipe(
    Effect.provideService(Script, { run: () => Effect.die("a lock ran a script") }),
  );

/** The merge commit, made by the run after a real lock of the user's decision on `fork.txt`. */
const commitDecided = Effect.fnUntraced(function* (fixture: Fixture) {
  const { git, write, store } = fixture;
  const ours = yield* git("rev-parse", "HEAD:fork.txt");
  yield* write("fork.txt", DECIDED);
  yield* git("add", "fork.txt");
  yield* fixture.create({ status: "waiting", checks: { state: "passed", results: [] } });
  const result = yield* store.putBlob(RUN_ID, new TextEncoder().encode(DECIDED));
  const decided = yield* store.change(RUN_ID, {}, (current) => ({
    ...current,
    items: [
      {
        ...Struct.omit(lockedItem, ["locked"]),
        path: "fork.txt",
        inputs: { base: null, ours, theirs: null },
        decision: { by: "you" as const, choice: "custom" as const, result, at: AT },
      },
    ],
  }));
  const locked = yield* lockAll(decided);
  yield* git("commit", "--quiet", "--no-edit");
  const commit = yield* readCommit(fixture);
  return yield* store.change(locked.runId, {}, (current) => ({ ...current, commit }));
});

const readCommit = Effect.fnUntraced(function* ({ git }: Fixture) {
  const sha = yield* git("rev-parse", "HEAD");
  const parents = (yield* git("rev-list", "--parents", "-n", "1", "HEAD")).split(" ").slice(1);
  const tree = yield* git("rev-parse", "HEAD^{tree}");
  return { sha, parents: [parents[0]!, parents[1]!] as const, tree };
});

/** As the service saves a run before it starts a pass. */
const startPass = ({ store }: Fixture) =>
  store.change(RUN_ID, {}, (current) => ({ ...current, status: "running" }));

/** As the service runs the commit step: after Continue, a pass or a restart. */
const commitStep = Effect.fnUntraced(function* ({ checks, store }: Fixture) {
  const running = yield* store.change(RUN_ID, {}, (current) => ({
    ...Struct.omit(current, ["stop"]),
    step: "commit",
    status: "running",
  }));
  return yield* checks.commit(running);
});

/** Saves the stop, takes over what the branch holds, and walks on to a finished commit step. */
const adoptAndCommit = Effect.fnUntraced(function* (fixture: Fixture, outcome: Outcome) {
  if (!("stopped" in outcome)) throw new Error("the commit step did not stop");
  expect(outcome.stopped).toMatchObject({ step: "commit", code: "git", action: "retry" });
  const stopped = yield* fixture.store.change(RUN_ID, {}, (current) => ({
    ...current,
    status: "stopped",
    stop: outcome.stopped,
  }));
  const adopted = yield* adopt(stopped, yield* readCommit(fixture));
  expect(adopted).toMatchObject({ step: "checks", status: "waiting" });
  const passed = yield* fixture.checks.run(yield* startPass(fixture));
  expect(passed).toMatchObject({ patch: { checks: { state: "passed" } } });
  yield* fixture.settle(passed);
  expect(yield* commitStep(fixture)).toMatchObject({ next: "commit", status: "waiting" });
});

const amendByHand = ({ git, write }: Fixture) =>
  write("fork.txt", OWN).pipe(
    Effect.andThen(git("commit", "--quiet", "--all", "--amend", "--no-edit")),
    Effect.andThen(git("rev-parse", "HEAD")),
  );

const commitOnTop = ({ git, write }: Fixture) =>
  write("fork.txt", OWN).pipe(
    Effect.andThen(git("commit", "--quiet", "--all", "-m", "mine")),
    Effect.andThen(git("rev-parse", "HEAD")),
  );

/** HEAD, the branch, the index and the folder are what the user left. */
const expectUntouched = Effect.fnUntraced(function* (fixture: Fixture, sha: string) {
  expect(yield* fixture.git("rev-parse", "HEAD")).toBe(sha);
  expect(yield* fixture.git("rev-parse", "refs/heads/main")).toBe(sha);
  expect(yield* fixture.git("status", "--porcelain")).toBe("");
  expect(yield* fixture.read("fork.txt")).toBe(OWN);
});

const withDecisions = <A, E, R>(body: (fixture: Fixture) => Effect.Effect<A, E, R>) =>
  withChecks(body, { realDecisions: true });

describe("a commit the user made in the merge folder", () => {
  it.live("is not undone by running the checks, and is adopted and committed afterwards", () =>
    withDecisions(
      Effect.fnUntraced(function* (fixture) {
        const { checks, store } = fixture;
        const run = yield* commitDecided(fixture);
        const own = yield* amendByHand(fixture);

        // As the service does: it locks, saves the run, then runs the checks.
        yield* lockAll(run);
        const outcome = yield* checks.run(yield* startPass(fixture));

        expect(outcome).toMatchObject({
          stopped: { step: "checks", code: "git", action: "retry" },
        });
        yield* expectUntouched(fixture, own);
        expect(fixture.calls).toEqual([]);

        const idle = yield* store.change(RUN_ID, {}, (current) => ({
          ...current,
          status: "stopped",
        }));
        yield* adopt(idle, yield* readCommit(fixture));
        const passed = yield* checks.run(yield* startPass(fixture));
        expect(passed).toMatchObject({ patch: { checks: { state: "passed" } } });
        const committed = yield* checks.commit(yield* fixture.settle(passed));
        expect(committed).toMatchObject({ next: "commit", patch: { commit: { sha: own } } });
        yield* expectUntouched(fixture, own);
      }),
    ),
  );

  it.live("is not undone when it is a commit on top, and the run says how to go on", () =>
    withDecisions(
      Effect.fnUntraced(function* (fixture) {
        const run = yield* commitDecided(fixture);
        const own = yield* commitOnTop(fixture);

        yield* lockAll(run);
        const outcome = yield* fixture.checks.run(yield* startPass(fixture));

        expect(outcome).toMatchObject({ stopped: { code: "git", action: "retry" } });
        const text = "stopped" in outcome ? outcome.stopped.lines.join("\n") : "";
        expect(text).toContain(`branch <name> ${own}`);
        expect(text).toContain(`reset --keep ${run.commit!.sha}`);
        yield* expectUntouched(fixture, own);
      }),
    ),
  );

  it.live("is not replaced when it is made while a pass runs", () =>
    withDecisions(
      Effect.fnUntraced(function* (fixture) {
        const { checks, git, write } = fixture;
        const run = yield* commitDecided(fixture);
        let own = "";
        // The pass stages a file it regenerated, after the user amended.
        fixture.behave({
          afterStage: (stage) =>
            stage !== "gates"
              ? Effect.void
              : Effect.gen(function* () {
                  own = yield* amendByHand(fixture);
                  yield* write("regenerated.txt", "regenerated\n");
                  yield* git("add", "regenerated.txt");
                }),
        });
        const passed = yield* checks.run(yield* startPass(fixture));
        yield* fixture.settle(passed);

        const outcome = yield* commitStep(fixture);

        expect(yield* git("rev-parse", "HEAD")).toBe(own);
        expect(yield* fixture.read("fork.txt")).toBe(OWN);
        fixture.behave({});
        yield* adoptAndCommit(fixture, outcome);
        expect(yield* git("show", "HEAD:fork.txt")).toBe(OWN.trim());
        expect(yield* git("show", "HEAD:regenerated.txt")).toBe("regenerated");
        expect(yield* git("status", "--porcelain")).toBe("");
        expect(yield* git("rev-parse", "HEAD^1", "HEAD^2")).toBe(run.commit!.parents.join("\n"));
      }),
    ),
  );

  it.live("is taken over when an amend moved HEAD and was killed before it was saved", () =>
    withDecisions(
      Effect.fnUntraced(function* (fixture) {
        const { git, write } = fixture;
        yield* commitDecided(fixture);
        yield* write("fork.txt", OWN);
        yield* git("commit", "--quiet", "--all", "--amend", "--no-edit");
        const amended = yield* git("rev-parse", "HEAD");

        yield* adoptAndCommit(fixture, yield* commitStep(fixture));

        yield* expectUntouched(fixture, amended);
        expect((yield* fixture.store.get(RUN_ID).pipe(Effect.orDie)).commit?.sha).toBe(amended);
      }),
    ),
  );

  it.live.each([
    { name: "an AI commit with a changed file", thread: true, text: OWN, stops: true },
    { name: "the app's own commit that was cut off", thread: true, text: DECIDED, stops: false },
    { name: "a changed file in a run without a thread", thread: false, text: OWN, stops: false },
  ])("is judged before the commit step records it: $name", ({ thread, text, stops }) =>
    withDecisions(
      Effect.fnUntraced(function* (fixture) {
        const { git, write, store } = fixture;
        yield* commitDecided(fixture);
        // As after a commit the run never saved.
        yield* store.change(RUN_ID, {}, (current) => ({
          ...Struct.omit(current, ["commit"]),
          ...(thread
            ? {
                ai: {
                  threadId: ThreadId.make("thread-1"),
                  purpose: "items" as const,
                  state: "finished" as const,
                  requests: [],
                },
              }
            : {}),
        }));
        yield* write("fork.txt", text);
        yield* git("commit", "--quiet", "--all", "--allow-empty", "--amend", "--no-edit");
        const sha = yield* git("rev-parse", "HEAD");

        const outcome = yield* commitStep(fixture);

        if (!stops) {
          expect(outcome).toMatchObject({ next: "commit", patch: { commit: { sha } } });
          return;
        }
        if (!("stopped" in outcome)) throw new Error("the commit step did not stop");
        expect(lockedStopSha(outcome.stopped)).toBe(sha);
        expect(outcome.stopped.lines).toContain("fork.txt");
        const stopped = yield* store.change(RUN_ID, {}, (current) =>
          applyOutcome(current, outcome, AT),
        );
        expect(stopped.commit).toBeUndefined();
        expect(yield* git("rev-parse", "HEAD")).toBe(sha);
        const accepted = yield* adoptAccepted(stopped, yield* readCommit(fixture));
        expect(accepted).toMatchObject({ step: "checks", status: "waiting", commit: { sha } });
      }),
    ),
  );

  it.live("is not written over by a saved fix", () =>
    withDecisions(
      Effect.fnUntraced(function* (fixture) {
        const run = yield* commitDecided(fixture);
        const own = yield* amendByHand(fixture);

        const failure = yield* Effect.flip(
          fixture.checks.saveFix(run, [{ path: "fork.txt", text: "a fix\n" }]),
        );

        expect(failure.code).toBe("stale");
        yield* expectUntouched(fixture, own);
      }),
    ),
  );
});
