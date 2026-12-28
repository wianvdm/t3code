import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import {
  type Blocker,
  MergeFailure,
  type Release,
  type Run,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";

import {
  REGISTRY_TOO_NEW_MESSAGE,
  UPSTREAM_URL,
  upstreamReleaseRef,
} from "../../../../../scripts/upstreamSync/core.ts";
import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import { LegacyRuns } from "./legacyRuns.ts";
import { MergeConfig } from "./mergeConfig.ts";
import {
  CleanupModule,
  type Leftover,
  type Loss,
  notBuilt,
  ReleaseModule,
  RunStore,
  Script,
  ScriptFailed,
} from "./modules.ts";
import * as Process from "./process.ts";
import * as ReleaseLayer from "./release.ts";
import { createRun } from "./runMachine.ts";
import * as Store from "./runStore.ts";

const RUN_ID = "run-1";
const PROJECT_ID = ProjectId.make("project-1");
const FORK_URL = "https://github.com/WianVDM/t3code.git";
const MERGED = "v1.0.0";
const OLDER = "v1.1.0";
const NEWEST = "v1.2.0";
const FRESH: Release = { state: "none", attention: "new", skipped: [] };
const isMergeFailure = Schema.is(MergeFailure);

const jsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const releaseText = (tag: string) =>
  jsonText({
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-12-01T00:00:00Z",
    html_url: `${UPSTREAM_URL.replace(/\.git$/, "")}/releases/tag/${tag}`,
  });

const commitText = (input: {
  readonly mark: number;
  readonly message: string;
  readonly parents: ReadonlyArray<number>;
}) => {
  const [first, ...merged] = input.parents;
  return [
    "commit refs/heads/main",
    `mark :${input.mark}`,
    `committer Test <test@example.invalid> ${1_700_000_000 + input.mark} +0000`,
    `data ${input.message.length}`,
    input.message,
    ...(first === undefined ? [] : [`from :${first}`]),
    ...merged.map((parent) => `merge :${parent}`),
    `M 100644 inline file-${input.mark}.txt`,
    "data 2",
    "x",
    "",
  ].join("\n");
};

const refText = (ref: string, mark: number) => `reset ${ref}\nfrom :${mark}\n\n`;

/** The same marks give the same commits in both repositories, so they share history. */
const UPSTREAM_COMMITS = [
  commitText({ mark: 1, message: "start", parents: [] }),
  commitText({ mark: 2, message: "first release", parents: [1] }),
  commitText({ mark: 3, message: "older release", parents: [2] }),
  commitText({ mark: 4, message: "newest release", parents: [3] }),
].join("");
const UPSTREAM = [
  UPSTREAM_COMMITS,
  refText(`refs/tags/${MERGED}`, 2),
  refText(`refs/tags/${OLDER}`, 3),
  refText(`refs/tags/${NEWEST}`, 4),
].join("");
const forkText = (merges: ReadonlyArray<{ readonly tag: string; readonly mark: number }>) =>
  [
    UPSTREAM_COMMITS,
    refText("refs/heads/main", 1),
    commitText({ mark: 10, message: "fork change", parents: [1] }),
    ...merges.map(({ tag, mark }, index) =>
      commitText({
        mark: 11 + index,
        message: `Merge tag '${tag}' into sync/upstream-${tag}`,
        parents: [10 + index, mark],
      }),
    ),
  ].join("");
const FORK = forkText([{ tag: MERGED, mark: 2 }]);
const FORK_WITH_OLDER = forkText([
  { tag: MERGED, mark: 2 },
  { tag: OLDER, mark: 3 },
]);

interface WorldOptions {
  readonly fork?: string;
  readonly origin?: string | null;
  readonly identity?: ReadonlyArray<string>;
  readonly missing?: ReadonlyArray<string>;
  /** Tools that start, but then never answer or exit with an error. */
  readonly silent?: string;
  readonly broken?: string;
  readonly latest?: string;
  readonly configTag?: string;
  readonly unreadableOrigin?: boolean;
  /** Cuts the history of the newest release in the checkout to this many commits. */
  readonly depth?: number;
  readonly inspect?: (path: string) => Effect.Effect<void, MergeFailure>;
  readonly probe?: (tool: string) => Effect.Effect<void>;
}

const shownLosses = (release: Release) => ({
  files: release.blocker?.files ?? [],
  commits: release.blocker?.commits ?? [],
});

const makeWorld = Effect.fn("release.test.makeWorld")(function* (options: WorldOptions = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-release-" });
  const [checkout, upstream, fork] = ["t3code", "upstream", "fork"].map((name) =>
    path.join(root, name),
  ) as [string, string, string];

  const git = (cwd: string, args: ReadonlyArray<string>, stdin?: string) =>
    driver
      .execute({
        operation: "release.test.git",
        cwd,
        args,
        ...(stdin !== undefined && { stdin }),
      })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const importInto = (repository: string, stream: string) =>
    git(repository, ["fast-import", "--quiet", "--force"], stream);

  yield* Effect.forEach([checkout, upstream, fork], (folder) => fs.makeDirectory(folder));
  yield* git(checkout, ["init", "--quiet", "--initial-branch=main"]);
  yield* git(upstream, ["init", "--quiet", "--initial-branch=main"]);
  yield* git(fork, ["init", "--quiet", "--initial-branch=main"]);
  yield* importInto(upstream, UPSTREAM);
  yield* importInto(fork, options.fork ?? FORK);
  const origin = options.origin === undefined ? FORK_URL : options.origin;
  const settings = [
    ...(options.identity ?? ["user.name", "user.email"]).map((name) => [name, "test"]),
    ...(origin === null ? [] : [["remote.origin.url", origin]]),
    // The addresses stay the real ones, and git reads these folders instead: no network.
    [`url.${(yield* path.toFileUrl(fork)).href}.insteadOf`, FORK_URL],
    [`url.${(yield* path.toFileUrl(upstream)).href}.insteadOf`, UPSTREAM_URL],
  ];
  for (const [name, value] of settings) yield* git(checkout, ["config", name!, value!]);

  const calls: Array<string> = [];
  const shown: Array<Release> = [];
  const leftovers = new Map<string, Leftover>();
  const cleared: Array<{ readonly folder: string; readonly confirmed: Loss | undefined }> = [];
  /** Branches with a commit that exists nowhere else. */
  const unreachable = new Set<string>();
  const branchTips = new Map<string, string>();
  const state = {
    latest: options.latest ?? NEWEST,
    trialError: null as ScriptFailed | null,
    clearError: null as MergeFailure | null,
    clearErrorOnce: false,
    clearScript: [] as Array<{
      readonly confirmed: boolean;
      readonly result: MergeFailure | { readonly kept: ReadonlyArray<string> };
    }>,
    onConfirmed: null as ((name: string) => void) | null,
  };

  const recordedDriver = GitVcsDriver.GitVcsDriver.of({
    ...driver,
    execute: (input) =>
      Effect.suspend(() => {
        const isOriginRead = input.args.includes("remote.origin.url");
        if (isOriginRead && options.unreadableOrigin) {
          return driver.execute({ ...input, args: ["config", "--no-such-option"] });
        }
        const isFetch = input.args[0] === "fetch";
        if (isFetch) calls.push(`network ${input.args.join(" ")}`);
        return driver
          .execute(input)
          .pipe(Effect.tap(() => Effect.sync(() => isFetch || calls.push(`git ${input.args[0]}`))));
      }),
  });

  const layerProcesses = Layer.succeed(Process.ProcessRunner, {
    run: (command) =>
      Effect.gen(function* () {
        const isLookup = command.command === "gh";
        if (isLookup) calls.push(`network gh ${command.args.join(" ")}`);
        yield* options.probe?.(command.command) ?? Effect.void;
        if (options.missing?.includes(command.command)) {
          return yield* new Process.ProcessSpawnError({
            command: command.command,
            cause: "ENOENT",
          });
        }
        if (!isLookup) calls.push(`probe ${command.command}`);
        if (options.silent === command.command) {
          return yield* new Process.ProcessTimeoutError({
            limit: "total",
            stderrTail: [],
            errorLines: [],
          });
        }
        const exitCode = options.broken === command.command ? 1 : 0;
        const stdoutTail = isLookup ? [releaseText(state.latest)] : ["1.0.0"];
        return { exitCode, stdoutTail, stderrTail: [], errorLines: [] };
      }),
  });

  const layerCleanup = Layer.succeed(CleanupModule, {
    remove: notBuilt,
    resumeDeletes: notBuilt,
    inspect: (folder) =>
      Effect.gen(function* () {
        yield* options.inspect?.(folder) ?? Effect.void;
        calls.push("probe inspect");
        return (
          leftovers.get(folder) ?? {
            path: folder,
            exists: true,
            registered: false,
            ownedBy: null,
            realFiles: { paths: [], count: 0 },
          }
        );
      }),
    clear: (leftover, confirmed) =>
      Effect.gen(function* () {
        const name = path.basename(leftover.path);
        cleared.push({ folder: name, confirmed });
        const scripted = state.clearScript.findIndex(
          (step) =>
            step.confirmed === (confirmed !== undefined) &&
            (step.confirmed || !leftovers.has(leftover.path)),
        );
        if (scripted >= 0) {
          const [step] = state.clearScript.splice(scripted, 1);
          leftovers.delete(leftover.path);
          if (isMergeFailure(step!.result)) return yield* step!.result;
          return step!.result;
        }
        const current = leftovers.get(leftover.path);
        if (current === undefined) return null;
        if (
          state.clearError !== null &&
          (confirmed !== undefined || state.clearErrorOnce === false)
        ) {
          const error = state.clearError;
          if (confirmed !== undefined && state.clearErrorOnce) {
            state.clearError = null;
            state.clearErrorOnce = false;
            leftovers.delete(leftover.path);
          }
          return yield* error;
        }
        if (confirmed !== undefined) state.onConfirmed?.(name);
        const loss: Loss = {
          realFiles: current.realFiles,
          commits: unreachable.has(name) ? [branchTips.get(name)!] : [],
        };
        const empty = loss.realFiles.count === 0 && loss.commits.length === 0;
        if (!empty && JSON.stringify(confirmed) !== JSON.stringify(loss)) return loss;
        leftovers.delete(leftover.path);
        const branch = `sync/upstream-${name.slice("t3code-upstream-sync-".length)}`;
        yield* fs.remove(leftover.path, { recursive: true, force: true }).pipe(Effect.orDie);
        yield* git(checkout, ["update-ref", "-d", `refs/heads/${branch}`]).pipe(Effect.orDie);
        return null;
      }),
  });

  const layerScript = Layer.succeed(
    Script,
    Script.of({
      run: (command, args, { onEvent }) =>
        Effect.gen(function* () {
          calls.push(`script ${command}`);
          if (state.trialError !== null) return yield* state.trialError;
          const tag = args[args.indexOf("--tag") + 1]!;
          yield* onEvent({
            _tag: "trial",
            baseSha: args[args.indexOf("--base-ref") + 1]!,
            upstreamSha: yield* git(checkout, ["rev-parse", upstreamReleaseRef(tag)]).pipe(
              Effect.orDie,
            ),
            commits: 2,
            filesChanged: 3,
            filesBoth: 1,
            estimate: 1,
            durationMs: 5,
          });
          return {};
        }),
    }),
  );

  const services = yield* Layer.build(
    ReleaseLayer.layer.pipe(
      Layer.provideMerge(layerStore(path.join(root, "state"))),
      Layer.provide(
        Layer.mergeAll(
          layerProcesses,
          layerCleanup,
          layerScript,
          Layer.succeed(GitVcsDriver.GitVcsDriver, recordedDriver),
          Layer.succeed(MergeConfig, {
            tag: options.configTag ?? null,
            baseBranch: "main",
            error: null,
          }),
        ),
      ),
    ),
  );
  const module = yield* ReleaseModule.pipe(Effect.provide(services));
  const store = yield* RunStore.pipe(Effect.provide(services));

  if (options.depth !== undefined) {
    const depth = `--depth=${options.depth}`;
    const refspec = `+refs/tags/${NEWEST}:${upstreamReleaseRef(NEWEST)}`;
    yield* git(checkout, ["fetch", "--no-tags", depth, UPSTREAM_URL, refspec]);
  }

  const projectWith = (release: Release) => ({
    projectId: PROJECT_ID,
    forkCheckoutPath: checkout,
    release,
    show: (next: Release) => Effect.sync(() => void shown.push(next)),
  });

  return {
    calls,
    shown,
    cleared,
    unreachable,
    state,
    module,
    projectWith,
    git: (...args: ReadonlyArray<string>) => git(checkout, args),
    startRun: (tag: string) => store.create(runOf(tag, checkout)),
    setRunStatus: (status: Run["status"]) =>
      store.change(RUN_ID, {}, (run) => ({ ...run, status })),
    moveFork: (stream: string) => importInto(fork, stream),
    check: (release: Release = FRESH) => module.check(projectWith(release)),
    fix: (
      release: Release,
      confirmFiles?: number,
      shown: ReturnType<typeof shownLosses> = shownLosses(release),
    ) =>
      module.fixBlocker(
        projectWith(release),
        release.blocker!.kind,
        confirmFiles === undefined ? undefined : { fileCount: confirmFiles, ...shown },
      ),
    removeUpstream: fs.rename(upstream, `${upstream}-gone`),
    addFolder: Effect.fn("release.test.addFolder")(function* (
      version: string,
      files: ReadonlyArray<string>,
      ownedBy: Leftover["ownedBy"] = "pattern",
    ) {
      const folder = `${checkout}-upstream-sync-${version}`;
      yield* fs.makeDirectory(folder, { recursive: true });
      leftovers.set(folder, {
        path: folder,
        exists: true,
        registered: false,
        ownedBy,
        realFiles: { paths: files.slice(0, 50), count: files.length },
      });
    }),
    replaceFiles: (version: string, files: ReadonlyArray<string>) => {
      const folder = `${checkout}-upstream-sync-${version}`;
      const leftover = leftovers.get(folder)!;
      leftovers.set(folder, {
        ...leftover,
        realFiles: { paths: files.slice(0, 50), count: files.length },
      });
    },
    addBranch: Effect.fn("release.test.addBranch")(function* (version: string) {
      const tree = yield* git(checkout, ["mktree"], "");
      const commit = yield* git(checkout, ["commit-tree", tree, "-m", "left over"]);
      yield* git(checkout, ["update-ref", `refs/heads/sync/upstream-${version}`, commit]);
      const folder = `${checkout}-upstream-sync-${version}`;
      branchTips.set(`t3code-upstream-sync-${version}`, commit);
      const existing = leftovers.get(folder);
      leftovers.set(folder, {
        path: folder,
        exists: existing?.exists ?? false,
        registered: existing?.registered ?? false,
        ownedBy: "pattern",
        realFiles: existing?.realFiles ?? { paths: [], count: 0 },
      });
    }),
  };
});

const layerStore = (root: string) =>
  Store.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        ServerConfig.layerTest(root, root),
        Layer.succeed(LegacyRuns, { read: Effect.succeed({ runs: [], unreadable: [] }) }),
        Layer.succeed(Store.ChildProcesses, {
          isAlive: () => Effect.succeed(false),
          processStartedAt: () => Effect.succeed(null),
          end: notBuilt,
        }),
        Digest.layerWebCrypto,
      ),
    ),
  );

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-release-config-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  // The machine's own git settings hold a name, an email and possibly redirects.
  Layer.provideMerge(
    Layer.succeed(HostProcess.Environment, {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    }),
  ),
);

