// oxlint-disable effecttsgo/node-builtin-import -- Temporary repositories and junctions need node:fs.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { GitCommandError, ProjectId, ThreadId } from "@t3tools/contracts";
import { MergeFailure, type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import { ProjectService, ServerConfig } from "../facade.ts";
import { GitVcsDriver, ProcessRunner } from "../facade.server.ts";
import * as Cleanup from "./cleanup.ts";
import * as KeptWork from "./keptWork.ts";
import { LegacyRuns } from "./legacyRuns.ts";
import { MergeConfig } from "./mergeConfig.ts";
import { CleanupModule, type Leftover, type Loss, RunStore } from "./modules.ts";
import { createRun } from "./runMachine.ts";

const TAG = "v1.2.3";
const BRANCH = `sync/upstream-${TAG}`;
const TAG_REF = `refs/upstream-sync/${TAG}`;
const BASE_REF = "refs/remotes/origin/main";
const HEAD = "1111111111111111111111111111111111111111";
const NOW = "2026-01-01T00:00:00.000Z";
const SENTINEL = "outside the merge folder\n";
const IDENTITY_FILE = "upstream-merge-folder-identity";

const samePath = (left: string, right: string) => {
  const normalize = (value: string) => {
    const resolved = NodePath.resolve(value);
    return NodePath.sep === "\\" ? resolved.toLowerCase() : resolved;
  };
  return normalize(left) === normalize(right);
};

const filesOnly = (leftover: Leftover): Loss => ({
  realFiles: leftover.realFiles,
  commits: [],
});

const asLoss = (answer: Loss | { readonly kept: ReadonlyArray<string> } | null) => {
  if (answer !== null && !("commits" in answer)) throw new Error("unexpected kept answer");
  return answer;
};

const assertInside = (root: string, target: string) => {
  const relative = NodePath.relative(root, NodePath.resolve(target));
  expect(relative).not.toBe("");
  expect(!relative.startsWith("..") && !NodePath.isAbsolute(relative)).toBe(true);
};

const unlinkLinks = (root: string, directory: string) => {
  for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
    const target = NodePath.join(directory, entry.name);
    if (entry.isSymbolicLink()) {
      assertInside(root, target);
      NodeFS.unlinkSync(target);
    } else if (entry.isDirectory()) {
      unlinkLinks(root, target);
    }
  }
};

const removeTree = (root: string, target: string, sentinel: string) => {
  assertInside(root, target);
  if (NodeFS.existsSync(target)) {
    unlinkLinks(root, target);
    NodeFS.rmSync(target, { recursive: true, force: true });
  }
  expect(NodeFS.readFileSync(sentinel, "utf8")).toBe(SENTINEL);
};

const makeFixture = Effect.acquireRelease(
  Effect.sync(() => {
    const root = NodeFS.realpathSync.native(
      NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cleanup-unit-")),
    );
    const checkout = NodePath.join(root, "repo");
    const folder = `${checkout}-upstream-sync-${TAG}`;
    const sentinel = NodePath.join(root, "external", "sentinel.txt");
    NodeFS.mkdirSync(NodePath.join(checkout, ".git"), { recursive: true });
    NodeFS.mkdirSync(NodePath.dirname(sentinel), { recursive: true });
    NodeFS.writeFileSync(sentinel, SENTINEL);
    return { root, checkout, folder, sentinel };
  }),
  ({ root, sentinel }) =>
    Effect.sync(() => {
      unlinkLinks(root, root);
      assertInside(NodePath.dirname(root), root);
      NodeFS.rmSync(root, { recursive: true, force: true });
      expect(NodeFS.existsSync(sentinel)).toBe(false);
    }),
);
type Fixture = Effect.Success<typeof makeFixture>;

const makeRun = (fixture: Fixture, overrides: Partial<Run> = {}): Run => {
  const run = createRun({
    runId: "run-1",
    projectId: ProjectId.make("project-1"),
    forkCheckoutPath: fixture.checkout,
    tag: TAG,
    release: { state: "ready", tag: TAG, attention: "new", skipped: [] },
    pins: { baseSha: HEAD, upstreamSha: HEAD, mergeBaseSha: HEAD },
    now: NOW,
  });
  return {
    ...run,
    step: "decide",
    status: "removing",
    removal: { reason: "discard", stage: "stop-work", from: { step: "decide", status: "waiting" } },
    ...overrides,
  };
};

const realGit = (cwd: string, ...args: ReadonlyArray<string>) => {
  const output = NodeChildProcess.execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
  }).trim();
  if (args[0] === "worktree" && args[1] === "add") {
    const folder = args.find((part) => NodePath.isAbsolute(part));
    if (folder !== undefined) {
      const gitFile = NodePath.join(folder, ".git");
      const target = NodeFS.readFileSync(gitFile, "utf8")
        .replace(/^gitdir: /u, "")
        .trim();
      NodeFS.writeFileSync(
        NodePath.join(NodePath.resolve(folder, target), "upstream-merge-run"),
        "upstream-merge run run-1\n",
      );
    }
  }
  return output;
};

const makeRealHistory = (fixture: Fixture) => {
  realGit(fixture.checkout, "init", "--initial-branch=main");
  realGit(fixture.checkout, "config", "user.name", "Cleanup Test");
  realGit(fixture.checkout, "config", "user.email", "cleanup@example.invalid");
  realGit(fixture.checkout, "config", "commit.gpgsign", "false");
  realGit(fixture.checkout, "config", "core.autocrlf", "false");
  NodeFS.writeFileSync(NodePath.join(fixture.checkout, "history.txt"), "base\n");
  realGit(fixture.checkout, "add", "history.txt");
  realGit(fixture.checkout, "commit", "-m", "base");
  const base = realGit(fixture.checkout, "rev-parse", "HEAD");
  NodeFS.writeFileSync(NodePath.join(fixture.checkout, "history.txt"), "base\nmerged\n");
  realGit(fixture.checkout, "commit", "-am", "merged upstream");
  const merged = realGit(fixture.checkout, "rev-parse", "HEAD");
  realGit(fixture.checkout, "update-ref", BASE_REF, base);
  realGit(fixture.checkout, "update-ref", TAG_REF, merged);
  realGit(
    fixture.checkout,
    "update-ref",
    "--create-reflog",
    "-m",
    "upstream-merge run run-1",
    `refs/heads/${BRANCH}`,
    merged,
  );
  return { base, merged };
};

const moveBaseAfterMerge = (fixture: Fixture) => {
  NodeFS.writeFileSync(NodePath.join(fixture.checkout, "history.txt"), "base\nmerged\nmoved\n");
  realGit(fixture.checkout, "commit", "-am", "base moves after merging");
  const moved = realGit(fixture.checkout, "rev-parse", "HEAD");
  realGit(fixture.checkout, "update-ref", BASE_REF, moved);
  return moved;
};

interface HarnessOptions {
  readonly onSaved?: (run: Run) => Effect.Effect<void>;
  readonly workerGate?: Effect.Effect<void>;
  readonly workerFails?: Ref.Ref<boolean>;
  readonly removeFails?: Ref.Ref<boolean>;
  readonly projectListFails?: Ref.Ref<boolean>;
  readonly realGit?: boolean;
  readonly isExecutable?: boolean;
  readonly mixedCaseResolve?: boolean;
  readonly realDriver?: boolean;
  readonly workerRemovesBeforeGate?: boolean;
  readonly ownedByRun?: boolean;
  readonly renameFails?: Ref.Ref<boolean>;
  readonly removeErrorText?: string;
  readonly workerErrorOutput?: string;
  readonly secondProject?: boolean;
  readonly onGit?: (
    args: ReadonlyArray<string>,
    fixture: Fixture,
  ) => Effect.Effect<void, GitCommandError>;
  readonly onRename?: (fixture: Fixture) => void;
  readonly afterRename?: (fixture: Fixture) => void;
  readonly configFails?: boolean;
  readonly truncatedStatus?: boolean;
  readonly truncatedDeletedStatus?: boolean;
  readonly worktreeListFails?: boolean;
  readonly workerTimeout?: Ref.Ref<boolean>;
  readonly reflogFails?: boolean;
  readonly branchForeign?: boolean;
  readonly identityWriteFails?: boolean;
  readonly onWorker?: (fixture: Fixture) => void;
}

