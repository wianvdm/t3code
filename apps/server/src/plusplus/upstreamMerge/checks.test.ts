// oxlint-disable effecttsgo/node-builtin-import -- A junction is the one link Windows makes without rights, and Effect cannot ask for one.
import * as NodeFS from "node:fs";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import { type Check, type Item, type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { queuedChecks } from "./checkList.ts";
import * as Checks from "./checks.ts";
import { layerChildProcesses } from "./layers.ts";
import * as LegacyRuns from "./legacyRuns.ts";
import {
  ChecksModule,
  DecisionsModule,
  notBuilt,
  type Outcome,
  RunStore,
  Script,
} from "./modules.ts";
import * as Process from "./process.ts";
import * as Store from "./runStore.ts";

const RUN_ID = "run-1";
const TAG = "v1.2.3";
const AT = "2026-01-01T00:00:00.000Z";
const ALL_CHECKS = 18;
const CHECK = "vp run check";
const INSTALL = "vp i --ignore-scripts --frozen-lockfile";
const RELEASE_SMOKE = "vp exec node scripts/release-smoke.ts";
const I18N = "vp exec node scripts/plusplus-i18n.ts";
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
  readonly failingGates?: ReadonlyArray<string>;
}

interface Fixture {
  readonly checks: ChecksModule["Service"];
  readonly store: RunStore["Service"];
  readonly folder: string;
  readonly behave: (behaviour: Behaviour) => void;
  /** Commands and script stages, in the order they started. */
  readonly calls: ReadonlyArray<string>;
  /** The check results after every saved change. */
  readonly saves: ReadonlyArray<ReadonlyArray<Check>>;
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

/** A merge of `release` into `main` that is staged and not committed. */
const makeMerge = Effect.fnUntraced(function* (
  folder: string,
  git: Fixture["git"],
  write: Fixture["write"],
) {
  const commit = (file: string) =>
    write(file, `${file}\n`).pipe(
      Effect.andThen(git("add", file)),
      Effect.andThen(git("commit", "--quiet", "-m", file)),
    );
  yield* git("init", "--quiet", "--initial-branch=main");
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

const withChecks = <A, E, R>(body: (fixture: Fixture) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-merge-checks-" });
    const folder = path.join(root, "folder");
    yield* fileSystem.makeDirectory(folder);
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
    const pins = yield* makeMerge(folder, git, write);

    let behaviour: Behaviour = {};
    const calls: string[] = [];
    const saves: ReadonlyArray<Check>[] = [];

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
            const ids = stage === "state" ? STATE_IDS : GATE_IDS;
            for (const { id, label } of queuedChecks().filter((check) => ids.includes(check.id))) {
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
                  findings: failed ? [{ path: "fork.txt", message: `${id} broke` }] : [],
                },
              });
            }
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
            store
              .change(runId, allowed, change)
              .pipe(Effect.tap((run) => Effect.sync(() => saves.push(run.checks.results)))),
        });
      }),
    ).pipe(Layer.provide(layerStore(root)));
    const layerChecks = Checks.layer.pipe(
      Layer.provide(layerFakes),
      Layer.provideMerge(layerRecording),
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

describe("run", () => {
  it.live("reports every failure of one pass and saves each finished check once", () =>
    withChecks(({ checks, create, behave, calls, saves }) =>
      Effect.gen(function* () {
        behave({ ...failing(CHECK, RELEASE_SMOKE), failingGates: ["replay-identity"] });

        const outcome = yield* checks.run(yield* create());

        const { state, results } = checksOf(outcome);
        expect(state).toBe("failed");
        expect(idsIn(results, "failed")).toEqual(["check", "release-smoke", "replay-identity"]);
        expect(idsIn(results, "queued")).toEqual([]);
        expect(idsIn(results, "running")).toEqual([]);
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

  it.live("still runs the checks that need only git when the install fails", () =>
    withChecks(({ checks, create, behave, calls }) =>
      Effect.gen(function* () {
        behave(failing(INSTALL));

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
  it.live("stages the fixes and makes the fix of a locked file its result", () =>
    withChecks(({ checks, create, store, git, read }) =>
      Effect.gen(function* () {
        const run = yield* create(failedOn(["fork.txt"]));

        const saved = yield* checks.saveFix(run, [
          { path: "upstream.txt", text: "fixed upstream\n" },
          { path: "fork.txt", text: "fixed fork\n" },
        ]);

        expect(yield* read("fork.txt")).toBe("fixed fork\n");
        expect(yield* git("show", ":upstream.txt")).toBe("fixed upstream");
        expect(yield* git("show", ":fork.txt")).toBe("fixed fork");
        const [item] = saved.items;
        expect(item).toMatchObject({
          revision: 4,
          decision: {
            by: "you",
            choice: "custom",
            skipped: { whole: false, labels: ["one change"] },
          },
        });
        const result = yield* store.getBlob(RUN_ID, item!.decision!.result!);
        expect(new TextDecoder().decode(result)).toBe("fixed upstream\n");
      }),
    ),
  );

  it.live("refuses all files when one path is unknown, leaves the folder or follows a link", () =>
    withChecks(({ checks, create, folder, read }) =>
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
        ];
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
        expect(yield* fileSystem.readDirectory(outside)).toEqual([]);
      }),
    ),
  );
});