const runOf = (tag: string, forkCheckoutPath: string) =>
  createRun({
    runId: RUN_ID,
    projectId: PROJECT_ID,
    forkCheckoutPath,
    tag,
    release: FRESH,
    pins: { baseSha: "base", upstreamSha: "upstream", mergeBaseSha: "merge-base" },
    now: "2026-12-01T00:00:00.000Z",
  });

const messageOf = (release: Release) => release.blocker?.message ?? "";
const isNetwork = (call: string) => call.startsWith("network");
const names = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}.txt`);

it.layer(layerGit)("ReleaseModule", (it) => {
  it.effect("finds a release, tries the merge once per pair of commits, and offers it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const ready = yield* world.check();

      const baseSha = yield* world.git("rev-parse", "refs/remotes/origin/main");
      const upstreamSha = yield* world.git("rev-parse", upstreamReleaseRef(NEWEST));
      expect(ready).toMatchObject({
        state: "ready",
        tag: NEWEST,
        attention: "new",
        previousTag: MERGED,
        mergedTag: MERGED,
        publishedAt: "2026-12-01T00:00:00Z",
        trial: { baseSha, upstreamSha, estimate: 1 },
      });
      const upstreamRepository = ["pingdotgg", "t3code"].join("/");
      expect(world.calls.filter((call) => call.startsWith("network gh api"))).toEqual([
        `network gh api --hostname github.com repos/${upstreamRepository}/releases/latest --jq {tag_name,draft,prerelease,published_at,html_url}`,
      ]);
      expect(world.shown.map(({ state }) => state)).toEqual(["checking"]);
      expect(yield* world.git("tag", "--list")).toBe("");
      expect(yield* world.git("for-each-ref", "--format=%(refname)")).toBe(
        ["refs/remotes/origin/main", upstreamReleaseRef(NEWEST)].join("\n"),
      );

      const quiet = yield* world.module.setOffer(world.projectWith(ready), NEWEST, "later");
      expect(yield* world.check(quiet)).toMatchObject({ state: "ready", attention: "quiet" });
      expect(world.calls.filter((call) => call === "script trial")).toHaveLength(1);

      yield* world.moveFork(
        `${FORK}${commitText({ mark: 20, message: "more work", parents: [11] })}`,
      );
      const moved = yield* world.check(quiet);
      expect(moved.trial?.baseSha).not.toBe(baseSha);
      expect(world.calls.filter((call) => call === "script trial")).toHaveLength(2);
    }),
  );

  it.effect("runs every local probe together, and all of them before the network", () =>
    Effect.gen(function* () {
      const allStarted = yield* Deferred.make<void>();
      const absent = new Set(["git", "node", "vp", "inspect"]);
      // Each waits for all the others, so probes run one after the other would never end.
      const meet = (probe: string) =>
        Effect.suspend(() => {
          absent.delete(probe);
          return absent.size === 0 ? Deferred.succeed(allStarted, undefined) : Effect.void;
        }).pipe(Effect.andThen(Deferred.await(allStarted)));
      const world = yield* makeWorld({
        probe: (tool) => (tool === "gh" ? Effect.void : meet(tool)),
        inspect: () => meet("inspect"),
      });
      yield* world.addFolder("v0.9.0", []);
      yield* world.check();
      const fs = yield* FileSystem.FileSystem;
      const { forkCheckoutPath } = world.projectWith(FRESH);
      expect(yield* fs.exists(`${forkCheckoutPath}/.git/FETCH_HEAD`)).toBe(false);

      const firstNetwork = world.calls.findIndex(isNetwork);
      const before = world.calls.slice(0, firstNetwork).toSorted();
      expect(before).toEqual([
        "git config",
        "git config",
        "git config",
        "git for-each-ref",
        "probe git",
        "probe inspect",
        "probe node",
        "probe vp",
      ]);
      expect(world.calls.slice(firstNetwork).some((call) => call.startsWith("probe"))).toBe(false);
      const fetches = world.calls.filter((call) => call.startsWith("network fetch"));
      expect(fetches).toEqual([
        "network fetch --no-tags --no-write-fetch-head --no-recurse-submodules origin +refs/heads/main:refs/remotes/origin/main",
        `network fetch --no-tags --no-write-fetch-head --no-recurse-submodules ${UPSTREAM_URL} +refs/tags/${NEWEST}:${upstreamReleaseRef(NEWEST)}`,
      ]);
    }),
  );

  it.effect.each<{
    readonly name: string;
    readonly options: WorldOptions;
    readonly says: ReadonlyArray<string>;
    readonly usesNetwork: boolean;
  }>([
    {
      name: "missing tools, by name",
      options: { missing: ["node", "vp"] },
      says: ["node, vp", "restart the T3 Code server"],
      usesNetwork: true,
    },
    {
      name: "missing git",
      options: { missing: ["git"] },
      says: ["cannot run git", "restart the T3 Code server"],
      usesNetwork: false,
    },
    {
      name: "a tool that does not answer",
      options: { silent: "vp" },
      says: ["vp did not answer"],
      usesNetwork: true,
    },
    {
      name: "a tool that fails",
      options: { broken: "git" },
      says: ["git --version failed"],
      usesNetwork: false,
    },
    {
      name: "a missing name and email",
      options: { identity: [] },
      says: ["no user.name", "no user.email"],
      usesNetwork: true,
    },
    {
      name: "a missing remote",
      options: { origin: null },
      says: ['"origin" is missing'],
      usesNetwork: false,
    },
    {
      name: "a wrong remote",
      options: { origin: UPSTREAM_URL },
      says: ['"origin" does not point to WianVDM/t3code'],
      usesNetwork: false,
    },
    {
      name: "a failed remote lookup",
      options: { unreadableOrigin: true },
      says: ['Could not read the git remote "origin"'],
      usesNetwork: false,
    },
  ])("blocks on $name", ({ options, says, usesNetwork }) =>
    Effect.gen(function* () {
      const world = yield* makeWorld(options);
      const release = yield* world.check();
      expect(release).toMatchObject({ state: "blocked", blocker: { kind: "tools", fix: "idle" } });
      for (const text of says) expect(messageOf(release)).toContain(text);
      const mentionsRestart = messageOf(release).includes("restart");
      expect(mentionsRestart).toBe(options.missing !== undefined);
      expect(world.calls.some(isNetwork)).toBe(usesNetwork);
    }),
  );

  it.effect("names every local problem in the one blocker it shows", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ missing: ["vp"], identity: ["user.name"] });
      yield* world.addFolder("v0.9.0", ["work.txt"]);
      const release = yield* world.check();
      expect(release.blocker?.kind).toBe("tools");
      expect(release.blocker?.files).toBeUndefined();
      for (const text of ["vp", "user.email", "t3code-upstream-sync-v0.9.0"]) {
        expect(messageOf(release)).toContain(text);
      }
    }),
  );

  it.effect("never offers a release when the leftovers cannot be inspected", () =>
    Effect.gen(function* () {
      const error = new MergeFailure({ code: "operation_failed", message: "run.json unreadable" });
      const world = yield* makeWorld({ inspect: () => Effect.fail(error) });
      yield* world.addFolder("v0.9.0", []);
      const release = yield* world.check();
      expect(release).toMatchObject({ state: "failed", error: "run.json unreadable" });
      expect(world.calls.some(isNetwork)).toBe(false);
    }),
  );

  it.effect("reports a failed lookup and a failed fetch with their own reason", () =>
    Effect.gen(function* () {
      const offline = yield* makeWorld({ missing: ["gh"] });
      expect(yield* offline.check()).toMatchObject({
        state: "failed",
        error: expect.stringContaining("cannot run gh"),
      });
      const absent = yield* makeWorld({ configTag: "v9.9.9" });
      const release = yield* absent.check();
      expect(release).toMatchObject({ state: "failed", tag: "v9.9.9" });
      expect(release.error).toMatch(/^fatal: .*v9\.9\.9/);
      expect(absent.calls.some((call) => call.startsWith("network gh"))).toBe(false);
    }),
  );

  it.effect(
    "clears old folders and branches of any age together, and nothing it does not own",
    () =>
      Effect.gen(function* () {
        const world = yield* makeWorld();
        yield* world.addFolder("v0.8.0", []);
        yield* world.addBranch("v0.9.0");
        yield* world.addFolder("v0.7.0", ["running.txt"], "run");
        yield* world.addFolder("v0.7.0-copy", ["mine.txt"], null);
        for (const suffix of ["run-1", "run-1-2", "aB3xY9"]) {
          yield* world.addFolder(`v0.6.0.removing-${suffix}`, ["deleting.txt"]);
        }
        const blocked = yield* world.check();
        expect(blocked).toMatchObject({
          state: "blocked",
          tag: NEWEST,
          blocker: { kind: "folder" },
        });
        expect(messageOf(blocked)).toBe(
          "An older merge left this behind: t3code-upstream-sync-v0.8.0, sync/upstream-v0.9.0.",
        );

        expect(yield* world.fix(blocked)).toMatchObject({ state: "ready", tag: NEWEST });
        expect(world.cleared).toEqual([
          { folder: "t3code-upstream-sync-v0.8.0", confirmed: undefined },
          { folder: "t3code-upstream-sync-v0.9.0", confirmed: undefined },
        ]);
      }),
  );

  it.effect("a folder of someone else blocks only where this merge needs the path", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* world.addFolder(NEWEST, ["mine.txt"], null);
      const blocked = yield* world.check();
      expect(messageOf(blocked)).toContain("T3 Code did not make it");
      expect(yield* world.fix(blocked)).toMatchObject({ state: "blocked" });
      expect(world.cleared).toEqual([]);
    }),
  );

  it.effect("lists 50 of 51 real files, and asks again when the count moved", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* world.addFolder("v0.8.0", names("a", 30));
      yield* world.addFolder("v0.9.0", names("b", 21));
      const blocked = yield* world.check();
      expect(blocked.blocker?.files).toHaveLength(50);
      expect(blocked.blocker?.fileCount).toBe(51);

      yield* world.addFolder("v0.9.0", names("b", 22));
      const refusal = yield* Effect.flip(world.fix(blocked, 51));
      expect(refusal.code).toBe("has_files");
      expect(world.cleared.map(({ confirmed }) => confirmed)).toEqual([undefined, undefined]);
      const fresh = world.shown.at(-1)!;
      expect(fresh.blocker).toMatchObject({ kind: "folder", fileCount: 52 });
      expect(fresh.blocker?.files).toHaveLength(50);

      expect(yield* world.fix(fresh, 52)).toMatchObject({ state: "ready" });
      expect(world.cleared.slice(-2)).toMatchObject([
        {
          folder: "t3code-upstream-sync-v0.8.0",
          confirmed: { realFiles: { count: 30 }, commits: [] },
        },
        {
          folder: "t3code-upstream-sync-v0.9.0",
          confirmed: { realFiles: { count: 22 }, commits: [] },
        },
      ]);
    }),
  );

  it.effect.each([1, 51])("%i files with one replaced are not what the user confirmed", (count) =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const others = names("b", count - 1);
      yield* world.addFolder("v0.8.0", ["a-seen.txt", ...others]);
      const clientA = yield* world.check();
      yield* world.addFolder("v0.8.0", ["a-new-work.txt", ...others]);
      expect((yield* Effect.flip(world.fix(clientA))).code).toBe("has_files");
      const stored = world.shown.at(-1)!;
      const refusal = yield* Effect.flip(world.fix(stored, count, shownLosses(clientA)));
      expect(refusal.code).toBe("has_files");
      expect(refusal.message).toContain("a-new-work.txt");
      expect(world.cleared.map(({ confirmed }) => confirmed)).toEqual([undefined, undefined]);
    }),
  );

  it.effect("names files and lost commits before it accepts their exact losses", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* world.addFolder("v0.8.0", ["work.txt"]);
      yield* world.addBranch("v0.9.0");
      const loose = yield* world.git("rev-parse", "refs/heads/sync/upstream-v0.9.0");
      world.unreachable.add("t3code-upstream-sync-v0.9.0");
      const blocked = yield* world.check();

      const refusal = yield* Effect.flip(world.fix(blocked, 1));
      expect(refusal.code).toBe("has_files");
      expect(refusal.message).toContain("work.txt");
      expect(refusal.message).toContain(
        `Commit '${loose}' would be lost. Put it on another branch with 'git branch keep-${loose.slice(0, 7)} ${loose}', then try again.`,
      );
      const fresh = world.shown.at(-1)!;
      expect(fresh.blocker).toMatchObject({
        message: refusal.message,
        fileCount: 1,
        commits: [loose],
      });
      expect(yield* world.fix(fresh, 1)).toMatchObject({ state: "ready" });
      expect(world.cleared.slice(-2)).toMatchObject([
        { confirmed: { realFiles: { count: 1 }, commits: [] } },
        { confirmed: { realFiles: { count: 0 }, commits: [loose] } },
      ]);
    }),
  );

  it.effect("a client cannot confirm a commit another client revealed after its screen", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* world.addFolder("v0.8.0", ["work.txt"]);
      const clientA = yield* world.check();
      yield* world.addBranch("v0.8.0");
      world.unreachable.add("t3code-upstream-sync-v0.8.0");

      expect((yield* Effect.flip(world.fix(clientA))).code).toBe("has_files");
      const stored = world.shown.at(-1)!;
      const commit = stored.blocker?.commits?.[0];
      expect(commit).toBeDefined();
      const refusal = yield* Effect.flip(world.fix(stored, 1, shownLosses(clientA)));
      expect(refusal.code).toBe("has_files");
      expect(refusal.message).toContain(commit);
      expect(world.cleared.map(({ confirmed }) => confirmed)).toEqual([undefined, undefined]);
    }),
  );

  it.effect("a new loss stops a multi-folder confirmation before later folders are deleted", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* world.addFolder("v0.8.0", ["a.txt"]);
      yield* world.addFolder("v0.9.0", ["b.txt"]);
      yield* world.addBranch("v1.0.0");
      world.unreachable.add("t3code-upstream-sync-v1.0.0");
      const blocked = yield* world.check();
      yield* Effect.flip(world.fix(blocked));
      const shown = world.shown.at(-1)!;
      world.state.onConfirmed = (name) => {
        if (name === "t3code-upstream-sync-v0.8.0") {
          world.replaceFiles("v0.9.0", ["new.txt"]);
        }
      };

      const refusal = yield* Effect.flip(world.fix(shown, 2));
      expect(refusal.code).toBe("has_files");
      expect(refusal.message).toContain("new.txt");
      expect(refusal.message).toContain("sync/upstream-v1.0.0");
      const confirmedFolders = world.cleared
        .filter(({ confirmed }) => confirmed !== undefined)
        .map(({ folder }) => folder);
      expect(confirmedFolders).toEqual([
        "t3code-upstream-sync-v0.8.0",
        "t3code-upstream-sync-v0.9.0",
      ]);
    }),
  );

  it.effect("drops a cleared folder's prior error and continues with the rest", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* world.addFolder("v0.8.0", ["a.txt"]);
      yield* world.addFolder("v0.9.0", ["b.txt"]);
      const blocked = yield* world.check();
      yield* Effect.flip(world.fix(blocked));
      const shown = world.shown.at(-1)!;
      world.state.clearError = new MergeFailure({ code: "operation_failed", message: "in use" });
      world.state.clearErrorOnce = true;

      expect(yield* world.fix(shown, 2)).toMatchObject({ state: "ready" });
      expect(world.cleared.slice(-3)).toEqual([
        {
          folder: "t3code-upstream-sync-v0.8.0",
          confirmed: { realFiles: { paths: ["a.txt"], count: 1 }, commits: [] },
        },
        { folder: "t3code-upstream-sync-v0.8.0", confirmed: undefined },
        {
          folder: "t3code-upstream-sync-v0.9.0",
          confirmed: { realFiles: { paths: ["b.txt"], count: 1 }, commits: [] },
        },
      ]);
    }),
  );

  it.effect("reports a kept first failure and continues with another leftover", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* world.addFolder("v0.8.0", ["a.txt"]);
      yield* world.addFolder("v0.9.0", ["b.txt"]);
      const blocked = yield* world.check();
      yield* Effect.flip(world.fix(blocked));
      world.state.clearScript = [
        {
          confirmed: true,
          result: new MergeFailure({
            code: "operation_failed",
            message:
              "A commit was made while 't3code-upstream-sync-v0.8.0' was being removed. It is now on branch 'keep-first'. in use",
          }),
        },
        { confirmed: true, result: { kept: ["keep-second"] } },
      ];

      const stopped = yield* world.fix(world.shown.at(-1)!, 2);
      expect(stopped.blocker?.error).toContain("keep-first");
      expect(stopped.blocker?.error).toContain("keep-second");
      expect(world.cleared.filter(({ confirmed }) => confirmed !== undefined)).toHaveLength(2);
    }),
  );

  it.effect("continues when the second clear answers kept", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* world.addFolder("v0.8.0", ["a.txt"]);
      yield* world.addFolder("v0.9.0", ["b.txt"]);
      const blocked = yield* world.check();
      yield* Effect.flip(world.fix(blocked));
      world.state.clearScript = [
        {
          confirmed: true,
          result: new MergeFailure({ code: "operation_failed", message: "in use" }),
        },
        { confirmed: false, result: { kept: ["keep-retry"] } },
        { confirmed: true, result: { kept: ["keep-other"] } },
      ];

      const stopped = yield* world.fix(world.shown.at(-1)!, 2);
      expect(stopped.blocker?.error).toContain("keep-retry");
      expect(stopped.blocker?.error).toContain("keep-other");
      expect(stopped.blocker?.error).not.toContain("in use");
      expect(world.cleared.filter(({ confirmed }) => confirmed !== undefined)).toHaveLength(2);
    }),
  );

  it.effect("keeps the folder blocker with the reason when clearing fails", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      yield* world.addFolder("v0.8.0", []);
      const blocked = yield* world.check();
      world.state.clearError = new MergeFailure({ code: "operation_failed", message: "in use" });
      expect(yield* world.fix(blocked)).toMatchObject({
        state: "blocked",
        blocker: { kind: "folder", fix: "failed", error: "in use" },
      });
    }),
  );

  it.effect("a release that is already merged is no offer and gives no folder advice", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ latest: MERGED, missing: ["vp"] });
      yield* world.addFolder("v0.8.0", ["work.txt"]);
      const release = yield* world.check({ ...FRESH, tag: MERGED, skipped: [OLDER] });
      const { checkedAt, ...rest } = release;
      expect(checkedAt).toBeDefined();
      expect(rest).toEqual({
        state: "none",
        attention: "quiet",
        skipped: [OLDER],
        mergedTag: MERGED,
      });
    }),
  );

  it.effect("later and skip make an offer quiet, show and a newer release make it new", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ latest: OLDER });
      const offered = yield* world.check();
      const set = (release: Release, to: "later" | "skip" | "show") =>
        world.module.setOffer(world.projectWith(release), OLDER, to);

      const later = yield* set(offered, "later");
      expect(later).toMatchObject({ attention: "quiet", skipped: [] });
      const skipped = yield* set(yield* set(offered, "skip"), "skip");
      expect(skipped).toMatchObject({ attention: "quiet", skipped: [OLDER] });
      expect(yield* set(skipped, "show")).toMatchObject({ attention: "new", skipped: [] });
      expect(yield* world.check(skipped)).toMatchObject({ tag: OLDER, attention: "quiet" });

      world.state.latest = NEWEST;
      for (const release of [later, skipped]) {
        const newer = yield* world.check(release);
        expect(newer).toMatchObject({
          state: "ready",
          tag: NEWEST,
          attention: "new",
          skipped: release.skipped,
        });
      }
    }),
  );

  it.effect("a run keeps its offer and its tag, and a newer release is offered beside it", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ latest: OLDER });
      const offered = yield* world.check();
      yield* world.startRun(OLDER);
      yield* world.addFolder(OLDER, ["merge.txt"], "run");
      // The tag moved upstream. The run must not see that.
      const pinned = yield* world.git("rev-parse", "refs/remotes/origin/main");
      yield* world.git("update-ref", upstreamReleaseRef(OLDER), pinned);
      const shownBefore = world.shown.length;

      const { checkedAt: _offeredAt, ...before } = offered;
      for (const status of ["running", "waiting", "stopped", "interrupted", "removing"] as const) {
        yield* world.setRunStatus(status);
        const { checkedAt: _checkedAt, ...held } = yield* world.check(offered);
        expect(held).toEqual(before);
      }
      expect(world.shown).toHaveLength(shownBefore);
      expect(yield* world.git("rev-parse", upstreamReleaseRef(OLDER))).toBe(pinned);

      world.state.latest = NEWEST;
      expect(yield* world.check(offered)).toMatchObject({
        state: "ready",
        tag: NEWEST,
        attention: "new",
      });
      expect(yield* world.git("rev-parse", upstreamReleaseRef(OLDER))).toBe(pinned);
    }),
  );

  it.effect("a discarded release is news again, unless it was skipped", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const offered = yield* world.check();
      const later = yield* world.module.setOffer(world.projectWith(offered), NEWEST, "later");
      const skipped = yield* world.module.setOffer(world.projectWith(offered), NEWEST, "skip");
      const deleteTagRef = world.git("update-ref", "-d", upstreamReleaseRef(NEWEST));
      yield* world.startRun(NEWEST);
      yield* world.setRunStatus("discarded");

      yield* deleteTagRef;
      expect(yield* world.check(later)).toMatchObject({ state: "ready", attention: "new" });
      yield* deleteTagRef;
      expect(yield* world.check(skipped)).toMatchObject({ state: "ready", attention: "quiet" });
    }),
  );

  it.effect("a finished merge that is not closed yet is no offer any more", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ latest: OLDER });
      const offered = yield* world.check();
      yield* world.startRun(OLDER);
      yield* world.setRunStatus("done");
      yield* world.addFolder(OLDER, ["merge.txt"], "run");
      yield* world.moveFork(FORK_WITH_OLDER);
      const merged = yield* world.check(offered);
      expect(merged).toMatchObject({ state: "none", mergedTag: OLDER });
      expect(merged.tag).toBeUndefined();
    }),
  );

  it.effect("after a finished merge is closed, its tag is merged and a newer one is new", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ latest: OLDER });
      const later = yield* world.module.setOffer(
        world.projectWith(yield* world.check()),
        OLDER,
        "later",
      );
      yield* world.moveFork(FORK_WITH_OLDER);
      yield* world.git("update-ref", "-d", upstreamReleaseRef(OLDER));
      expect(yield* world.check(later)).toMatchObject({ state: "none", mergedTag: OLDER });

      world.state.latest = NEWEST;
      expect(yield* world.check(later)).toMatchObject({
        state: "ready",
        tag: NEWEST,
        attention: "new",
        mergedTag: OLDER,
        previousTag: OLDER,
      });
    }),
  );

  it.effect("a shallow checkout passes when it still holds the shared history", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ depth: 3 });
      expect(yield* world.git("rev-parse", "--is-shallow-repository")).toBe("true");
      expect(yield* world.check()).toMatchObject({ state: "ready" });
    }),
  );

  it.effect("cut history blocks before anything is made, and the repair leads to the trial", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ depth: 1 });
      const blocked = yield* world.check();
      expect(blocked).toMatchObject({
        state: "blocked",
        blocker: { kind: "history", fix: "idle" },
      });
      expect(world.calls).not.toContain("script trial");
      expect(yield* world.git("branch", "--list")).toBe("");

      world.shown.length = 0;
      expect(yield* world.fix(blocked)).toMatchObject({ state: "ready", tag: NEWEST });
      const progress = world.shown.filter((release) => release.blocker?.progress !== undefined);
      expect(progress.length).toBeGreaterThan(0);
      expect(progress[0]).toMatchObject({ state: "blocked", blocker: { fix: "running" } });
    }),
  );

  it.effect("a repair that fails keeps its button and gives the reason", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld({ depth: 1 });
      const blocked = yield* world.check();
      yield* world.removeUpstream;
      const release = yield* world.fix(blocked);
      expect(release).toMatchObject({
        state: "blocked",
        blocker: { kind: "history", fix: "failed", error: expect.stringContaining("fatal:") },
      });
      expect(release.blocker?.progress).toBeUndefined();
    }),
  );

  it.effect.each([upstreamReleaseRef(NEWEST), "refs/remotes/origin/main"])(
    "a repair without %s asks for a new check",
    (ref) =>
      Effect.gen(function* () {
        const world = yield* makeWorld({ depth: 1 });
        const blocked = yield* world.check();
        yield* world.git("update-ref", "-d", ref);
        expect(yield* Effect.flip(world.fix(blocked))).toMatchObject({
          code: "invalid_state",
          message: "Check the release again first.",
        });
      }),
  );

  it.effect("a cancelled repair is idle again, without progress", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const blocker: Blocker = {
        kind: "history",
        message: "no history",
        fix: "running",
        progress: { label: "Fetching" },
      };
      const release: Release = { ...FRESH, state: "blocked", tag: NEWEST, blocker };
      const cancelled = yield* world.module.cancelFix(world.projectWith(release));
      expect(cancelled.blocker).toEqual({ kind: "history", message: "no history", fix: "idle" });
    }),
  );

  it.effect("tells an outdated app from a trial that failed", () =>
    Effect.gen(function* () {
      const world = yield* makeWorld();
      const failWith = (line: string) => {
        world.state.trialError = new ScriptFailed({ code: "tool", lines: ["error: trial", line] });
      };
      failWith(`Error: ${REGISTRY_TOO_NEW_MESSAGE}`);
      const outdated = yield* world.check();
      expect(outdated).toMatchObject({ state: "blocked", blocker: { kind: "app-outdated" } });
      expect(messageOf(outdated)).toContain("update the app");
      expect(Exit.isFailure(yield* Effect.exit(world.fix(outdated)))).toBe(true);

      failWith("fatal: bad object");
      const failed = yield* world.check(outdated);
      expect(failed).toMatchObject({ state: "failed", error: "error: trial\nfatal: bad object" });
      expect(failed.blocker).toBeUndefined();
    }),
  );
});