const makeHarness = Effect.fnUntraced(function* (fixture: Fixture, options: HarnessOptions = {}) {
  const current = yield* Ref.make(makeRun(fixture));
  const saved = yield* Ref.make<ReadonlyArray<Run>>([]);
  const registrations = yield* Ref.make<ReadonlyMap<string, "registered" | "locked">>(new Map());
  const refs = yield* Ref.make<ReadonlyMap<string, string>>(
    new Map([
      [`refs/heads/${BRANCH}`, HEAD],
      [TAG_REF, HEAD],
      [BASE_REF, HEAD],
    ]),
  );
  const reachable = yield* Ref.make<ReadonlySet<string>>(new Set([HEAD]));
  const gitCalls = yield* Ref.make<ReadonlyArray<ReadonlyArray<string>>>([]);
  const workerStarted = yield* Deferred.make<void>();
  const workerFinishes = yield* Effect.forEach(Array.from({ length: 8 }), () =>
    Deferred.make<void>(),
  );
  const workerFinished = workerFinishes[0]!;
  const workerFinishedAgain = workerFinishes[1]!;
  const workerCalls = yield* Ref.make(0);
  const events = yield* Ref.make<ReadonlyArray<string>>([]);
  const workerFails = options.workerFails ?? (yield* Ref.make(false));
  const removeFails = options.removeFails ?? (yield* Ref.make(false));
  const projectListFails = options.projectListFails ?? (yield* Ref.make(false));
  const processInputs = yield* Ref.make<ReadonlyArray<ProcessRunner.ProcessRunInput>>([]);
  const basePath = yield* Path.Path;
  const baseFileSystem = yield* FileSystem.FileSystem;
  const renameFails = options.renameFails ?? (yield* Ref.make(false));
  const renameFailed = yield* Deferred.make<void>();
  const fileSystem: FileSystem.FileSystem = {
    ...baseFileSystem,
    writeFileString: (target, contents, writeOptions) =>
      options.identityWriteFails === true && target.endsWith(IDENTITY_FILE)
        ? Effect.fail(
            PlatformError.badArgument({
              module: "cleanup.test",
              method: "writeFileString",
              description: "injected identity write failure",
            }),
          )
        : baseFileSystem.writeFileString(target, contents, writeOptions),
    rename: (from, to) =>
      Ref.get(renameFails).pipe(
        Effect.flatMap((fails) =>
          fails
            ? Effect.sync(() => options.onRename?.(fixture)).pipe(
                Effect.andThen(Deferred.succeed(renameFailed, undefined)),
                Effect.andThen(
                  Effect.fail(
                    PlatformError.badArgument({
                      module: "cleanup.test",
                      method: "rename",
                      description: "injected rename lock",
                    }),
                  ),
                ),
              )
            : Effect.sync(() => options.onRename?.(fixture)).pipe(
                Effect.andThen(baseFileSystem.rename(from, to)),
                Effect.tap(() => Effect.sync(() => options.afterRename?.(fixture))),
              ),
        ),
      ),
  };
  let alternateCase = false;
  const pathService: Path.Path = {
    ...basePath,
    resolve: (...segments) => {
      const resolved = basePath.resolve(...segments);
      if (
        options.mixedCaseResolve !== true ||
        !segments.some((part) => part.includes(".removing-"))
      ) {
        return resolved;
      }
      alternateCase = !alternateCase;
      return alternateCase ? resolved.toUpperCase() : resolved.toLowerCase();
    },
  };

  const store: RunStore["Service"] = {
    get: () => Ref.get(current),
    current: () => Ref.get(current),
    byWorktree: () => (options.ownedByRun === true ? Ref.get(current) : Effect.succeed(null)),
    create: (run) => Ref.set(current, run).pipe(Effect.as(run)),
    change: (_runId, _allowed, change) =>
      Ref.updateAndGet(current, change).pipe(
        Effect.tap((run) => Ref.update(saved, (runs) => [...runs, run])),
        Effect.tap((run) =>
          Ref.update(events, (entries) => [...entries, `saved:${run.removal?.stage ?? "none"}`]),
        ),
        Effect.tap((run) => options.onSaved?.(run) ?? Effect.void),
      ),
    report: () => Effect.void,
    putBlob: () => Effect.die("unused"),
    getBlob: () => Effect.die("unused"),
    appendOutput: () => Effect.void,
    trackChild: () => Effect.void,
    changes: () => Stream.empty,
  };

  const unexpectedGit = (args: ReadonlyArray<string>) =>
    new GitCommandError({
      operation: "cleanup.test",
      command: `git ${args.join(" ")}`,
      cwd: fixture.checkout,
      detail: "unexpected git call",
    });
  const result = (exitCode: number, stdout = "", stderr = ""): GitVcsDriver.ExecuteGitResult => ({
    exitCode: ChildProcessSpawner.ExitCode(exitCode),
    stdout,
    stderr,
    stdoutTruncated: false,
    stderrTruncated: false,
  });
  const execute: GitVcsDriver.GitVcsDriver["Service"]["execute"] = (input) =>
    Effect.gen(function* () {
      const { args } = input;
      yield* Ref.update(gitCalls, (calls) => [...calls, args]);
      yield* Ref.update(events, (entries) => [...entries, `git:${args.join(" ")}`]);
      if (args[0] === "worktree" && args[1] === "list") {
        if (options.worktreeListFails === true) {
          return result(128, "", "fatal: worktree list failed");
        }
        const listed = yield* Ref.get(registrations);
        const withPresent =
          NodeFS.existsSync(NodePath.join(fixture.folder, ".git")) &&
          ![...listed.keys()].some((path) => samePath(path, fixture.folder))
            ? new Map(listed).set(fixture.folder, "registered" as const)
            : listed;
        const allRefs = yield* Ref.get(refs);
        const head =
          allRefs.get(`refs/heads/${BRANCH}`) ??
          (options.realGit === true ? realGit(fixture.checkout, "rev-parse", "HEAD") : HEAD);
        const lock = (yield* Ref.get(current)).runId;
        const records = [...withPresent].map(([path, state]) =>
          [
            `worktree ${path}`,
            `HEAD ${head}`,
            `branch refs/heads/${BRANCH}`,
            ...(state === "locked" ? [`locked upstream-merge run ${lock}`] : []),
          ].join("\0"),
        );
        return result(0, records.length === 0 ? "" : `${records.join("\0\0")}\0\0`);
      }
      if (args[0] === "worktree" && args[1] === "unlock") {
        const target = args.at(-1)!;
        yield* Ref.update(registrations, (listed) => {
          const next = new Map(listed);
          if (next.get(target) === "locked") next.set(target, "registered");
          return next;
        });
        return result(0);
      }
      if (args[0] === "branch" && args[1] === "-D") {
        const name = args.at(-1)!;
        if (options.realGit === true && (yield* Ref.get(refs)).has(`refs/heads/${name}`)) {
          realGit(fixture.checkout, "branch", "-D", name);
        }
        const existing = (yield* Ref.get(refs)).get(`refs/heads/${name}`);
        if (existing === undefined) return result(1, "", `error: branch '${name}' not found`);
        yield* Ref.update(refs, (all) => {
          const next = new Map(all);
          next.delete(`refs/heads/${name}`);
          return next;
        });
        return result(0);
      }
      if (args[0] === "update-ref" && args[1] === "-d") {
        const refIndex = args[2] === "--no-deref" ? 3 : 2;
        const ref = args[refIndex]!;
        const current = (yield* Ref.get(refs)).get(ref);
        const expected = args[refIndex + 1];
        if (expected !== undefined && current !== undefined && current !== expected) {
          return result(1, "", "error: cannot lock ref: is at a different value");
        }
        if (options.realGit === true && current !== undefined) {
          realGit(fixture.checkout, "update-ref", "-d", ref);
        }
        yield* Ref.update(refs, (all) => {
          const next = new Map(all);
          next.delete(ref);
          return next;
        });
        return result(0);
      }
      if (args[0] === "show-ref" && options.realGit === true) {
        const executed = NodeChildProcess.spawnSync("git", ["-C", fixture.checkout, ...args], {
          encoding: "utf8",
        });
        return result(executed.status ?? 1, executed.stdout, executed.stderr);
      }
      if (args[0] === "show-ref" && args.includes("--hash")) {
        const sha = (yield* Ref.get(refs)).get(args.at(-1)!);
        return sha === undefined ? result(128) : result(0, `${sha}\n`);
      }
      if (args[0] === "show-ref") {
        const exists = (yield* Ref.get(refs)).has(args.at(-1)!);
        return result(exists ? 0 : 1);
      }
      if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
        const dotGit = NodePath.join(input.cwd, ".git");
        const expected = `gitdir: ${NodePath.join(fixture.checkout, ".git", "worktrees", "repo")}\n`;
        if (!NodeFS.existsSync(dotGit) || NodeFS.statSync(dotGit).isDirectory()) {
          return result(128);
        }
        if (NodeFS.readFileSync(dotGit, "utf8") !== expected) return result(128);
        return result(
          0,
          `${input.cwd}\n${NodePath.join(fixture.checkout, ".git")}\n${NodePath.join(fixture.checkout, ".git", "worktrees", "repo")}\n`,
        );
      }
      if (args[0] === "rev-parse" && args.includes("--git-common-dir")) {
        return result(0, `${NodePath.join(fixture.checkout, ".git")}\n`);
      }
      if (args[0] === "reflog") {
        if (options.reflogFails === true) return result(128, "", "fatal: reflog failed");
        const mark =
          options.branchForeign === true
            ? "a different creation"
            : `upstream-merge run ${(yield* Ref.get(current)).runId}`;
        return result(0, `${mark}\n`);
      }
      if (args[0] === "rev-parse" && args.includes("--show-prefix")) return result(0);
      if (args[0] === "ls-files") return result(0);
      if (args[0] === "checkout-index") return result(0);
      if (args.includes("status") && args.includes("--porcelain=v1")) {
        if (
          (options.truncatedStatus === true || options.truncatedDeletedStatus === true) &&
          input.appendTruncationMarker === true
        ) {
          const deleted = options.truncatedDeletedStatus === true;
          const output =
            Array.from(
              { length: 12 },
              (_, index) => `${deleted ? " D" : "??"} file-${index + 1}.txt\0`,
            ).join("") + "?? incomplete-marker";
          return { ...result(0, output), stdoutTruncated: true };
        }
        return result(0);
      }
      if (args[0] === "symbolic-ref") {
        return result(0, `refs/heads/${BRANCH}\n`);
      }
      if (args[0] === "cat-file") {
        const sha = args.at(-1)?.replace(/\^\{commit\}$/u, "");
        const known = [...(yield* Ref.get(refs)).values()].includes(sha ?? "");
        return known ? result(0) : result(128, "", `fatal: Not a valid object name ${sha}`);
      }
      if (args[0] === "for-each-ref") {
        const sha = args[2];
        const output = [...(yield* Ref.get(refs))]
          .filter(
            ([ref, value]) =>
              value === sha && /^(refs\/heads|refs\/tags|refs\/remotes)\//u.test(ref),
          )
          .map(([ref]) => `${ref}\n`)
          .join("");
        return result(0, output);
      }
      if (args[0] === "config" && args[1] === "--remove-section") {
        return result(options.configFails === true ? 128 : 0, "", "fatal: localized failure");
      }
      if (args[0] === "merge-base") {
        if (options.realGit === true) {
          const executed = NodeChildProcess.spawnSync("git", ["-C", fixture.checkout, ...args], {
            encoding: "utf8",
          });
          return result(executed.status ?? 1, executed.stdout, executed.stderr);
        }
        const [sha, base] = args.slice(-2);
        const all = yield* Ref.get(refs);
        if (base === undefined || sha === undefined || !all.has(base)) {
          return result(128, "", `fatal: no ref ${base ?? "unknown"}`);
        }
        return result((yield* Ref.get(reachable)).has(sha) ? 0 : 1);
      }
      return yield* unexpectedGit(args);
    });

  const git = {
    execute,
    removeWorktree: (input: { readonly path: string }) =>
      Effect.gen(function* () {
        yield* Ref.update(events, (entries) => [...entries, `remove:${input.path}`]);
        const registration = [...(yield* Ref.get(registrations))].find(([path]) =>
          samePath(path, input.path),
        );
        if (registration?.[1] === "locked") {
          return yield* new GitCommandError({
            operation: "cleanup.test",
            command: "git worktree remove",
            cwd: fixture.checkout,
            detail: "fatal: cannot remove a locked working tree",
          });
        }
        if (yield* Ref.get(removeFails)) {
          return yield* new GitCommandError({
            operation: "cleanup.test",
            command: "git worktree remove",
            cwd: fixture.checkout,
            detail: options.removeErrorText ?? "git worktree remove failed",
            ...(options.removeErrorText === undefined
              ? { cause: new Error(`Error: EBUSY: resource busy, rename '${input.path}/held.txt'`) }
              : {}),
          });
        }
        yield* Ref.update(registrations, (listed) => {
          const next = new Map(listed);
          for (const path of next.keys()) if (samePath(path, input.path)) next.delete(path);
          return next;
        });
        removeTree(fixture.root, input.path, fixture.sentinel);
      }),
  } as unknown as GitVcsDriver.GitVcsDriver["Service"];
  const actualGit = options.realDriver === true ? yield* GitVcsDriver.GitVcsDriver : null;
  const hookedGit =
    actualGit !== null && options.onGit !== undefined
      ? {
          ...actualGit,
          execute: (input: Parameters<typeof actualGit.execute>[0]) =>
            options.onGit!(input.args, fixture).pipe(Effect.andThen(actualGit.execute(input))),
        }
      : actualGit;

  const runner: ProcessRunner.ProcessRunner["Service"] = {
    run: (input) =>
      Effect.gen(function* () {
        yield* Ref.update(processInputs, (inputs) => [...inputs, input]);
        const target = input.args.at(-1)!;
        assertInside(fixture.root, target);
        const attempt = yield* Ref.updateAndGet(workerCalls, (count) => count + 1);
        const finished = workerFinishes[Math.min(attempt - 1, workerFinishes.length - 1)]!;
        const work = Effect.gen(function* () {
          yield* Ref.update(events, (entries) => [...entries, `worker:${target}`]);
          if (options.workerRemovesBeforeGate === true) {
            removeTree(fixture.root, target, fixture.sentinel);
          }
          if (options.workerTimeout !== undefined && (yield* Ref.get(options.workerTimeout))) {
            return yield* new ProcessRunner.ProcessTimeoutError({
              command: input.command,
              argumentCount: input.args.length,
              cwd: input.cwd,
              timeoutMs: 900_000,
            });
          }
          yield* Deferred.succeed(workerStarted, undefined);
          yield* Effect.sync(() => options.onWorker?.(fixture));
          yield* options.workerGate ?? Effect.void;
          if (yield* Ref.get(workerFails)) {
            return {
              stdout: "",
              stderr: options.workerErrorOutput ?? `'${target}' is locked`,
              code: ChildProcessSpawner.ExitCode(1),
              timedOut: false,
              stdoutTruncated: false,
              stderrTruncated: false,
              stdoutInvalidUtf8: false,
              stderrInvalidUtf8: false,
            };
          }
          removeTree(fixture.root, target, fixture.sentinel);
          return {
            stdout: "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          };
        });
        const timed =
          input.timeout === undefined
            ? work
            : work.pipe(
                Effect.timeoutOrElse({
                  duration: input.timeout,
                  orElse: () =>
                    Effect.fail(
                      new ProcessRunner.ProcessTimeoutError({
                        command: input.command,
                        argumentCount: input.args.length,
                        cwd: input.cwd,
                        timeoutMs: 900_000,
                      }),
                    ),
                }),
              );
        return yield* timed.pipe(Effect.ensuring(Deferred.succeed(finished, undefined)));
      }),
  };

  const layer = Cleanup.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        Layer.succeed(FileSystem.FileSystem, fileSystem),
        Layer.succeed(Path.Path, pathService),
        Layer.succeed(RunStore, store),
        Layer.succeed(GitVcsDriver.GitVcsDriver, hookedGit ?? git),
        Layer.succeed(ProcessRunner.ProcessRunner, runner),
        Layer.succeed(LegacyRuns, { read: Effect.succeed({ runs: [], unreadable: [] }) }),
        Layer.succeed(MergeConfig, { tag: null, baseBranch: "main", error: null }),
        Layer.succeed(HostProcess.ExecutablePath, "fixture-executable"),
        Layer.succeed(HostProcess.IsExecutable, options.isExecutable ?? false),
        Layer.succeed(HostProcess.Environment, { T3_FIXTURE_ENV: "present" }),
        Layer.succeed(ProjectService.ProjectService, {
          listShells: () =>
            Ref.get(projectListFails).pipe(
              Effect.flatMap((fails) =>
                fails
                  ? Effect.fail(
                      new MergeFailure({
                        code: "operation_failed",
                        message: "project list unavailable",
                      }),
                    )
                  : Effect.succeed([
                      { workspaceRoot: fixture.checkout },
                      ...(options.secondProject === true
                        ? [{ workspaceRoot: NodePath.join(fixture.root, "second") }]
                        : []),
                    ]),
              ),
            ),
        } as unknown as ProjectService.ProjectService["Service"]),
      ),
    ),
    Layer.provide(NodeServices.layer),
  );

  const addFolder = (contents: ReadonlyArray<string> = []) => {
    NodeFS.mkdirSync(fixture.folder, { recursive: true });
    const admin = NodePath.join(fixture.checkout, ".git", "worktrees", "repo");
    NodeFS.mkdirSync(admin, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(fixture.folder, ".git"), `gitdir: ${admin}\n`);
    NodeFS.writeFileSync(NodePath.join(admin, "upstream-merge-run"), "upstream-merge run run-1\n");
    for (const name of contents) NodeFS.writeFileSync(NodePath.join(fixture.folder, name), name);
  };

  return {
    layer,
    current,
    saved,
    registrations,
    refs,
    reachable,
    gitCalls,
    workerStarted,
    workerFinished,
    workerFinishedAgain,
    workerFinishes,
    workerCalls,
    processInputs,
    events,
    workerFails,
    removeFails,
    renameFailed,
    projectListFails,
    addFolder,
  };
});
type Harness = Effect.Success<ReturnType<typeof makeHarness>>;

const withHarness = <A, E, R>(
  body: (context: {
    readonly fixture: Fixture;
    readonly harness: Harness;
  }) => Effect.Effect<A, E, CleanupModule | Scope.Scope | R>,
  options: HarnessOptions = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeFixture;
      const serverConfig = ServerConfig.ServerConfig.layerTest(
        fixture.checkout,
        NodePath.join(fixture.root, "driver-state"),
      ).pipe(Layer.provide(NodeServices.layer));
      const dependencies = GitVcsDriver.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, serverConfig)),
      );
      const harness = yield* makeHarness(fixture, options).pipe(
        Effect.provide(dependencies),
        Effect.orDie,
      );
      return yield* body({ fixture, harness }).pipe(Effect.provide(harness.layer));
    }),
  );

it.effect("saves every removal stage before starting its work", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      harness.addFolder(["work.txt"]);
      yield* Ref.set(harness.registrations, new Map([[fixture.folder, "registered"]]));
      const cleanup = yield* CleanupModule;
      const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
      expect(outcome).toMatchObject({ status: "discarded" });
      expect((yield* Ref.get(harness.saved)).map((run) => run.removal?.stage)).toEqual([
        "stop-work",
        "folder",
        "branch",
        "verify",
      ]);
      const events = yield* Ref.get(harness.events);
      expect(events.indexOf("saved:folder")).toBeLessThan(
        events.findIndex(
          (event, index) =>
            index > events.indexOf("saved:folder") && event.startsWith("git:worktree list"),
        ),
      );
      expect(events.indexOf("saved:branch")).toBeLessThan(
        events.findIndex((event) => event.startsWith("git:branch -D")),
      );
      expect(events.indexOf("saved:verify")).toBeLessThan(
        events.findIndex(
          (event, index) =>
            index > events.indexOf("saved:verify") && event.startsWith("git:show-ref"),
        ),
      );
      expect(NodeFS.existsSync(fixture.folder)).toBe(false);
    }),
  ),
);

it.effect("clear reports both the real files and unreachable commit before removal", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      harness.addFolder(["work.txt"]);
      const unreachable = "4444444444444444444444444444444444444444";
      yield* Ref.update(harness.refs, (refs) =>
        new Map(refs).set(`refs/heads/${BRANCH}`, unreachable),
      );
      const cleanup = yield* CleanupModule;
      const leftover = yield* cleanup.inspect(fixture.folder);
      const loss = asLoss(yield* cleanup.clear(leftover, undefined));
      expect(loss).toEqual({ realFiles: leftover.realFiles, commits: [unreachable] });
      expect(NodeFS.readFileSync(NodePath.join(fixture.folder, "work.txt"), "utf8")).toBe(
        "work.txt",
      );
      expect((yield* Ref.get(harness.refs)).has(`refs/heads/${BRANCH}`)).toBe(true);

      expect(yield* cleanup.clear(leftover, loss!)).toBeNull();
      expect(NodeFS.existsSync(fixture.folder)).toBe(false);
      expect((yield* Ref.get(harness.refs)).has(`refs/heads/${BRANCH}`)).toBe(false);
    }),
  ),
);

it.effect("finishes the foreground stages before background deletion", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        harness.addFolder(["work.txt"]);
        const cleanup = yield* CleanupModule;
        const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
        expect(outcome).toMatchObject({ status: "discarded" });
        yield* Deferred.await(harness.workerStarted);
        expect(NodeFS.existsSync(`${fixture.folder}.removing-run-1`)).toBe(true);
        expect(yield* Ref.get(harness.current)).toMatchObject({
          removal: { stage: "verify" },
        });
      }),
    { workerGate: Effect.never },
  ),
);

it.effect.each(["foreign", "checkout", "parent", "link", "prefix"] as const)(
  "refuses to remove a %s path without changing disk or git",
  (kind) =>
    withHarness(({ fixture, harness }) =>
      Effect.gen(function* () {
        let target = fixture.folder;
        if (kind === "foreign") {
          const checkout = NodePath.join(fixture.root, "foreign");
          target = `${checkout}-upstream-sync-${TAG}`;
          NodeFS.mkdirSync(NodePath.join(checkout, ".git"), { recursive: true });
          NodeFS.mkdirSync(target);
          NodeFS.writeFileSync(NodePath.join(target, "work.txt"), "keep\n");
        } else if (kind === "checkout") {
          target = fixture.checkout;
        } else if (kind === "parent") {
          target = fixture.root;
        } else if (kind === "link") {
          const destination = NodePath.join(fixture.root, "linked-target");
          NodeFS.mkdirSync(destination);
          NodeFS.writeFileSync(NodePath.join(destination, "work.txt"), "keep\n");
          NodeFS.symlinkSync(destination, fixture.folder, "junction");
        } else {
          target = `${fixture.folder}-copy`;
          NodeFS.mkdirSync(target);
          NodeFS.writeFileSync(NodePath.join(target, "work.txt"), "keep\n");
        }
        yield* Ref.update(harness.current, (run) => ({ ...run, worktreePath: target }));
        const before = yield* Ref.get(harness.refs);
        const cleanup = yield* CleanupModule;
        const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
        expect(outcome).toHaveProperty("stopped");
        expect(NodeFS.existsSync(target)).toBe(true);
        expect(yield* Ref.get(harness.refs)).toEqual(before);
        expect(yield* Ref.get(harness.workerCalls)).toBe(0);
        expect(yield* Ref.get(harness.saved)).toEqual([]);
        expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
      }),
    ),
);

it.effect.each(["stop-work", "folder", "branch", "verify"] as const)(
  "repeats safely after %s and after success",
  (stage) =>
    withHarness(({ fixture, harness }) =>
      Effect.gen(function* () {
        harness.addFolder(["work.txt"]);
        yield* Ref.set(harness.registrations, new Map([[fixture.folder, "locked"]]));
        if (stage === "branch" || stage === "verify") {
          removeTree(fixture.root, fixture.folder, fixture.sentinel);
          yield* Ref.set(harness.registrations, new Map());
        }
        if (stage === "verify") {
          yield* Ref.set(harness.refs, new Map([[BASE_REF, HEAD]]));
        }
        yield* Ref.update(harness.current, (run) => ({
          ...run,
          removal: { ...run.removal!, stage },
        }));
        const cleanup = yield* CleanupModule;
        const first = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
        const second = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
        expect(first).toMatchObject({ status: "discarded" });
        expect(second).toMatchObject({ status: "discarded" });
        expect(NodeFS.existsSync(fixture.folder)).toBe(false);
        expect((yield* Ref.get(harness.refs)).has(`refs/heads/${BRANCH}`)).toBe(false);
        expect((yield* Ref.get(harness.refs)).has(TAG_REF)).toBe(false);
      }),
    ),
);

it.effect("refuses pushed discard until its pull request is closed", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      harness.addFolder(["work.txt"]);
      yield* Ref.update(harness.current, (run): Run => ({
        ...run,
        ship: { stage: "push", pushedSha: HEAD, requiredChecks: [] },
      }));
      const cleanup = yield* CleanupModule;
      const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
      expect(refused).toHaveProperty("stopped");
      expect(NodeFS.existsSync(fixture.folder)).toBe(true);
      yield* Ref.update(harness.current, (run): Run => ({
        ...run,
        ship: { ...run.ship!, stage: "pr-closed" },
      }));
      expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
        status: "discarded",
      });
    }),
  ),
);

it.effect("close uses the real commit reachability direction and accepts a moved base", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = makeRealHistory(fixture);
        harness.addFolder(["work.txt"]);
        yield* Ref.set(
          harness.refs,
          new Map([
            [`refs/heads/${BRANCH}`, history.merged],
            [TAG_REF, history.merged],
            [BASE_REF, history.base],
          ]),
        );
        yield* Ref.update(harness.current, (run): Run => ({
          ...run,
          step: "land",
          commit: {
            sha: history.merged,
            parents: [history.base, history.merged],
            tree: history.merged,
          },
          removal: { reason: "close", stage: "stop-work", from: { step: "land", status: "done" } },
        }));
        const cleanup = yield* CleanupModule;
        const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
        expect(refused).toHaveProperty("stopped");
        expect(NodeFS.existsSync(fixture.folder)).toBe(true);
        expect((yield* Ref.get(harness.refs)).has(`refs/heads/${BRANCH}`)).toBe(true);

        const moved = moveBaseAfterMerge(fixture);
        yield* Ref.update(harness.refs, (refs) => new Map(refs).set(BASE_REF, moved));
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
          status: "closed",
        });
      }),
    { realGit: true },
  ),
);

it.effect("close of an outside merge checks the upstream pin", () =>
  withHarness(({ harness }) =>
    Effect.gen(function* () {
      harness.addFolder([]);
      const outside = "2222222222222222222222222222222222222222";
      yield* Ref.update(harness.current, (run): Run => ({
        ...run,
        outside: true,
        pins: { ...run.pins, upstreamSha: outside },
        commit: { sha: HEAD, parents: [HEAD, HEAD], tree: HEAD },
        removal: { reason: "close", stage: "stop-work", from: { step: "land", status: "done" } },
      }));
      const cleanup = yield* CleanupModule;
      expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toHaveProperty(
        "stopped",
      );
      yield* Ref.update(harness.reachable, (shas) => new Set(shas).add(outside));
      expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
        status: "closed",
      });
    }),
  ),
);

it.live("rebuild removes an unmerged owned run", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        yield* Ref.update(harness.current, (run): Run => ({
          ...run,
          commit: {
            sha: history.merged,
            parents: [history.base, history.merged],
            tree: history.merged,
          },
          removal: {
            reason: "rebuild",
            stage: "stop-work",
            from: { step: "rules", status: "stopped" },
          },
        }));
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild")).toEqual({
          next: "rules",
          status: "removing",
        });
        expect(NodeFS.existsSync(fixture.folder)).toBe(false);
        expect((yield* Ref.get(harness.current)).commit).toBeUndefined();
      }),
    { realDriver: true },
  ),
);

it.live("removes nothing when saving the rebuild work fails", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        yield* makeRebuildRun(harness, history.merged);
        const run = yield* Ref.get(harness.current);
        yield* KeptWork.saveRules(run);
        const before = realGit(fixture.checkout, "rev-parse", BRANCH);
        const cleanup = yield* CleanupModule;
        const outcome = yield* cleanup.remove(run, "rebuild");
        expect(outcome).toMatchObject({ stopped: { code: "git", action: "retry" } });
        expect("stopped" in outcome ? outcome.stopped.lines.join("\n") : "").toContain(
          "injected save failure",
        );
        expect(NodeFS.readFileSync(NodePath.join(fixture.folder, "history.txt"), "utf8")).toBe(
          "base\nmerged\n",
        );
        expect(yield* Ref.get(harness.workerCalls)).toBe(0);
        expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(before);
      }),
    {
      realDriver: true,
      onGit: (args, fixture) =>
        args[0] === "update-ref" && args[1] === "refs/upstream-sync-run/run-1/kept"
          ? Effect.fail(
              new GitCommandError({
                operation: "cleanup.test",
                command: "git update-ref",
                cwd: fixture.checkout,
                detail: "injected save failure",
              }),
            )
          : Effect.void,
    },
  ),
);

it.live("saves a newer edit when a failed worker restored the whole folder", () =>
  Effect.gen(function* () {
    const renameFails = yield* Ref.make(true);
    const workerFails = yield* Ref.make(true);
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          yield* makeRebuildRun(harness, history.merged);
          yield* KeptWork.saveRules(yield* Ref.get(harness.current));
          const cleanup = yield* CleanupModule;
          const first = yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild");
          expect(first).toHaveProperty("stopped");
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
          const firstKept = realGit(
            fixture.checkout,
            "rev-parse",
            "refs/upstream-sync-run/run-1/kept",
          );
          expect(realGit(fixture.checkout, "show", `${firstKept}:history.txt`)).toBe(
            "edited during failed rename",
          );

          NodeFS.writeFileSync(NodePath.join(fixture.folder, "a.txt"), "new editor save\n");
          yield* Ref.set(renameFails, false);
          yield* Ref.set(workerFails, false);
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild")).toMatchObject({
            next: "rules",
            status: "removing",
          });
          const secondKept = realGit(
            fixture.checkout,
            "rev-parse",
            "refs/upstream-sync-run/run-1/kept",
          );
          expect(secondKept).not.toBe(firstKept);
          expect(realGit(fixture.checkout, "show", `${secondKept}:a.txt`)).toBe("new editor save");
          expect(
            realGit(fixture.checkout, "rev-list", "--parents", "-n", "1", secondKept),
          ).toContain(firstKept);
        }),
      {
        realDriver: true,
        renameFails,
        workerFails,
        onRename: (fixture) =>
          NodeFS.writeFileSync(
            NodePath.join(fixture.folder, "history.txt"),
            "edited during failed rename\n",
          ),
      },
    );
  }),
);

it.live("saves an edit made between the first snapshot and the rename", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        yield* makeRebuildRun(harness, history.merged);
        yield* KeptWork.saveRules(yield* Ref.get(harness.current));
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild")).toMatchObject({
          next: "rules",
          status: "removing",
        });
        const kept = realGit(fixture.checkout, "rev-parse", "refs/upstream-sync-run/run-1/kept");
        expect(realGit(fixture.checkout, "show", `${kept}:a.txt`)).toBe("edited during rename");
      }),
    {
      realDriver: true,
      onRename: (fixture) =>
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "a.txt"), "edited during rename\n"),
    },
  ),
);

it.live("does not snapshot files already moved out by an interrupted worker", () =>
  Effect.gen(function* () {
    const workerFails = yield* Ref.make(true);
    const renameFails = yield* Ref.make(true);
    let moved = false;
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          yield* makeRebuildRun(harness, history.merged);
          yield* KeptWork.saveRules(yield* Ref.get(harness.current));
          const cleanup = yield* CleanupModule;
          const first = yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild");
          expect(first).toHaveProperty("stopped");
          const kept = realGit(fixture.checkout, "rev-parse", "refs/upstream-sync-run/run-1/kept");

          yield* Ref.update(harness.current, (run): Run => ({
            ...run,
            removal: { ...run.removal!, stage: "stop-work" },
          }));
          yield* Ref.set(workerFails, false);
          yield* Ref.set(renameFails, false);
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild")).toMatchObject({
            next: "rules",
            status: "removing",
          });
          expect(realGit(fixture.checkout, "rev-parse", "refs/upstream-sync-run/run-1/kept")).toBe(
            kept,
          );
          expect(realGit(fixture.checkout, "show", `${kept}:history.txt`)).toBe("base\nmerged");
        }),
      {
        realDriver: true,
        workerFails,
        renameFails,
        onWorker: (fixture) => {
          if (moved) return;
          moved = true;
          const aside = `${fixture.folder}.removing-abc123`;
          NodeFS.mkdirSync(aside);
          NodeFS.renameSync(
            NodePath.join(fixture.folder, "history.txt"),
            NodePath.join(aside, "history.txt"),
          );
        },
      },
    );
  }),
);

it.effect("stops after 60 seconds with the working thread id", () =>
  Effect.gen(function* () {
    const stopWorkSaved = yield* Deferred.make<void>();
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          harness.addFolder([]);
          const threadId = ThreadId.make("thread-still-working");
          yield* Ref.update(harness.current, (run): Run => ({
            ...run,
            removal: { ...run.removal!, lockedPath: "stale-locked-path" },
            ai: { threadId, purpose: "items", state: "working", requests: [] },
          }));
          const cleanup = yield* CleanupModule;
          const removing = yield* Effect.forkChild(
            cleanup.remove(yield* Ref.get(harness.current), "discard"),
          );
          yield* Deferred.await(stopWorkSaved);
          expect((yield* Ref.get(harness.current)).removal?.lockedPath).toBeUndefined();
          yield* Effect.yieldNow;
          yield* TestClock.adjust("59 seconds");
          expect(removing.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("1 second");
          const outcome = yield* Fiber.join(removing);
          expect(outcome).toMatchObject({
            stopped: { code: "timeout", action: "retry", hasOutput: false },
          });
          expect("stopped" in outcome ? outcome.stopped.lines.join("\n") : "").toContain(threadId);
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
        }),
      {
        onSaved: (run) =>
          run.removal?.stage === "stop-work"
            ? Deferred.succeed(stopWorkSaved, undefined).pipe(Effect.asVoid)
            : Effect.void,
      },
    );
  }),
);

it.effect("saves the nested locked path and only clean error lines", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      harness.addFolder(["work.txt"]);
      yield* Ref.set(harness.registrations, new Map([[fixture.folder, "registered"]]));
      yield* Ref.set(harness.removeFails, true);
      const cleanup = yield* CleanupModule;
      const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
      const locked = `${fixture.folder}/held.txt`;
      expect((yield* Ref.get(harness.current)).removal?.lockedPath).toBe(locked);
      const lines = "stopped" in outcome ? outcome.stopped.lines : [];
      expect(lines.some((line) => line.includes("Error: EBUSY"))).toBe(true);
      expect(lines.every((line) => !line.startsWith("at "))).toBe(true);
    }),
  ),
);

it.effect("clear names an unreachable real commit and accepts it after the base moves", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = makeRealHistory(fixture);
        harness.addFolder([]);
        yield* Ref.set(
          harness.refs,
          new Map([
            [`refs/heads/${BRANCH}`, history.merged],
            [TAG_REF, history.merged],
            [BASE_REF, history.base],
          ]),
        );
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        const loss = asLoss(yield* cleanup.clear(leftover, undefined));
        expect(loss?.commits).toEqual([history.merged]);
        expect(NodeFS.existsSync(fixture.folder)).toBe(true);

        const moved = moveBaseAfterMerge(fixture);
        yield* Ref.update(harness.refs, (refs) => new Map(refs).set(BASE_REF, moved));
        expect(yield* cleanup.clear(leftover, undefined)).toBeNull();
        expect(NodeFS.existsSync(fixture.folder)).toBe(false);
        expect((yield* Ref.get(harness.refs)).has(`refs/heads/${BRANCH}`)).toBe(false);
      }),
    { realGit: true },
  ),
);

it.effect("clear accepts the exact loss for an unreachable branch-only leftover", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      const unreachable = "3333333333333333333333333333333333333333";
      yield* Ref.update(harness.refs, (refs) =>
        new Map(refs).set(`refs/heads/${BRANCH}`, unreachable),
      );
      const cleanup = yield* CleanupModule;
      const leftover = yield* cleanup.inspect(fixture.folder);
      const loss = asLoss(yield* cleanup.clear(leftover, undefined));
      expect(loss).toEqual({ realFiles: leftover.realFiles, commits: [unreachable] });
      expect(yield* cleanup.clear(leftover, loss!)).toBeNull();
      expect(NodeFS.existsSync(fixture.folder)).toBe(false);
      expect((yield* Ref.get(harness.refs)).has(`refs/heads/${BRANCH}`)).toBe(false);
    }),
  ),
);

it.effect("clear lists a readable commit when the base ref is missing", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      const unreachable = "5555555555555555555555555555555555555555";
      yield* Ref.set(
        harness.refs,
        new Map([
          [`refs/heads/${BRANCH}`, unreachable],
          [TAG_REF, HEAD],
        ]),
      );
      harness.addFolder([]);
      const cleanup = yield* CleanupModule;
      const leftover = yield* cleanup.inspect(fixture.folder);
      expect(yield* cleanup.clear(leftover, undefined)).toEqual({
        realFiles: leftover.realFiles,
        commits: [unreachable],
      });
      expect(NodeFS.existsSync(fixture.folder)).toBe(true);
      expect((yield* Ref.get(harness.refs)).has(`refs/heads/${BRANCH}`)).toBe(true);
    }),
  ),
);

it.effect.each(["none", "registered"] as const)(
  "clear reclaims a missing folder with %s registration and deletes its refs",
  (registration) =>
    withHarness(({ fixture, harness }) =>
      Effect.gen(function* () {
        if (registration === "registered") {
          yield* Ref.set(harness.registrations, new Map([[fixture.folder, "locked"]]));
        }
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        expect(yield* cleanup.clear(leftover, undefined)).toBeNull();
        expect(yield* Ref.get(harness.registrations)).toEqual(new Map());
        expect((yield* Ref.get(harness.refs)).has(`refs/heads/${BRANCH}`)).toBe(false);
        expect((yield* Ref.get(harness.refs)).has(TAG_REF)).toBe(false);
      }),
    ),
);

it.effect("logs a failed background delete and resumeDeletes retries it", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      harness.addFolder(["work.txt"]);
      yield* Ref.set(harness.workerFails, true);
      const messages: string[] = [];
      const logger = Logger.make(({ message }) => {
        messages.push(String(message));
      });
      const cleanup = yield* CleanupModule;
      const outcome = yield* cleanup
        .remove(yield* Ref.get(harness.current), "discard")
        .pipe(Effect.withLogger(logger));
      expect(outcome).toMatchObject({ status: "discarded" });
      yield* Deferred.await(harness.workerFinished);
      const aside = `${fixture.folder}.removing-run-1`;
      expect(messages.some((message) => message.includes(aside))).toBe(true);
      expect(NodeFS.existsSync(aside)).toBe(true);

      yield* Ref.set(harness.workerFails, false);
      yield* cleanup.resumeDeletes().pipe(Effect.withLogger(logger));
      yield* Deferred.await(harness.workerFinishedAgain);
      expect(NodeFS.existsSync(aside)).toBe(false);
    }),
  ),
);

it.effect("boot deletes only this checkout's condemned asides and keeps a live worker aside", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      harness.addFolder([]);
      const runId = "123e4567-e89b-42d3-a456-426614174000";
      const bare = `${fixture.folder}.removing-abc123`;
      const names = [
        `${fixture.folder}.removing-${runId}`,
        `${fixture.folder}.removing-${runId}-2`,
        `${fixture.folder}.removing-${runId}.removing-abc123`,
        `${fixture.folder}.removing-${runId}-2.removing-abc123`,
      ];
      const foreign = NodePath.join(fixture.root, `other-upstream-sync-${TAG}.removing-run_1`);
      const prefixOnly = `${fixture.checkout}-upstream-sync-notes-upstream-sync-${TAG}.removing-backup1`;
      const longerCheckout = `${fixture.checkout}-other-upstream-sync-${TAG}.removing-${runId}`;
      for (const directory of [bare, ...names, foreign, prefixOnly, longerCheckout]) {
        NodeFS.mkdirSync(directory);
        NodeFS.writeFileSync(NodePath.join(directory, "kept-until-owned.txt"), "x");
      }
      const cleanup = yield* CleanupModule;
      yield* cleanup.resumeDeletes();
      yield* Effect.forEach(harness.workerFinishes.slice(0, names.length), Deferred.await);
      expect(names.every((directory) => !NodeFS.existsSync(directory))).toBe(true);
      expect(NodeFS.existsSync(bare)).toBe(true);
      expect(NodeFS.existsSync(foreign)).toBe(true);
      expect(NodeFS.existsSync(prefixOnly)).toBe(true);
      expect(NodeFS.existsSync(longerCheckout)).toBe(true);

      removeTree(fixture.root, fixture.folder, fixture.sentinel);
      yield* cleanup.resumeDeletes();
      yield* Deferred.await(harness.workerFinishes[names.length]!);
      expect(NodeFS.existsSync(bare)).toBe(false);
      expect(NodeFS.existsSync(foreign)).toBe(true);
      expect(NodeFS.existsSync(prefixOnly)).toBe(true);
      expect(NodeFS.existsSync(longerCheckout)).toBe(true);
    }),
  ),
);

it.effect("logs one project-list failure and leaves asides for the next start", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      const aside = `${fixture.folder}.removing-run_1`;
      NodeFS.mkdirSync(aside);
      yield* Ref.set(harness.projectListFails, true);
      const messages: string[] = [];
      const logger = Logger.make(({ message }) => {
        messages.push(String(message));
      });
      const cleanup = yield* CleanupModule;
      yield* cleanup.resumeDeletes().pipe(Effect.withLogger(logger));
      expect(
        messages.filter((message) => message.includes("Could not list projects")),
      ).toHaveLength(1);
      expect(NodeFS.existsSync(aside)).toBe(true);
      expect(yield* Ref.get(harness.workerCalls)).toBe(0);

      yield* Ref.set(harness.projectListFails, false);
      yield* cleanup.resumeDeletes();
      yield* Deferred.await(harness.workerFinished);
      expect(NodeFS.existsSync(aside)).toBe(false);
    }),
  ),
);

it.effect.each([false, true])("spawns the worker with isExecutable=%s", (isExecutable) =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        harness.addFolder([]);
        const cleanup = yield* CleanupModule;
        yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
        yield* Deferred.await(harness.workerFinished);
        const input = (yield* Ref.get(harness.processInputs))[0]!;
        const aside = `${fixture.folder}.removing-run-1`;
        expect(input.command).toBe("fixture-executable");
        expect(input.args).toEqual(
          isExecutable
            ? ["__remove-worktree-contents", aside]
            : [expect.stringMatching(/bin\.ts$/u), "__remove-worktree-contents", aside],
        );
        expect(input.env).toMatchObject({
          T3_FIXTURE_ENV: "present",
          ELECTRON_RUN_AS_NODE: "1",
        });
      }),
    { isExecutable },
  ),
);

it.effect("retries a checkout whose name contains regexp characters", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      const checkout = NodePath.join(fixture.root, "c++");
      const folder = `${checkout}-upstream-sync-${TAG}`;
      NodeFS.mkdirSync(NodePath.join(checkout, ".git"), { recursive: true });
      yield* Ref.update(harness.current, (run): Run => ({
        ...run,
        forkCheckoutPath: checkout,
        worktreePath: folder,
      }));
      const cleanup = yield* CleanupModule;
      expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
        status: "discarded",
      });
    }),
  ),
);

it.effect.runIf(NodePath.sep === "\\")(
  "deduplicates an aside reached through different path casing",
  () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      yield* withHarness(
        ({ fixture, harness }) =>
          Effect.gen(function* () {
            const aside = `${fixture.folder}.removing-run_1`;
            NodeFS.mkdirSync(aside);
            const cleanup = yield* CleanupModule;
            yield* cleanup.resumeDeletes();
            yield* Deferred.await(harness.workerStarted);
            yield* cleanup.resumeDeletes();
            expect(yield* Ref.get(harness.workerCalls)).toBe(1);
            yield* Deferred.succeed(release, undefined);
            yield* Deferred.await(harness.workerFinished);
            expect(NodeFS.existsSync(aside)).toBe(false);
          }),
        { workerGate: Deferred.await(release), mixedCaseResolve: true },
      );
    }),
);

it.effect("clear accepts a missing branch with real git and no confirmation count", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = makeRealHistory(fixture);
        realGit(fixture.checkout, "branch", "-D", BRANCH);
        yield* Ref.update(harness.refs, (refs) => {
          const next = new Map(refs);
          next.delete(`refs/heads/${BRANCH}`);
          next.set("refs/heads/main", history.merged);
          next.set(BASE_REF, history.base);
          next.set(TAG_REF, history.merged);
          return next;
        });
        harness.addFolder([]);
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        yield* cleanup.clear(leftover, undefined);
        expect(NodeFS.existsSync(fixture.folder)).toBe(false);
        expect((yield* Ref.get(harness.refs)).has(TAG_REF)).toBe(false);
      }),
    { realGit: true },
  ),
);

it.live("clear removes a registered worktree whose .git file is missing", () =>
  withHarness(
    ({ fixture }) =>
      Effect.gen(function* () {
        makeRealHistory(fixture);
        realGit(fixture.checkout, "worktree", "add", fixture.folder, BRANCH);
        const gitFile = NodePath.join(fixture.folder, ".git");
        assertInside(fixture.root, gitFile);
        NodeFS.unlinkSync(gitFile);
        NodeFS.symlinkSync(
          NodePath.dirname(fixture.sentinel),
          NodePath.join(fixture.folder, "linked"),
          "junction",
        );
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        expect(leftover.registered).toBe(true);
        expect(yield* cleanup.clear(leftover, filesOnly(leftover))).toBeNull();
        expect(NodeFS.existsSync(fixture.folder)).toBe(false);
        expect(realGit(fixture.checkout, "worktree", "list", "--porcelain")).not.toContain(
          fixture.folder,
        );
        expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
      }),
    { realDriver: true },
  ),
);

it.effect.each(["directory", "foreign"] as const)(
  "finishes without touching a merge path with %s git metadata",
  (metadata) =>
    withHarness(({ fixture, harness }) =>
      Effect.gen(function* () {
        harness.addFolder(["work.txt"]);
        const dotGit = NodePath.join(fixture.folder, ".git");
        if (metadata === "directory") {
          NodeFS.unlinkSync(dotGit);
          NodeFS.mkdirSync(dotGit);
        } else {
          const other = NodePath.join(fixture.root, "other-repository");
          NodeFS.mkdirSync(other);
          NodeFS.writeFileSync(dotGit, `gitdir: ${NodePath.join(other, "merge")}\n`);
        }
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
          status: "discarded",
        });
        expect(NodeFS.existsSync(fixture.folder)).toBe(true);
        expect(NodeFS.readFileSync(NodePath.join(fixture.folder, "work.txt"), "utf8")).toBe(
          "work.txt",
        );
      }),
    ),
);

it.effect("does not reuse an aside whose first worker is still active", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          harness.addFolder(["first.txt"]);
          const cleanup = yield* CleanupModule;
          yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
          yield* Deferred.await(harness.workerStarted);
          const firstAside = `${fixture.folder}.removing-run-1`;
          expect(NodeFS.existsSync(firstAside)).toBe(false);

          harness.addFolder(["second.txt"]);
          yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
          const secondAside = `${firstAside}-1`;
          expect(NodeFS.existsSync(secondAside)).toBe(true);
          yield* Deferred.succeed(release, undefined);
          yield* Effect.forEach(harness.workerFinishes.slice(0, 2), Deferred.await);
          expect(NodeFS.existsSync(firstAside)).toBe(false);
          expect(NodeFS.existsSync(secondAside)).toBe(false);
        }),
      { workerGate: Deferred.await(release), workerRemovesBeforeGate: true },
    );
  }),
);

it.live("clear refuses an independent clone with real git without changing it", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        makeRealHistory(fixture);
        const other = NodePath.join(fixture.root, "other");
        realGit(fixture.root, "init", other);
        realGit(fixture.root, "clone", other, fixture.folder);
        const before = realGit(fixture.checkout, "show-ref");
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        expect(leftover.ownedBy).toBeNull();
        const error = yield* cleanup.clear(leftover, undefined).pipe(Effect.flip);
        expect(error.code).toBe("operation_failed");
        expect(NodeFS.existsSync(NodePath.join(fixture.folder, ".git"))).toBe(true);
        expect(realGit(fixture.checkout, "worktree", "list", "--porcelain")).not.toContain(
          fixture.folder,
        );
        expect(realGit(fixture.checkout, "show-ref")).toBe(before);
        expect(yield* Ref.get(harness.workerCalls)).toBe(0);
      }),
    { realDriver: true },
  ),
);

it.effect("clear refuses a path owned by an active run without changing anything", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        harness.addFolder(["work.txt"]);
        yield* Ref.set(harness.registrations, new Map([[fixture.folder, "registered"]]));
        const before = yield* Ref.get(harness.refs);
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        expect(leftover.ownedBy).toBe("run");
        const error = yield* cleanup.clear(leftover, filesOnly(leftover)).pipe(Effect.flip);
        expect(error.code).toBe("run_active");
        expect(NodeFS.existsSync(NodePath.join(fixture.folder, "work.txt"))).toBe(true);
        expect(yield* Ref.get(harness.registrations)).toEqual(
          new Map([[fixture.folder, "registered"]]),
        );
        expect(yield* Ref.get(harness.refs)).toEqual(before);
      }),
    { ownedByRun: true },
  ),
);

it.effect.each(["retry", "boot"] as const)(
  "%s never gives a linked aside to the worker",
  (caller) =>
    withHarness(({ fixture, harness }) =>
      Effect.gen(function* () {
        const aside = `${fixture.folder}.removing-run-1`;
        NodeFS.symlinkSync(NodePath.dirname(fixture.sentinel), aside, "junction");
        const cleanup = yield* CleanupModule;
        if (caller === "retry") {
          yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
        } else {
          yield* cleanup.resumeDeletes();
        }
        expect(yield* Ref.get(harness.workerCalls)).toBe(0);
        expect(NodeFS.lstatSync(aside).isSymbolicLink()).toBe(true);
        expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
      }),
    ),
);

it.effect("falls back to in-place removal when rename stays locked", () =>
  Effect.gen(function* () {
    const renameFails = yield* Ref.make(true);
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          harness.addFolder(["work.txt"]);
          const cleanup = yield* CleanupModule;
          const removing = yield* Effect.forkChild(
            cleanup.remove(yield* Ref.get(harness.current), "discard"),
          );
          yield* Deferred.await(harness.renameFailed);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("6 seconds");
          expect(yield* Fiber.join(removing)).toMatchObject({ status: "discarded" });
          const inputs = yield* Ref.get(harness.processInputs);
          expect(inputs).toHaveLength(1);
          expect(inputs[0]?.args.at(-1)).toBe(fixture.folder);
          expect(NodeFS.existsSync(fixture.folder)).toBe(false);
        }),
      { renameFails },
    );
  }),
);

it.effect("does not mistake git's quoted advice for a locked path", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        harness.addFolder([]);
        yield* Ref.set(harness.registrations, new Map([[fixture.folder, "registered"]]));
        yield* Ref.set(harness.removeFails, true);
        const cleanup = yield* CleanupModule;
        yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
        expect((yield* Ref.get(harness.current)).removal?.lockedPath).toBe(fixture.folder);
      }),
    { removeErrorText: "fatal: use 'remove -f -f' to override" },
  ),
);

it.effect("worker failures keep diagnostics but drop Node stack lines", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        harness.addFolder(["work.txt"]);
        yield* Ref.set(harness.workerFails, true);
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        const error = yield* cleanup.clear(leftover, filesOnly(leftover)).pipe(Effect.flip);
        expect(error.message).toContain("Error: EBUSY");
        expect(error.message).toContain("fatal: kept");
        expect(error.message).not.toContain("at worker.js");
        expect(error.message).not.toContain("errno:");
        expect(error.message).not.toContain("node:fs:123");
        expect(error.message).not.toContain("throw cause;");
        expect(error.message).not.toContain("code: -1");
        expect(error.message).not.toContain("Node.js v24");
        expect(error.message.split("\n")).not.toContain("^");
        expect(error.message.split("\n")).not.toContain("{");
      }),
    {
      workerErrorOutput:
        "Error: EBUSY\n at worker.js:1:1\n ^\nerrno: -1\nnode:fs:123\nthrow cause;\n {\ncode: -1\nNode.js v24\nfatal: kept",
    },
  ),
);

const linkFixtureSentinel = (fixture: Fixture) => {
  NodeFS.symlinkSync(
    NodePath.dirname(fixture.sentinel),
    NodePath.join(fixture.folder, "linked"),
    "junction",
  );
};

const addRealMergedWorktree = (fixture: Fixture) => {
  const history = makeRealHistory(fixture);
  realGit(fixture.checkout, "update-ref", BASE_REF, history.merged);
  realGit(fixture.checkout, "worktree", "add", fixture.folder, BRANCH);
  linkFixtureSentinel(fixture);
  return history;
};

const commitInMerge = (fixture: Fixture, name: string) => {
  NodeFS.writeFileSync(NodePath.join(fixture.folder, name), `${name}\n`);
  realGit(fixture.folder, "add", name);
  realGit(fixture.folder, "commit", "-m", name);
  return realGit(fixture.folder, "rev-parse", "HEAD");
};

const makeCloseRun = (harness: Harness, sha: string, outside = false) =>
  Ref.update(harness.current, (run): Run => ({
    ...run,
    step: "land",
    ...(outside ? { outside: true as const, pins: { ...run.pins, upstreamSha: sha } } : {}),
    commit: { sha, parents: [sha, sha], tree: sha },
    removal: { reason: "close", stage: "stop-work", from: { step: "land", status: "done" } },
  }));

const makeRebuildRun = (harness: Harness, sha: string = HEAD) =>
  Ref.update(harness.current, (run): Run => ({
    ...run,
    step: "rules",
    commit: { sha, parents: [run.pins.baseSha, run.pins.upstreamSha], tree: sha },
    removal: { reason: "rebuild", stage: "stop-work", from: { step: "rules", status: "stopped" } },
  }));

const stageCutOffRestore = (fixture: Fixture, aside: string) => {
  assertInside(fixture.root, aside);
  NodeFS.mkdirSync(aside);
  for (const name of NodeFS.readdirSync(fixture.folder)) {
    NodeFS.renameSync(NodePath.join(fixture.folder, name), NodePath.join(aside, name));
  }
  expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
};

const writeIdentityRecord = (
  fixture: Fixture,
  stats: NodeFS.BigIntStats,
  overrides: Partial<Record<"device" | "fileId" | "createdAtNs", string>> = {},
) => {
  const admin = NodePath.join(fixture.checkout, ".git", "worktrees", "repo");
  NodeFS.writeFileSync(
    NodePath.join(admin, IDENTITY_FILE),
    JSON.stringify({
      device: stats.dev.toString(),
      fileId: stats.ino.toString(),
      createdAtNs: stats.birthtimeNs.toString(),
      ...overrides,
    }),
  );
};

it.live("close names a newer unmerged branch tip and preserves a rescued commit", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = makeRealHistory(fixture);
        realGit(fixture.checkout, "update-ref", BASE_REF, history.merged);
        realGit(fixture.checkout, "worktree", "add", fixture.folder, BRANCH);
        linkFixtureSentinel(fixture);
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "later.txt"), "later\n");
        realGit(fixture.folder, "add", "later.txt");
        realGit(fixture.folder, "commit", "-m", "later work");
        const later = realGit(fixture.folder, "rev-parse", "HEAD");
        yield* Ref.update(harness.current, (run): Run => ({
          ...run,
          step: "land",
          commit: {
            sha: history.merged,
            parents: [history.base, history.merged],
            tree: history.merged,
          },
          removal: {
            reason: "close",
            stage: "stop-work",
            from: { step: "land", status: "done" },
          },
        }));
        const cleanup = yield* CleanupModule;
        const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
        const lines = "stopped" in refused ? refused.stopped.lines.join("\n") : "";
        expect(lines).toContain(later);
        expect(lines).toContain("another branch");
        expect(lines).toContain("try again");
        expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(later);
        expect(NodeFS.existsSync(fixture.folder)).toBe(true);

        realGit(fixture.checkout, "branch", "rescued", later);
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
          status: "closed",
        });
        expect(realGit(fixture.checkout, "rev-parse", "rescued")).toBe(later);
        expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
      }),
    { realDriver: true },
  ),
);

it.live("clear names an unreachable detached HEAD in a registered leftover", () =>
  withHarness(
    ({ fixture }) =>
      Effect.gen(function* () {
        const history = makeRealHistory(fixture);
        realGit(fixture.checkout, "update-ref", BASE_REF, history.merged);
        realGit(fixture.checkout, "worktree", "add", fixture.folder, BRANCH);
        linkFixtureSentinel(fixture);
        realGit(fixture.folder, "checkout", "--detach");
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "detached.txt"), "detached\n");
        realGit(fixture.folder, "add", "detached.txt");
        realGit(fixture.folder, "commit", "-m", "detached work");
        const detached = realGit(fixture.folder, "rev-parse", "HEAD");
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        const loss = asLoss(yield* cleanup.clear(leftover, undefined));
        expect(loss?.commits).toEqual([detached]);
        expect(loss?.realFiles).toEqual(leftover.realFiles);
        expect(realGit(fixture.folder, "rev-parse", "HEAD")).toBe(detached);
        expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
      }),
    { realDriver: true },
  ),
);

const expectSafeReadError = (error: MergeFailure, folder: string) => {
  expect(error.message).toContain(
    `'${folder}' was not removed, because what it holds cannot be listed.`,
  );
  for (const command of ["remove --force", "update-ref", "branch -D", "prune"]) {
    expect(error.message).not.toContain(command);
  }
  expect(error.message).not.toContain("delete the folder");
};

it.live.each(["branch", "detached HEAD"] as const)(
  "clear reports an unreadable %s without deletion advice",
  (kind) =>
    withHarness(
      ({ fixture }) =>
        Effect.gen(function* () {
          addRealMergedWorktree(fixture);
          const tip = commitInMerge(fixture, "readable-tip.txt");
          if (kind === "detached HEAD") realGit(fixture.folder, "checkout", "--detach");
          const loose = commitInMerge(fixture, "unreadable.txt");
          const object = NodePath.join(
            fixture.checkout,
            ".git",
            "objects",
            loose.slice(0, 2),
            loose.slice(2),
          );
          assertInside(fixture.root, object);
          NodeFS.unlinkSync(object);
          const cleanup = yield* CleanupModule;
          const leftover = yield* cleanup.inspect(fixture.folder);
          const error = yield* cleanup.clear(leftover, undefined).pipe(Effect.flip);
          expect(error.code).toBe("operation_failed");
          expect(error.message).toContain("fatal:");
          expectSafeReadError(error, fixture.folder);
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
          expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(
            kind === "branch" ? loose : tip,
          );
          expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
        }),
      { realDriver: true },
    ),
);

it.live("clear reports a broken base ref as a read failure without deletion advice", () =>
  withHarness(
    ({ fixture }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        const loose = commitInMerge(fixture, "loose.txt");
        const object = NodePath.join(
          fixture.checkout,
          ".git",
          "objects",
          history.base.slice(0, 2),
          history.base.slice(2),
        );
        NodeFS.unlinkSync(object);
        const cleanup = yield* CleanupModule;
        const error = yield* cleanup
          .clear(yield* cleanup.inspect(fixture.folder), undefined)
          .pipe(Effect.flip);
        expect(error.message).toContain(history.base);
        expect(error.message).not.toContain(`Commit '${loose}' cannot be read`);
        expectSafeReadError(error, fixture.folder);
        expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(loose);
      }),
    { realDriver: true },
  ),
);

it.live.each([
  { kind: "files and a junction", files: true, junction: true, dangling: false, loose: false },
  { kind: "only a junction", files: false, junction: true, dangling: false, loose: false },
  { kind: "an unpushed branch", files: true, junction: false, dangling: false, loose: true },
  { kind: "a dangling gitfile", files: true, junction: false, dangling: true, loose: false },
] as const)(
  "clear accepts an unregistered stub with $kind",
  ({ files, junction, dangling, loose }) =>
    withHarness(
      ({ fixture }) =>
        Effect.gen(function* () {
          const history = makeRealHistory(fixture);
          let looseSha = "";
          if (loose) {
            looseSha = realGit(
              fixture.checkout,
              "commit-tree",
              `${history.merged}^{tree}`,
              "-p",
              history.merged,
              "-m",
              "unpushed leftover",
            );
            realGit(fixture.checkout, "update-ref", `refs/heads/${BRANCH}`, looseSha);
          } else {
            realGit(fixture.checkout, "update-ref", BASE_REF, history.merged);
          }
          NodeFS.mkdirSync(fixture.folder);
          if (files) NodeFS.writeFileSync(NodePath.join(fixture.folder, "work.txt"), "work\n");
          if (junction) linkFixtureSentinel(fixture);
          if (dangling) {
            NodeFS.writeFileSync(
              NodePath.join(fixture.folder, ".git"),
              `gitdir: ${NodePath.join(fixture.checkout, ".git", "worktrees", "gone")}\n`,
            );
          }
          const cleanup = yield* CleanupModule;
          const leftover = yield* cleanup.inspect(fixture.folder);
          expect(leftover.registered).toBe(false);
          const loss = asLoss(yield* cleanup.clear(leftover, undefined));
          if (files || loose) expect(loss?.commits).toEqual(loose ? [looseSha] : []);
          if (files) {
            expect(loss?.realFiles.count).toBe(1);
            expect(yield* cleanup.clear(leftover, loss!)).toBeNull();
          } else {
            expect(loss).toBeNull();
          }
          expect(NodeFS.existsSync(fixture.folder)).toBe(false);
          expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
        }),
      { realDriver: true },
    ),
);

it.live("clear accepts a registered worktree with an unborn HEAD and no confirmation", () =>
  withHarness(
    ({ fixture }) =>
      Effect.gen(function* () {
        const history = makeRealHistory(fixture);
        realGit(fixture.checkout, "update-ref", BASE_REF, history.merged);
        realGit(fixture.checkout, "worktree", "add", "--no-checkout", fixture.folder, BRANCH);
        realGit(fixture.checkout, "update-ref", "-d", `refs/heads/${BRANCH}`);
        expect(realGit(fixture.checkout, "worktree", "list", "--porcelain")).toContain(
          "HEAD 0000000000000000000000000000000000000000",
        );
        expect(realGit(fixture.folder, "symbolic-ref", "-q", "HEAD")).toBe(`refs/heads/${BRANCH}`);
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        expect(leftover.registered).toBe(true);
        expect(yield* cleanup.clear(leftover, undefined)).toBeNull();
        expect(NodeFS.existsSync(fixture.folder)).toBe(false);
        expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
      }),
    { realDriver: true },
  ),
);

it.live.each(["missing", "garbage"] as const)(
  "clear refuses a registered worktree whose admin HEAD is %s",
  (state) =>
    withHarness(
      ({ fixture }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          const gitFile = NodePath.join(fixture.folder, ".git");
          const contents = NodeFS.readFileSync(gitFile, "utf8");
          const admin = NodePath.resolve(fixture.folder, contents.replace(/^gitdir: /u, "").trim());
          const adminHead = NodePath.join(admin, "HEAD");
          assertInside(fixture.root, adminHead);
          if (state === "missing") NodeFS.unlinkSync(adminHead);
          else NodeFS.writeFileSync(adminHead, "garbage\n");
          const cleanup = yield* CleanupModule;
          const leftover = yield* cleanup.inspect(fixture.folder);
          const error = yield* cleanup.clear(leftover, undefined).pipe(Effect.flip);
          expect(error.code).toBe("operation_failed");
          expect(error.message).toContain(
            `HEAD of '${fixture.folder}' cannot be read, so commits only it holds cannot be listed.`,
          );
          expect(error.message).toContain(`git worktree repair "${fixture.folder}"`);
          expect(error.message).toBe(
            [
              `HEAD of '${fixture.folder}' cannot be read, so commits only it holds cannot be listed.`,
              `'${fixture.folder}' was not removed, because what it holds cannot be listed.`,
              `git worktree repair "${fixture.folder}" may restore it.`,
            ].join("\n"),
          );
          expectSafeReadError(error, fixture.folder);
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
          expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(history.merged);
          expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
        }),
      { realDriver: true },
    ),
);

it.live("clear accepts an unborn HEAD on another branch after the folder is gone", () =>
  withHarness(
    ({ fixture }) =>
      Effect.gen(function* () {
        const history = makeRealHistory(fixture);
        realGit(fixture.checkout, "update-ref", BASE_REF, history.merged);
        realGit(fixture.checkout, "worktree", "add", "--no-checkout", fixture.folder, BRANCH);
        realGit(fixture.folder, "symbolic-ref", "HEAD", "refs/heads/unborn-other");
        removeTree(fixture.root, fixture.folder, fixture.sentinel);
        const listed = realGit(fixture.checkout, "worktree", "list", "--porcelain");
        expect(listed).toContain("HEAD 0000000000000000000000000000000000000000");
        expect(listed).toContain("branch refs/heads/unborn-other");
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.clear(yield* cleanup.inspect(fixture.folder), undefined)).toBeNull();
        expect(
          NodeChildProcess.spawnSync("git", [
            "-C",
            fixture.checkout,
            "show-ref",
            "--verify",
            "--quiet",
            `refs/heads/${BRANCH}`,
          ]).status,
        ).toBe(1);
      }),
    { realDriver: true },
  ),
);

it.live.each(["folder", "gitfile"] as const)(
  "clear lists a detached commit without the sync branch when the $missing is gone",
  (missing) =>
    withHarness(
      ({ fixture }) =>
        Effect.gen(function* () {
          addRealMergedWorktree(fixture);
          realGit(fixture.folder, "checkout", "--detach");
          const detached = commitInMerge(fixture, `detached-${missing}.txt`);
          realGit(fixture.checkout, "update-ref", "-d", `refs/heads/${BRANCH}`);
          if (missing === "folder") {
            removeTree(fixture.root, fixture.folder, fixture.sentinel);
          } else {
            NodeFS.unlinkSync(NodePath.join(fixture.folder, ".git"));
          }
          const cleanup = yield* CleanupModule;
          const leftover = yield* cleanup.inspect(fixture.folder);
          expect(leftover.registered).toBe(true);
          const loss = asLoss(yield* cleanup.clear(leftover, undefined));
          expect(loss?.commits).toEqual([detached]);
          expect(yield* cleanup.clear(leftover, loss!)).toBeNull();
          expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
        }),
      { realDriver: true },
    ),
);

it.live("clear refuses an unregistered gitfile whose admin directory still exists", () =>
  withHarness(
    ({ fixture }) =>
      Effect.gen(function* () {
        addRealMergedWorktree(fixture);
        const gitFile = NodePath.join(fixture.folder, ".git");
        const admin = NodePath.resolve(
          fixture.folder,
          NodeFS.readFileSync(gitFile, "utf8")
            .replace(/^gitdir: /u, "")
            .trim(),
        );
        NodeFS.unlinkSync(NodePath.join(admin, "gitdir"));
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        expect(leftover.registered).toBe(false);
        const error = yield* cleanup.clear(leftover, undefined).pipe(Effect.flip);
        expect(error.message).toContain(
          `HEAD of '${fixture.folder}' cannot be read, so commits only it holds cannot be listed.`,
        );
        expect(NodeFS.existsSync(fixture.folder)).toBe(true);
        realGit(fixture.checkout, "worktree", "repair", fixture.folder);
        const repaired = yield* cleanup.inspect(fixture.folder);
        const loss = asLoss(yield* cleanup.clear(repaired, undefined));
        expect(loss?.realFiles).toEqual(repaired.realFiles);
        expect(yield* cleanup.clear(repaired, loss!)).toBeNull();
      }),
    { realDriver: true },
  ),
);

it.live("clear accepts an empty .git file when this repository owns the registration", () =>
  withHarness(
    ({ fixture }) =>
      Effect.gen(function* () {
        makeRealHistory(fixture);
        realGit(fixture.checkout, "worktree", "add", fixture.folder, BRANCH);
        linkFixtureSentinel(fixture);
        const gitFile = NodePath.join(fixture.folder, ".git");
        assertInside(fixture.root, gitFile);
        NodeFS.unlinkSync(gitFile);
        NodeFS.writeFileSync(gitFile, "");
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        expect(leftover.registered).toBe(true);
        expect(leftover.ownedBy).toBe("pattern");
        expect(yield* cleanup.clear(leftover, filesOnly(leftover))).toBeNull();
        expect(NodeFS.existsSync(fixture.folder)).toBe(false);
        expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
      }),
    { realDriver: true },
  ),
);

it.effect("a retry from verify still runs every stage on a present registered folder", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      harness.addFolder(["work.txt"]);
      yield* Ref.set(harness.registrations, new Map([[fixture.folder, "locked"]]));
      yield* Ref.update(harness.current, (run) => ({
        ...run,
        removal: { ...run.removal!, stage: "verify" as const },
      }));
      const cleanup = yield* CleanupModule;
      expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
        status: "discarded",
      });
      expect((yield* Ref.get(harness.saved)).map((run) => run.removal?.stage)).toEqual([
        "stop-work",
        "folder",
        "branch",
        "verify",
      ]);
      expect(NodeFS.existsSync(fixture.folder)).toBe(false);
    }),
  ),
);

it.effect("a blocked rename and failed worker stop with a locked path", () =>
  Effect.gen(function* () {
    const renameFails = yield* Ref.make(true);
    const workerFails = yield* Ref.make(true);
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          harness.addFolder(["work.txt"]);
          const cleanup = yield* CleanupModule;
          const removing = yield* Effect.forkChild(
            cleanup.remove(yield* Ref.get(harness.current), "discard"),
          );
          yield* Deferred.await(harness.renameFailed);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("6 seconds");
          const outcome = yield* Fiber.join(removing);
          expect(outcome).toHaveProperty("stopped");
          expect((yield* Ref.get(harness.current)).removal?.lockedPath).toBe(fixture.folder);
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
        }),
      { renameFails, workerFails },
    );
  }),
);

it.effect("a retry with an absent branch still deletes the tag ref", () =>
  withHarness(({ harness }) =>
    Effect.gen(function* () {
      yield* Ref.set(
        harness.refs,
        new Map([
          [BASE_REF, HEAD],
          [TAG_REF, HEAD],
        ]),
      );
      yield* Ref.update(harness.current, (run) => ({
        ...run,
        removal: { ...run.removal!, stage: "branch" as const },
      }));
      const cleanup = yield* CleanupModule;
      expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
        status: "discarded",
      });
      expect((yield* Ref.get(harness.refs)).has(TAG_REF)).toBe(false);
    }),
  ),
);

it.effect("verify rereads the original path and a retry clears a recreated folder", () =>
  Effect.gen(function* () {
    const recreate = yield* Ref.make(true);
    let activeHarness: Harness | undefined;
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          activeHarness = harness;
          harness.addFolder([]);
          const cleanup = yield* CleanupModule;
          const stopped = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
          expect(stopped).toHaveProperty("stopped");
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "late.txt"))).toBe(true);

          yield* Ref.set(recreate, false);
          removeTree(fixture.root, fixture.folder, fixture.sentinel);
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
            status: "discarded",
          });
        }),
      {
        onSaved: (run) =>
          Effect.gen(function* () {
            if (run.removal?.stage === "verify" && (yield* Ref.get(recreate))) {
              activeHarness?.addFolder(["late.txt"]);
            }
          }),
      },
    );
  }),
);

it.effect("resumeDeletes scans every project", () =>
  Effect.gen(function* () {
    const secondProject = "second";
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const firstAside = `${fixture.folder}.removing-first_1`;
          const secondAside = NodePath.join(
            fixture.root,
            `${secondProject}-upstream-sync-${TAG}.removing-second_1`,
          );
          NodeFS.mkdirSync(firstAside);
          NodeFS.mkdirSync(secondAside);
          const cleanup = yield* CleanupModule;
          yield* cleanup.resumeDeletes();
          yield* Effect.forEach(harness.workerFinishes.slice(0, 2), Deferred.await);
          expect(NodeFS.existsSync(firstAside)).toBe(false);
          expect(NodeFS.existsSync(secondAside)).toBe(false);
        }),
      { secondProject: true },
    );
  }),
);

it.live("close names a detached commit after an interrupted rename and retries safely", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        realGit(fixture.folder, "checkout", "--detach");
        const detached = commitInMerge(fixture, "detached-close.txt");
        NodeFS.renameSync(fixture.folder, `${fixture.folder}.removing-run-1`);
        yield* makeCloseRun(harness, history.merged);
        const cleanup = yield* CleanupModule;
        const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
        const lines = "stopped" in refused ? refused.stopped.lines.join("\n") : "";
        expect(lines).toContain(detached);
        expect(lines).toContain("git branch");
        expect(lines).toContain("try again");
        expect(realGit(fixture.checkout, "worktree", "list", "--porcelain")).toContain(
          fixture.folder.replaceAll("\\", "/"),
        );

        realGit(fixture.checkout, "branch", "keep", detached);
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
          status: "closed",
        });
        expect(realGit(fixture.checkout, "rev-parse", "keep")).toBe(detached);
      }),
    { realDriver: true },
  ),
);

it.live("close of an outside merge names a later branch commit", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        const later = commitInMerge(fixture, "outside-later.txt");
        yield* makeCloseRun(harness, history.merged, true);
        const cleanup = yield* CleanupModule;
        const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
        expect("stopped" in refused ? refused.stopped.lines.join("\n") : "").toContain(later);
        realGit(fixture.checkout, "branch", "keep", later);
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
          status: "closed",
        });
      }),
    { realDriver: true },
  ),
);

it.live.each(["branch", "detached"] as const)(
  "close rechecks a %s commit added after the first guard",
  (kind) =>
    Effect.gen(function* () {
      let later = "";
      let addCommit = () => {};
      yield* withHarness(
        ({ fixture, harness }) =>
          Effect.gen(function* () {
            const history = addRealMergedWorktree(fixture);
            yield* makeCloseRun(harness, history.merged);
            addCommit = () => {
              if (later !== "") return;
              if (kind === "detached") realGit(fixture.folder, "checkout", "--detach");
              later = commitInMerge(fixture, `after-guard-${kind}.txt`);
            };
            const cleanup = yield* CleanupModule;
            const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
            expect("stopped" in refused ? refused.stopped.lines.join("\n") : "").toContain(later);
            realGit(fixture.checkout, "branch", "keep", later);
            expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
              status: "closed",
            });
            expect(realGit(fixture.checkout, "rev-parse", "keep")).toBe(later);
          }),
        {
          realDriver: true,
          onSaved: (run) =>
            run.removal?.stage === "folder" ? Effect.sync(() => addCommit()) : Effect.void,
        },
      );
    }),
);

it.live("close deletes only the checked branch value and removes its config section", () =>
  Effect.gen(function* () {
    let later = "";
    let branchReads = 0;
    let activeFixture: Fixture | undefined;
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          activeFixture = fixture;
          const history = addRealMergedWorktree(fixture);
          later = commitInMerge(fixture, "race.txt");
          realGit(fixture.folder, "reset", "--hard", history.merged);
          realGit(fixture.checkout, "config", `branch.${BRANCH}.remote`, "origin");
          yield* makeCloseRun(harness, history.merged);
          const cleanup = yield* CleanupModule;
          const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
          expect("stopped" in refused ? refused.stopped.lines.join("\n") : "").toContain(later);
          expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(later);
          realGit(fixture.checkout, "branch", "keep", later);
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
            status: "closed",
          });
          const config = NodeChildProcess.spawnSync(
            "git",
            ["-C", fixture.checkout, "config", "--get", `branch.${BRANCH}.remote`],
            { stdio: "ignore" },
          );
          expect(config.status).toBe(1);
          expect(realGit(fixture.checkout, "rev-parse", "keep")).toBe(later);
        }),
      {
        realDriver: true,
        onGit: (args) =>
          Effect.sync(() => {
            if (args[0] === "show-ref" && args.includes("--hash")) {
              branchReads++;
              if (branchReads === 3) {
                realGit(activeFixture!.checkout, "update-ref", `refs/heads/${BRANCH}`, later);
              }
            }
            if (args[0] === "update-ref" && args.includes(`refs/heads/${BRANCH}`)) {
              realGit(activeFixture!.checkout, "update-ref", `refs/heads/${BRANCH}`, later);
            }
          }),
      },
    );
  }),
);

it.live("a finished retry also starts the bare worker aside", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        addRealMergedWorktree(fixture);
        const bare = `${fixture.folder}.removing-abc123`;
        NodeFS.mkdirSync(bare);
        NodeFS.writeFileSync(NodePath.join(bare, "moved.txt"), "moved\n");
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
          status: "discarded",
        });
        yield* Effect.forEach(harness.workerFinishes.slice(0, 2), Deferred.await);
        expect(NodeFS.existsSync(bare)).toBe(false);
        expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
      }),
    { realDriver: true },
  ),
);

it.live.each(["clear", "close"] as const)(
  "%s does not report a detached commit held by another ref",
  (operation) =>
    withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          realGit(fixture.folder, "checkout", "--detach");
          const detached = commitInMerge(fixture, `held-${operation}.txt`);
          realGit(fixture.checkout, "branch", "keep", detached);
          const cleanup = yield* CleanupModule;
          if (operation === "close") {
            yield* makeCloseRun(harness, history.merged);
            expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
              status: "closed",
            });
          } else {
            const leftover = yield* cleanup.inspect(fixture.folder);
            const loss = asLoss(yield* cleanup.clear(leftover, undefined));
            expect(loss?.commits).toEqual([]);
            expect(yield* cleanup.clear(leftover, loss!)).toBeNull();
          }
          expect(realGit(fixture.checkout, "rev-parse", "keep")).toBe(detached);
        }),
      { realDriver: true },
    ),
);

it.live("clear refuses an empty gitfile in an unregistered folder", () =>
  withHarness(
    ({ fixture }) =>
      Effect.gen(function* () {
        makeRealHistory(fixture);
        NodeFS.mkdirSync(fixture.folder);
        NodeFS.writeFileSync(NodePath.join(fixture.folder, ".git"), "");
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        expect(leftover.ownedBy).toBeNull();
        expect((yield* cleanup.clear(leftover, undefined).pipe(Effect.flip)).code).toBe(
          "operation_failed",
        );
      }),
    { realDriver: true },
  ),
);

it.live.each(["modified", "staged", "untracked"] as const)(
  "close refuses %s work and allows committing it to another branch",
  (kind) =>
    withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          yield* makeCloseRun(harness, history.merged);
          const name = kind === "modified" ? "history.txt" : `${kind}.txt`;
          if (kind === "modified") {
            NodeFS.appendFileSync(NodePath.join(fixture.folder, name), "modified\n");
          } else {
            NodeFS.writeFileSync(NodePath.join(fixture.folder, name), kind);
          }
          if (kind === "staged") realGit(fixture.folder, "add", name);
          const cleanup = yield* CleanupModule;
          const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
          const lines = "stopped" in refused ? refused.stopped.lines.join("\n") : "";
          expect(lines).toContain(name);
          expect(lines).toContain("in 1 path(s):");
          expect(lines).toContain("another branch");
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, name))).toBe(true);

          realGit(fixture.folder, "checkout", "-b", "keep");
          realGit(fixture.folder, "add", name);
          realGit(fixture.folder, "commit", "-m", "keep uncommitted work");
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
            status: "closed",
          });
          expect(realGit(fixture.checkout, "rev-parse", "keep")).not.toBe(history.merged);
        }),
      { realDriver: true },
    ),
);

it.live("close counts a rename as one path", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        realGit(fixture.folder, "mv", "history.txt", "renamed.txt");
        yield* makeCloseRun(harness, history.merged);
        const cleanup = yield* CleanupModule;
        const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
        const lines = "stopped" in outcome ? outcome.stopped.lines.join("\n") : "";
        expect(lines).toContain("renamed.txt");
        expect(lines).toContain("in 1 path(s):");
        expect(NodeFS.existsSync(NodePath.join(fixture.folder, "renamed.txt"))).toBe(true);
      }),
    { realDriver: true },
  ),
);

it.live("close offers deletion for an unmerged path and retries after the folder goes", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        const blob = (text: string) =>
          NodeChildProcess.execFileSync(
            "git",
            ["-C", fixture.folder, "hash-object", "-w", "--stdin"],
            {
              input: text,
              encoding: "utf8",
            },
          ).trim();
        NodeFS.writeFileSync(NodePath.join(fixture.folder, ".gitignore"), "tracked\n");
        realGit(fixture.folder, "add", ".gitignore");
        const input = [1, 2, 3]
          .map((stage) => `100644 ${blob(`stage-${stage}`)}\t${stage}\thistory.txt`)
          .join("\n");
        NodeChildProcess.execFileSync("git", [
          "-C",
          fixture.folder,
          "update-index",
          "--force-remove",
          "history.txt",
        ]);
        NodeChildProcess.execFileSync(
          "git",
          ["-C", fixture.folder, "update-index", "--index-info"],
          { input },
        );
        NodeFS.rmSync(NodePath.join(fixture.folder, ".gitignore"));
        yield* makeCloseRun(harness, history.merged);
        const cleanup = yield* CleanupModule;
        const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
        const lines = "stopped" in refused ? refused.stopped.lines.join("\n") : "";
        expect(lines).toContain("history.txt");
        expect(lines).toContain(".gitignore");
        expect(lines).toContain("another branch");
        expect(lines).toContain("delete the folder");
        removeTree(fixture.root, fixture.folder, fixture.sentinel);
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
          status: "closed",
        });
      }),
    { realDriver: true },
  ),
);

it.live("close ignores ignored files and paths below junctions", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        const exclude = NodePath.join(fixture.checkout, ".git", "info", "exclude");
        NodeFS.appendFileSync(exclude, "ignored.txt\n");
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "ignored.txt"), "ignored");
        yield* makeCloseRun(harness, history.merged);
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
          status: "closed",
        });
        expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
      }),
    { realDriver: true },
  ),
);

it.live("close retries an in-place removal whose tracked files look deleted", () =>
  Effect.gen(function* () {
    const renameFails = yield* Ref.make(true);
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          NodeFS.rmSync(NodePath.join(fixture.folder, "history.txt"));
          yield* makeCloseRun(harness, history.merged);
          const cleanup = yield* CleanupModule;
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
            status: "closed",
          });
        }),
      { realDriver: true, renameFails },
    );
  }),
);

it.live("close refuses work written after the first guard before renaming", () =>
  Effect.gen(function* () {
    let changed = false;
    let change = () => {};
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          yield* makeCloseRun(harness, history.merged);
          yield* Ref.update(harness.current, (run) => ({
            ...run,
            removal: { ...run.removal!, reason: "discard" as const },
          }));
          change = () => {
            if (changed) return;
            changed = true;
            NodeFS.appendFileSync(NodePath.join(fixture.folder, "history.txt"), "late\n");
          };
          const cleanup = yield* CleanupModule;
          const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
          expect("stopped" in refused ? refused.stopped.lines.join("\n") : "").toContain(
            "history.txt",
          );
          expect(NodeFS.existsSync(`${fixture.folder}.removing-run-1`)).toBe(false);
          realGit(fixture.folder, "checkout", "-b", "keep");
          realGit(fixture.folder, "commit", "-am", "keep late edit");
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
            status: "closed",
          });
        }),
      {
        realDriver: true,
        onSaved: (run) =>
          run.removal?.stage === "folder" ? Effect.sync(() => change()) : Effect.void,
      },
    );
  }),
);

it.live("close refuses unreadable folders with files but allows an empty one", () =>
  Effect.gen(function* () {
    let damage = () => {};
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          NodeFS.writeFileSync(NodePath.join(fixture.folder, "work.txt"), "work");
          yield* makeCloseRun(harness, history.merged);
          damage = () => {
            const gitFile = NodePath.join(fixture.folder, ".git");
            if (NodeFS.existsSync(gitFile)) NodeFS.rmSync(gitFile);
          };
          const cleanup = yield* CleanupModule;
          const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
          expect("stopped" in refused ? refused.stopped.lines.join("\n") : "").toContain("move");
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "work.txt"))).toBe(true);
          removeTree(fixture.root, fixture.folder, fixture.sentinel);
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
            status: "closed",
          });
        }),
      {
        realDriver: true,
        onSaved: (run) =>
          run.removal?.stage === "folder" ? Effect.sync(() => damage()) : Effect.void,
      },
    );
  }),
);

it.live("close rechecks HEAD after the rename and before deregistration", () =>
  Effect.gen(function* () {
    let later = "";
    let moveCommit = () => {};
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          yield* makeCloseRun(harness, history.merged);
          moveCommit = () => {
            if (later !== "") return;
            realGit(fixture.folder, "checkout", "--detach");
            later = commitInMerge(fixture, "during-rename.txt");
          };
          const cleanup = yield* CleanupModule;
          const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
          expect("stopped" in refused ? refused.stopped.lines.join("\n") : "").toContain(later);
          realGit(fixture.checkout, "branch", "keep", later);
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
            status: "closed",
          });
          expect(realGit(fixture.checkout, "rev-parse", "keep")).toBe(later);
        }),
      { realDriver: true, onRename: () => moveCommit() },
    );
  }),
);

it.live("rebuild rechecks HEAD after the rename and before deregistration", () =>
  Effect.gen(function* () {
    let later = "";
    let moveCommit = () => {};
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          yield* makeRebuildRun(harness, history.merged);
          moveBaseAfterMerge(fixture);
          moveCommit = () => {
            if (later !== "") return;
            realGit(fixture.folder, "checkout", "--detach");
            later = commitInMerge(fixture, "during-rebuild-rename.txt");
          };
          const cleanup = yield* CleanupModule;
          const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild");
          expect("stopped" in refused ? refused.stopped.lines.join("\n") : "").toContain(later);
          expect(realGit(fixture.checkout, "worktree", "list", "--porcelain")).toContain(
            fixture.folder.replaceAll("\\", "/"),
          );
          expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(history.merged);

          realGit(fixture.checkout, "branch", "keep-rebuild-rename", later);
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild")).toMatchObject({
            next: "rules",
            status: "removing",
          });
          expect(realGit(fixture.checkout, "rev-parse", "keep-rebuild-rename")).toBe(later);
        }),
      { realDriver: true, onRename: () => moveCommit() },
    );
  }),
);

it.effect("close drops registration before deleting branch and tag", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      yield* Ref.set(harness.registrations, new Map([[fixture.folder, "registered"]]));
      yield* Ref.update(harness.current, (run): Run => ({
        ...run,
        commit: { sha: HEAD, parents: [HEAD, HEAD], tree: HEAD },
        removal: { reason: "close", stage: "stop-work", from: { step: "land", status: "done" } },
      }));
      const cleanup = yield* CleanupModule;
      expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
        status: "closed",
      });
      const events = yield* Ref.get(harness.events);
      const registration = events.findIndex((event) => event.startsWith("remove:"));
      const branch = events.findIndex(
        (event) => event === `git:update-ref -d --no-deref refs/heads/${BRANCH} ${HEAD}`,
      );
      const tag = events.findIndex((event) => event === `git:update-ref -d --no-deref ${TAG_REF}`);
      expect(registration).toBeGreaterThanOrEqual(0);
      expect(registration).toBeLessThan(branch);
      expect(branch).toBeLessThan(tag);
    }),
  ),
);

it.live("unconfirmed clear deletes only the branch value it checked", () =>
  Effect.gen(function* () {
    let reads = 0;
    let racing = true;
    let later = "";
    yield* withHarness(
      ({ fixture }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          later = commitInMerge(fixture, "clear-race.txt");
          realGit(fixture.folder, "reset", "--hard", history.merged);
          realGit(fixture.folder, "rm", "history.txt");
          const cleanup = yield* CleanupModule;
          const leftover = yield* cleanup.inspect(fixture.folder);
          expect(leftover.realFiles.count).toBe(0);
          const loss = asLoss(yield* cleanup.clear(leftover, undefined));
          expect(loss?.commits).toEqual([later]);
          expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(later);
          realGit(fixture.checkout, "branch", "keep", later);
          racing = false;
          expect(yield* cleanup.clear(leftover, undefined)).toBeNull();
          expect(realGit(fixture.checkout, "rev-parse", "keep")).toBe(later);
        }),
      {
        realDriver: true,
        onGit: (args, fixture) =>
          Effect.sync(() => {
            if (!racing) return;
            if (
              args[0] === "show-ref" &&
              args.includes("--hash") &&
              args.at(-1) === `refs/heads/${BRANCH}`
            ) {
              reads++;
            }
            if (
              reads === 2 ||
              (args[0] === "update-ref" && args.includes(`refs/heads/${BRANCH}`))
            ) {
              realGit(fixture.checkout, "update-ref", `refs/heads/${BRANCH}`, later);
            }
          }),
      },
    );
  }),
);

it.effect("a folder recreated after rename is left in place", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        harness.addFolder(["work.txt"]);
        yield* Ref.set(harness.registrations, new Map([[fixture.folder, "registered"]]));
        const cleanup = yield* CleanupModule;
        const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
        expect(outcome).toHaveProperty("stopped");
        expect((yield* Ref.get(harness.events)).some((event) => event.startsWith("remove:"))).toBe(
          false,
        );
        expect(NodeFS.readFileSync(NodePath.join(fixture.folder, "foreign.txt"), "utf8")).toBe(
          "foreign",
        );
      }),
    {
      afterRename: (fixture) => {
        NodeFS.mkdirSync(fixture.folder);
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "foreign.txt"), "foreign");
      },
    },
  ),
);

it.live("close repeats its work guard between a failed rename and the worker", () =>
  Effect.gen(function* () {
    const renameFails = yield* Ref.make(true);
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          yield* makeCloseRun(harness, history.merged);
          const cleanup = yield* CleanupModule;
          const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
          expect(outcome).toHaveProperty("stopped");
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "history.txt"))).toBe(true);
        }),
      {
        realDriver: true,
        renameFails,
        onRename: (fixture) => {
          NodeFS.appendFileSync(NodePath.join(fixture.folder, "history.txt"), "late\n");
        },
      },
    );
  }),
);

it.live("close accepts a checkout below a linked parent", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        const alias = NodePath.join(fixture.root, "linked-parent");
        NodeFS.symlinkSync(fixture.root, alias, "junction");
        const checkout = NodePath.join(alias, "repo");
        yield* makeCloseRun(harness, history.merged);
        yield* Ref.update(harness.current, (run) => ({
          ...run,
          forkCheckoutPath: checkout,
          worktreePath: `${checkout}-upstream-sync-${TAG}`,
        }));
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
          status: "closed",
        });
      }),
    { realDriver: true },
  ),
);

it.effect("a branch config removal failure is logged without stopping close", () =>
  withHarness(
    ({ harness }) =>
      Effect.gen(function* () {
        yield* Ref.update(harness.current, (run): Run => ({
          ...run,
          commit: { sha: HEAD, parents: [HEAD, HEAD], tree: HEAD },
          removal: { reason: "close", stage: "stop-work", from: { step: "land", status: "done" } },
        }));
        const messages: string[] = [];
        const logger = Logger.make(({ message }) => messages.push(String(message)));
        const cleanup = yield* CleanupModule;
        expect(
          yield* cleanup
            .remove(yield* Ref.get(harness.current), "close")
            .pipe(Effect.withLogger(logger)),
        ).toMatchObject({ status: "closed" });
        expect(messages.some((message) => message.includes("config"))).toBe(true);
      }),
    { configFails: true },
  ),
);

it.live.each(["t3", "stash"] as const)(
  "close and clear do not trust a commit held only by %s",
  (refKind) =>
    withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          realGit(fixture.folder, "checkout", "--detach");
          const detached = commitInMerge(fixture, `${refKind}-only.txt`);
          const ref = refKind === "t3" ? "refs/t3/orchestration-v2/checkpoints/test" : "refs/stash";
          realGit(fixture.checkout, "update-ref", ref, detached);
          const cleanup = yield* CleanupModule;
          yield* makeCloseRun(harness, history.merged);
          const closed = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
          expect("stopped" in closed ? closed.stopped.lines.join("\n") : "").toContain(detached);
          realGit(fixture.checkout, "branch", "keep", detached);
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
            status: "closed",
          });
        }),
      { realDriver: true },
    ),
);

it.live.each(["t3", "stash"] as const)("clear names a detached commit held only by %s", (refKind) =>
  withHarness(
    ({ fixture }) =>
      Effect.gen(function* () {
        addRealMergedWorktree(fixture);
        realGit(fixture.folder, "checkout", "--detach");
        const detached = commitInMerge(fixture, `clear-${refKind}.txt`);
        realGit(
          fixture.checkout,
          "update-ref",
          refKind === "t3" ? "refs/t3/orchestration-v2/checkpoints/test" : "refs/stash",
          detached,
        );
        const cleanup = yield* CleanupModule;
        const leftover = yield* cleanup.inspect(fixture.folder);
        const loss = asLoss(yield* cleanup.clear(leftover, undefined));
        expect(loss?.commits).toEqual([detached]);
        realGit(fixture.checkout, "branch", "keep", detached);
        expect(yield* cleanup.clear(leftover, filesOnly(leftover))).toBeNull();
      }),
    { realDriver: true },
  ),
);

it.live("close restores tracked gitignore files before checking status", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        addRealMergedWorktree(fixture);
        NodeFS.writeFileSync(NodePath.join(fixture.folder, ".gitignore"), "node_modules/\n");
        realGit(fixture.folder, "add", ".gitignore");
        realGit(fixture.folder, "commit", "-m", "track ignores");
        const head = realGit(fixture.folder, "rev-parse", "HEAD");
        realGit(fixture.checkout, "update-ref", BASE_REF, head);
        NodeFS.rmSync(NodePath.join(fixture.folder, ".gitignore"));
        NodeFS.mkdirSync(NodePath.join(fixture.folder, "node_modules"));
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "node_modules", "ignored.txt"), "x");
        yield* makeCloseRun(harness, head);
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
          status: "closed",
        });
      }),
    { realDriver: true },
  ),
);

it.effect("a truncated status names paths, the minimum count and the way out", () =>
  withHarness(
    ({ harness }) =>
      Effect.gen(function* () {
        harness.addFolder([]);
        yield* Ref.update(harness.current, (run): Run => ({
          ...run,
          commit: { sha: HEAD, parents: [HEAD, HEAD], tree: HEAD },
          removal: { reason: "close", stage: "stop-work", from: { step: "land", status: "done" } },
        }));
        const cleanup = yield* CleanupModule;
        const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
        const lines = "stopped" in outcome ? outcome.stopped.lines.join("\n") : "";
        expect(lines).toContain("file-1.txt");
        expect(lines).toContain("file-10.txt");
        expect(lines).toContain("at least 12");
        expect(lines).toContain("another branch");
      }),
    { truncatedStatus: true },
  ),
);

it.live.each(["close", "clear"] as const)(
  "%s refuses to delete a branch checked out in the main checkout",
  (operation) =>
    withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          removeTree(fixture.root, fixture.folder, fixture.sentinel);
          realGit(fixture.checkout, "worktree", "prune");
          realGit(fixture.checkout, "checkout", BRANCH);
          const cleanup = yield* CleanupModule;
          const outcome =
            operation === "close"
              ? yield* makeCloseRun(harness, history.merged).pipe(
                  Effect.andThen(cleanup.remove(yield* Ref.get(harness.current), "close")),
                )
              : yield* cleanup
                  .clear(yield* cleanup.inspect(fixture.folder), undefined)
                  .pipe(Effect.flip);
          const text =
            "stopped" in outcome
              ? outcome.stopped.lines.join("\n")
              : "code" in outcome
                ? outcome.message
                : "";
          expect(text.replaceAll("\\", "/")).toContain(fixture.checkout.replaceAll("\\", "/"));
          expect(text).toContain("switch");
          expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(history.merged);
          realGit(fixture.checkout, "checkout", "main");
          if (operation === "close") {
            expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
              status: "closed",
            });
          } else {
            expect(
              yield* cleanup.clear(yield* cleanup.inspect(fixture.folder), undefined),
            ).toBeNull();
          }
        }),
      { realDriver: true },
    ),
);

it.effect("confirmed clear logs the branch sha it deletes", () =>
  withHarness(({ harness }) =>
    Effect.gen(function* () {
      const messages: string[] = [];
      const logger = Logger.make(({ message }) => messages.push(String(message)));
      const cleanup = yield* CleanupModule;
      const leftover = yield* cleanup.inspect((yield* Ref.get(harness.current)).worktreePath);
      yield* cleanup.clear(leftover, filesOnly(leftover)).pipe(Effect.withLogger(logger));
      expect(messages.some((message) => message.includes(HEAD))).toBe(true);
    }),
  ),
);

it.effect("truncated output containing only deletions still refuses close", () =>
  withHarness(
    ({ harness }) =>
      Effect.gen(function* () {
        harness.addFolder([]);
        yield* Ref.update(harness.current, (run): Run => ({
          ...run,
          commit: { sha: HEAD, parents: [HEAD, HEAD], tree: HEAD },
          removal: { reason: "close", stage: "stop-work", from: { step: "land", status: "done" } },
        }));
        const cleanup = yield* CleanupModule;
        const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
        const lines = "stopped" in outcome ? outcome.stopped.lines.join("\n") : "";
        expect(lines).toContain("too many changes to list");
        expect(lines).toContain("another branch");
        expect(lines).toContain("delete the folder");
        expect(lines).not.toContain("incomplete-marker");
      }),
    { truncatedDeletedStatus: true },
  ),
);

it.effect("a failed worktree list keeps the branch", () =>
  withHarness(
    ({ harness }) =>
      Effect.gen(function* () {
        yield* Ref.update(harness.current, (run): Run => ({
          ...run,
          commit: { sha: HEAD, parents: [HEAD, HEAD], tree: HEAD },
          removal: { reason: "close", stage: "stop-work", from: { step: "land", status: "done" } },
        }));
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toHaveProperty(
          "stopped",
        );
        expect((yield* Ref.get(harness.refs)).has(`refs/heads/${BRANCH}`)).toBe(true);
      }),
    { worktreeListFails: true },
  ),
);

it.live("a foreground worker timeout stops and can be retried", () =>
  Effect.gen(function* () {
    const workerTimeout = yield* Ref.make(true);
    const renameFails = yield* Ref.make(true);
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          harness.addFolder(["work.txt"]);
          const cleanup = yield* CleanupModule;
          const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
          expect(outcome).toMatchObject({ stopped: { code: "timeout" } });
          expect("stopped" in outcome ? outcome.stopped.lines.join("\n") : "").toContain(
            fixture.folder,
          );
          expect((yield* Ref.get(harness.current)).removal?.lockedPath).toBe(fixture.folder);
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "work.txt"))).toBe(true);
          yield* Ref.set(workerTimeout, false);
          yield* Ref.set(renameFails, false);
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
            status: "discarded",
          });
        }),
      { workerTimeout, renameFails },
    );
  }),
);

it.live("ownership proof removes everything own", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        addRealMergedWorktree(fixture);
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
          status: "discarded",
        });
        expect(NodeFS.existsSync(fixture.folder)).toBe(false);
      }),
    { realDriver: true },
  ),
);

it.live.each(["discard", "close"] as const)(
  "ownership proof leaves a foreign folder on %s",
  (reason) =>
    withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = makeRealHistory(fixture);
          realGit(fixture.root, "clone", fixture.checkout, fixture.folder);
          if (reason === "close") yield* makeCloseRun(harness, history.merged);
          const cleanup = yield* CleanupModule;
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), reason)).toMatchObject({
            status: reason === "close" ? "closed" : "discarded",
          });
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
          expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(history.merged);
        }),
      { realDriver: true },
    ),
);

it.live.each(["discard", "close"] as const)(
  "ownership proof leaves a foreign branch on %s",
  (reason) =>
    withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          realGit(fixture.checkout, "reflog", "expire", "--expire=all", BRANCH);
          if (reason === "close") yield* makeCloseRun(harness, history.merged);
          const cleanup = yield* CleanupModule;
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), reason)).toMatchObject({
            status: reason === "close" ? "closed" : "discarded",
          });
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
          expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(history.merged);
        }),
      { realDriver: true },
    ),
);

it.live("ownership proof accepts a folder already gone", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        addRealMergedWorktree(fixture);
        removeTree(fixture.root, fixture.folder, fixture.sentinel);
        realGit(fixture.checkout, "worktree", "prune");
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
          status: "discarded",
        });
        expect(
          NodeChildProcess.spawnSync("git", [
            "-C",
            fixture.checkout,
            "show-ref",
            "--verify",
            "--quiet",
            `refs/heads/${BRANCH}`,
          ]).status,
        ).toBe(1);
      }),
    { realDriver: true },
  ),
);

it.live("ownership proof stops a rebuild for a foreign branch", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        addRealMergedWorktree(fixture);
        realGit(fixture.checkout, "reflog", "expire", "--expire=all", BRANCH);
        yield* Ref.update(harness.current, (run): Run => ({
          ...run,
          removal: {
            reason: "rebuild",
            stage: "stop-work",
            from: { step: "rules", status: "stopped" },
          },
        }));
        const cleanup = yield* CleanupModule;
        const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild");
        expect(outcome).toHaveProperty("stopped");
        expect(NodeFS.existsSync(fixture.folder)).toBe(true);
      }),
    { realDriver: true },
  ),
);

it.live("discard leaves a damaged folder for inspect and clear", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        addRealMergedWorktree(fixture);
        NodeFS.rmSync(NodePath.join(fixture.folder, ".git"));
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
          status: "discarded",
        });
        expect(NodeFS.existsSync(fixture.folder)).toBe(true);
        const leftover = yield* cleanup.inspect(fixture.folder);
        expect(leftover.ownedBy).toBe("pattern");
        expect(yield* cleanup.clear(leftover, filesOnly(leftover))).toBeNull();
        expect(NodeFS.existsSync(fixture.folder)).toBe(false);
      }),
    { realDriver: true },
  ),
);

it.live("close names an untracked file in place of a tracked ignore folder", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        addRealMergedWorktree(fixture);
        NodeFS.mkdirSync(NodePath.join(fixture.folder, "docs"));
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "docs", ".gitignore"), "ignored.txt\n");
        realGit(fixture.folder, "add", "docs/.gitignore");
        realGit(fixture.folder, "commit", "-m", "track docs ignore");
        const head = realGit(fixture.folder, "rev-parse", "HEAD");
        realGit(fixture.checkout, "update-ref", BASE_REF, head);
        NodeFS.rmSync(NodePath.join(fixture.folder, "docs"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "docs"), "user file");
        yield* makeCloseRun(harness, head);
        const cleanup = yield* CleanupModule;
        const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
        expect("stopped" in outcome ? outcome.stopped.lines.join("\n") : "").toContain("docs");
        expect(NodeFS.readFileSync(NodePath.join(fixture.folder, "docs"), "utf8")).toBe(
          "user file",
        );
      }),
    { realDriver: true },
  ),
);

it.live("close never restores an ignore file through a junction", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        addRealMergedWorktree(fixture);
        NodeFS.mkdirSync(NodePath.join(fixture.folder, "docs"));
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "docs", ".gitignore"), "ignored.txt\n");
        realGit(fixture.folder, "add", "docs/.gitignore");
        realGit(fixture.folder, "commit", "-m", "track docs ignore");
        const head = realGit(fixture.folder, "rev-parse", "HEAD");
        realGit(fixture.checkout, "update-ref", BASE_REF, head);
        NodeFS.rmSync(NodePath.join(fixture.folder, "docs"), { recursive: true });
        NodeFS.symlinkSync(
          NodePath.dirname(fixture.sentinel),
          NodePath.join(fixture.folder, "docs"),
          "junction",
        );
        yield* makeCloseRun(harness, head);
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
          status: "closed",
        });
        expect(
          NodeFS.existsSync(NodePath.join(NodePath.dirname(fixture.sentinel), ".gitignore")),
        ).toBe(false);
        expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
      }),
    { realDriver: true },
  ),
);

it.live("a prunable branch checkout gets a targeted removal remedy", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = makeRealHistory(fixture);
        realGit(fixture.checkout, "update-ref", BASE_REF, history.merged);
        const other = NodePath.join(fixture.root, "other");
        realGit(fixture.checkout, "worktree", "add", other, BRANCH);
        removeTree(fixture.root, other, fixture.sentinel);
        yield* makeCloseRun(harness, history.merged);
        const cleanup = yield* CleanupModule;
        const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "close");
        const lines = "stopped" in outcome ? outcome.stopped.lines.join("\n") : "";
        expect(lines).toContain("if that folder no longer exists");
        expect(lines.replaceAll("\\", "/")).toContain(
          `git worktree remove "${other.replaceAll("\\", "/")}"`,
        );
        expect(lines).not.toContain("remove --force");
        expect(lines.replaceAll("\\", "/")).toContain(
          `git worktree unlock "${other.replaceAll("\\", "/")}"`,
        );
        realGit(fixture.checkout, "worktree", "remove", other);
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
          status: "closed",
        });

        const dirty = NodePath.join(fixture.root, "dirty");
        realGit(fixture.checkout, "worktree", "add", "-b", "dirty", dirty, "main");
        NodeFS.writeFileSync(NodePath.join(dirty, "work.txt"), "keep\n");
        const refused = NodeChildProcess.spawnSync("git", [
          "-C",
          fixture.checkout,
          "worktree",
          "remove",
          dirty,
        ]);
        expect(refused.status).not.toBe(0);
        expect(NodeFS.readFileSync(NodePath.join(dirty, "work.txt"), "utf8")).toBe("keep\n");
      }),
    { realDriver: true },
  ),
);

it.live("clear removes a symbolic ref without deleting its target", () =>
  withHarness(
    ({ fixture }) =>
      Effect.gen(function* () {
        makeRealHistory(fixture);
        realGit(fixture.checkout, "symbolic-ref", `refs/heads/${BRANCH}`, "refs/heads/main");
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.clear(yield* cleanup.inspect(fixture.folder), undefined)).toBeNull();
        expect(realGit(fixture.checkout, "rev-parse", "main")).not.toBe("");
        expect(
          NodeChildProcess.spawnSync("git", [
            "-C",
            fixture.checkout,
            "show-ref",
            "--verify",
            "--quiet",
            `refs/heads/${BRANCH}`,
          ]).status,
        ).toBe(1);
      }),
    { realDriver: true },
  ),
);

it.effect.each(["discard", "close"] as const)(
  "%s finishes a removal cut off while the worker moves files back",
  (reason) =>
    Effect.gen(function* () {
      const renameFails = yield* Ref.make(true);
      const workerFails = yield* Ref.make(true);
      yield* withHarness(
        ({ fixture, harness }) =>
          Effect.gen(function* () {
            harness.addFolder(["work.txt", "other.txt"]);
            if (reason === "close") yield* makeCloseRun(harness, HEAD);
            const cleanup = yield* CleanupModule;
            const first = yield* Effect.forkChild(
              cleanup.remove(yield* Ref.get(harness.current), reason),
            );
            yield* Deferred.await(harness.renameFailed);
            yield* Effect.yieldNow;
            yield* TestClock.adjust("6 seconds");
            expect(yield* Fiber.join(first)).toHaveProperty("stopped");
            yield* Deferred.await(harness.workerFinished);

            const aside = `${fixture.folder}.removing-abc123`;
            stageCutOffRestore(fixture, aside);
            expect(NodeFS.existsSync(NodePath.join(fixture.folder, ".git"))).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(aside, ".git"))).toBe(true);
            yield* Ref.set(renameFails, false);
            yield* Ref.set(workerFails, false);
            expect(yield* cleanup.remove(yield* Ref.get(harness.current), reason)).toMatchObject({
              status: reason === "close" ? "closed" : "discarded",
            });
            expect(NodeFS.existsSync(fixture.folder)).toBe(false);
            yield* Effect.forEach(harness.workerFinishes.slice(1, 3), Deferred.await);
            expect(NodeFS.existsSync(aside)).toBe(false);
            expect((yield* Ref.get(harness.refs)).has(`refs/heads/${BRANCH}`)).toBe(false);
            expect((yield* Ref.get(harness.refs)).has(TAG_REF)).toBe(false);
            expect(
              (yield* Ref.get(harness.events)).some(
                (event) => event === `remove:${fixture.folder}`,
              ),
            ).toBe(true);
          }),
        { renameFails, workerFails },
      );
    }),
);

it.effect.each(["discard", "close"] as const)(
  "%s stops when the interrupted .git file cannot be restored, then retries",
  (reason) =>
    Effect.gen(function* () {
      const renameFails = yield* Ref.make(true);
      yield* withHarness(
        ({ fixture, harness }) =>
          Effect.gen(function* () {
            harness.addFolder(["work.txt"]);
            if (reason === "close") yield* makeCloseRun(harness, HEAD);
            const stats = NodeFS.statSync(fixture.folder, { bigint: true });
            const aside = `${fixture.folder}.removing-abc123`;
            stageCutOffRestore(fixture, aside);
            writeIdentityRecord(fixture, stats);
            const source = NodePath.join(aside, ".git");
            const cleanup = yield* CleanupModule;

            const first = yield* cleanup.remove(yield* Ref.get(harness.current), reason);
            expect(first).toMatchObject({ stopped: { code: "folder", action: "retry" } });
            expect((yield* Ref.get(harness.current)).removal?.lockedPath).toBe(source);
            expect(NodeFS.existsSync(NodePath.join(fixture.folder, ".git"))).toBe(false);
            expect(NodeFS.existsSync(source)).toBe(true);
            expect(yield* Ref.get(harness.workerCalls)).toBe(0);

            yield* Ref.set(renameFails, false);
            expect(yield* cleanup.remove(yield* Ref.get(harness.current), reason)).toMatchObject({
              status: reason === "close" ? "closed" : "discarded",
            });
            yield* Effect.forEach(harness.workerFinishes.slice(0, 2), Deferred.await);
            expect(NodeFS.existsSync(fixture.folder)).toBe(false);
            expect(NodeFS.existsSync(aside)).toBe(false);
          }),
        { renameFails },
      );
    }),
);

it.effect("an identity write failure stops before the worker starts", () =>
  Effect.gen(function* () {
    const renameFails = yield* Ref.make(true);
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          harness.addFolder(["work.txt"]);
          const cleanup = yield* CleanupModule;
          const removing = yield* Effect.forkChild(
            cleanup.remove(yield* Ref.get(harness.current), "discard"),
          );
          yield* Deferred.await(harness.renameFailed);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("6 seconds");
          const outcome = yield* Fiber.join(removing);
          expect(outcome).toMatchObject({ stopped: { code: "folder", action: "retry" } });
          expect("stopped" in outcome ? outcome.stopped.lines.join("\n") : "").toContain(
            "identity",
          );
          expect(yield* Ref.get(harness.workerCalls)).toBe(0);
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "work.txt"))).toBe(true);
        }),
      { renameFails, identityWriteFails: true },
    );
  }),
);

it.effect("an ownership lookup failure stops before the worker starts", () =>
  Effect.gen(function* () {
    const renameFails = yield* Ref.make(true);
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          harness.addFolder(["work.txt"]);
          const cleanup = yield* CleanupModule;
          const removing = yield* Effect.forkChild(
            cleanup.remove(yield* Ref.get(harness.current), "discard"),
          );
          yield* Deferred.await(harness.renameFailed);
          yield* Effect.yieldNow;
          yield* TestClock.adjust("6 seconds");
          const outcome = yield* Fiber.join(removing);
          expect(outcome).toMatchObject({ stopped: { code: "folder", action: "retry" } });
          expect(yield* Ref.get(harness.workerCalls)).toBe(0);
          expect(NodeFS.existsSync(NodePath.join(fixture.folder, "work.txt"))).toBe(true);
        }),
      {
        renameFails,
        onRename: (fixture) => {
          const mark = NodePath.join(
            fixture.checkout,
            ".git",
            "worktrees",
            "repo",
            "upstream-merge-run",
          );
          if (!NodeFS.statSync(mark).isFile()) return;
          NodeFS.unlinkSync(mark);
          NodeFS.mkdirSync(mark);
        },
      },
    );
  }),
);

it.effect.each(["zero", "failed-read"] as const)(
  "a %s folder identity produces no record",
  (kind) =>
    Effect.sync(() => {
      const stats = NodeFS.statSync(process.cwd(), { bigint: true });
      const readStat = () => {
        if (kind === "failed-read") throw new Error("injected identity read failure");
        return { ...stats, ino: 0n };
      };
      expect(Cleanup.readFolderIdentity(process.cwd(), readStat)).toBeNull();
    }),
);

it.effect("an interrupted git read failure stops before anything is removed", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      harness.addFolder(["work.txt"]);
      const aside = `${fixture.folder}.removing-abc123`;
      stageCutOffRestore(fixture, aside);
      const record = NodePath.join(fixture.checkout, ".git", "worktrees", "repo", IDENTITY_FILE);
      NodeFS.mkdirSync(record);
      const cleanup = yield* CleanupModule;

      const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");

      expect(outcome).toMatchObject({ stopped: { code: "folder", action: "retry" } });
      expect("stopped" in outcome ? outcome.stopped.lines.join("\n") : "").toContain(
        "Could not inspect the interrupted merge state",
      );
      expect(NodeFS.existsSync(NodePath.join(fixture.folder, ".git"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(aside, ".git"))).toBe(true);
      expect(yield* Ref.get(harness.workerCalls)).toBe(0);
      expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
    }),
  ),
);

it.effect("a foreign run mark puts a restored git file back in its aside", () =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      harness.addFolder(["work.txt"]);
      const stats = NodeFS.statSync(fixture.folder, { bigint: true });
      const aside = `${fixture.folder}.removing-abc123`;
      stageCutOffRestore(fixture, aside);
      writeIdentityRecord(fixture, stats);
      const mark = NodePath.join(
        fixture.checkout,
        ".git",
        "worktrees",
        "repo",
        "upstream-merge-run",
      );
      NodeFS.renameSync(mark, `${mark}.saved`);
      const cleanup = yield* CleanupModule;

      expect(yield* cleanup.remove(yield* Ref.get(harness.current), "discard")).toMatchObject({
        status: "discarded",
      });
      expect(NodeFS.existsSync(NodePath.join(fixture.folder, ".git"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(aside, ".git"))).toBe(true);
      expect(yield* Ref.get(harness.workerCalls)).toBe(0);
      expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
    }),
  ),
);

it.effect.each([
  "no-record",
  "two-asides",
  "recreated",
  "different-file-id",
  "different-creation",
  "different-device",
  "linked-folder",
  "linked-aside",
  "linked-git",
] as const)("restore changes nothing with %s", (kind) =>
  withHarness(({ fixture, harness }) =>
    Effect.gen(function* () {
      harness.addFolder(["work.txt"]);
      const original = NodeFS.statSync(fixture.folder, { bigint: true });
      const aside = `${fixture.folder}.removing-abc123`;
      stageCutOffRestore(fixture, aside);
      if (kind !== "no-record") {
        writeIdentityRecord(fixture, original, {
          ...(kind === "recreated" || kind === "different-file-id"
            ? { fileId: (original.ino + 1n).toString() }
            : {}),
          ...(kind === "different-creation"
            ? { createdAtNs: (original.birthtimeNs + 1n).toString() }
            : {}),
          ...(kind === "different-device" ? { device: (original.dev + 1n).toString() } : {}),
        });
      }
      if (kind === "recreated") {
        removeTree(fixture.root, fixture.folder, fixture.sentinel);
        NodeFS.mkdirSync(fixture.folder);
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "user.txt"), "keep");
      }
      if (kind === "linked-folder") {
        const target = NodePath.join(fixture.root, "folder-target");
        NodeFS.renameSync(fixture.folder, target);
        NodeFS.symlinkSync(target, fixture.folder, "junction");
      }
      if (kind === "linked-aside") {
        const target = NodePath.join(fixture.root, "aside-target");
        NodeFS.renameSync(aside, target);
        NodeFS.symlinkSync(target, aside, "junction");
      }
      if (kind === "linked-git") {
        const source = NodePath.join(aside, ".git");
        const target = NodePath.join(fixture.root, "git-target");
        NodeFS.mkdirSync(target);
        NodeFS.renameSync(source, NodePath.join(target, "git-file"));
        NodeFS.symlinkSync(target, source, "junction");
      }
      if (kind === "two-asides") {
        const second = `${fixture.folder}.removing-def456`;
        NodeFS.mkdirSync(second);
        NodeFS.writeFileSync(
          NodePath.join(second, ".git"),
          NodeFS.readFileSync(NodePath.join(aside, ".git"), "utf8"),
        );
      }
      const cleanup = yield* CleanupModule;
      const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
      if (kind === "linked-folder") {
        expect(outcome).toMatchObject({ stopped: { code: "folder", action: "retry" } });
      } else {
        expect(outcome).toMatchObject({ status: "discarded" });
      }
      expect(NodeFS.existsSync(NodePath.join(fixture.folder, ".git"))).toBe(false);
      expect(NodeFS.existsSync(NodePath.join(aside, ".git"))).toBe(true);
      expect(yield* Ref.get(harness.workerCalls)).toBe(0);
      if (kind === "recreated") {
        expect(NodeFS.readFileSync(NodePath.join(fixture.folder, "user.txt"), "utf8")).toBe("keep");
      }
      expect(NodeFS.readFileSync(fixture.sentinel, "utf8")).toBe(SENTINEL);
    }),
  ),
);

it.live("close accepts a user commit held by its own pushed branch", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        NodeFS.writeFileSync(NodePath.join(fixture.folder, "pushed.txt"), "pushed\n");
        realGit(fixture.folder, "add", "pushed.txt");
        realGit(fixture.folder, "commit", "--amend", "--no-edit");
        const pushed = realGit(fixture.folder, "rev-parse", "HEAD");
        realGit(fixture.checkout, "update-ref", `refs/remotes/origin/${BRANCH}`, pushed);
        yield* makeCloseRun(harness, history.merged);
        const cleanup = yield* CleanupModule;

        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "close")).toMatchObject({
          status: "closed",
        });
        expect(realGit(fixture.checkout, "rev-parse", `refs/remotes/origin/${BRANCH}`)).toBe(
          pushed,
        );
      }),
    { realDriver: true },
  ),
);

it.live.each(["branch", "amended", "detached"] as const)(
  "rebuild refuses a %s commit and accepts it after another branch saves it",
  (kind) =>
    withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          const history = addRealMergedWorktree(fixture);
          if (kind === "amended") {
            NodeFS.writeFileSync(NodePath.join(fixture.folder, "amended.txt"), "amended\n");
            realGit(fixture.folder, "add", "amended.txt");
            realGit(fixture.folder, "commit", "--amend", "--no-edit");
          }
          if (kind === "detached") realGit(fixture.folder, "checkout", "--detach");
          const loose =
            kind === "amended"
              ? realGit(fixture.folder, "rev-parse", "HEAD")
              : commitInMerge(fixture, `rebuild-${kind}.txt`);
          yield* makeRebuildRun(harness, history.merged);
          const cleanup = yield* CleanupModule;
          const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild");
          expect(refused).toHaveProperty("stopped");
          const lines = "stopped" in refused ? refused.stopped.lines.join("\n") : "";
          expect(lines).toContain(loose);
          expect(lines).toContain(`git branch keep-1 ${loose}`);
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
          expect(realGit(fixture.folder, "rev-parse", "HEAD")).toBe(loose);
          expect(realGit(fixture.checkout, "rev-parse", BRANCH)).not.toBe("");

          realGit(fixture.checkout, "branch", "keep-rebuild", loose);
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild")).toMatchObject({
            next: "rules",
            status: "removing",
          });
          expect(realGit(fixture.checkout, "rev-parse", "keep-rebuild")).toBe(loose);
          expect(NodeFS.existsSync(fixture.folder)).toBe(false);
        }),
      { realDriver: true },
    ),
);

it.live("rebuild preserves an unrecorded commit with exactly the pinned parents", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        realGit(fixture.folder, "reset", "--hard", history.base);
        realGit(fixture.folder, "merge", "--no-ff", "--no-edit", history.merged);
        const unrecorded = realGit(fixture.folder, "rev-parse", "HEAD");
        expect(realGit(fixture.folder, "rev-list", "--parents", "-n", "1", "HEAD")).toBe(
          `${unrecorded} ${history.base} ${history.merged}`,
        );
        realGit(fixture.checkout, "update-ref", BASE_REF, history.base);
        yield* Ref.update(harness.current, (run): Run => {
          const { commit: _commit, ...withoutCommit } = run;
          return {
            ...withoutCommit,
            step: "rules",
            pins: {
              baseSha: history.base,
              upstreamSha: history.merged,
              mergeBaseSha: history.base,
            },
            removal: {
              reason: "rebuild",
              stage: "stop-work",
              from: { step: "rules", status: "stopped" },
            },
          };
        });
        const cleanup = yield* CleanupModule;
        const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild");
        const lines = "stopped" in refused ? refused.stopped.lines.join("\n") : "";
        expect(lines).toContain(unrecorded);
        expect(lines).toContain(`git branch keep-1 ${unrecorded}`);
        expect(lines).not.toContain("Try again");
        expect(lines).not.toContain("Run the checks");
        expect(realGit(fixture.folder, "rev-parse", "HEAD")).toBe(unrecorded);
        expect(NodeFS.existsSync(fixture.folder)).toBe(true);
      }),
    { realDriver: true },
  ),
);

it.live("rebuild accepts its recorded commit after main moves", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        const history = addRealMergedWorktree(fixture);
        realGit(fixture.checkout, "update-ref", BASE_REF, history.base);
        yield* makeRebuildRun(harness, history.merged);
        moveBaseAfterMerge(fixture);
        const cleanup = yield* CleanupModule;
        expect(yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild")).toMatchObject({
          next: "rules",
          status: "removing",
        });
        expect(NodeFS.existsSync(fixture.folder)).toBe(false);
      }),
    { realDriver: true },
  ),
);

it.live("rebuild rechecks a user commit that appears before the branch stage", () =>
  Effect.gen(function* () {
    let later = "";
    let checkout = "";
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          checkout = fixture.checkout;
          const history = addRealMergedWorktree(fixture);
          later = commitInMerge(fixture, "during-branch.txt");
          realGit(fixture.folder, "reset", "--hard", history.merged);
          yield* makeRebuildRun(harness, history.merged);
          moveBaseAfterMerge(fixture);
          const cleanup = yield* CleanupModule;
          const refused = yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild");
          expect("stopped" in refused ? refused.stopped.lines.join("\n") : "").toContain(later);
          expect(realGit(fixture.checkout, "rev-parse", BRANCH)).toBe(later);

          realGit(fixture.checkout, "branch", "keep-branch-stage", later);
          expect(yield* cleanup.remove(yield* Ref.get(harness.current), "rebuild")).toMatchObject({
            next: "rules",
            status: "removing",
          });
          expect(realGit(fixture.checkout, "rev-parse", "keep-branch-stage")).toBe(later);
        }),
      {
        realDriver: true,
        onSaved: (run) =>
          run.removal?.stage === "branch" && later !== ""
            ? Effect.sync(() => realGit(checkout, "update-ref", `refs/heads/${BRANCH}`, later))
            : Effect.void,
      },
    );
  }),
);

it.effect("clear cancellation waits for the worker, its timeout, or shutdown", () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>();
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          harness.addFolder(["work.txt"]);
          const cleanup = yield* CleanupModule;
          const leftover = yield* cleanup.inspect(fixture.folder);
          const caller = yield* Effect.forkChild(cleanup.clear(leftover, filesOnly(leftover)));
          yield* Deferred.await(harness.workerStarted);
          const cancelling = yield* Effect.forkChild(Fiber.interrupt(caller));
          yield* Effect.yieldNow;
          expect(caller.pollUnsafe()).toBeUndefined();
          expect(yield* Deferred.isDone(harness.workerFinished)).toBe(false);
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(cancelling);
          yield* Deferred.await(harness.workerFinished);
          expect(NodeFS.existsSync(fixture.folder)).toBe(false);
        }),
      { workerGate: Deferred.await(release) },
    );

    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          harness.addFolder(["work.txt"]);
          const cleanup = yield* CleanupModule;
          const leftover = yield* cleanup.inspect(fixture.folder);
          const caller = yield* Effect.forkChild(cleanup.clear(leftover, filesOnly(leftover)));
          yield* Deferred.await(harness.workerStarted);
          const cancelling = yield* Effect.forkChild(Fiber.interrupt(caller));
          yield* Effect.yieldNow;
          expect(caller.pollUnsafe()).toBeUndefined();
          yield* TestClock.adjust("15 minutes");
          yield* Fiber.join(cancelling);
          yield* Deferred.await(harness.workerFinished);
          expect(NodeFS.existsSync(fixture.folder)).toBe(true);
        }),
      { workerGate: Effect.never },
    );

    let finished: Deferred.Deferred<void> | undefined;
    yield* withHarness(
      ({ fixture, harness }) =>
        Effect.gen(function* () {
          finished = harness.workerFinished;
          harness.addFolder(["work.txt"]);
          const cleanup = yield* CleanupModule;
          const leftover = yield* cleanup.inspect(fixture.folder);
          yield* Effect.forkChild(cleanup.clear(leftover, filesOnly(leftover)));
          yield* Deferred.await(harness.workerStarted);
        }),
      { workerGate: Effect.never },
    );
    expect(finished).not.toBeUndefined();
    yield* Deferred.await(finished!);
  }),
);

it.live("ownership proof stops when git cannot answer", () =>
  withHarness(
    ({ fixture, harness }) =>
      Effect.gen(function* () {
        addRealMergedWorktree(fixture);
        const cleanup = yield* CleanupModule;
        const outcome = yield* cleanup.remove(yield* Ref.get(harness.current), "discard");
        expect(outcome).toHaveProperty("stopped");
        expect(NodeFS.existsSync(fixture.folder)).toBe(true);
        expect(realGit(fixture.checkout, "rev-parse", BRANCH)).not.toBe("");
      }),
    {
      realDriver: true,
      onGit: (args, fixture) =>
        args[0] === "reflog"
          ? Effect.fail(
              new GitCommandError({
                operation: "ownership.test",
                command: "git reflog",
                cwd: fixture.checkout,
                detail: "fatal: cannot answer",
              }),
            )
          : Effect.void,
    },
  ),
);
