// oxlint-disable effecttsgo/node-builtin-import -- pathToFileURL turns the fixture's temp repos into file:// remotes.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { UpstreamSyncEvent } from "@t3tools/contracts/plusplus/upstreamSync";

import {
  addedConflictMarkerFiles,
  allowedLockfileEntries,
  buildImpactReport,
  changedLockfileEntries,
  computeSyncStats,
  computeFullWindowsPackages,
  decodeDryRunReport,
  dryRunUpstreamSync,
  DryRunReport,
  EXPECTED_REMOTES,
  exportedNamesOf,
  findActiveDisabledWorkflows,
  findUnknownDisabledWorkflows,
  findAddedConflictMarkers,
  haltingConflictMarkerFiles,
  findWorkflowGateIssues,
  finishUpstreamSync,
  generateHotspotReport,
  GitCommandError,
  nextForkTag,
  parseAddedExports,
  parseCommitPaths,
  parseConflictStages,
  parseGitHubRepository,
  parseNameStatus,
  parseUpstreamTagKind,
  parseSyncBranchTag,
  plusplusLockfileEntries,
  prepareUpstreamSync,
  renderDryRunSummary,
  renderHotspotReport,
  renderImpactReport,
  replayDryRun,
  requireForgeWorkflowsDisabled,
  requireI18nOverlay,
  resolveDryRunOutcome,
  resolveUpstreamSync,
  seamProblemPath,
  selectLatestUpstreamTag,
  UPSTREAM_URL,
  UpstreamSyncError,
  validateHotspotReport,
  validateSyncPullRequestMetadata,
  validateUpstreamSyncMerge,
  verifyUpstreamSync,
} from "./upstream-sync.ts";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import {
  SEAM_REGISTRY_PATH,
  SYNC_HISTORY_PATH,
  SYNC_STATS_PATH,
  parseSeamRegistry,
  parseSyncHistory,
  parseSyncStats,
  serializeRegistry,
  serializeSyncHistory,
  upsertSyncStatsEntry,
  type RegistryWorkflows,
  type Seam,
  type SeamAnchor,
  type SeamRegistry,
} from "./seamRegistry.ts";
import { replaySeams } from "./seamReplay.ts";

import type { DryRunOutcomeInput, ImpactReport, SyncStatsFacts } from "./upstream-sync.ts";

const TAG = "v1.2.3";
const NIGHTLY_TAG = "v0.1.8-nightly.20261108.4380";
// Must stay in sync with the private VERIFIED_MERGE_RECORD_NAME in upstream-sync.ts.
const VERIFIED_MERGE_RECORD_NAME = "upstream-sync.verified.json";
const ORIGIN_REMOTE = `https://github.com/${EXPECTED_REMOTES.origin}.git`;

const collect = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const runGit = Effect.fn("test.upstreamSyncGit")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  env: Record<string, string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("git", args, {
      cwd,
      stdin: "ignore",
      env,
      extendEnv: true,
    }),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [collect(child.stdout), collect(child.stderr), child.exitCode.pipe(Effect.map(Number))],
    { concurrency: "unbounded" },
  );
  assert.equal(exitCode, 0, `git ${args.join(" ")} failed:\n${stderr}${stdout}`);
  return stdout;
}, Effect.scoped);

// The fork's hook sits inside hooked(); other() is upstream-only territory.
const APP_BASE = [
  "export function hooked() {",
  "  const a = 1;",
  "  const b = 2;",
  "  const c = 3;",
  "  return a + b + c;",
  "}",
  "",
  "export function other() {",
  "  return 2;",
  "}",
  "",
].join("\n");
const APP_FORK = APP_BASE.replace("return a + b + c;", "return a + b + c + hook();");
const PLACEHOLDER_FINGERPRINT = "sha256:0000000000000000";

const demoRegistry = (upstreamRef: string, variant: "clean" | "conflict"): SeamRegistry => ({
  version: 1,
  upstreamRef,
  features: { demo: { title: "Demo", issue: 1 } },
  files: {
    "app.ts": {
      delta: [1, 1],
      seams: [
        {
          id: "demo.hook",
          feature: "demo",
          mechanism: "hook",
          anchor: { symbol: "hooked" },
          fingerprint: PLACEHOLDER_FINGERPRINT,
        },
      ],
    },
    ...(variant === "conflict" ? { "conflict.txt": { delta: [1, 1], legacy: true as const } } : {}),
  },
  siblings: [],
});

// What the fake `gh api` prints; tests never reach the real forge.
interface ForgeResponse {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

const NO_FORGE_WORKFLOWS: ForgeResponse = { stdout: "", stderr: "", exitCode: 0 };

interface RepositoryFixture {
  readonly root: string;
  readonly forge: ForgeResponse;
  readonly cwd: string;
  readonly env: Record<string, string>;
  readonly git: (args: ReadonlyArray<string>) => ReturnType<typeof runGit>;
  readonly rewrites: ReadonlyArray<readonly [string, string]>;
  readonly forkHead: string;
  readonly baseHead: string;
  readonly registry: SeamRegistry;
  readonly upstreamHead: string;
  readonly originLocalUrl: string;
  readonly upstreamLocalUrl: string;
}

const writeFixtureFiles = Effect.fn("test.writeFixtureFiles")(function* (
  root: string,
  files: Readonly<Record<string, string>>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, ...relative.split("/"));
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, content);
  }
});

const makeRepositoryFixture = Effect.fn("test.makeUpstreamSyncFixture")(function* (options: {
  readonly variant: "clean" | "conflict";
  readonly extraUpstreamFiles?: Readonly<Record<string, string>>;
  readonly upstreamRenames?: ReadonlyArray<readonly [string, string]>;
  readonly upstreamDeletions?: ReadonlyArray<string>;
  readonly forkSyncHistoryText?: string;
  readonly workflows?: RegistryWorkflows;
  readonly forge?: ForgeResponse;
  // false builds the checkout with only an origin remote.
  readonly upstreamRemote?: false;
  // Extra files at the shared base and on the fork, and registry rows for the fork deltas.
  readonly baseFiles?: Readonly<Record<string, string>>;
  readonly forkFiles?: Readonly<Record<string, string>>;
  readonly registryFiles?: SeamRegistry["files"];
  readonly siblings?: SeamRegistry["siblings"];
}) {
  const conflict = options.variant === "conflict";
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "upstream-sync-" });
  const globalConfig = path.join(root, "global.gitconfig");
  yield* fs.writeFileString(globalConfig, "");
  const env = {
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
  const git = (cwd: string, args: ReadonlyArray<string>) => runGit(cwd, args, env);

  const seed = path.join(root, "seed");
  yield* fs.makeDirectory(seed, { recursive: true });
  const commitSeed = (message: string) =>
    Effect.gen(function* () {
      yield* git(seed, ["add", "."]);
      yield* git(seed, ["commit", "-m", message]);
    });
  yield* git(seed, ["init", "--initial-branch=main"]);
  yield* git(seed, ["config", "user.name", "Upstream Sync Test"]);
  yield* git(seed, ["config", "user.email", "upstream-sync@example.invalid"]);
  yield* git(seed, ["config", "commit.gpgsign", "false"]);
  yield* fs.writeFileString(path.join(seed, "README.md"), "base\n");
  yield* fs.writeFileString(path.join(seed, "app.ts"), APP_BASE);
  if (conflict) {
    yield* fs.writeFileString(path.join(seed, "conflict.txt"), "base\n");
  }
  yield* writeFixtureFiles(seed, options.baseFiles ?? {});
  yield* commitSeed("base");
  const baseHead = (yield* git(seed, ["rev-parse", "HEAD"])).trim();
  const demo = demoRegistry(baseHead, options.variant);
  const registry: SeamRegistry = {
    ...demo,
    files: { ...demo.files, ...options.registryFiles },
    siblings: options.siblings ?? demo.siblings,
    ...(options.workflows === undefined ? {} : { workflows: options.workflows }),
  };

  const originPath = path.join(root, "origin.git");
  const upstreamPath = path.join(root, "upstream.git");
  const originLocalUrl = NodeURL.pathToFileURL(originPath).href;
  const upstreamLocalUrl = NodeURL.pathToFileURL(upstreamPath).href;
  yield* git(root, ["init", "--bare", "--initial-branch=main", originPath]);
  yield* git(root, ["init", "--bare", "--initial-branch=main", upstreamPath]);

  yield* git(seed, ["switch", "-c", "fork"]);
  if (conflict) {
    yield* fs.writeFileString(path.join(seed, "conflict.txt"), "fork\n");
  } else {
    yield* fs.writeFileString(path.join(seed, "fork.txt"), "fork\n");
  }
  yield* fs.writeFileString(path.join(seed, "app.ts"), APP_FORK);
  yield* writeFixtureFiles(seed, options.forkFiles ?? {});
  yield* fs.makeDirectory(path.join(seed, "plusplus"), { recursive: true });
  yield* fs.writeFileString(path.join(seed, SEAM_REGISTRY_PATH), serializeRegistry(registry));
  yield* fs.writeFileString(
    path.join(seed, SYNC_HISTORY_PATH),
    options.forkSyncHistoryText ?? serializeSyncHistory({ version: 1, syncs: [] }),
  );
  yield* commitSeed("fork change");
  const forkHead = (yield* git(seed, ["rev-parse", "HEAD"])).trim();
  yield* git(seed, ["push", originLocalUrl, "fork:main"]);

  yield* git(seed, ["switch", "main"]);
  if (conflict) {
    yield* fs.writeFileString(path.join(seed, "conflict.txt"), "upstream\n");
  } else {
    yield* fs.writeFileString(path.join(seed, "upstream.txt"), "upstream\n");
  }
  yield* writeFixtureFiles(seed, options.extraUpstreamFiles ?? {});
  for (const [from, to] of options.upstreamRenames ?? []) {
    const target = path.join(seed, ...to.split("/"));
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* git(seed, ["mv", from, to]);
  }
  for (const deleted of options.upstreamDeletions ?? []) {
    yield* git(seed, ["rm", "--quiet", deleted]);
  }
  yield* commitSeed("upstream change");
  const upstreamHead = (yield* git(seed, ["rev-parse", "HEAD"])).trim();
  yield* git(seed, ["tag", TAG]);
  yield* git(seed, ["push", "--tags", upstreamLocalUrl, "main:main"]);

  const cwd = path.join(root, "work");
  yield* git(root, ["clone", "--branch", "main", originLocalUrl, cwd]);
  yield* git(cwd, ["remote", "set-url", "origin", ORIGIN_REMOTE]);
  if (options.upstreamRemote !== false) {
    yield* git(cwd, ["remote", "add", "upstream", UPSTREAM_URL]);
  }
  yield* git(cwd, ["config", "user.name", "Upstream Sync Test"]);
  yield* git(cwd, ["config", "user.email", "upstream-sync@example.invalid"]);
  yield* git(cwd, ["config", "commit.gpgsign", "false"]);
  assert.equal((yield* git(cwd, ["remote", "get-url", "origin"])).trim(), ORIGIN_REMOTE);
  if (options.upstreamRemote !== false) {
    assert.equal((yield* git(cwd, ["remote", "get-url", "upstream"])).trim(), UPSTREAM_URL);
  }

  const rewrites: ReadonlyArray<readonly [string, string]> = [
    [originLocalUrl, ORIGIN_REMOTE],
    [upstreamLocalUrl, UPSTREAM_URL],
  ];

  return {
    root,
    forge: options.forge ?? NO_FORGE_WORKFLOWS,
    cwd,
    env,
    git: (args: ReadonlyArray<string>) => git(cwd, args),
    rewrites,
    forkHead,
    baseHead,
    registry,
    upstreamHead,
    originLocalUrl,
    upstreamLocalUrl,
  };
});

const FAKE_GH_SCRIPT =
  "process.stdout.write(process.env.FAKE_GH_STDOUT);" +
  "process.stderr.write(process.env.FAKE_GH_STDERR);" +
  "process.exitCode = Number(process.env.FAKE_GH_EXIT_CODE);";

const fakeGhCommand = (forge: ForgeResponse) =>
  ChildProcess.make(process.execPath, ["-e", FAKE_GH_SCRIPT], {
    stdin: "ignore",
    env: {
      FAKE_GH_STDOUT: forge.stdout,
      FAKE_GH_STDERR: forge.stderr,
      FAKE_GH_EXIT_CODE: String(forge.exitCode),
    },
    extendEnv: true,
  });

const localFetchSpawner = Effect.fn("test.localUpstreamSyncFetch")(function* (
  fixture: RepositoryFixture,
) {
  const native = yield* ChildProcessSpawner.ChildProcessSpawner;
  const rewriteArgs = fixture.rewrites.flatMap(([localUrl, gitHubUrl]) => [
    "-c",
    `url.${localUrl}.insteadOf=${gitHubUrl}`,
  ]);
  return ChildProcessSpawner.make((command) => {
    if (!ChildProcess.isStandardCommand(command)) return native.spawn(command);
    if (command.command === "gh") return native.spawn(fakeGhCommand(fixture.forge));
    const talksToRemotes = command.args[0] === "fetch" || command.args[0] === "ls-remote";
    const args =
      command.command === "git" && talksToRemotes
        ? [...rewriteArgs, ...command.args]
        : command.args;
    return native.spawn(
      ChildProcess.make(command.command, args, {
        ...command.options,
        env: { ...fixture.env, ...command.options.env },
      }),
    );
  });
});

const withSpawner =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

const headParents = (git: RepositoryFixture["git"]) =>
  git(["rev-list", "--parents", "-n", "1", "HEAD"]).pipe(
    Effect.map((output) => output.trim().split(/\s+/)),
  );

// Turns the detached merge into a usage error so the failure carries no unmerged paths.
const mergeBreakingSpawner = Effect.fn("test.mergeBreakingSpawner")(function* (
  fixture: RepositoryFixture,
) {
  const fetchSpawner = yield* localFetchSpawner(fixture);
  return ChildProcessSpawner.make((command) => {
    if (
      ChildProcess.isStandardCommand(command) &&
      command.command === "git" &&
      command.args.includes("merge")
    ) {
      return fetchSpawner.spawn(
        ChildProcess.make(
          command.command,
          [...command.args, "--definitely-not-a-git-option"],
          command.options,
        ),
      );
    }
    return fetchSpawner.spawn(command);
  });
});

// Everything except the disposable refs/upstream-sync namespace, which dry runs own.
const localRefsSnapshot = (git: RepositoryFixture["git"]) =>
  git(["for-each-ref", "--format=%(refname) %(objectname)"]).pipe(
    Effect.map((output) =>
      output
        .split(/\r?\n/)
        .filter((line) => line.length > 0 && !line.startsWith("refs/upstream-sync/"))
        .sort(),
    ),
  );

const readReportFile = Effect.fn("test.readDryRunReport")(function* (reportPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(reportPath);
  return yield* decodeDryRunReport(text).pipe(Effect.orDie);
});

const dryRunPaths = (fixture: RepositoryFixture, path: Path.Path) => ({
  reportPath: path.join(fixture.root, "report.json"),
  summaryPath: path.join(fixture.root, "summary.md"),
});

// Simulates an octopus parent appearing only after verify recorded the two-parent state:
// injected during finish's `git commit` rather than weakening the production guard.
const commitParentInjectingSpawner = Effect.fn("test.commitParentInjectingSpawner")(function* (
  fixture: RepositoryFixture,
  extraParent: string,
) {
  const fetchSpawner = yield* localFetchSpawner(fixture);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (
        ChildProcess.isStandardCommand(command) &&
        command.command === "git" &&
        command.args.includes("commit")
      ) {
        const mergeHeadPath = path.join(fixture.cwd, ".git", "MERGE_HEAD");
        const existing = yield* fs.readFileString(mergeHeadPath);
        yield* fs.writeFileString(mergeHeadPath, `${existing.trimEnd()}\n${extraParent}\n`);
      }
      return yield* fetchSpawner.spawn(command);
    }),
  );
});

describe("upstream-sync helpers", () => {
  it("selects the next fork sequence without being limited to safe integers", () => {
    assert.equal(nextForkTag(TAG, []), `${TAG}-fork.1`);
    assert.equal(
      nextForkTag(TAG, [
        `${TAG}-fork.1`,
        `${TAG}-fork.10`,
        `${TAG}-fork.2`,
        `${TAG}-fork.02`,
        `${TAG}-fork.not-a-number`,
        "v1.2.30-fork.99",
      ]),
      `${TAG}-fork.11`,
    );
    assert.equal(
      nextForkTag(TAG, [`${TAG}-fork.9007199254740993`]),
      `${TAG}-fork.9007199254740994`,
    );
    assert.throws(() => nextForkTag("1.2.3", []), /Invalid upstream tag/);
  });

  it("classifies stable and nightly tag grammar with valid calendar dates", () => {
    assert.equal(parseUpstreamTagKind("v1.2.3"), "stable");
    assert.equal(parseUpstreamTagKind(NIGHTLY_TAG), "nightly");
    assert.equal(parseUpstreamTagKind("v10.20.30-nightly.20260101.0"), "nightly");
    assert.equal(parseUpstreamTagKind("v1.2.3-nightly.20280229.1"), "nightly");
    assert.equal(parseUpstreamTagKind("v1.2.3-nightly.20000229.1"), "nightly");
    for (const tag of [
      "1.2.3",
      "v1.2",
      "v1.2.3.4",
      "v01.2.3",
      "v1.2.3-rc.1",
      "v1.2.3-nightly",
      "v1.2.3-nightly.20261108",
      "v1.2.3-nightly.2026113.1",
      "v1.2.3-nightly.20261301.1",
      "v1.2.3-nightly.20260229.1",
      "v1.2.3-nightly.19000229.1",
      "v1.2.3-nightly.20261108.04380",
      "v1.2.3-nightly.20261108.x",
    ]) {
      assert.isUndefined(parseUpstreamTagKind(tag), tag);
    }
  });

  it("parses supported GitHub remotes and rejects other repositories", () => {
    for (const remote of [
      "https://github.com/WianVDM/t3code.git",
      "http://github.com/WianVDM/t3code/",
      "git://github.com/WianVDM/t3code",
      "ssh://git@github.com/WianVDM/t3code.git",
      "git@github.com:WianVDM/t3code.git",
      "  https://github.com/WianVDM/t3code  ",
    ]) {
      assert.equal(parseGitHubRepository(remote), "wianvdm/t3code", remote);
    }
    for (const remote of [
      "https://gitlab.com/WianVDM/t3code",
      "https://github.com/WianVDM/t3code/issues",
      "https://github.com/Wian_VDM/t3code",
      "https://github.com/WianVDM/",
      "file:///tmp/WianVDM/t3code",
    ]) {
      assert.isUndefined(parseGitHubRepository(remote), remote);
    }
  });

  it("parses name-status output with renames and diffs lockfile entries by ++ scope", () => {
    assert.deepStrictEqual(parseNameStatus("M\0a.ts\0R100\0old.ts\0new.ts\0D\0gone.ts\0"), [
      { path: "a.ts" },
      { path: "new.ts", renamedFrom: "old.ts" },
      { path: "gone.ts" },
    ]);
    const lockfile = (packages: ReadonlyArray<string>, importer: string) =>
      [
        "lockfileVersion: '9.0'",
        "",
        "importers:",
        "",
        "  packages/plusplus:",
        "    dependencies:",
        ...importer
          .split(",")
          .filter(Boolean)
          .flatMap((name) => [`      ${name}:`, "        version: 1.0.0"]),
        "",
        "packages:",
        "",
        ...packages.flatMap((name) => [
          `  ${name}@1.0.0:`,
          `    resolution: {integrity: ${name}}`,
          "",
        ]),
        "snapshots:",
        "",
        ...packages.map((name) => `  ${name}@1.0.0: {}`),
        "",
      ].join("\n");
    const before = lockfile(["left-pad"], "");
    const after = lockfile(["left-pad", "zod"], "zod");
    const changed = changedLockfileEntries({ before, after });
    assert.deepStrictEqual(changed, [
      "importers/packages/plusplus",
      "packages/zod@1.0.0",
      "snapshots/zod@1.0.0",
    ]);
    const allowed = plusplusLockfileEntries({
      lockfile: after,
      plusplusImporters: ["packages/plusplus"],
    });
    assert.deepStrictEqual(
      changed.filter((entry) => !allowed.has(entry)),
      [],
    );
    const drifted = changedLockfileEntries({
      before,
      after: after.replace("integrity: left-pad", "integrity: left-pad-bumped"),
    });
    assert.include(
      drifted.filter((entry) => !allowed.has(entry)),
      "packages/left-pad@1.0.0",
    );
  });

  describe("lockfile scope with ++ workspace links", () => {
    const EXTENSIONS = "@t3tools/plusplus-extensions";
    const linkSeam = (key: string, index: number): Seam => ({
      id: `demo.link-${index}`,
      feature: "demo",
      mechanism: "config",
      op: { kind: "setKey", path: key, value: "workspace:*" },
      anchor: { key: key.split(".")[0]! },
      fingerprint: "sha256:0000000000000000",
    });
    const seamRegistry = (files: Record<string, readonly [string, ...Array<string>]>) =>
      ({
        version: 2,
        upstreamRef: "0".repeat(40),
        features: { demo: { title: "Demo" } },
        files: Object.fromEntries(
          Object.entries(files).map(([path, [first, ...rest]]) => [
            path,
            { delta: [1, 0], seams: [linkSeam(first, 0), ...rest.map(linkSeam)] },
          ]),
        ),
        siblings: [],
      }) satisfies SeamRegistry;
    const registry = seamRegistry({
      "apps/web/package.json": [`dependencies.${EXTENSIONS}`],
      "apps/server/package.json": [`dependencies.${EXTENSIONS}`, `devDependencies.${EXTENSIONS}`],
    });
    const link = (name: string, target = "../../packages/plusplus-extensions") => [
      `      '${name}':`,
      "        specifier: workspace:*",
      `        version: link:${target}`,
    ];
    const registered = (name: string, version: string) => [
      `      ${name}:`,
      `        specifier: ^${version}`,
      `        version: ${version}`,
    ];
    const importer = (dir: string, sections: Record<string, ReadonlyArray<string>>) => [
      `  ${dir}:`,
      ...Object.entries(sections).flatMap(([section, lines]) => [`    ${section}:`, ...lines]),
      "",
    ];
    const lockfile = (importers: ReadonlyArray<ReadonlyArray<string>>) =>
      ["lockfileVersion: '9.0'", "", "importers:", "", ...importers.flat(), "packages:", ""].join(
        "\n",
      );
    const plusplusImporter = importer("packages/plusplus-extensions", {
      dependencies: registered("zod", "4.0.0"),
    });
    const breachesOf = (before: string, after: string) => {
      const allowed = allowedLockfileEntries({
        before,
        after,
        registry,
        plusplusImporters: ["packages/plusplus-extensions"],
      });
      return changedLockfileEntries({ before, after }).filter((entry) => !allowed.has(entry));
    };
    const upstreamBefore = lockfile([
      importer("apps/web", { dependencies: registered("react", "19.0.0") }),
      importer("apps/server", {
        dependencies: registered("effect", "4.0.0"),
        devDependencies: registered("vitest", "4.0.0"),
      }),
    ]);
    const linkedAfter = lockfile([
      importer("apps/web", {
        dependencies: [...registered("react", "19.0.0"), ...link(EXTENSIONS)],
      }),
      importer("apps/server", {
        dependencies: [...registered("effect", "4.0.0"), ...link(EXTENSIONS)],
        devDependencies: [...registered("vitest", "4.0.0"), ...link(EXTENSIONS)],
      }),
      plusplusImporter,
    ]);

    it("explains upstream importers whose only change is seam-added workspace links", () => {
      assert.deepStrictEqual(breachesOf(upstreamBefore, linkedAfter), []);
    });

    it("explains a section the links created from nothing", () => {
      const before = lockfile([
        importer("apps/web", { dependencies: registered("react", "19.0.0") }),
      ]);
      const after = lockfile([
        importer("apps/web", {
          dependencies: registered("react", "19.0.0"),
          devDependencies: link(EXTENSIONS),
        }),
        plusplusImporter,
      ]);
      const devRegistry = seamRegistry({
        "apps/web/package.json": [`devDependencies.${EXTENSIONS}`],
      });
      const allowed = allowedLockfileEntries({
        before,
        after,
        registry: devRegistry,
        plusplusImporters: ["packages/plusplus-extensions"],
      });
      assert.isTrue(allowed.has("importers/apps/web"));
    });

    it("still breaches on an unexplained dependency beside the links", () => {
      const after = lockfile([
        importer("apps/web", {
          dependencies: [
            ...registered("react", "19.0.0"),
            ...link(EXTENSIONS),
            ...registered("left-pad", "1.0.0"),
          ],
        }),
        importer("apps/server", {
          dependencies: [...registered("effect", "4.0.0"), ...link(EXTENSIONS)],
          devDependencies: [...registered("vitest", "4.0.0"), ...link(EXTENSIONS)],
        }),
        plusplusImporter,
      ]);
      assert.deepStrictEqual(breachesOf(upstreamBefore, after), ["importers/apps/web"]);
    });

    it("still breaches when a seam dependency resolves to a registry version", () => {
      const after = lockfile([
        importer("apps/web", {
          dependencies: [...registered("react", "19.0.0"), ...registered(EXTENSIONS, "1.0.0")],
        }),
        importer("apps/server", {
          dependencies: [...registered("effect", "4.0.0"), ...link(EXTENSIONS)],
          devDependencies: [...registered("vitest", "4.0.0"), ...link(EXTENSIONS)],
        }),
        plusplusImporter,
      ]);
      assert.deepStrictEqual(breachesOf(upstreamBefore, after), ["importers/apps/web"]);
    });

    it("still breaches when a seam dependency changes version beside its link", () => {
      const after = lockfile([
        importer("apps/web", {
          dependencies: [...registered("react", "19.1.0"), ...link(EXTENSIONS)],
        }),
        importer("apps/server", {
          dependencies: [...registered("effect", "4.0.0"), ...link(EXTENSIONS)],
          devDependencies: [...registered("vitest", "4.0.0"), ...link(EXTENSIONS)],
        }),
        plusplusImporter,
      ]);
      assert.deepStrictEqual(breachesOf(upstreamBefore, after), ["importers/apps/web"]);
    });

    const afterWithWeb = (web: Record<string, ReadonlyArray<string>>) =>
      lockfile([
        importer("apps/web", web),
        importer("apps/server", {
          dependencies: [...registered("effect", "4.0.0"), ...link(EXTENSIONS)],
          devDependencies: [...registered("vitest", "4.0.0"), ...link(EXTENSIONS)],
        }),
        plusplusImporter,
      ]);

    it("still breaches when a seam dependency links an upstream importer", () => {
      const after = afterWithWeb({
        dependencies: [
          ...registered("react", "19.0.0"),
          ...link(EXTENSIONS, "../../packages/contracts"),
        ],
      });
      assert.deepStrictEqual(breachesOf(upstreamBefore, after), ["importers/apps/web"]);
    });

    it("still breaches when a seam dependency links outside the workspace or nowhere", () => {
      for (const target of ["../../../outside", ""]) {
        const after = afterWithWeb({
          dependencies: [...registered("react", "19.0.0"), ...link(EXTENSIONS, target)],
        });
        assert.deepStrictEqual(
          breachesOf(upstreamBefore, after),
          ["importers/apps/web"],
          `link:${target}`,
        );
      }
    });

    it("still breaches on an unrelated empty section beside a valid link", () => {
      const after = afterWithWeb({
        dependencies: [...registered("react", "19.0.0"), ...link(EXTENSIONS)],
        optionalDependencies: [],
      });
      assert.deepStrictEqual(breachesOf(upstreamBefore, after), ["importers/apps/web"]);
    });

    it("still breaches on a changed upstream importer that no seam links", () => {
      const after = lockfile([
        importer("apps/web", {
          dependencies: [...registered("react", "19.0.0"), ...link(EXTENSIONS)],
        }),
        importer("apps/server", {
          dependencies: [...registered("effect", "4.0.0"), ...link(EXTENSIONS)],
          devDependencies: [...registered("vitest", "4.0.0"), ...link(EXTENSIONS)],
        }),
        importer("apps/desktop", { dependencies: link(EXTENSIONS) }),
        plusplusImporter,
      ]);
      const before = lockfile([
        importer("apps/web", { dependencies: registered("react", "19.0.0") }),
        importer("apps/server", {
          dependencies: registered("effect", "4.0.0"),
          devDependencies: registered("vitest", "4.0.0"),
        }),
        importer("apps/desktop", { dependencies: registered("electron", "40.0.0") }),
      ]);
      assert.deepStrictEqual(breachesOf(before, after), ["importers/apps/desktop"]);
    });
  });

  it("extracts a path from every seam-refresh problem form that carries one", () => {
    const problems = [
      ["unregistered fork delta: src/unregistered.ts", "src/unregistered.ts"],
      ["registry entry without a fork delta: src/dropped.ts", "src/dropped.ts"],
      [
        'demo.hook (src/hook.ts) {"text":"export function foo() {"}: anchor is missing',
        "src/hook.ts",
      ],
      ["demo.hook (src/stale.ts): stored fingerprint sha256:old is stale", "src/stale.ts"],
      ["sibling src/sibling.ts: file is absent at the upstream ref", "src/sibling.ts"],
      [
        "sibling src/stale-sibling.ts: stored fingerprint sha256:old is stale",
        "src/stale-sibling.ts",
      ],
    ] as const;
    for (const [problem, path] of problems) {
      assert.equal(seamProblemPath(problem), path, problem);
    }
  });

  it("finds only conflict markers added by a patch", () => {
    const patch = [
      "diff --cc conflict.txt",
      "--- a/conflict.txt",
      "+++ b/conflict.txt",
      " <<<<<<< context",
      "-<<<<<<< removed",
      "+<<<<<<< HEAD",
      "+fork",
      "+=======",
      "+upstream",
      "+>>>>>>> v1.2.3",
      "+||||||| base",
      "+not a marker: <<<<<<<",
    ].join("\n");
    assert.deepStrictEqual(findAddedConflictMarkers(patch), [
      "<<<<<<< HEAD",
      "=======",
      ">>>>>>> v1.2.3",
      "||||||| base",
    ]);
  });

  it("keeps conflict markers under their file after added content starting with ++", () => {
    const patch = [
      "diff --git a/docs/marker.md b/docs/marker.md",
      "--- a/docs/marker.md",
      "+++ b/docs/marker.md",
      "@@ -0,0 +1,2 @@",
      "+++ literal content",
      "+<<<<<<< HEAD",
    ].join("\n");
    assert.deepStrictEqual(addedConflictMarkerFiles(patch), [
      { path: "docs/marker.md", markers: ["<<<<<<< HEAD"] },
    ]);
  });

  it("halts a bare separator only when it is new against both parents", () => {
    const patchFor = (path: string, ...added: string[]) =>
      [
        `diff --git a/${path} b/${path}`,
        `--- a/${path}`,
        `+++ b/${path}`,
        "@@ -0,0 +1 @@",
        ...added.map((line) => `+${line}`),
      ].join("\n");
    const separator = "=".repeat(78);
    const upstreamOnly = patchFor("licenses.txt", separator, "LLVM Release License", separator);
    assert.deepStrictEqual(haltingConflictMarkerFiles(upstreamOnly, ""), []);
    assert.deepStrictEqual(haltingConflictMarkerFiles(upstreamOnly, upstreamOnly), [
      { path: "licenses.txt", markers: [separator, separator] },
    ]);
    assert.deepStrictEqual(
      haltingConflictMarkerFiles(upstreamOnly, patchFor("other.txt", separator)),
      [],
    );
  });

  it("halts a full marker set whichever parent supplied it", () => {
    const patch = [
      "diff --git a/x.md b/x.md",
      "--- a/x.md",
      "+++ b/x.md",
      "@@ -0,0 +1,3 @@",
      "+<<<<<<< HEAD",
      "+=======",
      "+>>>>>>> v1.2.3",
    ].join("\n");
    assert.deepStrictEqual(haltingConflictMarkerFiles(patch, ""), [
      { path: "x.md", markers: ["<<<<<<< HEAD", "=======", ">>>>>>> v1.2.3"] },
    ]);
    const lines = patch.split("\n");
    const outOfOrder = [...lines.slice(0, 4), ...lines.slice(4).reverse()].join("\n");
    assert.deepStrictEqual(haltingConflictMarkerFiles(outOfOrder, ""), []);
  });

  it.each([
    ["space suffix", ["<<<<<<< HEAD", "======= x", ">>>>>>> v1.2.3"]],
    ["tab suffix", ["<<<<<<<\tHEAD", "=======\tx", ">>>>>>>\tv1.2.3"]],
    ["bare", ["<<<<<<<", "=======", ">>>>>>>"]],
    ["8+ length", ["<<<<<<<<", "========", ">>>>>>>>>"]],
  ])("halts an upstream-only full marker set with %s shapes", (_shape, markers) => {
    const patch = [
      "diff --git a/x.md b/x.md",
      "--- a/x.md",
      "+++ b/x.md",
      "@@ -0,0 +1,3 @@",
      ...markers.map((marker) => `+${marker}`),
    ].join("\n");
    assert.deepStrictEqual(haltingConflictMarkerFiles(patch, ""), [{ path: "x.md", markers }]);
  });

  it("keeps quoted paths in separate entries and halts on their markers", () => {
    const quoted = (name: string, marker: string) =>
      [
        `diff --git "a/${name}" "b/${name}"`,
        `--- "a/${name}"`,
        `+++ "b/${name}"`,
        "@@ -0,0 +1 @@",
        `+${marker}`,
      ].join("\n");
    const patch = [
      quoted("\\303\\251.md", "<<<<<<< HEAD"),
      quoted("\\303\\250.md", ">>>>>>> v1"),
    ].join("\n");
    assert.deepStrictEqual(addedConflictMarkerFiles(patch), [
      { path: undefined, markers: ["<<<<<<< HEAD"] },
      { path: undefined, markers: [">>>>>>> v1"] },
    ]);
    assert.deepStrictEqual(haltingConflictMarkerFiles(patch, ""), [
      { path: undefined, markers: ["<<<<<<< HEAD"] },
      { path: undefined, markers: [">>>>>>> v1"] },
    ]);
  });
});

it.live("a new history entry is the same from a registry that was already refreshed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({
        variant: "conflict",
        // The merge keeps no fork change in either file, so the refresh drops both rows.
        registryFiles: {
          "README.md": { delta: [1, 0], legacy: true },
          "conflict.txt": {
            delta: [1, 1],
            seams: [
              {
                id: "demo.conflict",
                feature: "demo",
                mechanism: "hook",
                anchor: { file: true },
                fingerprint: PLACEHOLDER_FINGERPRINT,
              },
            ],
          },
        },
      });
      const { git } = fixture;
      const spawner = yield* localFetchSpawner(fixture);
      const options = { tag: TAG, cwd: fixture.cwd };
      yield* Effect.gen(function* () {
        yield* Effect.flip(prepareUpstreamSync(options));
        yield* git(["checkout", "MERGE_HEAD", "--", "conflict.txt"]);
        yield* verifyUpstreamSync(options);
        const staged = yield* git(["show", `:${SYNC_HISTORY_PATH}`]);
        const [entry] = (yield* parseSyncHistory(staged)).syncs.slice(-1);
        assert.equal(entry?.previousUpstreamRef, fixture.baseHead);
        assert.deepStrictEqual(entry?.dropped, ["README.md", "conflict.txt"]);
        assert.deepStrictEqual(entry?.conflicts, [
          { path: "conflict.txt", hunks: 1, features: ["demo"] },
        ]);
        const tree = yield* git(["write-tree"]);

        // As after a rebuild: the registry comes from the old folder, the history does not.
        yield* git(["rm", "--quiet", "--force", "--", SYNC_HISTORY_PATH, SYNC_STATS_PATH]);
        yield* git(["checkout", "HEAD", "--", SYNC_HISTORY_PATH]);
        assert.notEqual(yield* git(["show", `:${SYNC_HISTORY_PATH}`]), staged);
        yield* verifyUpstreamSync(options);
        assert.equal(yield* git(["show", `:${SYNC_HISTORY_PATH}`]), staged);
        assert.equal(yield* git(["write-tree"]), tree);
      }).pipe(withSpawner(spawner));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("prepare, verify, and finish create a real two-parent merge", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const options = { tag: TAG, cwd: fixture.cwd };

      yield* Effect.gen(function* () {
        const prepared = yield* prepareUpstreamSync(options);
        assert.deepStrictEqual(prepared, { branch: `sync/upstream-${TAG}` });
        assert.equal((yield* fixture.git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
        assert.equal(
          (yield* fixture.git(["rev-parse", "MERGE_HEAD"])).trim(),
          fixture.upstreamHead,
        );

        const verified = yield* verifyUpstreamSync(options);
        assert.equal(verified.mergeHead, fixture.upstreamHead);
        assert.equal((yield* fixture.git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);

        // Verify staged the refresh: the registry now sits on the tag commit and
        // the history holds one entry for it.
        const staged = yield* parseSeamRegistry(
          yield* fixture.git(["show", `:${SEAM_REGISTRY_PATH}`]),
        );
        assert.equal(staged.upstreamRef, fixture.upstreamHead);
        const history = yield* parseSyncHistory(
          yield* fixture.git(["show", `:${SYNC_HISTORY_PATH}`]),
        );
        assert.deepStrictEqual(
          history.syncs.map((sync) => [sync.tag, sync.upstreamRef, sync.previousUpstreamRef]),
          [[TAG, fixture.upstreamHead, fixture.baseHead]],
        );
        // Verifying again stages the identical tree and adds no duplicate entry.
        const treeBefore = (yield* fixture.git(["write-tree"])).trim();
        yield* verifyUpstreamSync(options);
        assert.equal((yield* fixture.git(["write-tree"])).trim(), treeBefore);

        yield* finishUpstreamSync(options);
      }).pipe(withSpawner(spawner));

      const parents = yield* headParents(fixture.git);
      assert.equal(parents.length, 3);
      assert.equal(parents[1], fixture.forkHead);
      assert.equal(parents[2], fixture.upstreamHead);
      assert.equal((yield* fixture.git(["status", "--porcelain"])).trim(), "");
      assert.equal((yield* fixture.git(["show", "HEAD:fork.txt"])).trim(), "fork");
      assert.equal((yield* fixture.git(["show", "HEAD:upstream.txt"])).trim(), "upstream");
      assert.equal((yield* fixture.git(["remote", "get-url", "origin"])).trim(), ORIGIN_REMOTE);
      assert.equal((yield* fixture.git(["remote", "get-url", "upstream"])).trim(), UPSTREAM_URL);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "prepare, resolve, verify, and finish run with only origin and leave git config unchanged",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({ variant: "clean", upstreamRemote: false });
        const spawner = yield* localFetchSpawner(fixture);
        const options = { tag: TAG, cwd: fixture.cwd };
        const readLocalConfig = fixture.git(["config", "--local", "--list"]);
        const configBefore = yield* readLocalConfig;
        assert.equal(yield* fixture.git(["remote"]), "origin\n");

        yield* Effect.gen(function* () {
          yield* prepareUpstreamSync(options);
          yield* resolveUpstreamSync(options);
          yield* verifyUpstreamSync(options);
          yield* finishUpstreamSync(options);
        }).pipe(withSpawner(spawner));

        const parents = yield* headParents(fixture.git);
        assert.deepEqual(parents.slice(1), [fixture.forkHead, fixture.upstreamHead]);
        assert.equal(yield* fixture.git(["remote"]), "origin\n");
        assert.equal(yield* readLocalConfig, configBefore);
        assert.equal(
          (yield* fixture.git(["rev-parse", `refs/upstream-sync/${TAG}^{commit}`])).trim(),
          fixture.upstreamHead,
        );
        assert.equal((yield* fixture.git(["tag", "--list"])).trim(), "");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("prepare reads the stored origin, whatever a redirect turns it into", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean", upstreamRemote: false });
      const spawner = yield* localFetchSpawner(fixture);
      const options = { tag: TAG, cwd: fixture.cwd };
      const redirectOrigin = (url: string) =>
        fixture.git(["config", `url.${fixture.originLocalUrl}.insteadOf`, url]);

      yield* Effect.gen(function* () {
        const wrongOrigin = "https://github.com/example/other.git";
        yield* fixture.git(["remote", "set-url", "origin", wrongOrigin]);
        yield* redirectOrigin(wrongOrigin);
        const error = yield* Effect.flip(prepareUpstreamSync(options));
        assert.equal(
          error.message,
          `Wrong origin remote "${wrongOrigin}". Expected ${EXPECTED_REMOTES.origin}.`,
        );

        yield* fixture.git(["remote", "set-url", "origin", ORIGIN_REMOTE]);
        yield* redirectOrigin(ORIGIN_REMOTE);
        assert.equal(
          (yield* fixture.git(["remote", "get-url", "origin"])).trim(),
          fixture.originLocalUrl,
        );
        assert.deepStrictEqual(yield* prepareUpstreamSync(options), {
          branch: `sync/upstream-${TAG}`,
        });
      }).pipe(withSpawner(spawner));
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("verify refuses to refresh the registry past a lost anchor or an unregistered delta", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({
        variant: "clean",
        extraUpstreamFiles: {
          "app.ts": APP_BASE.replace("function hooked", "function hookedRenamed"),
        },
      });
      const spawner = yield* localFetchSpawner(fixture);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const options = { tag: TAG, cwd: fixture.cwd };

      // The seam has no op, so the resolver halts app.ts; staging git merged text lets verify run.
      yield* Effect.flip(withSpawner(spawner)(prepareUpstreamSync(options)));
      yield* fixture.git(["add", "app.ts"]);
      const lost = yield* Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options)));
      assert.instanceOf(lost, UpstreamSyncError);
      assert.match(lost.message, /demo\.hook \(app\.ts\)[\s\S]*anchor is missing/);

      // With the anchor repaired, a fork delta that has no registry entry is refused too.
      yield* fs.writeFileString(
        path.join(fixture.cwd, "app.ts"),
        APP_FORK.replace("function hooked", "function hookedRenamed"),
      );
      yield* fs.writeFileString(
        path.join(fixture.cwd, SEAM_REGISTRY_PATH),
        serializeRegistry({
          ...fixture.registry,
          files: {
            "app.ts": {
              delta: [1, 1],
              seams: [
                {
                  id: "demo.hook",
                  feature: "demo",
                  mechanism: "hook",
                  anchor: { symbol: "hookedRenamed" },
                  fingerprint: PLACEHOLDER_FINGERPRINT,
                },
              ],
            },
          },
        }),
      );
      yield* fs.writeFileString(path.join(fixture.cwd, "README.md"), "base\nresolution edit\n");
      yield* fixture.git(["add", "-A"]);
      const unregistered = yield* Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options)));
      assert.match(unregistered.message, /unregistered fork delta: README\.md/);

      yield* fixture.git(["checkout", fixture.upstreamHead, "--", "README.md"]);
      const verified = yield* withSpawner(spawner)(verifyUpstreamSync(options));
      assert.equal(verified.mergeHead, fixture.upstreamHead);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("verify emits conflict-marker details as terminal stops", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const options = { tag: TAG, cwd: fixture.cwd, events: "jsonl" as const };
      yield* withSpawner(spawner)(prepareUpstreamSync(options));
      // Partial sets from upstream no longer halt, so the leftovers come from the resolution.
      yield* fs.makeDirectory(path.join(fixture.cwd, "docs"), { recursive: true });
      yield* fs.writeFileString(
        path.join(fixture.cwd, "docs/marker.md"),
        "<<<<<<< HEAD\nours\n=======\n",
      );
      yield* fs.writeFileString(path.join(fixture.cwd, "docs/other.md"), ">>>>>>> v1.2.3\n");
      yield* fixture.git(["add", "docs/marker.md", "docs/other.md"]);
      yield* fixture.git(["config", "diff.mnemonicPrefix", "true"]);

      const result = yield* captureStdout(
        Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options))),
      );
      const expected = [
        {
          stop: 4,
          path: "docs/marker.md",
          reason:
            "Remove the conflict markers and stage the fix, then Re-run: docs/marker.md: <<<<<<< HEAD; =======",
        },
        {
          stop: 4,
          path: "docs/other.md",
          reason:
            "Remove the conflict markers and stage the fix, then Re-run: docs/other.md: >>>>>>> v1.2.3",
        },
      ];
      assert.isTrue(expected.every((stop) => stop.reason.length <= 300));
      assert.deepStrictEqual(
        result.lines.map((line) => decodeSyncEvent(line)),
        [{ _tag: "syncHalted", stops: expected }],
      );
      assert.instanceOf(result.value, UpstreamSyncError);
      assert.deepStrictEqual(result.value.stops, expected);
      assert.equal(result.value.detail, result.value.message);
      assert.include(result.value.detail, "docs/marker.md: <<<<<<< HEAD; =======");
      assert.include(result.value.detail, "docs/other.md: >>>>>>> v1.2.3");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("verify ignores bare separator lines in upstream-only text", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const separator = "=".repeat(78);
      const fixture = yield* makeRepositoryFixture({
        variant: "clean",
        extraUpstreamFiles: {
          "third-party-licenses/onnxruntime-node-1.31.1.txt": [
            "The LLVM Compiler Infrastructure",
            "",
            separator,
            "LLVM Release License",
            separator,
            "University of Illinois/NCSA",
            "",
          ].join("\n"),
        },
      });
      const spawner = yield* localFetchSpawner(fixture);
      const options = { tag: TAG, cwd: fixture.cwd };
      yield* withSpawner(spawner)(prepareUpstreamSync(options));
      const verified = yield* withSpawner(spawner)(verifyUpstreamSync(options));
      assert.equal(verified.mergeHead, fixture.upstreamHead);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("verify names a non-ASCII path whose upstream-only text holds a full marker set", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const separator = "=".repeat(78);
      const fixture = yield* makeRepositoryFixture({
        variant: "clean",
        extraUpstreamFiles: {
          "docs/é-license.txt": `${separator}\nLLVM\n${separator}\n`,
          "docs/é-marker.md": "<<<<<<< HEAD\n======= x\n>>>>>>> v1.2.3\n",
        },
      });
      const spawner = yield* localFetchSpawner(fixture);
      const options = { tag: TAG, cwd: fixture.cwd };
      yield* withSpawner(spawner)(prepareUpstreamSync(options));
      const error = yield* Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options)));
      assert.instanceOf(error, UpstreamSyncError);
      assert.include(error.message, "docs/é-marker.md: <<<<<<< HEAD; ======= x");
      assert.notInclude(error.message, "é-license");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("verify halts on half-resolved markers added by the resolution", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const options = { tag: TAG, cwd: fixture.cwd };
      yield* withSpawner(spawner)(prepareUpstreamSync(options));

      const leftovers = [
        { file: "docs/open.md", text: "ours\n<<<<<<< HEAD\n", marker: "<<<<<<< HEAD" },
        { file: "docs/tail.md", text: "ours\n=======\n>>>>>>> v1.2.3\n", marker: ">>>>>>> v1.2.3" },
      ];
      for (const leftover of leftovers) {
        yield* fs.makeDirectory(path.join(fixture.cwd, "docs"), { recursive: true });
        yield* fs.writeFileString(path.join(fixture.cwd, leftover.file), leftover.text);
        yield* fixture.git(["add", leftover.file]);
        const error = yield* Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options)));
        assert.instanceOf(error, UpstreamSyncError);
        assert.include(error.message, `${leftover.file}: `);
        assert.include(error.message, leftover.marker);
        yield* fixture.git(["rm", "-f", "--cached", leftover.file]);
        yield* fs.remove(path.join(fixture.cwd, leftover.file));
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("verify emits each seam-refresh problem as a terminal stop", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({
        variant: "clean",
        baseFiles: { "x.ts": LIB_BASE, "y.ts": LIB_BASE },
        forkFiles: { "x.ts": LIB_FORK, "y.ts": LIB_FORK },
      });
      const spawner = yield* localFetchSpawner(fixture);
      const options = { tag: TAG, cwd: fixture.cwd, events: "jsonl" as const };
      yield* withSpawner(spawner)(prepareUpstreamSync(options));

      const result = yield* captureStdout(
        Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options))),
      );
      const expected = ["x.ts", "y.ts"].map((path) => ({
        stop: 4,
        path,
        reason: `Fix the anchor, or register the fork delta in ${SEAM_REGISTRY_PATH}; stage the edit, then Re-run: unregistered fork delta: ${path}`,
      }));
      assert.isTrue(expected.every((stop) => stop.reason.length <= 300));
      assert.deepStrictEqual(
        result.lines.map((line) => decodeSyncEvent(line)),
        [{ _tag: "syncHalted", stops: expected }],
      );
      assert.instanceOf(result.value, UpstreamSyncError);
      assert.deepStrictEqual(result.value.stops, expected);
      assert.equal(result.value.detail, result.value.message);
      assert.include(result.value.detail, "unregistered fork delta: x.ts");
      assert.include(result.value.detail, "unregistered fork delta: y.ts");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("verify keeps the seam-refresh instruction ahead of a long anchor", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({
        variant: "clean",
        extraUpstreamFiles: {
          "app.ts": APP_BASE.replace("function hooked", "function hookedRenamed"),
        },
        registryFiles: {
          "app.ts": {
            delta: [1, 1],
            seams: [
              {
                id: "demo.hook",
                feature: "demo",
                mechanism: "hook",
                anchor: { symbol: "hookedMissing".repeat(40) },
                fingerprint: PLACEHOLDER_FINGERPRINT,
              },
            ],
          },
        },
      });
      const spawner = yield* localFetchSpawner(fixture);
      const options = { tag: TAG, cwd: fixture.cwd, events: "jsonl" as const };
      yield* Effect.flip(withSpawner(spawner)(prepareUpstreamSync(options)));
      yield* fixture.git(["add", "app.ts"]);

      const result = yield* captureStdout(
        Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options))),
      );
      assert.instanceOf(result.value, UpstreamSyncError);
      assert.include(result.value.message, "anchor is missing");
      const event = result.lines.map((line) => decodeSyncEvent(line)).at(-1);
      assert.equal(event?._tag, "syncHalted");
      if (event?._tag !== "syncHalted") return;
      const reason = event.stops[0]?.reason ?? "";
      assert.equal(reason.length, 300);
      assert.isTrue(
        reason.startsWith(
          `Fix the anchor, or register the fork delta in ${SEAM_REGISTRY_PATH}; stage the edit, then Re-run:`,
        ),
      );
      assert.equal(event.stops[0]?.path, "app.ts");
      assert.include(result.value.detail, "anchor is missing");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("verify emits each whitespace error as a terminal stop", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const options = { tag: TAG, cwd: fixture.cwd, events: "jsonl" as const };
      yield* withSpawner(spawner)(prepareUpstreamSync(options));
      yield* fs.writeFileString(path.join(fixture.cwd, "fork.txt"), "fork \n");
      yield* fixture.git(["add", "fork.txt"]);

      const result = yield* captureStdout(
        Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options))),
      );
      const expected = [
        {
          stop: 4,
          path: "fork.txt",
          reason:
            "Fix the whitespace error and stage the fix, then Re-run: fork.txt:1: trailing whitespace.",
        },
      ];
      assert.deepStrictEqual(
        result.lines.map((line) => decodeSyncEvent(line)),
        [{ _tag: "syncHalted", stops: expected }],
      );
      assert.instanceOf(result.value, UpstreamSyncError);
      assert.deepStrictEqual(result.value.stops, expected);
      assert.include(result.value.detail, "fork.txt:1: trailing whitespace.");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("verify refuses to overwrite an unstaged registry edit and keeps it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const options = { tag: TAG, cwd: fixture.cwd };
      const registryFile = path.join(fixture.cwd, SEAM_REGISTRY_PATH);

      yield* withSpawner(spawner)(prepareUpstreamSync(options));
      const edited = `${yield* fs.readFileString(registryFile)}\n`;
      yield* fs.writeFileString(registryFile, edited);

      const error = yield* Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options)));
      assert.instanceOf(error, UpstreamSyncError);
      assert.match(error.message, /changes are not staged for the merge[\s\S]*seams\.json/);
      assert.equal(yield* fs.readFileString(registryFile), edited);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("verify refuses a seam whose file upstream deleted instead of dropping it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({
        variant: "clean",
        upstreamDeletions: ["app.ts"],
      });
      const spawner = yield* localFetchSpawner(fixture);
      const options = { tag: TAG, cwd: fixture.cwd };

      // The fork modified app.ts, so the delete is a modify/delete conflict; keeping the file resolves it.
      yield* Effect.flip(withSpawner(spawner)(prepareUpstreamSync(options)));
      yield* fixture.git(["add", "app.ts"]);
      const refused = yield* Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options)));
      assert.instanceOf(refused, UpstreamSyncError);
      assert.match(
        refused.message,
        /demo\.hook \(app\.ts\)[\s\S]*file is absent at the upstream ref/,
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("prepare, verify, and finish sync a release the fork already tagged locally", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const git = fixture.git;
      const options = { tag: TAG, cwd: fixture.cwd };
      const tagsSnapshot = () =>
        git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/tags"]);

      // The fork owns its own tag on a fork-only commit, colliding with the upstream release name.
      yield* git(["tag", TAG, fixture.forkHead]);
      const tagsBefore = yield* tagsSnapshot();
      assert.equal(
        (yield* git(["rev-parse", `refs/tags/${TAG}^{commit}`])).trim(),
        fixture.forkHead,
      );

      yield* Effect.gen(function* () {
        const prepared = yield* prepareUpstreamSync(options);
        assert.deepStrictEqual(prepared, { branch: `sync/upstream-${TAG}` });
        assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
        assert.equal((yield* git(["rev-parse", "MERGE_HEAD"])).trim(), fixture.upstreamHead);

        const verified = yield* verifyUpstreamSync(options);
        assert.equal(verified.mergeHead, fixture.upstreamHead);

        yield* finishUpstreamSync(options);
      }).pipe(withSpawner(spawner));

      const parents = yield* headParents(git);
      assert.equal(parents.length, 3);
      assert.equal(parents[1], fixture.forkHead);
      assert.equal(parents[2], fixture.upstreamHead);
      assert.equal((yield* git(["status", "--porcelain"])).trim(), "");
      assert.equal(
        (yield* git(["rev-parse", `refs/upstream-sync/${TAG}^{commit}`])).trim(),
        fixture.upstreamHead,
      );
      assert.deepStrictEqual(yield* tagsSnapshot(), tagsBefore);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("verify and finish reject unstaged tracked edits until they are staged", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = fixture.git;
      const options = { tag: TAG, cwd: fixture.cwd };

      yield* withSpawner(spawner)(prepareUpstreamSync(options));

      yield* fs.writeFileString(path.join(fixture.cwd, "fork.txt"), "fork\nunstaged edit\n");
      assert.equal((yield* git(["diff", "--name-only"])).trim(), "fork.txt");

      for (const operation of [verifyUpstreamSync, finishUpstreamSync]) {
        const error = yield* Effect.flip(withSpawner(spawner)(operation(options)));
        assert.instanceOf(error, UpstreamSyncError);
        assert.match(error.message, /Tracked working-tree changes are not staged[\s\S]*fork\.txt/);
        assert.deepStrictEqual(error.stops, [
          {
            stop: 4,
            path: "fork.txt",
            reason: "Stage or revert this path, then Re-run: fork.txt",
          },
        ]);
        assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
        assert.equal((yield* git(["rev-parse", "MERGE_HEAD"])).trim(), fixture.upstreamHead);
      }

      const emitted = yield* captureStdout(
        Effect.flip(withSpawner(spawner)(verifyUpstreamSync({ ...options, events: "jsonl" }))),
      );
      assert.deepStrictEqual(
        emitted.lines.map((line) => decodeSyncEvent(line)),
        [
          {
            _tag: "syncHalted",
            stops: [
              {
                stop: 4,
                path: "fork.txt",
                reason: "Stage or revert this path, then Re-run: fork.txt",
              },
            ],
          },
        ],
      );

      yield* git(["add", "fork.txt"]);
      const verified = yield* withSpawner(spawner)(verifyUpstreamSync(options));
      assert.equal(verified.mergeHead, fixture.upstreamHead);

      yield* withSpawner(spawner)(finishUpstreamSync(options));
      assert.equal((yield* git(["show", "HEAD:fork.txt"])).trim(), "fork\nunstaged edit");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("finish rejects staged drift after verify until the new resolution is re-verified", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = fixture.git;
      const options = { tag: TAG, cwd: fixture.cwd };
      const gitDir = (yield* git(["rev-parse", "--absolute-git-dir"])).trim();
      const recordPath = path.join(gitDir, VERIFIED_MERGE_RECORD_NAME);

      yield* withSpawner(spawner)(prepareUpstreamSync(options));
      const verified = yield* withSpawner(spawner)(verifyUpstreamSync(options));
      assert.equal(verified.mergeHead, fixture.upstreamHead);
      assert.isTrue(yield* fs.exists(recordPath));

      yield* fs.writeFileString(path.join(fixture.cwd, "fork.txt"), "fork\nrevised resolution\n");
      yield* git(["add", "fork.txt"]);
      assert.include(
        (yield* git(["diff", "--cached", "--name-only"])).trim().split(/\r?\n/),
        "fork.txt",
      );

      const driftError = yield* Effect.flip(withSpawner(spawner)(finishUpstreamSync(options)));
      assert.instanceOf(driftError, UpstreamSyncError);
      assert.match(driftError.message, /no longer matches the verified resolution/);
      assert.match(driftError.message, /staged tree changed/);
      assert.match(driftError.message, /verify --tag v1\.2\.3/);
      assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
      assert.equal((yield* git(["rev-parse", "MERGE_HEAD"])).trim(), fixture.upstreamHead);
      assert.isTrue(yield* fs.exists(recordPath));

      // Re-verifying the new resolution rewrites the record, so finish commits it.
      yield* withSpawner(spawner)(verifyUpstreamSync(options));
      yield* withSpawner(spawner)(finishUpstreamSync(options));
      // The record stays, so a repeated finish adopts the commit.
      assert.isTrue(yield* fs.exists(recordPath));

      const parents = yield* headParents(git);
      assert.deepStrictEqual(parents.slice(1), [fixture.forkHead, fixture.upstreamHead]);
      assert.equal((yield* git(["show", "HEAD:fork.txt"])).trim(), "fork\nrevised resolution");
      assert.equal((yield* git(["status", "--porcelain"])).trim(), "");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

describe("finish gate results", () => {
  const finishGates = (lines: ReadonlyArray<string>) => lines.map((line) => decodeSyncEvent(line));

  it.live(
    "emits finish-state and finish-commit passed on success, and nothing without --events",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makeRepositoryFixture({ variant: "clean" });
          const spawner = yield* localFetchSpawner(fixture);
          const options = { tag: TAG, cwd: fixture.cwd };
          yield* withSpawner(spawner)(prepareUpstreamSync(options));
          yield* withSpawner(spawner)(verifyUpstreamSync(options));

          const { lines } = yield* captureStdout(
            withSpawner(spawner)(finishUpstreamSync({ ...options, events: "jsonl" })),
          );
          assert.deepStrictEqual(finishGates(lines), [
            { _tag: "gateResult", gate: "finish-state", status: "passed" },
            { _tag: "gateResult", gate: "finish-commit", status: "passed" },
          ]);

          const second = yield* makeRepositoryFixture({ variant: "clean" });
          const secondSpawner = yield* localFetchSpawner(second);
          const secondOptions = { tag: TAG, cwd: second.cwd };
          yield* withSpawner(secondSpawner)(prepareUpstreamSync(secondOptions));
          yield* withSpawner(secondSpawner)(verifyUpstreamSync(secondOptions));
          const human = yield* captureStdout(
            withSpawner(secondSpawner)(finishUpstreamSync(secondOptions)),
          );
          assert.notMatch(human.lines.join("\n"), /Gate finish-/);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("emits finish-state failed with the drift message when the staged tree moved", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({ variant: "clean" });
        const spawner = yield* localFetchSpawner(fixture);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const options = { tag: TAG, cwd: fixture.cwd };
        yield* withSpawner(spawner)(prepareUpstreamSync(options));
        yield* withSpawner(spawner)(verifyUpstreamSync(options));
        yield* fs.writeFileString(path.join(fixture.cwd, "fork.txt"), "fork\nrevised resolution\n");
        yield* fixture.git(["add", "fork.txt"]);

        const { value: error, lines } = yield* captureStdout(
          Effect.flip(withSpawner(spawner)(finishUpstreamSync({ ...options, events: "jsonl" }))),
        );
        assert.deepStrictEqual(finishGates(lines), [
          { _tag: "gateResult", gate: "finish-state", status: "failed", detail: error.message },
        ]);
        assert.include(error.message, "staged tree changed");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("commits the merge without running any of the clone's git hooks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({ variant: "clean" });
        const spawner = yield* localFetchSpawner(fixture);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const options = { tag: TAG, cwd: fixture.cwd };
        yield* withSpawner(spawner)(prepareUpstreamSync(options));
        yield* withSpawner(spawner)(verifyUpstreamSync(options));
        const gitDir = (yield* fixture.git(["rev-parse", "--absolute-git-dir"])).trim();
        const hookNames = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"];
        yield* fs.makeDirectory(path.join(gitDir, "hooks"), { recursive: true });
        for (const name of hookNames) {
          // pre-commit would also move the tree and fail the commit.
          const body =
            name === "pre-commit" ? "echo hooked > hook.txt\ngit add hook.txt\nexit 1\n" : "";
          yield* fs.writeFileString(
            path.join(gitDir, "hooks", name),
            `#!/bin/sh\ntouch "${gitDir.replaceAll("\\", "/")}/ran-${name}"\n${body}`,
          );
          yield* fs.chmod(path.join(gitDir, "hooks", name), 0o755);
        }

        yield* withSpawner(spawner)(finishUpstreamSync(options));

        for (const name of hookNames) {
          assert.isFalse(yield* fs.exists(path.join(gitDir, `ran-${name}`)), name);
        }
        const parents = yield* headParents(fixture.git);
        assert.deepStrictEqual(parents.slice(1), [fixture.forkHead, fixture.upstreamHead]);
        assert.equal((yield* fixture.git(["status", "--porcelain"])).trim(), "");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

it.live("a non-ignored untracked file blocks verify and finish until it is removed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = fixture.git;
      const options = { tag: TAG, cwd: fixture.cwd };

      yield* withSpawner(spawner)(prepareUpstreamSync(options));
      yield* fs.writeFileString(path.join(fixture.cwd, "scratch.txt"), "scratch\n");

      for (const operation of [verifyUpstreamSync, finishUpstreamSync]) {
        const error = yield* Effect.flip(withSpawner(spawner)(operation(options)));
        assert.instanceOf(error, UpstreamSyncError);
        assert.match(
          error.message,
          /Untracked files would not be part of the merge commit[\s\S]*scratch\.txt/,
        );
        assert.deepStrictEqual(error.stops, [
          {
            stop: 4,
            path: "scratch.txt",
            reason: "Remove, stage, or ignore this path, then Re-run: scratch.txt",
          },
        ]);
        assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
        assert.equal((yield* git(["rev-parse", "MERGE_HEAD"])).trim(), fixture.upstreamHead);
      }

      const emitted = yield* captureStdout(
        Effect.flip(withSpawner(spawner)(verifyUpstreamSync({ ...options, events: "jsonl" }))),
      );
      assert.deepStrictEqual(
        emitted.lines.map((line) => decodeSyncEvent(line)),
        [
          {
            _tag: "syncHalted",
            stops: [
              {
                stop: 4,
                path: "scratch.txt",
                reason: "Remove, stage, or ignore this path, then Re-run: scratch.txt",
              },
            ],
          },
        ],
      );

      yield* fs.remove(path.join(fixture.cwd, "scratch.txt"));
      yield* withSpawner(spawner)(verifyUpstreamSync(options));
      yield* withSpawner(spawner)(finishUpstreamSync(options));

      const parents = yield* headParents(git);
      assert.deepStrictEqual(parents.slice(1), [fixture.forkHead, fixture.upstreamHead]);
      assert.equal((yield* git(["status", "--porcelain"])).trim(), "");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("prepare rejects a stale local tag missing upstream without creating a branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const git = fixture.git;

      yield* git(["fetch", fixture.upstreamLocalUrl, `refs/tags/${TAG}:refs/tags/${TAG}`]);
      yield* git(["push", fixture.upstreamLocalUrl, `:refs/tags/${TAG}`]);
      assert.equal(
        (yield* git(["rev-parse", `refs/tags/${TAG}^{commit}`])).trim(),
        fixture.upstreamHead,
      );
      assert.equal(
        (yield* git(["ls-remote", fixture.upstreamLocalUrl, `refs/tags/${TAG}`])).trim(),
        "",
      );

      const error = yield* Effect.flip(
        withSpawner(spawner)(prepareUpstreamSync({ tag: TAG, cwd: fixture.cwd })),
      );
      assert.instanceOf(error, GitCommandError);
      assert.match(error.message, /couldn't find remote ref refs\/tags\/v1\.2\.3/);
      assert.equal((yield* git(["branch", "--show-current"])).trim(), "main");
      assert.equal((yield* git(["branch", "--list", `sync/upstream-${TAG}`])).trim(), "");
      assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("prepare skips a merge when the tag is already integrated into origin main", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = fixture.git;
      const integratedTag = "v1.2.2";

      yield* git(["tag", integratedTag, `${fixture.forkHead}^`]);
      yield* git([
        "push",
        fixture.upstreamLocalUrl,
        `refs/tags/${integratedTag}:refs/tags/${integratedTag}`,
      ]);

      const prepared = yield* withSpawner(spawner)(
        prepareUpstreamSync({ tag: integratedTag, cwd: fixture.cwd }),
      );
      assert.deepStrictEqual(prepared, { branch: null });
      assert.equal((yield* git(["branch", "--show-current"])).trim(), "main");
      assert.equal((yield* git(["branch", "--list", `sync/upstream-${integratedTag}`])).trim(), "");
      assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
      assert.isFalse(yield* fs.exists(path.join(fixture.cwd, ".git", "MERGE_HEAD")));
      assert.equal((yield* git(["status", "--porcelain"])).trim(), "");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("prepare reports a real conflict and leaves it unresolved", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "conflict" });
      const spawner = yield* localFetchSpawner(fixture);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const git = fixture.git;

      const error = yield* Effect.flip(
        withSpawner(spawner)(prepareUpstreamSync({ tag: TAG, cwd: fixture.cwd })),
      );
      assert.instanceOf(error, UpstreamSyncError);
      assert.match(error.message, /resolver halted with 1 stop[\s\S]*conflict\.txt/);
      assert.equal((yield* git(["branch", "--show-current"])).trim(), `sync/upstream-${TAG}`);
      assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
      assert.equal((yield* git(["rev-parse", "MERGE_HEAD"])).trim(), fixture.upstreamHead);
      assert.equal((yield* git(["diff", "--name-only", "--diff-filter=U"])).trim(), "conflict.txt");

      const conflictText = yield* fs.readFileString(path.join(fixture.cwd, "conflict.txt"));
      assert.isTrue(conflictText.includes("<<<<<<< HEAD\n"));
      assert.isTrue(conflictText.includes("\nfork\n=======\nupstream\n"));
      assert.isTrue(conflictText.includes(`>>>>>>> refs/upstream-sync/${TAG}`));

      const result = yield* captureStdout(
        Effect.flip(
          withSpawner(spawner)(verifyUpstreamSync({ tag: TAG, cwd: fixture.cwd, events: "jsonl" })),
        ),
      );
      const expected = [
        {
          stop: 4,
          path: "conflict.txt",
          reason: "Resolve and stage this path, then Re-run: conflict.txt",
        },
      ];
      assert.deepStrictEqual(
        result.lines.map((line) => decodeSyncEvent(line)),
        [{ _tag: "syncHalted", stops: expected }],
      );
      assert.instanceOf(result.value, UpstreamSyncError);
      assert.deepStrictEqual(result.value.stops, expected);
      assert.include(result.value.detail, "conflict.txt");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "verify and finish reject an extra MERGE_HEAD parent in either order without committing",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        for (const order of ["tag-first", "extra-first"] as const) {
          const fixture = yield* makeRepositoryFixture({ variant: "clean" });
          const spawner = yield* localFetchSpawner(fixture);
          const git = fixture.git;
          const options = { tag: TAG, cwd: fixture.cwd };
          const gitDir = (yield* git(["rev-parse", "--absolute-git-dir"])).trim();
          const mergeHeadPath = path.join(gitDir, "MERGE_HEAD");
          const recordPath = path.join(gitDir, VERIFIED_MERGE_RECORD_NAME);

          yield* withSpawner(spawner)(prepareUpstreamSync(options));

          const extraParent = (yield* git(["rev-parse", `${fixture.forkHead}^`])).trim();
          const entries =
            order === "tag-first"
              ? [fixture.upstreamHead, extraParent]
              : [extraParent, fixture.upstreamHead];
          yield* fs.writeFileString(mergeHeadPath, `${entries.join("\n")}\n`);

          for (const operation of [verifyUpstreamSync, finishUpstreamSync]) {
            const error = yield* Effect.flip(withSpawner(spawner)(operation(options)));
            assert.instanceOf(error, UpstreamSyncError, order);
            assert.match(
              error.message,
              /MERGE_HEAD \([0-9a-f]+, [0-9a-f]+\) must contain exactly v1\.2\.3 \([0-9a-f]+\) and no other entries\./,
              order,
            );
            assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead, order);
            assert.isFalse(yield* fs.exists(recordPath), order);
          }

          const parents = yield* headParents(git);
          assert.equal(parents.length, 2, `${order}: HEAD must not become a merge commit`);
          const mergeHeadText = yield* fs.readFileString(mergeHeadPath);
          assert.deepStrictEqual(mergeHeadText.trim().split(/\r?\n/), entries, order);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "finish rejects a commit that gains an extra parent after verify and keeps the record",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({ variant: "clean" });
        const git = fixture.git;
        const options = { tag: TAG, cwd: fixture.cwd };
        const extraParent = (yield* git(["rev-parse", `${fixture.forkHead}^`])).trim();
        const spawner = yield* commitParentInjectingSpawner(fixture, extraParent);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const gitDir = (yield* git(["rev-parse", "--absolute-git-dir"])).trim();
        const recordPath = path.join(gitDir, VERIFIED_MERGE_RECORD_NAME);

        yield* withSpawner(spawner)(prepareUpstreamSync(options));
        const verified = yield* withSpawner(spawner)(verifyUpstreamSync(options));
        assert.equal(verified.mergeHead, fixture.upstreamHead);
        assert.isTrue(yield* fs.exists(recordPath));

        // The extra parent makes the commit an octopus merge the verified record never approved.
        const error = yield* Effect.flip(withSpawner(spawner)(finishUpstreamSync(options)));
        assert.instanceOf(error, UpstreamSyncError);
        assert.match(error.message, /is not the verified merge of v1\.2\.3/);
        assert.isTrue(yield* fs.exists(recordPath));

        const parents = yield* headParents(git);
        assert.deepStrictEqual(parents.slice(1), [
          fixture.forkHead,
          fixture.upstreamHead,
          extraParent,
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

describe("workflow gate", () => {
  const workflows: RegistryWorkflows = {
    disabled: ["release.yml"],
    allowed: ["build.yml", "ci.yml"],
  };
  const triggeredBy = (...triggers: ReadonlyArray<string>) =>
    `on:\n${triggers.map((trigger) => `  ${trigger}:\n`).join("")}jobs: {}\n`;
  const ciBefore = new Map([["ci.yml", triggeredBy("push")]]);

  const gainedReason = (file: string, trigger: string) =>
    `${file} gained the ${trigger} trigger; only moving it to workflows.disabled clears this`;

  it("halts on a new workflow on neither list and clears once it is listed", () => {
    const after = new Map([...ciBefore, ["new.yml", triggeredBy("push")]]);
    assert.deepStrictEqual(findWorkflowGateIssues({ before: ciBefore, after, workflows }), [
      { file: "new.yml", reason: "new workflow new.yml" },
    ]);
    for (const cleared of [
      { ...workflows, allowed: [...workflows.allowed, "new.yml"] },
      { ...workflows, disabled: ["new.yml", ...workflows.disabled] },
    ]) {
      assert.deepStrictEqual(
        findWorkflowGateIssues({ before: ciBefore, after, workflows: cleared }),
        [],
      );
    }
  });

  it("halts on a new risky workflow trigger until the file is disabled, ignoring comments", () => {
    const gained = new Map([["ci.yml", triggeredBy("push", "workflow_run")]]);
    assert.deepStrictEqual(findWorkflowGateIssues({ before: ciBefore, after: gained, workflows }), [
      { file: "ci.yml", reason: gainedReason("ci.yml", "workflow_run") },
    ]);
    const newTriggered = new Map([["new.yml", triggeredBy("pull_request_target")]]);
    const allowNew = { ...workflows, allowed: [...workflows.allowed, "new.yml"] };
    assert.deepStrictEqual(
      findWorkflowGateIssues({ before: new Map(), after: newTriggered, workflows: allowNew }),
      [{ file: "new.yml", reason: gainedReason("new.yml", "pull_request_target") }],
    );
    const disableCi = { disabled: ["ci.yml", "release.yml"], allowed: ["build.yml"] };
    assert.deepStrictEqual(
      findWorkflowGateIssues({ before: ciBefore, after: gained, workflows: disableCi }),
      [],
    );
    const commented = new Map([["ci.yml", `${triggeredBy("push")}# workflow_run:\n`]]);
    assert.deepStrictEqual(
      findWorkflowGateIssues({ before: ciBefore, after: commented, workflows }),
      [],
    );
  });

  it("halts on a new workflow call to a callee that is not allowed, unless the caller is disabled", () => {
    const calling = (callee: string) =>
      `${triggeredBy("push")}  call:\n    uses: ./.github/workflows/${callee}\n`;
    assert.deepStrictEqual(
      findWorkflowGateIssues({
        before: ciBefore,
        after: new Map([["ci.yml", calling("release.yml")]]),
        workflows,
      }),
      [
        {
          file: "ci.yml",
          reason: "ci.yml newly calls release.yml, which is not in workflows.allowed",
        },
      ],
    );
    assert.deepStrictEqual(
      findWorkflowGateIssues({
        before: ciBefore,
        after: new Map([["ci.yml", calling("build.yml")]]),
        workflows,
      }),
      [],
    );
    assert.deepStrictEqual(
      findWorkflowGateIssues({
        before: new Map([["release.yml", triggeredBy("push")]]),
        after: new Map([["release.yml", calling("publish.yml")]]),
        workflows,
      }),
      [],
    );
  });

  it("finds disabled workflows that the forge reports active or does not list", () => {
    const states = new Map([
      [".github/workflows/release.yml", "active"],
      [".github/workflows/old.yml", "disabled_manually"],
    ]);
    assert.deepStrictEqual(
      findActiveDisabledWorkflows(states, ["gone.yml", "old.yml", "release.yml"]),
      ["release.yml"],
    );
    assert.deepStrictEqual(
      findUnknownDisabledWorkflows(states, ["gone.yml", "old.yml", "release.yml"]),
      ["gone.yml"],
    );
  });

  it.live("prepare halts on a new upstream workflow, and verify passes once it is listed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          extraUpstreamFiles: { ".github/workflows/new.yml": triggeredBy("push") },
          workflows: { disabled: [], allowed: [] },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const options = { tag: TAG, cwd: fixture.cwd };

        const halted = yield* Effect.flip(withSpawner(spawner)(prepareUpstreamSync(options)));
        assert.instanceOf(halted, UpstreamSyncError);
        assert.include(halted.message, "new workflow new.yml");
        assert.include(halted.message, `gh workflow disable new.yml -R ${EXPECTED_REMOTES.origin}`);
        const refused = yield* Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options)));
        assert.include(refused.message, "new workflow new.yml");

        const cleared = { ...fixture.registry, workflows: { disabled: [], allowed: ["new.yml"] } };
        yield* fs.writeFileString(
          path.join(fixture.cwd, SEAM_REGISTRY_PATH),
          serializeRegistry(cleared),
        );
        yield* fixture.git(["add", SEAM_REGISTRY_PATH]);
        const verified = yield* withSpawner(spawner)(verifyUpstreamSync(options));
        assert.equal(verified.mergeHead, fixture.upstreamHead);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("dry-run reports a new upstream workflow in the report and summary", () =>
    Effect.scoped(
      Effect.gen(function* () {
        // A conflict stops the dry run before the Windows lane, which needs a full app tree.
        const fixture = yield* makeRepositoryFixture({
          variant: "conflict",
          extraUpstreamFiles: { ".github/workflows/new.yml": triggeredBy("push") },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const paths = dryRunPaths(fixture, path);

        yield* withSpawner(spawner)(
          dryRunUpstreamSync({ tag: TAG, cwd: fixture.cwd, ...paths, githubOutput: false }),
        );
        const report = yield* readReportFile(paths.reportPath);
        assert.deepEqual(report.workflowGate, ["new workflow new.yml"]);
        assert.include(yield* fs.readFileString(paths.summaryPath), "## Workflow gate (1)");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("verify halts when a disabled workflow is active on the forge", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          workflows: { disabled: ["release.yml"], allowed: [] },
          forge: { stdout: ".github/workflows/release.yml\tactive\n", stderr: "", exitCode: 0 },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const options = { tag: TAG, cwd: fixture.cwd };

        yield* withSpawner(spawner)(prepareUpstreamSync(options));
        const halted = yield* Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options)));
        assert.instanceOf(halted, UpstreamSyncError);
        assert.include(halted.message, "workflows.disabled are active");
        assert.include(
          halted.message,
          `gh workflow disable release.yml -R ${EXPECTED_REMOTES.origin}`,
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("verify passes when a workflow that is active on the forge is listed as allowed", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          workflows: { disabled: [], allowed: ["plusplus-release.yml"] },
          forge: {
            stdout: ".github/workflows/plusplus-release.yml\tactive\n",
            stderr: "",
            exitCode: 0,
          },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const options = { tag: TAG, cwd: fixture.cwd };

        yield* withSpawner(spawner)(prepareUpstreamSync(options));
        const verified = yield* withSpawner(spawner)(verifyUpstreamSync(options));
        assert.equal(verified.mergeHead, fixture.upstreamHead);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("the fork's release workflow is allowed so enabling it does not halt verify", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const registryPath = NodeURL.fileURLToPath(
        new URL("../plusplus/seams.json", import.meta.url),
      );
      const { workflows } = JSON.parse(yield* fs.readFileString(registryPath)) as {
        workflows: { disabled: ReadonlyArray<string>; allowed: ReadonlyArray<string> };
      };
      const active = new Map([[".github/workflows/plusplus-release.yml", "active"]]);
      assert.deepStrictEqual(findActiveDisabledWorkflows(active, workflows.disabled), []);
      assert.include(workflows.allowed, "plusplus-release.yml");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("verify halts with a clear message when gh has no token", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          forge: {
            stdout: "",
            stderr: "To get started with GitHub CLI, please run:  gh auth login\n",
            exitCode: 4,
          },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const options = { tag: TAG, cwd: fixture.cwd };

        yield* withSpawner(spawner)(prepareUpstreamSync(options));
        const halted = yield* Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options)));
        assert.instanceOf(halted, UpstreamSyncError);
        assert.include(halted.message, "cannot read workflow state");
        assert.include(halted.message, "Authenticate gh (gh auth login, or set GH_TOKEN)");
        assert.include(halted.message, "gh api exited with code 4");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("workflow gate user actions", () => {
  const triggered = "on:\n  push:\njobs: {}\n";

  const gateResults = (lines: ReadonlyArray<string>) =>
    lines.flatMap((line) => {
      const event = decodeSyncEvent(line);
      return event._tag === "gateResult" ? [event] : [];
    });

  const verifyGate = (
    options: Parameters<typeof verifyUpstreamSync>[0],
    spawner: Parameters<typeof withSpawner>[0],
    gate: string,
  ) =>
    captureStdout(
      Effect.flip(withSpawner(spawner)(verifyUpstreamSync({ ...options, events: "jsonl" }))),
    ).pipe(Effect.map(({ lines }) => gateResults(lines).find((event) => event.gate === gate)));

  it.live("verify's workflow gate lists every file with its instruction and a user action", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          extraUpstreamFiles: {
            ".github/workflows/alpha.yml": triggered,
            ".github/workflows/beta.yml": triggered,
          },
          workflows: { disabled: [], allowed: [] },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const options = { tag: TAG, cwd: fixture.cwd };
        yield* Effect.flip(withSpawner(spawner)(prepareUpstreamSync(options)));

        const result = yield* verifyGate(options, spawner, "workflow");
        assert.equal(result?.status, "failed");
        assert.include(result?.detail, "new workflow alpha.yml");
        assert.include(result?.detail, "new workflow beta.yml");
        assert.include(result?.detail, "Clear each in");
        assert.include(
          result?.detail,
          `gh workflow disable alpha.yml -R ${EXPECTED_REMOTES.origin}`,
        );
        assert.include(
          result?.detail,
          `gh workflow disable beta.yml -R ${EXPECTED_REMOTES.origin}`,
        );
        assert.deepStrictEqual(result?.action, { kind: "user", commands: [] });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("prepare and resolve workflow stops carry staging instructions and no commands", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          extraUpstreamFiles: { ".github/workflows/mobile-nitro-cd.yml": triggered },
          workflows: { disabled: [], allowed: [] },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const { lines } = yield* captureStdout(
          Effect.flip(
            withSpawner(spawner)(
              prepareUpstreamSync({ tag: TAG, cwd: fixture.cwd, events: "jsonl" }),
            ),
          ),
        );
        const halted = lines
          .map((line) => decodeSyncEvent(line))
          .flatMap((event) => (event._tag === "syncHalted" ? event.stops : []));
        const reason = `new workflow mobile-nitro-cd.yml. Stage the workflows.allowed or workflows.disabled edit in ${SEAM_REGISTRY_PATH}, then Re-run. For a newly disabled workflow, disable it on GitHub after the first push.`;
        assert.isTrue(reason.length <= 300);
        const expected = [
          [
            ".github/workflows/mobile-nitro-cd.yml",
            reason,
            { kind: "user", commands: [] } as const,
          ],
        ];
        assert.deepStrictEqual(
          halted.map((stop) => [stop.path, stop.reason, stop.action]),
          expected,
        );

        const resolved = yield* captureStdout(
          Effect.flip(
            withSpawner(spawner)(
              resolveUpstreamSync({ tag: TAG, cwd: fixture.cwd, events: "jsonl" }),
            ),
          ),
        );
        const resolveHalted = resolved.lines
          .map((line) => decodeSyncEvent(line))
          .flatMap((event) => (event._tag === "syncHalted" ? event.stops : []));
        assert.deepStrictEqual(
          resolveHalted.map((stop) => [stop.path, stop.reason, stop.action]),
          expected,
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("verify routes an unreadable forge to gh auth commands run in the checkout", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          forge: { stdout: "", stderr: "run: gh auth login\n", exitCode: 4 },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const path = yield* Path.Path;
        const options = { tag: TAG, cwd: fixture.cwd };
        yield* withSpawner(spawner)(prepareUpstreamSync(options));

        const result = yield* verifyGate(options, spawner, "workflow-forge");
        assert.equal(result?.status, "failed");
        assert.include(result?.detail, "or set GH_TOKEN");
        assert.deepStrictEqual(result?.action, {
          kind: "user",
          commands: ["gh auth login", "gh auth status"],
          cwd: path.resolve(fixture.cwd),
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("verify routes every active disabled workflow to its own gh disable command", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          workflows: { disabled: ["publish.yml", "release.yml"], allowed: [] },
          forge: {
            stdout:
              ".github/workflows/release.yml\tactive\n.github/workflows/publish.yml\tactive\n",
            stderr: "",
            exitCode: 0,
          },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const path = yield* Path.Path;
        const options = { tag: TAG, cwd: fixture.cwd };
        yield* withSpawner(spawner)(prepareUpstreamSync(options));

        const result = yield* verifyGate(options, spawner, "workflow-forge");
        assert.equal(result?.status, "failed");
        assert.deepStrictEqual(result?.action, {
          kind: "user",
          commands: [
            `gh workflow disable publish.yml -R ${EXPECTED_REMOTES.origin}`,
            `gh workflow disable release.yml -R ${EXPECTED_REMOTES.origin}`,
          ],
          cwd: path.resolve(fixture.cwd),
        });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("identity gate", () => {
  const LEAKING_PATH = "docs/upstream-link.md";
  const leakingFiles = {
    [LEAKING_PATH]: "Releases live at https://github.com/pingdotgg/t3code\n",
  };

  it.live("verify halts when upstream adds a file inlining the upstream repository", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          extraUpstreamFiles: leakingFiles,
        });
        const spawner = yield* localFetchSpawner(fixture);
        const options = { tag: TAG, cwd: fixture.cwd };

        yield* withSpawner(spawner)(prepareUpstreamSync(options));
        const halted = yield* Effect.flip(withSpawner(spawner)(verifyUpstreamSync(options)));
        assert.instanceOf(halted, UpstreamSyncError);
        assert.include(halted.message, "Identity gate (halt ④)");
        assert.include(halted.message, `${LEAKING_PATH}:1: [upstream-repository]`);
        assert.include(halted.message, "identityAllowList");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("verify passes once the file is on identityAllowList", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          extraUpstreamFiles: leakingFiles,
        });
        const spawner = yield* localFetchSpawner(fixture);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const options = { tag: TAG, cwd: fixture.cwd };

        yield* withSpawner(spawner)(prepareUpstreamSync(options));
        const cleared = { ...fixture.registry, identityAllowList: [LEAKING_PATH] };
        yield* fs.writeFileString(
          path.join(fixture.cwd, SEAM_REGISTRY_PATH),
          serializeRegistry(cleared),
        );
        yield* fixture.git(["add", SEAM_REGISTRY_PATH]);
        const verified = yield* withSpawner(spawner)(verifyUpstreamSync(options));
        assert.equal(verified.mergeHead, fixture.upstreamHead);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

const decodeSyncEvent = Schema.decodeUnknownSync(Schema.fromJsonString(UpstreamSyncEvent));

// Runs an effect with stdout captured; the effect's value comes back next to the printed lines.
const captureStdout = <A, E, R>(effect: Effect.Effect<A, E, R>) => {
  const lines: Array<string> = [];
  return effect.pipe(
    Effect.provideService(Console.Console, {
      ...globalThis.console,
      log: (...args: ReadonlyArray<unknown>) => {
        lines.push(args.join(" "));
      },
    }),
    Effect.map((value) => ({ value, lines })),
  );
};

const LIB_BASE = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
const LIB_FORK = LIB_BASE.replace("seven", "seven-fork");
const LIB_UPSTREAM = LIB_BASE.replace("one", "one-upstream");

const unregisteredDeltaFiles = {
  baseFiles: { "lib.ts": LIB_BASE, "lib2.ts": LIB_BASE },
  forkFiles: { "lib.ts": LIB_FORK, "lib2.ts": LIB_FORK },
  extraUpstreamFiles: { "lib.ts": LIB_UPSTREAM, "lib2.ts": LIB_UPSTREAM },
} as const;

const CALC_BASE = [
  "export function run() {",
  "  const value = compute(",
  "    1,",
  "    2,",
  "  );",
  "  return value;",
  "}",
  "",
].join("\n");
const CALC_FORK = CALC_BASE.replace("    2,\n", "    2,\n    3, // fork formatting\n");
const CALC_UPSTREAM = CALC_BASE.replace("    1,", "    10,");
const CALC_SEAMS: ReadonlyArray<Seam> = [
  {
    id: "demo.calc",
    feature: "demo",
    mechanism: "hook",
    anchor: { node: { symbol: "run", kind: "CallExpression", text: "compute(" } },
    op: { kind: "addArgument", text: "3", position: "after" },
    fingerprint: PLACEHOLDER_FINGERPRINT,
  },
];

describe("merge resolver", () => {
  it.live("replays a seamed file git merged clean and reports the seam outcome", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          baseFiles: { "calc.ts": CALC_BASE },
          forkFiles: { "calc.ts": CALC_FORK },
          extraUpstreamFiles: { "calc.ts": CALC_UPSTREAM },
          registryFiles: {
            "calc.ts": { delta: [1, 0], seams: [...CALC_SEAMS] as [Seam, ...Seam[]] },
          },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const { lines } = yield* captureStdout(
          withSpawner(spawner)(
            prepareUpstreamSync({ tag: TAG, cwd: fixture.cwd, events: "jsonl" }),
          ),
        );

        // Git merged both sides; the file holds upstream's text plus the replayed op instead.
        const expected = replaySeams({
          path: "calc.ts",
          base: CALC_BASE,
          theirs: CALC_UPSTREAM,
          seams: CALC_SEAMS,
        }).text;
        const text = yield* fs.readFileString(path.join(fixture.cwd, "calc.ts"));
        assert.equal(text, expected);
        assert.include(text, "10,");
        assert.notInclude(text, "// fork formatting");
        assert.equal((yield* fixture.git(["diff", "--name-only"])).trim(), "");
        assert.include(
          (yield* fixture.git(["diff", "--cached", "--name-only"])).split("\n"),
          "calc.ts",
        );

        const events = lines.map((line) => decodeSyncEvent(line));
        assert.isTrue(
          events.some(
            (event) =>
              event._tag === "seamOutcome" &&
              event.path === "calc.ts" &&
              event.seamId === "demo.calc",
          ),
        );
        assert.isTrue(
          events.some(
            (event) =>
              event._tag === "pathResolved" && event.path === "calc.ts" && event.class === "seamed",
          ),
        );
        assert.deepStrictEqual(events.at(-1), { _tag: "syncReady" });
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "halts 3 on an upstream path with an unregistered fork delta and leaves it unmerged",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makeRepositoryFixture({
            variant: "clean",
            ...unregisteredDeltaFiles,
          });
          const spawner = yield* localFetchSpawner(fixture);
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;

          const { value: halted, lines } = yield* captureStdout(
            Effect.flip(
              withSpawner(spawner)(
                prepareUpstreamSync({ tag: TAG, cwd: fixture.cwd, events: "jsonl" }),
              ),
            ),
          );

          assert.instanceOf(halted, UpstreamSyncError);
          assert.deepStrictEqual(
            halted.stops?.map((entry) => [entry.stop, entry.path]),
            [
              [3, "lib.ts"],
              [3, "lib2.ts"],
            ],
          );
          const last = lines.map((line) => decodeSyncEvent(line)).at(-1);
          assert.equal(last?._tag, "syncHalted");
          assert.deepStrictEqual(
            (yield* fixture.git(["diff", "--name-only", "--diff-filter=U"])).trim().split("\n"),
            ["lib.ts", "lib2.ts"],
          );
          assert.equal(
            yield* fs.readFileString(path.join(fixture.cwd, "lib.ts")),
            LIB_BASE.replace("one", "one-upstream").replace("seven", "seven-fork"),
          );
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("resolve clears a stop fixed by hand and never touches a path a person staged", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          ...unregisteredDeltaFiles,
        });
        const spawner = yield* localFetchSpawner(fixture);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const options = { tag: TAG, cwd: fixture.cwd };
        const write = (relative: string, text: string) =>
          fs.writeFileString(path.join(fixture.cwd, relative), text);

        yield* Effect.flip(withSpawner(spawner)(prepareUpstreamSync(options)));
        // A person staged their own edit of a path the resolver had already settled by rule.
        yield* write("upstream.txt", "edited by a person\n");
        yield* fixture.git(["add", "upstream.txt"]);
        const stagedBefore = (yield* fixture.git(["rev-parse", ":upstream.txt"])).trim();
        yield* write("lib.ts", "fixed by hand\n");
        yield* fixture.git(["add", "lib.ts"]);

        const { value: remaining, lines } = yield* captureStdout(
          Effect.flip(withSpawner(spawner)(resolveUpstreamSync({ ...options, events: "jsonl" }))),
        );

        assert.instanceOf(remaining, UpstreamSyncError);
        assert.deepStrictEqual(
          remaining.stops?.map((entry) => entry.path),
          ["lib2.ts"],
        );
        assert.equal((yield* fixture.git(["rev-parse", ":upstream.txt"])).trim(), stagedBefore);
        assert.equal((yield* fixture.git(["show", ":lib.ts"])).trim(), "fixed by hand");
        assert.isTrue(
          lines
            .map((line) => decodeSyncEvent(line))
            .some((event) => event._tag === "pathResolved" && event.path === "lib.ts"),
        );

        // Edited in the working tree but not staged: left alone and still a stop.
        yield* write("lib2.ts", "edited, not staged\n");
        const unstaged = yield* Effect.flip(withSpawner(spawner)(resolveUpstreamSync(options)));
        assert.match(unstaged.message, /lib2\.ts: edited in the working tree but not staged/);
        assert.equal(
          yield* fs.readFileString(path.join(fixture.cwd, "lib2.ts")),
          "edited, not staged\n",
        );

        yield* fixture.git(["add", "lib2.ts"]);
        yield* withSpawner(spawner)(resolveUpstreamSync(options));
        assert.equal((yield* fixture.git(["rev-parse", ":upstream.txt"])).trim(), stagedBefore);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("verify and finish re-key a seamed file upstream renamed and re-prove its replay", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const replayed = replaySeams({
          path: "calc.ts",
          base: CALC_BASE,
          theirs: CALC_BASE,
          seams: CALC_SEAMS,
        }).text;
        assert.isDefined(replayed);
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          baseFiles: { "calc.ts": CALC_BASE },
          forkFiles: { "calc.ts": replayed ?? "" },
          upstreamRenames: [["calc.ts", "calc2.ts"]],
          registryFiles: {
            "calc.ts": { delta: [1, 0], seams: [...CALC_SEAMS] as [Seam, ...Seam[]] },
          },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const options = { tag: TAG, cwd: fixture.cwd };

        yield* Effect.gen(function* () {
          yield* prepareUpstreamSync(options);
          yield* verifyUpstreamSync(options);
          yield* finishUpstreamSync(options);
        }).pipe(withSpawner(spawner));

        assert.equal(yield* fixture.git(["show", "HEAD:calc2.ts"]), replayed);
        const registry = yield* parseSeamRegistry(
          yield* fixture.git(["show", `HEAD:${SEAM_REGISTRY_PATH}`]),
        );
        assert.deepStrictEqual(
          Object.keys(registry.files).filter((file) => file.startsWith("calc")),
          ["calc2.ts"],
        );
        assert.equal(registry.upstreamRef, fixture.upstreamHead);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("emits one valid event per line on stdout and never file contents", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          extraUpstreamFiles: { "notes.txt": "SECRET-BODY-TEXT\n" },
        });
        const spawner = yield* localFetchSpawner(fixture);

        const { lines } = yield* captureStdout(
          withSpawner(spawner)(
            prepareUpstreamSync({ tag: TAG, cwd: fixture.cwd, events: "jsonl" }),
          ),
        );

        const events = lines.map((line) => decodeSyncEvent(line));
        assert.equal(events[0]?._tag, "syncStarted");
        assert.deepStrictEqual(events.at(-1), { _tag: "syncReady" });
        assert.isTrue(
          events.some((event) => event._tag === "pathResolved" && event.path === "notes.txt"),
        );
        assert.notInclude(lines.join("\n"), "SECRET-BODY-TEXT");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("upstream-sync dry-run helpers", () => {
  it("selects the greatest strict stable tag and rejects everything else", () => {
    assert.isUndefined(selectLatestUpstreamTag([]));
    assert.isUndefined(
      selectLatestUpstreamTag(["main", "v1.2", "v1.2.3-rc.1", "refs/tags/v1.0.0"]),
    );
    assert.equal(selectLatestUpstreamTag(["v1.2.3", "v1.2.10", "v1.10.0", "v0.9.9"]), "v1.10.0");
    assert.equal(selectLatestUpstreamTag(["v2.0.0", "v10.0.0", "v9.9.9"]), "v10.0.0");
    // Prereleases, fork tags, malformed names, option-like values, and embedded
    // newlines never win; only strict vX.Y.Z survives.
    assert.equal(
      selectLatestUpstreamTag([
        "v1.0.0",
        "v2.0.0-rc.1",
        "v2.0.0-fork.1",
        "v02.0.0",
        "-v3.0.0",
        "v3.0.0\nv9.9.9",
        "latest",
      ]),
      "v1.0.0",
    );
    // BigInt components: beyond safe integers the numerically greatest still wins.
    assert.equal(
      selectLatestUpstreamTag(["v9007199254740993.0.0", "v1.0.0"]),
      "v9007199254740993.0.0",
    );
  });

  it("groups conflict stages by path from ls-files -u -s -z output", () => {
    const output = [
      "100644 1111111111111111111111111111111111111111 1\tconflict.txt",
      "100644 2222222222222222222222222222222222222222 2\tconflict.txt",
      "100644 3333333333333333333333333333333333333333 3\tconflict.txt",
      "100644 1111111111111111111111111111111111111111 1\tother.txt",
      "100644 3333333333333333333333333333333333333333 3\tother.txt",
      "",
    ].join("\0");
    assert.deepStrictEqual(parseConflictStages(["conflict.txt", "other.txt"], output), [
      { path: "conflict.txt", stages: [1, 2, 3] },
      { path: "other.txt", stages: [1, 3] },
    ]);
    assert.deepStrictEqual(parseConflictStages(["absent.txt"], output), [
      { path: "absent.txt", stages: [] },
    ]);
  });

  it("renders the impact per feature and escapes unusual paths in the summary", () => {
    const paths = Array.from({ length: 205 }, (_, index) => `pkg/${index}.ts`);
    const impact: ImpactReport = {
      upstreamRef: "a".repeat(40),
      targetRef: "u".repeat(40),
      features: [
        {
          feature: "demo",
          title: "Demo",
          issue: 1,
          seams: [
            {
              id: "demo.hook",
              path: "app.ts",
              mechanism: "hook",
              state: "changed",
              conflict: true,
              diff: "@@ -1 +1 @@\n-old\n+new ```\n",
            },
            {
              id: "demo.other",
              path: "other|odd`.ts",
              mechanism: "mount",
              state: "same",
              conflict: false,
              diff: null,
            },
          ],
          siblings: [],
        },
      ],
      legacyTouched: paths.map((path) => ({ path, conflict: false })),
      unregisteredConflicts: [{ path: 'weird "path"\t.ts', hunks: 2 }],
      unregisteredDeltas: [],
    };
    const report: DryRunReport = {
      schemaVersion: 4,
      requestedTag: "latest",
      tag: "v1.2.3",
      baseSha: "b".repeat(40),
      mergeBaseSha: "m".repeat(40),
      upstreamSha: "u".repeat(40),
      mergeCommit: null,
      tree: null,
      status: "conflict",
      incomingPaths: ['weird "path"\t.ts', ...paths],
      impact,
      conflicts: [{ path: 'weird "path"\t.ts', stages: [1, 2, 3] }],
      seamRefreshProblems: [],
      windowsPackages: [],
      legacyEntries: { before: 291, after: 288 },
    };
    const summary = renderDryRunSummary(report, null);
    assert.include(summary, "## ++ impact");
    assert.include(summary, "### demo: Demo (#1)");
    assert.include(summary, "| `demo.hook` | `app.ts` | hook | changed | conflict |");
    assert.include(summary, "| `demo.other` | `other odd .ts` | mount | same | - |");
    assert.include(summary, "Adapt the ++ change, or drop it if upstream now does the same.");
    // The diff fence outgrows backticks inside the diff, so it cannot be closed early.
    assert.include(summary, "````diff\n@@ -1 +1 @@");
    // The unusual path only appears JSON-escaped, never raw.
    assert.include(summary, JSON.stringify('weird "path"\t.ts'));
    assert.isFalse(summary.includes('weird "path"\t.ts\n'));
    // A 205-entry list shows 200 and names the remainder.
    assert.include(summary, "and 5 more");
    assert.include(summary, "Legacy files upstream touches (205)");
    assert.include(summary, "- Legacy entries: 291 -> 288 (-3)");
    assert.include(
      renderDryRunSummary({ ...report, legacyEntries: { before: 291, after: 291 } }, null),
      "- Legacy entries: 291 -> 291 (unchanged)",
    );
    assert.include(summary, "Unregistered conflicts (1)");
    assert.include(summary, "prepare --tag v1.2.3");
    assert.include(renderDryRunSummary({ ...report, impact: null }, null), "(not computed)");
  });
});

describe("resolveDryRunOutcome", () => {
  const lane = (result: string, verification: string | null = null) => ({ result, verification });
  const input = (overrides: Partial<DryRunOutcomeInput> = {}): DryRunOutcomeInput => ({
    mergeStatus: "clean",
    mergeResult: "success",
    reportPresent: true,
    linux: lane("success", "passed"),
    windows: lane("success", "passed"),
    ...overrides,
  });

  it("passes a clean merge that verifies on both lanes", () => {
    const outcome = resolveDryRunOutcome(input());
    assert.equal(outcome.outcome, "passed");
    assert.isTrue(outcome.success);
    assert.deepEqual(outcome.lanes, { linux: "passed", windows: "passed" });
    assert.deepEqual(outcome.problems, []);
  });

  it("succeeds on already integrated with both lanes skipped", () => {
    const outcome = resolveDryRunOutcome(
      input({
        mergeStatus: "already_integrated",
        linux: lane("skipped"),
        windows: lane("skipped"),
      }),
    );
    assert.equal(outcome.outcome, "already_integrated");
    assert.isTrue(outcome.success);
    assert.deepEqual(outcome.problems, []);
  });

  it("reports a conflict as a finding without running lanes", () => {
    const outcome = resolveDryRunOutcome(
      input({
        mergeStatus: "conflict",
        mergeResult: "success",
        linux: lane("skipped"),
        windows: lane("skipped"),
      }),
    );
    assert.equal(outcome.outcome, "conflict");
    assert.isTrue(outcome.success);
    assert.deepEqual(outcome.problems, []);
    // The merge job only fails when the report cannot be computed.
    const failedMerge = resolveDryRunOutcome(
      input({
        mergeStatus: "conflict",
        mergeResult: "failure",
        linux: lane("skipped"),
        windows: lane("skipped"),
      }),
    );
    assert.equal(failedMerge.outcome, "error");
    assert.isFalse(failedMerge.success);
  });

  it("reports a merge integrity failure distinctly from a conflict", () => {
    const outcome = resolveDryRunOutcome(
      input({
        mergeStatus: "merge_verification_failed",
        mergeResult: "success",
        linux: lane("skipped"),
        windows: lane("skipped"),
      }),
    );
    assert.equal(outcome.outcome, "merge_verification_failed");
    assert.isTrue(outcome.success);
  });

  it("reads a lane verification failure from a continue-on-error success", () => {
    const outcome = resolveDryRunOutcome(
      input({ windows: lane("success", "verification_failed") }),
    );
    assert.equal(outcome.outcome, "verification_failed");
    assert.isTrue(outcome.success);
    assert.deepEqual(outcome.lanes, { linux: "passed", windows: "verification_failed" });
    const failedJob = resolveDryRunOutcome(
      input({ windows: lane("failure", "verification_failed") }),
    );
    assert.equal(failedJob.outcome, "verification_failed");
    assert.isTrue(failedJob.success);
  });

  it("fails closed when a successful lane has no usable verification result", () => {
    for (const verification of [null, "error", "surprise"]) {
      const outcome = resolveDryRunOutcome(input({ linux: lane("success", verification) }));
      assert.equal(outcome.outcome, "error", String(verification));
      assert.isFalse(outcome.success, String(verification));
    }
  });

  it("outranks a lane verification failure with an infrastructure error on the other lane", () => {
    const outcome = resolveDryRunOutcome(
      input({
        linux: lane("failure", "verification_failed"),
        windows: lane("failure", "error"),
      }),
    );
    assert.equal(outcome.outcome, "error");
    assert.isFalse(outcome.success);
    // Both lane states are preserved even though the overall outcome is error.
    assert.deepEqual(outcome.lanes, { linux: "verification_failed", windows: "error" });
  });

  it("fails closed on cancellation", () => {
    for (const mergeResult of ["cancelled", ""]) {
      const outcome = resolveDryRunOutcome(input({ mergeResult }));
      assert.equal(outcome.outcome, "error", mergeResult);
      assert.isFalse(outcome.success, mergeResult);
    }
    const cancelledLane = resolveDryRunOutcome(input({ linux: lane("cancelled") }));
    assert.equal(cancelledLane.outcome, "error");
    assert.equal(cancelledLane.lanes.linux, "error");
  });

  it("fails closed on missing or unexpected merge outputs", () => {
    for (const mergeStatus of [null, "", "surprise"]) {
      const outcome = resolveDryRunOutcome(input({ mergeStatus }));
      assert.equal(outcome.outcome, "error", JSON.stringify(mergeStatus));
      assert.isFalse(outcome.success, JSON.stringify(mergeStatus));
    }
  });

  it("fails closed when the diagnostics report is missing", () => {
    const outcome = resolveDryRunOutcome(input({ reportPresent: false }));
    assert.equal(outcome.outcome, "error");
    assert.isFalse(outcome.success);
  });

  it("fails closed when a clean merge skips a lane or a lane fails without a result", () => {
    const skipped = resolveDryRunOutcome(input({ linux: lane("skipped") }));
    assert.equal(skipped.outcome, "error");
    const noVerification = resolveDryRunOutcome(input({ windows: lane("failure", null) }));
    assert.equal(noVerification.outcome, "error");
    assert.equal(noVerification.lanes.windows, "error");
  });

  it("fails closed when a lane runs despite an already integrated tag", () => {
    const outcome = resolveDryRunOutcome(
      input({ mergeStatus: "already_integrated", linux: lane("success", "passed") }),
    );
    assert.equal(outcome.outcome, "error");
    assert.isFalse(outcome.success);
  });
});

it.live("dry-run merges on a detached ref and mutates no branch, tag, or remote", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({
        variant: "clean",
        extraUpstreamFiles: {
          "AGENTS.md": "fork governance\n",
          ".agents/we ird's path.txt": "odd name\n",
          "packages/shared/src/promptLinks.ts": "export const promptLinks = [];\n",
          "scripts/dry-run-tool.txt": "tool\n",
        },
        upstreamRenames: [["README.md", "docs/README.md"]],
        registryFiles: { "retired.txt": { delta: [1, 0], legacy: true } },
      });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const git = fixture.git;
      const paths = dryRunPaths(fixture, path);
      // A same-named fork tag must survive the upstream fetch into the namespace.
      yield* git(["tag", TAG, fixture.forkHead]);
      const refsBefore = yield* localRefsSnapshot(git);
      const originRefsBefore = (yield* git(["ls-remote", fixture.originLocalUrl])).trim();
      const mergeBase = (yield* git(["rev-parse", `${fixture.forkHead}^`])).trim();
      const githubOutputPath = path.join(fixture.root, "github-output.txt");

      const report = yield* withSpawner(spawner)(
        dryRunUpstreamSync({
          tag: TAG,
          cwd: fixture.cwd,
          ...paths,
          githubOutput: true,
          windowsPackages: ["scripts"],
        }),
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { GITHUB_OUTPUT: githubOutputPath } }),
          ),
        ),
      );

      assert.equal(report.schemaVersion, 4);
      assert.equal(report.status, "clean");
      assert.deepEqual(report.seamRefreshProblems, []);
      assert.deepEqual(report.legacyEntries, { before: 1, after: 0 });
      assert.equal(report.requestedTag, TAG);
      assert.equal(report.tag, TAG);
      assert.equal(report.baseSha, fixture.forkHead);
      assert.equal(report.mergeBaseSha, mergeBase);
      assert.equal(report.upstreamSha, fixture.upstreamHead);
      assert.isNotNull(report.mergeCommit);
      assert.isNotNull(report.tree);

      // Exactly two parents, base then upstream, and the recorded tree matches HEAD.
      const parents = yield* headParents(git);
      assert.deepEqual(parents.slice(1), [fixture.forkHead, fixture.upstreamHead]);
      assert.equal(parents[0], report.mergeCommit);
      assert.equal((yield* git(["rev-parse", "--verify", "HEAD^{tree}"])).trim(), report.tree);

      // Detached: no branch checked out, no sync branch, no ref or remote mutation.
      assert.equal((yield* git(["branch", "--show-current"])).trim(), "");
      assert.equal((yield* git(["branch", "--list", `sync/upstream-${TAG}`])).trim(), "");
      assert.deepEqual(yield* localRefsSnapshot(git), refsBefore);
      // The same-named fork tag still points at the fork commit, not upstream.
      assert.equal(
        (yield* git(["rev-parse", `refs/tags/${TAG}^{commit}`])).trim(),
        fixture.forkHead,
      );
      assert.equal((yield* git(["ls-remote", fixture.originLocalUrl])).trim(), originRefsBefore);
      assert.equal((yield* git(["remote", "get-url", "origin"])).trim(), ORIGIN_REMOTE);
      assert.equal((yield* git(["remote", "get-url", "upstream"])).trim(), UPSTREAM_URL);
      assert.equal((yield* git(["status", "--porcelain"])).trim(), "");
      assert.equal((yield* git(["show", "HEAD:upstream.txt"])).trim(), "upstream");
      assert.equal((yield* git(["show", "HEAD:fork.txt"])).trim(), "fork");

      // A no-rename diff lists both sides of the rename, and the fork-only file
      // is not reported as deleted.
      assert.deepEqual([...report.incomingPaths].sort(), [
        ".agents/we ird's path.txt",
        "AGENTS.md",
        "README.md",
        "docs/README.md",
        "packages/shared/src/promptLinks.ts",
        "scripts/dry-run-tool.txt",
        "upstream.txt",
      ]);
      assert.deepEqual(report.impact, {
        upstreamRef: fixture.baseHead,
        targetRef: fixture.upstreamHead,
        features: [
          {
            feature: "demo",
            title: "Demo",
            issue: 1,
            seams: [
              {
                id: "demo.hook",
                path: "app.ts",
                mechanism: "hook",
                state: "same",
                conflict: false,
                diff: null,
              },
            ],
            siblings: [],
          },
        ],
        legacyTouched: [],
        unregisteredConflicts: [],
        unregisteredDeltas: [],
      });
      assert.deepEqual(report.conflicts, []);
      assert.deepEqual(report.resolver?.stops, []);
      assert.isTrue(
        report.resolver?.paths.some(
          (entry) => entry.path === "upstream.txt" && entry.class === "new-upstream",
        ),
      );
      assert.deepEqual(report.windowsPackages, ["scripts"]);

      // The JSON report round-trips through the versioned schema, the summary
      // escapes unusual paths, and GITHUB_OUTPUT carries the lane inputs.
      const persisted = yield* readReportFile(paths.reportPath);
      assert.deepEqual(persisted, report);
      const summary = yield* fs.readFileString(paths.summaryPath);
      assert.include(summary, "## ++ impact");
      assert.include(summary, "### demo: Demo (#1)");
      assert.include(summary, "**clean**");
      const output = yield* fs.readFileString(githubOutputPath);
      assert.include(output, "status=clean\n");
      assert.include(output, `tag=${TAG}\n`);
      assert.include(output, `base_sha=${fixture.forkHead}\n`);
      assert.include(output, "windows_packages=scripts\n");
      assert.include(output, `merge_tree=${report.tree}\n`);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("dry-run verifies a nightly merge on the default base without touching the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const git = fixture.git;
      const paths = dryRunPaths(fixture, path);
      const seed = path.join(fixture.root, "seed");
      yield* runGit(seed, ["tag", NIGHTLY_TAG, fixture.upstreamHead], fixture.env);
      yield* runGit(
        seed,
        ["push", fixture.upstreamLocalUrl, `refs/tags/${NIGHTLY_TAG}`],
        fixture.env,
      );

      const refsBefore = yield* localRefsSnapshot(git);
      const originRefsBefore = yield* git(["ls-remote", fixture.originLocalUrl]);
      const upstreamRefsBefore = yield* git(["ls-remote", fixture.upstreamLocalUrl]);
      const report = yield* withSpawner(spawner)(
        dryRunUpstreamSync({
          tag: NIGHTLY_TAG,
          cwd: fixture.cwd,
          ...paths,
          githubOutput: false,
          windowsPackages: [],
        }),
      );

      assert.equal(report.status, "clean");
      assert.equal(report.requestedTag, NIGHTLY_TAG);
      assert.equal(report.tag, NIGHTLY_TAG);
      assert.equal(report.baseSha, fixture.forkHead);
      assert.equal(report.upstreamSha, fixture.upstreamHead);
      assert.isNotNull(report.mergeCommit);
      assert.isNotNull(report.tree);
      assert.deepEqual(yield* localRefsSnapshot(git), refsBefore);
      assert.equal(yield* git(["ls-remote", fixture.originLocalUrl]), originRefsBefore);
      assert.equal(yield* git(["ls-remote", fixture.upstreamLocalUrl]), upstreamRefsBefore);
      assert.equal((yield* git(["tag", "--list", NIGHTLY_TAG])).trim(), "");
      assert.equal((yield* git(["branch", "--show-current"])).trim(), "");
      assert.deepEqual(yield* readReportFile(paths.reportPath), report);

      yield* git(["checkout", "--detach", fixture.forkHead]);
      const replayed = yield* withSpawner(spawner)(
        replayDryRun({
          tag: NIGHTLY_TAG,
          cwd: fixture.cwd,
          baseSha: fixture.forkHead,
          upstreamSha: fixture.upstreamHead,
          expectedTree: report.tree ?? "",
        }),
      );
      assert.equal(replayed.tree, report.tree);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("dry-run stacks the merge onto a custom base ref", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const git = fixture.git;
      const paths = dryRunPaths(fixture, path);

      const optionLikeBaseError = yield* Effect.flip(
        withSpawner(spawner)(
          dryRunUpstreamSync({
            tag: TAG,
            cwd: fixture.cwd,
            baseRef: "--upload-pack=unexpected",
            ...paths,
            githubOutput: false,
            windowsPackages: [],
          }),
        ),
      );
      assert.instanceOf(optionLikeBaseError, UpstreamSyncError);
      assert.match(optionLikeBaseError.message, /base ref must not start/);
      assert.equal((yield* git(["branch", "--show-current"])).trim(), "main");
      assert.isNull((yield* readReportFile(paths.reportPath)).baseSha);

      yield* git(["switch", "-c", "stack"]);
      yield* fs.writeFileString(path.join(fixture.cwd, "stack.txt"), "stack\n");
      yield* git(["add", "stack.txt"]);
      yield* git(["commit", "-m", "stack change"]);
      const stackHead = (yield* git(["rev-parse", "HEAD"])).trim();
      yield* git(["switch", "main"]);
      const refsBefore = yield* localRefsSnapshot(git);

      const report = yield* withSpawner(spawner)(
        dryRunUpstreamSync({
          tag: TAG,
          cwd: fixture.cwd,
          baseRef: "stack",
          ...paths,
          githubOutput: false,
          windowsPackages: [],
        }),
      );
      assert.equal(report.status, "clean");
      assert.equal(report.baseSha, stackHead);
      assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), report.mergeCommit);
      assert.equal((yield* git(["show", "HEAD:stack.txt"])).trim(), "stack");
      assert.deepEqual(yield* localRefsSnapshot(git), refsBefore);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("dry-run reports a real conflict with stages and commits nothing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "conflict" });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const git = fixture.git;
      const paths = dryRunPaths(fixture, path);
      const refsBefore = yield* localRefsSnapshot(git);

      // Report-only: a conflict is a finding, so the run itself succeeds.
      const returned = yield* withSpawner(spawner)(
        dryRunUpstreamSync({ tag: TAG, cwd: fixture.cwd, ...paths, githubOutput: false }),
      );

      const report = yield* readReportFile(paths.reportPath);
      assert.deepEqual(returned, report);
      assert.equal(report.schemaVersion, 4);
      assert.equal(report.status, "conflict");
      assert.deepEqual(report.conflicts, [{ path: "conflict.txt", stages: [1, 2, 3] }]);
      assert.deepEqual(report.resolver?.stops, [
        { stop: 3, path: "conflict.txt", reason: "legacy fork delta" },
      ]);
      assert.deepEqual(report.incomingPaths, ["conflict.txt"]);
      assert.deepEqual(report.impact?.legacyTouched, [{ path: "conflict.txt", conflict: true }]);
      assert.deepEqual(report.impact?.unregisteredConflicts, []);
      assert.deepEqual(report.impact?.features[0]?.seams[0], {
        id: "demo.hook",
        path: "app.ts",
        mechanism: "hook",
        state: "same",
        conflict: false,
        diff: null,
      });
      assert.isNull(report.mergeCommit);
      assert.isNull(report.tree);
      // No merge commit was created and no ref moved.
      assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
      assert.equal((yield* headParents(git)).length, 2);
      assert.deepEqual(yield* localRefsSnapshot(git), refsBefore);
      const summary = yield* fs.readFileString(paths.summaryPath);
      assert.include(summary, `node scripts/upstream-sync.ts prepare --tag ${TAG}`);
      assert.include(summary, '"conflict.txt" (stages 1, 2, 3)');
      assert.include(summary, "## Merge resolver (1 paths, 1 stops)");
      assert.include(summary, "Legacy files upstream touches (1)");
      assert.include(summary, '- "conflict.txt" (conflict)');
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("dry-run records a registry refresh failure and still commits the clean merge", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Upstream never touches x.ts, so the resolver has no stop, but the refresh finds its fork delta.
      const fixture = yield* makeRepositoryFixture({
        variant: "clean",
        baseFiles: { "x.ts": LIB_BASE },
        forkFiles: { "x.ts": LIB_FORK },
      });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const paths = dryRunPaths(fixture, path);
      const githubOutputPath = path.join(fixture.root, "github-output.txt");

      const returned = yield* withSpawner(spawner)(
        dryRunUpstreamSync({
          tag: TAG,
          cwd: fixture.cwd,
          ...paths,
          githubOutput: true,
          windowsPackages: [],
        }),
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: { GITHUB_OUTPUT: githubOutputPath } }),
          ),
        ),
      );

      // Not merge_verification_failed: the Linux and Windows lanes still need to run.
      assert.equal(returned.status, "clean");
      assert.isNotNull(returned.mergeCommit);
      // The real sync stages the refresh this merge lacks, so the report pins no tree.
      assert.isNull(returned.tree);
      assert.lengthOf(returned.seamRefreshProblems, 1);
      assert.match(returned.seamRefreshProblems[0] ?? "", /unregistered fork delta: x\.ts/);
      assert.isUndefined(returned.legacyEntries);

      // The lanes still get every replay input, and the merge replays to the same tree.
      const mergeTree = (yield* fixture.git(["rev-parse", "--verify", "HEAD^{tree}"])).trim();
      const output = yield* fs.readFileString(githubOutputPath);
      assert.include(output, "status=clean\n");
      assert.include(output, `tag=${TAG}\n`);
      assert.include(output, `base_sha=${fixture.forkHead}\n`);
      assert.include(output, `upstream_sha=${fixture.upstreamHead}\n`);
      assert.include(output, `merge_tree=${mergeTree}\n`);
      yield* fixture.git(["checkout", "--detach", fixture.forkHead]);
      const replayed = yield* withSpawner(spawner)(
        replayDryRun({
          tag: TAG,
          cwd: fixture.cwd,
          baseSha: fixture.forkHead,
          upstreamSha: fixture.upstreamHead,
          expectedTree: mergeTree,
        }),
      );
      assert.equal(replayed.tree, mergeTree);
      assert.deepEqual(yield* readReportFile(paths.reportPath), returned);
      const summary = yield* fs.readFileString(paths.summaryPath);
      assert.include(summary, "## Seam registry refresh (1)");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("dry-run distinguishes a conflict-marker clean merge from a real conflict", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Upstream adds a file that already contains conflict markers, so the merge
      // is clean but integrity verification must reject it.
      const fixture = yield* makeRepositoryFixture({
        variant: "clean",
        extraUpstreamFiles: {
          "docs/marker.md": "before\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> v1.2.3\nafter\n",
        },
      });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const git = fixture.git;
      const paths = dryRunPaths(fixture, path);

      const returned = yield* withSpawner(spawner)(
        dryRunUpstreamSync({ tag: TAG, cwd: fixture.cwd, ...paths, githubOutput: false }),
      );
      assert.equal(returned.status, "merge_verification_failed");
      const fs = yield* FileSystem.FileSystem;
      assert.match(yield* fs.readFileString(paths.summaryPath), /failed integrity verification/);

      const report = yield* readReportFile(paths.reportPath);
      assert.equal(report.status, "merge_verification_failed");
      // Distinct from a conflict: no unmerged paths and no downstream verification.
      assert.deepEqual(report.conflicts, []);
      assert.isNull(report.mergeCommit);
      assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("dry-run reports a seam refresh failure inside merge verification", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({
        variant: "clean",
        forkSyncHistoryText: "not json\n",
      });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const paths = dryRunPaths(fixture, path);

      const returned = yield* withSpawner(spawner)(
        dryRunUpstreamSync({ tag: TAG, cwd: fixture.cwd, ...paths, githubOutput: false }),
      );
      assert.equal(returned.status, "merge_verification_failed");
      assert.isNull(returned.mergeCommit);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("buildImpactReport reports every state, conflicts with hunks, and the registry gaps", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({
        variant: "conflict",
        extraUpstreamFiles: {
          "extra-upstream.txt": "x\n",
          "app.ts": APP_BASE.replace("return a + b + c;", "return a * b * c;").replace(
            "return 2;",
            "return 3;",
          ),
        },
        upstreamRenames: [["README.md", "docs/README.md"]],
      });
      yield* fixture.git([
        "fetch",
        fixture.upstreamLocalUrl,
        `refs/tags/${TAG}:refs/upstream-sync/${TAG}`,
      ]);
      const seam = (id: string, mechanism: "hook" | "generated", anchor: SeamAnchor) => ({
        id,
        feature: id.split(".")[0] ?? "",
        mechanism,
        anchor,
        fingerprint: PLACEHOLDER_FINGERPRINT,
      });
      const registry: SeamRegistry = {
        version: 1,
        upstreamRef: fixture.baseHead,
        features: { demo: { title: "Demo", issue: 1 }, extra: { title: "Extra" } },
        files: {
          "README.md": {
            delta: [0, 1],
            seams: [seam("extra.readme", "generated", { file: true })],
          },
          "app.ts": {
            delta: [1, 1],
            seams: [
              seam("demo.hook", "hook", { symbol: "hooked" }),
              seam("demo.other", "hook", { symbol: "other" }),
              seam("extra.gone", "hook", { symbol: "nonexistent" }),
              seam("extra.vague", "hook", { text: "return" }),
            ],
          },
          "extra-upstream.txt": { delta: [1, 0], legacy: true },
        },
        siblings: [
          {
            feature: "extra",
            upstream: "conflict.txt",
            plusplus: "plusplus/docs/conflict.md",
            fingerprint: PLACEHOLDER_FINGERPRINT,
          },
        ],
      };

      const report = yield* buildImpactReport({
        cwd: fixture.cwd,
        registry,
        forkSha: fixture.forkHead,
        targetSha: fixture.upstreamHead,
      });

      assert.equal(report.upstreamRef, fixture.baseHead);
      assert.equal(report.targetRef, fixture.upstreamHead);
      assert.deepEqual(
        report.features.map((feature) => [feature.feature, feature.title, feature.issue]),
        [
          ["demo", "Demo", 1],
          ["extra", "Extra", null],
        ],
      );
      const states = Object.fromEntries(
        report.features.flatMap((feature) =>
          feature.seams.map((entry) => [entry.id, [entry.state, entry.conflict]] as const),
        ),
      );
      // The conflict flag is per path: every seam in a conflicted file carries it.
      assert.deepEqual(states, {
        "demo.hook": ["changed", true],
        "demo.other": ["changed", true],
        "extra.readme": ["file-deleted", false],
        "extra.gone": ["missing", true],
        "extra.vague": ["ambiguous", true],
      });
      // Upstream's diff of the region, with the change shown and capped.
      const hook = report.features[0]?.seams[0];
      assert.include(hook?.diff ?? "", "-  return a + b + c;");
      assert.include(hook?.diff ?? "", "+  return a * b * c;");
      assert.isNull(report.features[1]?.seams[0]?.diff);
      const sibling = report.features[1]?.siblings[0];
      assert.deepEqual(sibling && [sibling.state, sibling.conflict], ["changed", true]);

      assert.deepEqual(report.legacyTouched, [{ path: "extra-upstream.txt", conflict: false }]);
      assert.deepEqual(report.unregisteredConflicts, [{ path: "conflict.txt", hunks: 1 }]);
      assert.deepEqual(report.unregisteredDeltas, ["conflict.txt"]);

      const rendered = renderImpactReport(report).join("\n");
      assert.include(rendered, "### demo: Demo (#1)");
      assert.include(rendered, "### extra: Extra");
      assert.include(rendered, "| `demo.hook` | `app.ts` | hook | changed | conflict |");
      assert.include(rendered, "| `extra.readme` | `README.md` | generated | file-deleted | - |");
      assert.include(
        rendered,
        "<details><summary>demo.hook: upstream changed this region</summary>",
      );
      assert.include(rendered, "Adapt the ++ change, or drop it if upstream now does the same.");
      assert.include(rendered, "Unregistered conflicts (1)");
      assert.include(rendered, '- "conflict.txt" (1 hunks)');
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("dry-run maps a non-conflict merge failure to an infrastructure error", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* mergeBreakingSpawner(fixture);
      const path = yield* Path.Path;
      const git = fixture.git;
      const paths = dryRunPaths(fixture, path);

      const error = yield* Effect.flip(
        withSpawner(spawner)(
          dryRunUpstreamSync({ tag: TAG, cwd: fixture.cwd, ...paths, githubOutput: false }),
        ),
      );
      assert.instanceOf(error, GitCommandError);

      const report = yield* readReportFile(paths.reportPath);
      assert.equal(report.status, "error");
      assert.deepEqual(report.conflicts, []);
      assert.isNull(report.mergeCommit);
      assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("dry-run reports an already integrated tag without merging", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const git = fixture.git;
      const integratedTag = "v1.2.2";
      yield* git(["tag", integratedTag, `${fixture.forkHead}^`]);
      yield* git([
        "push",
        fixture.upstreamLocalUrl,
        `refs/tags/${integratedTag}:refs/tags/${integratedTag}`,
      ]);
      const refsBefore = yield* localRefsSnapshot(git);
      const paths = dryRunPaths(fixture, path);

      const report = yield* withSpawner(spawner)(
        dryRunUpstreamSync({ tag: integratedTag, cwd: fixture.cwd, ...paths, githubOutput: false }),
      );

      assert.equal(report.status, "already_integrated");
      assert.equal(report.tag, integratedTag);
      assert.equal(report.upstreamSha, (yield* git(["rev-parse", `${fixture.forkHead}^`])).trim());
      assert.isNull(report.mergeCommit);
      assert.isNull(report.tree);
      assert.deepEqual(report.incomingPaths, []);
      assert.deepEqual(report.windowsPackages, []);
      // HEAD is the detached base; nothing merged and no ref moved.
      assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), fixture.forkHead);
      assert.equal((yield* headParents(git)).length, 2);
      assert.deepEqual(yield* localRefsSnapshot(git), refsBefore);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("dry-run rejects an invalid tag and a manual run never falls back to latest", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const git = fixture.git;

      for (const tag of [
        "1.2.3",
        "v1.2",
        "v1.2.3-rc.1",
        "v1.2.3-nightly.20260229.1",
        "v1.2.3-nightly.20261108.04380",
        "refs/tags/v1.2.3",
        "-v1.2.3",
        "v1.2.3\nv9.9.9",
        "main",
      ]) {
        const paths = dryRunPaths(fixture, path);
        const error = yield* Effect.flip(
          withSpawner(spawner)(
            dryRunUpstreamSync({ tag, cwd: fixture.cwd, ...paths, githubOutput: false }),
          ),
        );
        assert.instanceOf(error, UpstreamSyncError, tag);
        assert.match(error.message, /Invalid upstream tag/, tag);
        const report = yield* readReportFile(paths.reportPath);
        assert.equal(report.status, "error", tag);
        assert.equal(report.requestedTag, tag, tag);
        assert.isNull(report.baseSha, tag);
      }

      // Validation precedes repository mutation, so the branch was never detached.
      assert.equal((yield* git(["branch", "--show-current"])).trim(), "main");

      // A missing upstream tag is an error; a manual tag never falls back to latest.
      const paths = dryRunPaths(fixture, path);
      const missing = yield* Effect.flip(
        withSpawner(spawner)(
          dryRunUpstreamSync({ tag: "v9.9.9", cwd: fixture.cwd, ...paths, githubOutput: false }),
        ),
      );
      assert.instanceOf(missing, GitCommandError);
      assert.match(missing.message, /couldn't find remote ref/);
      const missingReport = yield* readReportFile(paths.reportPath);
      assert.equal(missingReport.status, "error");
      assert.equal(missingReport.tag, "v9.9.9");
      assert.isNull(missingReport.upstreamSha);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("scheduled dry-run selects the latest annotated stable tag", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const git = fixture.git;
      // v1.10.0 is annotated and numerically greater than v1.2.3 and v1.9.0. The
      // seed repository owns the upstream objects, so publish the tags from there.
      const seed = path.join(fixture.root, "seed");
      yield* runGit(
        seed,
        ["tag", "-a", "v1.10.0", "-m", "annotated", fixture.upstreamHead],
        fixture.env,
      );
      yield* runGit(
        seed,
        ["push", fixture.upstreamLocalUrl, "refs/tags/v1.10.0:refs/tags/v1.10.0"],
        fixture.env,
      );
      yield* runGit(seed, ["tag", "v1.9.0", fixture.upstreamHead], fixture.env);
      yield* runGit(
        seed,
        ["push", fixture.upstreamLocalUrl, "refs/tags/v1.9.0:refs/tags/v1.9.0"],
        fixture.env,
      );
      const paths = dryRunPaths(fixture, path);

      const report = yield* withSpawner(spawner)(
        dryRunUpstreamSync({
          tag: "latest",
          cwd: fixture.cwd,
          ...paths,
          githubOutput: false,
          windowsPackages: [],
        }),
      );

      assert.equal(report.requestedTag, "latest");
      assert.equal(report.tag, "v1.10.0");
      assert.equal(report.upstreamSha, fixture.upstreamHead);
      assert.equal(report.status, "clean");
      // The namespaced fetch never writes refs/tags in the working repository.
      assert.equal((yield* git(["tag", "--list", "v1.10.0"])).trim(), "");
      assert.equal(
        (yield* git(["rev-parse", `refs/upstream-sync/v1.10.0^{commit}`])).trim(),
        fixture.upstreamHead,
      );
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("dry-run latest finds the tag by URL without an upstream remote", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean", upstreamRemote: false });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;

      const report = yield* withSpawner(spawner)(
        dryRunUpstreamSync({
          tag: "latest",
          cwd: fixture.cwd,
          ...dryRunPaths(fixture, path),
          githubOutput: false,
          windowsPackages: [],
        }),
      );

      assert.equal(report.requestedTag, "latest");
      assert.equal(report.tag, TAG);
      assert.equal(report.upstreamSha, fixture.upstreamHead);
      assert.equal(yield* fixture.git(["remote"]), "origin\n");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("replay-dry-run reproduces the verified merge identity", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const git = fixture.git;
      const paths = dryRunPaths(fixture, path);
      const first = yield* withSpawner(spawner)(
        dryRunUpstreamSync({
          tag: TAG,
          cwd: fixture.cwd,
          ...paths,
          githubOutput: false,
          windowsPackages: [],
        }),
      );
      assert.equal(first.status, "clean");
      const baseSha = first.baseSha ?? "";
      const upstreamSha = first.upstreamSha ?? "";
      const expectedTree = first.tree ?? "";

      // Reset to the base and replay from scratch; parents and tree must match.
      yield* git(["checkout", "--detach", baseSha]);
      const replayed = yield* withSpawner(spawner)(
        replayDryRun({ tag: TAG, cwd: fixture.cwd, baseSha, upstreamSha, expectedTree }),
      );
      assert.equal(replayed.tree, expectedTree);
      const parents = yield* headParents(git);
      assert.deepEqual(parents.slice(1), [baseSha, upstreamSha]);
      assert.equal((yield* git(["rev-parse", "--verify", "HEAD^{tree}"])).trim(), expectedTree);
      // The commit SHA and timestamp need not match the original merge commit.
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("replay-dry-run fails on a moved tag before any verification", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const git = fixture.git;
      const paths = dryRunPaths(fixture, path);
      const first = yield* withSpawner(spawner)(
        dryRunUpstreamSync({
          tag: TAG,
          cwd: fixture.cwd,
          ...paths,
          githubOutput: false,
          windowsPackages: [],
        }),
      );
      const baseSha = first.baseSha ?? "";
      yield* git(["checkout", "--detach", baseSha]);

      // Move the upstream tag to a different commit after the dry run recorded it.
      const moved = (yield* git([
        "commit-tree",
        (yield* git(["rev-parse", `${fixture.upstreamHead}^{tree}`])).trim(),
        "-p",
        fixture.upstreamHead,
        "-m",
        "moved",
      ])).trim();
      yield* git(["push", "--force", fixture.upstreamLocalUrl, `${moved}:refs/tags/${TAG}`]);

      const error = yield* Effect.flip(
        withSpawner(spawner)(
          replayDryRun({
            tag: TAG,
            cwd: fixture.cwd,
            baseSha,
            upstreamSha: first.upstreamSha ?? "",
            expectedTree: first.tree ?? "",
          }),
        ),
      );
      assert.instanceOf(error, UpstreamSyncError);
      assert.match(error.message, /tag moved/i);
      assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), baseSha);
      assert.equal((yield* headParents(git)).length, 2);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("replay-dry-run fails on a wrong expected tree and a wrong checked-out base", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const spawner = yield* localFetchSpawner(fixture);
      const path = yield* Path.Path;
      const git = fixture.git;
      const paths = dryRunPaths(fixture, path);
      const first = yield* withSpawner(spawner)(
        dryRunUpstreamSync({
          tag: TAG,
          cwd: fixture.cwd,
          ...paths,
          githubOutput: false,
          windowsPackages: [],
        }),
      );
      const baseSha = first.baseSha ?? "";
      const upstreamSha = first.upstreamSha ?? "";

      // A wrong expected tree fails after the commit, on the identity check.
      yield* git(["checkout", "--detach", baseSha]);
      const treeError = yield* Effect.flip(
        withSpawner(spawner)(
          replayDryRun({
            tag: TAG,
            cwd: fixture.cwd,
            baseSha,
            upstreamSha,
            expectedTree: "0".repeat(40),
          }),
        ),
      );
      assert.instanceOf(treeError, UpstreamSyncError);
      assert.match(treeError.message, /expected 0{40}/);

      // A wrong checked-out base fails before any merge.
      yield* git(["checkout", "--detach", `${baseSha}^`]);
      const baseError = yield* Effect.flip(
        withSpawner(spawner)(
          replayDryRun({
            tag: TAG,
            cwd: fixture.cwd,
            baseSha,
            upstreamSha,
            expectedTree: first.tree ?? "",
          }),
        ),
      );
      assert.instanceOf(baseError, UpstreamSyncError);
      assert.match(baseError.message, /does not match the dry-run base/);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("replay-dry-run refuses a branch checkout and rejects a replay conflict", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "conflict" });
      const spawner = yield* localFetchSpawner(fixture);
      const git = fixture.git;
      const baseSha = (yield* git(["rev-parse", "HEAD"])).trim();

      // On a branch: refuses before any merge, protecting the source ref.
      const branchError = yield* Effect.flip(
        withSpawner(spawner)(
          replayDryRun({
            tag: TAG,
            cwd: fixture.cwd,
            baseSha,
            upstreamSha: fixture.upstreamHead,
            expectedTree: "0".repeat(40),
          }),
        ),
      );
      assert.instanceOf(branchError, UpstreamSyncError);
      assert.match(branchError.message, /detached HEAD/);
      assert.equal((yield* git(["branch", "--show-current"])).trim(), "main");

      // Detached: the conflicting replay is rejected and commits nothing.
      yield* git(["checkout", "--detach", baseSha]);
      const conflictError = yield* Effect.flip(
        withSpawner(spawner)(
          replayDryRun({
            tag: TAG,
            cwd: fixture.cwd,
            baseSha,
            upstreamSha: fixture.upstreamHead,
            expectedTree: "0".repeat(40),
          }),
        ),
      );
      assert.instanceOf(conflictError, UpstreamSyncError);
      assert.match(conflictError.message, /halted the resolver/);
      assert.equal((yield* git(["rev-parse", "HEAD"])).trim(), baseSha);
      assert.equal((yield* headParents(git)).length, 2);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("replay-dry-run fails on an injected extra parent and malformed inputs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fixture = yield* makeRepositoryFixture({ variant: "clean" });
      const path = yield* Path.Path;
      const git = fixture.git;
      const paths = dryRunPaths(fixture, path);
      const fetchSpawner = yield* localFetchSpawner(fixture);
      const first = yield* withSpawner(fetchSpawner)(
        dryRunUpstreamSync({
          tag: TAG,
          cwd: fixture.cwd,
          ...paths,
          githubOutput: false,
          windowsPackages: [],
        }),
      );
      const baseSha = first.baseSha ?? "";

      // An octopus parent injected at commit time breaks the exact-parents check.
      const extraParent = (yield* git(["rev-parse", `${baseSha}^`])).trim();
      const injecting = yield* commitParentInjectingSpawner(fixture, extraParent);
      yield* git(["checkout", "--detach", baseSha]);
      const parentError = yield* Effect.flip(
        withSpawner(injecting)(
          replayDryRun({
            tag: TAG,
            cwd: fixture.cwd,
            baseSha,
            upstreamSha: first.upstreamSha ?? "",
            expectedTree: first.tree ?? "",
          }),
        ),
      );
      assert.instanceOf(parentError, UpstreamSyncError);
      assert.match(parentError.message, /expected exactly/);

      // Malformed identities are rejected before any git work.
      const sha = "a".repeat(40);
      for (const overrides of [
        { baseSha: "nope", upstreamSha: sha, expectedTree: sha },
        { baseSha: sha, upstreamSha: "SHORT", expectedTree: sha },
        { baseSha: sha, upstreamSha: sha, expectedTree: "Z".repeat(40) },
      ]) {
        const error = yield* Effect.flip(
          withSpawner(fetchSpawner)(replayDryRun({ tag: TAG, cwd: fixture.cwd, ...overrides })),
        );
        assert.instanceOf(error, UpstreamSyncError);
        assert.match(error.message, /full lowercase hex object SHA/);
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("the trusted detector provides the full Windows package surface", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const repoRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));
      const surface = yield* computeFullWindowsPackages(repoRoot);
      assert.deepEqual(
        surface,
        decide([], readWorkspace(), true).outputs.windows_packages.split(" ").filter(Boolean),
      );
      assert.isTrue(surface.length >= 7);

      // A cwd that is not the detector's repository root fails closed.
      const empty = yield* fs.makeTempDirectoryScoped({ prefix: "windows-packages-" });
      const error = yield* Effect.flip(computeFullWindowsPackages(empty));
      assert.instanceOf(error, UpstreamSyncError);
      assert.match(error.message, /missing from the merged tree/);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

const jsonText = (value: unknown): string => JSON.stringify(value);

const sha = (char: string): string => char.repeat(40);

const SYNC_METADATA = {
  prNumber: 7,
  headSha: sha("c"),
  baseSha: sha("b"),
  baseRepo: "WianVDM/t3code",
  baseRef: "main",
  headRepo: "WianVDM/t3code",
  headRef: `sync/upstream-${TAG}`,
};

describe("sync PR metadata", () => {
  it("parses only exact sync/upstream-vX.Y.Z head branches", () => {
    assert.equal(parseSyncBranchTag(`sync/upstream-${TAG}`), TAG);
    assert.isUndefined(parseSyncBranchTag("sync/upstream-v1.2"));
    assert.isUndefined(parseSyncBranchTag("sync/upstream-v1.2.3-rc.1"));
    assert.isUndefined(parseSyncBranchTag("sync/upstream-latest"));
    assert.isUndefined(parseSyncBranchTag("sync/downstream-v1.2.3"));
    assert.isUndefined(parseSyncBranchTag("main"));
    assert.isUndefined(parseSyncBranchTag("sync/upstream-v01.2.3"));
  });

  it("accepts the exact sync PR shape and rejects every deviation", () => {
    assert.deepEqual(validateSyncPullRequestMetadata(SYNC_METADATA), {
      tag: TAG,
      problems: [],
    });
    const problemCases: ReadonlyArray<readonly [string, Partial<typeof SYNC_METADATA>]> = [
      ["a fork head", { headRepo: "someone/t3code" }],
      ["a wrong base repo", { baseRepo: "pingdotgg/t3code" }],
      ["a wrong base branch", { baseRef: "release" }],
      ["an ordinary branch", { headRef: "fix/thing" }],
      ["a malformed head SHA", { headSha: "abc123" }],
      ["a malformed base SHA", { baseSha: sha("Z") }],
      ["a non-positive PR number", { prNumber: 0 }],
    ];
    for (const [name, overrides] of problemCases) {
      const result = validateSyncPullRequestMetadata({ ...SYNC_METADATA, ...overrides });
      assert.isUndefined(result.tag, name);
      assert.isTrue(result.problems.length > 0, name);
    }
  });
});

const emptyImpact = (targetRef: string): ImpactReport => ({
  upstreamRef: sha("a"),
  targetRef,
  features: [],
  legacyTouched: [],
  unregisteredConflicts: [],
  unregisteredDeltas: [],
});

const withoutResolver = (report: DryRunReport): DryRunReport => {
  const result = { ...report };
  delete result.resolver;
  return result;
};

describe("hotspot report validation", () => {
  const real = {
    tag: TAG,
    baseSha: sha("b"),
    upstreamSha: sha("c"),
    headSha: sha("e"),
    headTree: sha("f"),
    mergeBaseSha: sha("d"),
    incomingPaths: ["upstream.txt"],
    impact: emptyImpact(sha("c")),
  };
  const report = (overrides: Partial<DryRunReport> = {}): DryRunReport => ({
    schemaVersion: 4,
    requestedTag: TAG,
    tag: TAG,
    baseSha: real.baseSha,
    mergeBaseSha: real.mergeBaseSha,
    upstreamSha: real.upstreamSha,
    mergeCommit: sha("a"),
    tree: real.headTree,
    status: "clean",
    incomingPaths: ["upstream.txt"],
    impact: real.impact,
    conflicts: [],
    seamRefreshProblems: [],
    windowsPackages: ["apps/desktop"],
    resolver: { paths: [], stops: [] },
    ...overrides,
  });

  it("accepts a report that matches the recomputed real merge", () => {
    assert.deepEqual(validateHotspotReport(report(), real), []);
  });

  it("requires resolver output for clean, conflict and merge verification failure reports", () => {
    assert.include(
      validateHotspotReport(withoutResolver(report()), real),
      'resolver must be set for status "clean"',
    );
    const conflict = report({
      status: "conflict",
      mergeCommit: null,
      tree: null,
      conflicts: [{ path: "conflict.txt", stages: [1, 2, 3] }],
    });
    assert.include(
      validateHotspotReport(withoutResolver(conflict), real),
      'resolver must be set for status "conflict"',
    );
    const verificationFailed = report({
      status: "merge_verification_failed",
      mergeCommit: null,
      tree: null,
    });
    assert.include(
      validateHotspotReport(withoutResolver(verificationFailed), real),
      'resolver must be set for status "merge_verification_failed"',
    );
  });

  it("rejects an identity mismatch against the real merge", () => {
    for (const overrides of [
      { tag: "v9.9.9" },
      { baseSha: sha("0") },
      { upstreamSha: sha("1") },
      { mergeBaseSha: sha("2") },
    ]) {
      assert.isNotEmpty(validateHotspotReport(report(overrides), real), jsonText(overrides));
    }
  });

  it("rejects an old schema version, incoming-path mismatches, and a tampered impact", () => {
    assert.isNotEmpty(validateHotspotReport({ ...report(), schemaVersion: 1 as 4 }, real));
    assert.isNotEmpty(validateHotspotReport(report({ incomingPaths: ["bogus.txt"] }), real));
    assert.isNotEmpty(validateHotspotReport(report({ incomingPaths: [] }), real));
    assert.isNotEmpty(validateHotspotReport(report({ impact: null }), real));
    assert.isNotEmpty(
      validateHotspotReport(
        report({ impact: { ...real.impact, unregisteredDeltas: ["secret.ts"] } }),
        real,
      ),
    );
    assert.isNotEmpty(
      validateHotspotReport(
        report({ impact: { ...real.impact, legacyTouched: [{ path: "a.ts", conflict: true }] } }),
        real,
      ),
    );
    // Key order is not content.
    const reordered: ImpactReport = JSON.parse(
      JSON.stringify({
        unregisteredDeltas: [],
        unregisteredConflicts: [],
        legacyTouched: [],
        features: [],
        targetRef: real.impact.targetRef,
        upstreamRef: real.impact.upstreamRef,
      }),
    );
    assert.deepEqual(validateHotspotReport(report({ impact: reordered }), real), []);
  });

  it("requires the clean report tree to equal the real merged tree", () => {
    assert.deepEqual(validateHotspotReport(report({ tree: real.headTree }), real), []);
    assert.isNotEmpty(validateHotspotReport(report({ tree: sha("0") }), real));
  });

  it("accepts an unpinned tree only when the registry refresh failed", () => {
    const problems = ["demo.hook (app.ts) is missing"];
    assert.deepEqual(
      validateHotspotReport(report({ tree: null, seamRefreshProblems: problems }), real),
      [],
    );
    assert.isNotEmpty(
      validateHotspotReport(report({ tree: real.headTree, seamRefreshProblems: problems }), real),
    );
    assert.isNotEmpty(validateHotspotReport(report({ tree: null }), real));
  });

  it("enforces status-specific nullable fields", () => {
    assert.isNotEmpty(validateHotspotReport(report({ tree: null }), real));
    assert.isNotEmpty(validateHotspotReport(report({ mergeCommit: null }), real));
    // A conflict report must not claim a merged tree, and must list conflicts.
    const conflictReal = { ...real, headTree: sha("9") };
    const conflict = report({
      status: "conflict",
      mergeCommit: null,
      tree: null,
      conflicts: [{ path: "conflict.txt", stages: [1, 2, 3] }],
    });
    assert.deepEqual(validateHotspotReport(conflict, conflictReal), []);
    assert.isNotEmpty(validateHotspotReport(report({ status: "conflict" }), real));
    assert.isNotEmpty(
      validateHotspotReport(
        report({
          status: "conflict",
          mergeCommit: null,
          tree: sha("f"),
          conflicts: [{ path: "x", stages: [1] }],
        }),
        real,
      ),
    );
    assert.isNotEmpty(
      validateHotspotReport(
        report({ status: "already_integrated", mergeCommit: sha("a"), tree: sha("f") }),
        real,
      ),
    );
  });

  it("rejects malformed SHAs, non-strict tags, and illegal conflict stages", () => {
    assert.isNotEmpty(validateHotspotReport(report({ baseSha: "short" }), real));
    assert.isNotEmpty(validateHotspotReport(report({ tag: "v1.2" }), real));
    assert.isNotEmpty(
      validateHotspotReport(
        report({
          status: "conflict",
          mergeCommit: null,
          tree: null,
          conflicts: [{ path: "conflict.txt", stages: [4] }],
        }),
        real,
      ),
    );
    assert.isNotEmpty(
      validateHotspotReport(
        report({
          status: "conflict",
          mergeCommit: null,
          tree: null,
          conflicts: [{ path: "conflict.txt", stages: [] }],
        }),
        real,
      ),
    );
  });
});

describe("hotspot report rendering", () => {
  const impact: ImpactReport = {
    ...emptyImpact(sha("c")),
    features: [
      {
        feature: "demo",
        title: "Demo",
        issue: 1,
        seams: [
          {
            id: "demo.hook",
            path: "apps/desktop/src/main.ts",
            mechanism: "hook",
            state: "changed",
            conflict: true,
            diff: "@@ -1 +1 @@\n-old\n+new",
          },
        ],
        siblings: [],
      },
    ],
    unregisteredConflicts: [{ path: 'weird "path".ts', hunks: 3 }],
  };
  const view = {
    report: {
      schemaVersion: 4 as const,
      requestedTag: TAG,
      tag: TAG,
      baseSha: sha("b"),
      mergeBaseSha: sha("d"),
      upstreamSha: sha("c"),
      mergeCommit: sha("a"),
      tree: sha("f"),
      status: "clean" as const,
      incomingPaths: ["apps/desktop/src/main.ts", "upstream.txt"],
      impact,
      conflicts: [],
      seamRefreshProblems: [],
      windowsPackages: ["apps/desktop"],
    },
    real: {
      tag: TAG,
      baseSha: sha("b"),
      upstreamSha: sha("c"),
      headSha: sha("e"),
      headTree: sha("f"),
      mergeBaseSha: sha("d"),
      incomingPaths: ["apps/desktop/src/main.ts", "upstream.txt"],
      impact,
    },
    sourceRun: "https://github.com/WianVDM/t3code/actions/runs/42",
    artifactName: "upstream-sync-dry-run-report",
  };

  it("hotspot report shows rates, gate halts and signals when the report carries them", () => {
    const markdown = renderHotspotReport({
      ...view,
      report: {
        ...view.report,
        rates: {
          unit: { hit: 1, total: 2 },
          event: { hit: 1, total: 4 },
          sync: { hit: 1, total: 1 },
        },
        gateHalts: [{ stop: 4, path: "plusplus/seams.json", reason: "gate failed" }],
        signals: {
          convergence: [{ kind: "add-add", path: "plusplus/x.ts", detail: "both added" }],
          drift: [{ upstream: "a.ts", plusplus: "b.ts", state: "changed" }],
        },
      },
    });
    assert.include(markdown, "Rate per unit: 1/2 (50%)");
    assert.include(markdown, "Rate per sync: 1/1 (100%)");
    assert.include(markdown, "## Gate halts in ++ files (1)");
    assert.include(markdown, "plusplus/seams.json");
    assert.include(markdown, "### Convergence (5) (1)");
    assert.include(markdown, "### Sibling drift (6) (1)");
    assert.isFalse(renderHotspotReport(view).includes("Rate per unit"));
  });

  it("renders every required section from the recomputed impact", () => {
    const markdown = renderHotspotReport(view);
    assert.isTrue(markdown.startsWith("<!-- upstream-sync-hotspot-report -->"));
    assert.include(markdown, view.sourceRun);
    assert.include(markdown, "upstream-sync-dry-run-report");
    assert.include(markdown, `\`${TAG}\``);
    assert.include(markdown, `\`${sha("e")}\``);
    assert.include(markdown, "## ++ impact");
    assert.include(markdown, "### demo: Demo (#1)");
    assert.include(
      markdown,
      "| `demo.hook` | `apps/desktop/src/main.ts` | hook | changed | conflict |",
    );
    assert.include(markdown, "Unregistered conflicts (1)");
    assert.isFalse(markdown.includes("Unmapped"));
    // Paths only ever appear JSON-escaped in lists.
    assert.include(markdown, JSON.stringify('weird "path".ts'));
  });

  it("renders every resolver path rule and stop, including no stops", () => {
    const paths = [
      { path: "app.ts", class: "seamed", rule: "replayed seam ops" },
      { path: "upstream.txt", class: "upstream", rule: "took upstream" },
    ];
    const markdown = renderHotspotReport({
      ...view,
      report: {
        ...view.report,
        resolver: {
          paths,
          stops: [
            { stop: 3, path: "app.ts", reason: "legacy fork delta" },
            { stop: 4, paths: ["a.yml", "b.yml"], reason: "workflow gate failed" },
          ],
        },
      },
    });
    assert.include(markdown, "## Merge resolver (2 paths, 2 stops)");
    assert.include(markdown, "- `app.ts`: `replayed seam ops`");
    assert.include(markdown, "- `upstream.txt`: `took upstream`");
    assert.include(markdown, "- ③ `app.ts`: `legacy fork delta`");
    assert.include(markdown, "- ④ `a.yml, b.yml`: `workflow gate failed`");

    const noStops = renderHotspotReport({
      ...view,
      report: { ...view.report, resolver: { paths, stops: [] } },
    });
    assert.include(noStops, "### Stops (0)\n\n(none)");
  });

  it("states when the merge resolver did not run", () => {
    const markdown = renderHotspotReport({
      ...view,
      report: withoutResolver({ ...view.report, status: "error" }),
    });
    assert.include(
      markdown,
      "## Merge resolver\n\nThe merge resolver did not run (dry-run status: error).",
    );
  });

  it("keeps every resolver path and stop after the other hotspot sections", () => {
    const paths = Array.from({ length: 201 }, (_, index) => ({
      path: `pkg/${index}.ts`,
      class: "upstream",
      rule: `rule ${index}`,
    }));
    const markdown = renderHotspotReport({
      ...view,
      report: {
        ...view.report,
        resolver: {
          paths,
          stops: [{ stop: 3, path: "pkg/200.ts", reason: "last stop" }],
        },
        rates: {
          unit: { hit: 1, total: 2 },
          event: { hit: 1, total: 4 },
          sync: { hit: 1, total: 1 },
        },
        gateHalts: [{ stop: 4, path: "plusplus/seams.json", reason: "gate failed" }],
        signals: { convergence: [], drift: [] },
        seamRefreshProblems: ["refresh problem"],
        tree: null,
      },
    });
    assert.include(markdown, "- ③ `pkg/200.ts`: `last stop`");
    assert.include(markdown, "- `pkg/200.ts`: `rule 200`");
    assert.isBelow(markdown.indexOf("### Stops (1)"), markdown.indexOf("Rate per unit"));
    assert.isTrue(markdown.trimEnd().endsWith("- `pkg/200.ts`: `rule 200`"));
  });

  it("renders the seam registry refresh problems", () => {
    const markdown = renderHotspotReport({
      ...view,
      report: {
        ...view.report,
        tree: null,
        seamRefreshProblems: ["demo.hook (app.ts) is missing"],
      },
    });
    assert.include(markdown, "## Seam registry refresh (1)");
    assert.include(markdown, JSON.stringify("demo.hook (app.ts) is missing"));
    assert.isFalse(markdown.includes("Merged tree matches"));
    assert.isFalse(renderHotspotReport(view).includes("Seam registry refresh"));
  });

  it("renders a refresh problem with a backtick or pipe inert", () => {
    const markdown = renderHotspotReport({
      ...view,
      report: { ...view.report, tree: null, seamRefreshProblems: ["a`b|c"] },
    });
    assert.include(markdown, '- `"a b c"`');
    assert.isFalse(markdown.includes("b|c"));
  });

  it("caps long impact lists", () => {
    const paths = Array.from({ length: 205 }, (_, index) => `pkg/${index}.ts`);
    const capped = renderHotspotReport({
      ...view,
      real: {
        ...view.real,
        impact: { ...impact, legacyTouched: paths.map((path) => ({ path, conflict: false })) },
      },
    });
    assert.include(capped, "and 5 more");
    assert.include(capped, "Legacy files upstream touches (205)");
    assert.include(capped, "(none)");
  });
});

// Live flows: validate-merge over real repositories, and the hotspot report
// over a real two-parent merge with a hand-built trusted artifact.
const syncPrFixture = Effect.fn("test.syncPrFixture")(function* (
  options: {
    readonly extraMergeFiles?: Readonly<Record<string, string>>;
    readonly extraUpstreamFiles?: Readonly<Record<string, string>>;
    // Paths the resolver halts on and the test accepts as git merged them.
    readonly acceptHaltedPaths?: ReadonlyArray<string>;
  } = {},
) {
  const fixture = yield* makeRepositoryFixture({
    variant: "clean",
    ...(options.extraUpstreamFiles === undefined
      ? {}
      : { extraUpstreamFiles: options.extraUpstreamFiles }),
  });
  const spawner = yield* localFetchSpawner(fixture);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const syncOptions = { tag: TAG, cwd: fixture.cwd };

  yield* Effect.gen(function* () {
    if (options.acceptHaltedPaths === undefined) {
      yield* prepareUpstreamSync(syncOptions);
    } else {
      yield* Effect.flip(prepareUpstreamSync(syncOptions));
      yield* fixture.git(["add", ...options.acceptHaltedPaths]);
    }
    for (const [relative, content] of Object.entries(options.extraMergeFiles ?? {})) {
      const target = path.join(fixture.cwd, ...relative.split("/"));
      yield* fs.makeDirectory(path.dirname(target), { recursive: true });
      yield* fs.writeFileString(target, content);
    }
    if (Object.keys(options.extraMergeFiles ?? {}).length > 0) {
      yield* fixture.git(["add", "-A"]);
    }
    yield* verifyUpstreamSync(syncOptions);
    yield* finishUpstreamSync(syncOptions);
  }).pipe(withSpawner(spawner));

  const headSha = (yield* fixture.git(["rev-parse", "HEAD"])).trim();
  const headTree = (yield* fixture.git(["rev-parse", "HEAD^{tree}"])).trim();
  const mergeBaseSha = (yield* fixture.git([
    "merge-base",
    fixture.forkHead,
    fixture.upstreamHead,
  ])).trim();
  yield* fixture.git(["push", fixture.originLocalUrl, "HEAD:refs/pull/7/head"]);

  return { fixture, spawner, fs, path, headSha, headTree, mergeBaseSha };
});

// The artifact's impact is what the dry run computed on the base registry; the
// hotspot recomputes it from the real merge parents.
const impactOf = (fixture: RepositoryFixture) =>
  buildImpactReport({
    cwd: fixture.cwd,
    registry: fixture.registry,
    forkSha: fixture.forkHead,
    targetSha: fixture.upstreamHead,
  });

const trustedReport = (overrides: Record<string, unknown>): string =>
  jsonText({
    schemaVersion: 4,
    requestedTag: TAG,
    tag: TAG,
    baseSha: null,
    mergeBaseSha: null,
    upstreamSha: null,
    mergeCommit: null,
    tree: null,
    status: "clean",
    incomingPaths: ["upstream.txt"],
    impact: null,
    conflicts: [],
    seamRefreshProblems: [],
    windowsPackages: [],
    resolver: { paths: [], stops: [] },
    ...overrides,
  });

const hotspotOptions = (fixtureRoot: string, cwd: string, prNumber: number, headSha: string) => ({
  cwd,
  prNumber,
  headSha,
  reportPath: `${fixtureRoot}/artifact-report.json`,
  sourceRun: "https://github.com/WianVDM/t3code/actions/runs/42",
  outputPath: `${fixtureRoot}/hotspot.md`,
});

it.live("validate-merge accepts the real two-parent sync merge", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fixture, spawner, headSha } = yield* syncPrFixture();
      const result = yield* withSpawner(spawner)(
        validateUpstreamSyncMerge({
          cwd: fixture.cwd,
          prNumber: 7,
          headSha,
          baseSha: fixture.forkHead,
          baseRepo: "WianVDM/t3code",
          baseRef: "main",
          headRepo: "WianVDM/t3code",
          headRef: `sync/upstream-${TAG}`,
        }),
      );
      assert.equal(result.tag, TAG);
      assert.equal(result.headSha, headSha);
      assert.equal(result.upstreamSha, fixture.upstreamHead);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("validate-merge rejects whitespace and conflict markers added by the resolution", () =>
  Effect.scoped(
    Effect.gen(function* () {
      // Upstream ships trailing whitespace, as vendored patches do.
      const { fixture, spawner, fs, path, headSha } = yield* syncPrFixture({
        extraUpstreamFiles: { "vendored.patch": "context \n" },
      });
      const metadata = {
        cwd: fixture.cwd,
        baseSha: fixture.forkHead,
        baseRepo: "WianVDM/t3code",
        baseRef: "main",
        headRepo: "WianVDM/t3code",
        headRef: `sync/upstream-${TAG}`,
      };
      const validate = (prNumber: number, sha: string) =>
        withSpawner(spawner)(validateUpstreamSyncMerge({ ...metadata, prNumber, headSha: sha }));

      assert.equal((yield* validate(7, headSha)).headSha, headSha);

      // The resolution adds whitespace on top of upstream: rejected.
      yield* fs.writeFileString(path.join(fixture.cwd, "resolution.txt"), "added \n");
      yield* fixture.git(["add", "-A"]);
      yield* fixture.git(["commit", "--amend", "--no-edit"]);
      const dirtyHead = (yield* fixture.git(["rev-parse", "HEAD"])).trim();
      yield* fixture.git(["push", fixture.originLocalUrl, `${dirtyHead}:refs/pull/11/head`]);
      const error = yield* Effect.flip(validate(11, dirtyHead));
      assert.instanceOf(error, GitCommandError);
      assert.include(error.args, "--check");

      // Conflict markers in the same upstream-changed file are rejected first.
      yield* fs.writeFileString(
        path.join(fixture.cwd, "vendored.patch"),
        "context \n<<<<<<< resolution\n",
      );
      yield* fixture.git(["add", "-A"]);
      yield* fixture.git(["commit", "--amend", "--no-edit"]);
      const markerHead = (yield* fixture.git(["rev-parse", "HEAD"])).trim();
      yield* fixture.git(["push", fixture.originLocalUrl, `${markerHead}:refs/pull/12/head`]);
      const markerError = yield* Effect.flip(validate(12, markerHead));
      assert.instanceOf(markerError, UpstreamSyncError);
      assert.match(markerError.message, /Conflict markers[\s\S]*<<<<<<< resolution/);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live(
  "validate-merge rejects squashed, swapped, octopus, stale, mismatched, and moved-tag merges",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { fixture, spawner, headSha, mergeBaseSha } = yield* syncPrFixture();
        const git = fixture.git;
        const metadata = {
          cwd: fixture.cwd,
          baseSha: fixture.forkHead,
          baseRepo: "WianVDM/t3code",
          baseRef: "main",
          headRepo: "WianVDM/t3code",
          headRef: `sync/upstream-${TAG}`,
        };
        const fails = (options: typeof metadata & { prNumber: number; headSha: string }) =>
          Effect.flip(withSpawner(spawner)(validateUpstreamSyncMerge(options)));
        const tree = (yield* git(["rev-parse", "HEAD^{tree}"])).trim();

        // A malformed head SHA never reaches git.
        assert.match(
          (yield* fails({ ...metadata, prNumber: 7, headSha: "nope" })).message,
          /full lowercase hex/,
        );
        // A head SHA that is not the fetched PR head.
        assert.match(
          (yield* fails({ ...metadata, prNumber: 7, headSha: fixture.forkHead })).message,
          /does not match the payload SHA/,
        );

        // A squashed single-parent commit of the same tree.
        const squashed = (yield* git([
          "commit-tree",
          tree,
          "-p",
          fixture.forkHead,
          "-m",
          "squash",
        ])).trim();
        yield* git(["push", fixture.originLocalUrl, `${squashed}:refs/pull/8/head`]);
        const squashError = yield* fails({ ...metadata, prNumber: 8, headSha: squashed });
        assert.instanceOf(squashError, UpstreamSyncError);
        assert.match(squashError.message, /expected exactly/);

        // Swapped parents.
        const swapped = (yield* git([
          "commit-tree",
          tree,
          "-p",
          fixture.upstreamHead,
          "-p",
          fixture.forkHead,
          "-m",
          "swapped",
        ])).trim();
        yield* git(["push", fixture.originLocalUrl, `${swapped}:refs/pull/9/head`]);
        assert.match(
          (yield* fails({ ...metadata, prNumber: 9, headSha: swapped })).message,
          /expected exactly/,
        );

        // An octopus merge.
        const octopus = (yield* git([
          "commit-tree",
          tree,
          "-p",
          fixture.forkHead,
          "-p",
          fixture.upstreamHead,
          "-p",
          mergeBaseSha,
          "-m",
          "octopus",
        ])).trim();
        yield* git(["push", fixture.originLocalUrl, `${octopus}:refs/pull/10/head`]);
        assert.match(
          (yield* fails({ ...metadata, prNumber: 10, headSha: octopus })).message,
          /expected exactly/,
        );

        // A stale base SHA: the merge is right, the claimed base is not.
        assert.match(
          (yield* fails({ ...metadata, baseSha: mergeBaseSha, prNumber: 7, headSha })).message,
          /expected exactly/,
        );

        // A moved upstream tag: the second parent no longer matches the tag.
        yield* git([
          "push",
          "--force",
          fixture.upstreamLocalUrl,
          `${fixture.forkHead}:refs/tags/${TAG}`,
        ]);
        const movedError = yield* fails({ ...metadata, prNumber: 7, headSha });
        assert.instanceOf(movedError, UpstreamSyncError);
        assert.match(movedError.message, /expected exactly/);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("hotspot-report validates the artifact against the real merge and renders it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const prepared = yield* syncPrFixture({
        extraUpstreamFiles: { "app.ts": APP_BASE.replace("return 2;", "return 3;") },
        acceptHaltedPaths: ["app.ts"],
      });
      const { fixture, spawner, fs, path, headSha, headTree, mergeBaseSha } = prepared;
      const impact = yield* withSpawner(spawner)(impactOf(fixture));
      // Upstream edited other(), outside the anchored region: same, no conflict.
      assert.equal(impact.features[0]?.seams[0]?.state, "same");
      yield* fs.writeFileString(
        path.join(fixture.root, "artifact-report.json"),
        trustedReport({
          baseSha: fixture.forkHead,
          mergeBaseSha,
          upstreamSha: fixture.upstreamHead,
          mergeCommit: headSha,
          tree: headTree,
          incomingPaths: ["app.ts", "upstream.txt"],
          impact,
        }),
      );

      const result = yield* withSpawner(spawner)(
        generateHotspotReport(hotspotOptions(fixture.root, fixture.cwd, 7, headSha)),
      );
      assert.deepStrictEqual(result, { headSha, tag: TAG });

      const markdown = yield* fs.readFileString(path.join(fixture.root, "hotspot.md"));
      assert.isTrue(markdown.startsWith("<!-- upstream-sync-hotspot-report -->"));
      assert.include(markdown, "https://github.com/WianVDM/t3code/actions/runs/42");
      assert.include(markdown, "## ++ impact");
      assert.include(markdown, "| `demo.hook` | `app.ts` | hook | same | - |");
      assert.include(markdown, headSha);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("hotspot-report fails closed before rendering on any mismatch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fixture, spawner, fs, path, headSha, headTree, mergeBaseSha } =
        yield* syncPrFixture();
      const reportPath = path.join(fixture.root, "artifact-report.json");
      const options = hotspotOptions(fixture.root, fixture.cwd, 7, headSha);
      const impact = yield* withSpawner(spawner)(impactOf(fixture));
      const goodFields = {
        baseSha: fixture.forkHead,
        mergeBaseSha,
        upstreamSha: fixture.upstreamHead,
        mergeCommit: headSha,
        tree: headTree,
        impact,
      };
      const generate = () =>
        Effect.flip(withSpawner(spawner)(generateHotspotReport({ ...options, reportPath })));

      // A missing JSON file is an error.
      const missing = yield* generate();
      assert.instanceOf(missing, UpstreamSyncError);
      assert.match(missing.message, /missing/i);

      // A malformed JSON payload fails the schema before any git work.
      yield* fs.writeFileString(reportPath, "{not json");
      assert.match((yield* generate()).message, /invalid/i);

      // An identity mismatch fails before rendering; no output file appears.
      yield* fs.writeFileString(
        reportPath,
        trustedReport({ ...goodFields, upstreamSha: sha("0") }),
      );
      assert.match((yield* generate()).message, /does not survive validation/);
      assert.isFalse(yield* fs.exists(options.outputPath));

      // A stale head (the payload SHA moved) fails before anything else.
      yield* fs.writeFileString(reportPath, trustedReport(goodFields));
      const stale = yield* Effect.flip(
        withSpawner(spawner)(generateHotspotReport({ ...options, headSha: sha("0"), reportPath })),
      );
      assert.match(stale.message, /payload SHA/);

      // An incoming-path mismatch fails before rendering.
      yield* fs.writeFileString(
        reportPath,
        trustedReport({ ...goodFields, incomingPaths: ["bogus.txt"] }),
      );
      assert.match((yield* generate()).message, /does not survive validation/);
      assert.isFalse(yield* fs.exists(options.outputPath));

      // A tampered impact fails before rendering, even with every identity right.
      yield* fs.writeFileString(
        reportPath,
        trustedReport({
          ...goodFields,
          impact: { ...impact, unregisteredDeltas: ["hidden.ts"] },
        }),
      );
      const tampered = yield* generate();
      assert.match(tampered.message, /impact does not match/);
      assert.isFalse(yield* fs.exists(options.outputPath));

      // So does a report without any impact.
      yield* fs.writeFileString(reportPath, trustedReport({ ...goodFields, impact: null }));
      assert.match((yield* generate()).message, /carries no impact/);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

// Verbatim copy of the SyncHistory schema and strict decoder before sync-stats existed.
const PreStatsSha = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}$/));
const PreStatsCount = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const PreStatsSyncHistory = Schema.Struct({
  version: Schema.Literal(1),
  syncs: Schema.Array(
    Schema.Struct({
      tag: Schema.String,
      upstreamRef: Schema.optionalKey(PreStatsSha),
      previousUpstreamRef: Schema.optionalKey(PreStatsSha),
      commit: Schema.optionalKey(PreStatsSha),
      conflicts: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          hunks: Schema.optionalKey(PreStatsCount),
          features: Schema.Array(Schema.String),
        }),
      ),
      dropped: Schema.Array(Schema.String),
    }),
  ),
});
const decodePreStatsHistory = Schema.decodeUnknownEffect(
  Schema.fromJsonString(PreStatsSyncHistory),
  {
    onExcessProperty: "error",
  },
);

describe("report rates and signals", () => {
  const registry: SeamRegistry = {
    version: 1,
    upstreamRef: sha("a"),
    features: { alpha: { title: "Alpha" }, beta: { title: "Beta" } },
    files: {
      "src/a.ts": {
        delta: [1, 1],
        seams: [
          {
            id: "alpha.one",
            feature: "alpha",
            group: "g1",
            mechanism: "override",
            anchor: { symbol: "one" },
            fingerprint: PLACEHOLDER_FINGERPRINT,
          },
        ],
      },
      "src/b.ts": {
        delta: [1, 1],
        seams: [
          {
            id: "alpha.two",
            feature: "alpha",
            group: "g1",
            mechanism: "hook",
            anchor: { symbol: "two" },
            fingerprint: PLACEHOLDER_FINGERPRINT,
          },
        ],
      },
      "src/c.ts": {
        delta: [1, 1],
        seams: [
          {
            id: "beta.one",
            feature: "beta",
            mechanism: "hook",
            anchor: { symbol: "three" },
            fingerprint: PLACEHOLDER_FINGERPRINT,
          },
        ],
      },
      "legacy.ts": { delta: [1, 1], legacy: true },
    },
    siblings: [
      {
        feature: "beta",
        upstream: "up/sib.ts",
        plusplus: "pp/sib.ts",
        fingerprint: PLACEHOLDER_FINGERPRINT,
      },
    ],
  };
  const region = { conflict: false, diff: null };
  const impact: ImpactReport = {
    upstreamRef: sha("a"),
    targetRef: sha("c"),
    features: [
      {
        feature: "alpha",
        title: "Alpha",
        issue: null,
        seams: [
          { id: "alpha.one", path: "src/a.ts", mechanism: "override", state: "changed", ...region },
          {
            id: "alpha.two",
            path: "src/b.ts",
            mechanism: "hook",
            state: "same",
            conflict: true,
            diff: null,
          },
        ],
        siblings: [],
      },
      {
        feature: "beta",
        title: "Beta",
        issue: null,
        seams: [{ id: "beta.one", path: "src/c.ts", mechanism: "hook", state: "same", ...region }],
        siblings: [{ upstream: "up/sib.ts", plusplus: "pp/sib.ts", state: "changed", ...region }],
      },
    ],
    legacyTouched: [],
    unregisteredConflicts: [],
    unregisteredDeltas: [],
  };
  const facts: SyncStatsFacts = {
    registry,
    incomingPaths: ["src/a.ts", "src/b.ts", "src/c.ts", "legacy.ts", "other.ts"],
    impact,
    conflicts: [{ path: "src/b.ts", stages: [2, 3] }],
    resolver: {
      paths: [
        { path: "up/sib.ts", class: "sibling", rule: "kept", flags: [6] },
        { path: "legacy.ts", class: "legacy", rule: "kept", flags: [5] },
      ],
      stops: [{ stop: 3, path: "legacy.ts", reason: "legacy fork delta" }],
    },
    workflowHalts: [{ path: ".github/workflows/x.yml", reason: "new workflow" }],
    commits: [
      { sha: "1".repeat(40), paths: ["src/a.ts", "other.ts"] },
      { sha: "2".repeat(40), paths: ["other.ts"] },
      { sha: "3".repeat(40), paths: ["legacy.ts"] },
    ],
    upstreamExports: [
      { name: "foo", path: "up/new.ts" },
      { name: "bar", path: "src/a.ts" },
    ],
    plusplusExports: [
      { name: "foo", path: "pp/foo.ts" },
      { name: "bar", path: "src/a.ts" },
    ],
  };

  it("report rates count units, events and the sync, a grouped seam once", () => {
    const { rates } = computeSyncStats(facts);
    // Four registry files are upstream-touched; src/b.ts conflicted and legacy.ts stopped.
    assert.deepEqual(rates.unit, { hit: 2, total: 4 });
    // g1 (two seams) and beta.one, plus the two commits touching no grouped seam.
    assert.deepEqual(rates.event, { hit: 2, total: 4 });
    assert.deepEqual(rates.sync, { hit: 1, total: 1 });
    const quiet = computeSyncStats({
      ...facts,
      impact: null,
      conflicts: [],
      resolver: undefined,
      workflowHalts: [],
    });
    assert.deepEqual(quiet.rates.sync, { hit: 0, total: 1 });
    assert.deepEqual(quiet.rates.unit, { hit: 0, total: 4 });
  });

  it("report splits gate halts in ++ files from other stops", () => {
    assert.deepEqual(computeSyncStats(facts).gateHalts, [
      { stop: 3, path: "legacy.ts", reason: "legacy fork delta" },
    ]);
    const gate = computeSyncStats({
      ...facts,
      workflowHalts: [{ path: "src/c.ts", reason: "gate" }],
    });
    assert.include(
      gate.gateHalts.map((halt) => `${halt.stop}:${halt.path}`),
      "4:src/c.ts",
    );
  });

  it("report signals cover each convergence kind and sibling drift", () => {
    const { signals } = computeSyncStats(facts);
    const byKind = (kind: string) => signals.convergence.filter((signal) => signal.kind === kind);
    assert.deepEqual(
      byKind("add-add").map((signal) => signal.path),
      ["legacy.ts", "src/b.ts"],
    );
    assert.deepEqual(
      byKind("override-anchor").map((signal) => [signal.feature, signal.path]),
      [["alpha", "src/a.ts"]],
    );
    assert.deepEqual(
      byKind("export-name").map((signal) => signal.path),
      ["up/new.ts"],
    );
    assert.include(byKind("export-name")[0]?.detail, "pp/foo.ts");
    assert.deepEqual(
      byKind("registry-commits").map((signal) => signal.feature),
      ["alpha"],
    );
    assert.include(byKind("registry-commits")[0]?.detail, "1111111");
    // The impact state and resolver flag 6 name the same sibling once.
    assert.deepEqual(signals.drift, [
      { upstream: "up/sib.ts", plusplus: "pp/sib.ts", state: "changed" },
    ]);
    assert.deepEqual(computeSyncStats({ ...facts, impact: null }).signals.drift, [
      { upstream: "up/sib.ts", plusplus: "pp/sib.ts", state: "changed" },
    ]);
  });

  it("report parsers read commit paths, added exports and declared names", () => {
    const log = "\u0001aaa\0\nx.ts\0y z.ts\0\u0001bbb\0\n";
    assert.deepEqual(parseCommitPaths(log), [
      { sha: "aaa", paths: ["x.ts", "y z.ts"] },
      { sha: "bbb", paths: [] },
    ]);
    const diff = [
      "+++ b/src/new file.ts\t",
      "+export default async function load() {}",
      "+export const value = 1;",
      "+const hidden = 2;",
      "+++ /dev/null",
      "+export class Gone {}",
    ].join("\n");
    assert.deepEqual(parseAddedExports(diff), [
      { name: "load", path: "src/new file.ts" },
      { name: "value", path: "src/new file.ts" },
    ]);
    assert.deepEqual(
      exportedNamesOf("pp.ts", "export type Alpha = 1;\nexport enum Beta {}\nlet gamma;\n"),
      [
        { name: "Alpha", path: "pp.ts" },
        { name: "Beta", path: "pp.ts" },
      ],
    );
  });

  it("report summary renders rates, gate halts, signals and the legend", () => {
    const stats = computeSyncStats(facts);
    const base: DryRunReport = {
      schemaVersion: 4,
      requestedTag: TAG,
      tag: TAG,
      baseSha: sha("b"),
      mergeBaseSha: sha("d"),
      upstreamSha: sha("c"),
      mergeCommit: null,
      tree: null,
      status: "conflict",
      incomingPaths: [],
      impact: null,
      conflicts: [],
      seamRefreshProblems: [],
      windowsPackages: [],
    };
    const summary = renderDryRunSummary({ ...base, ...stats }, null);
    assert.include(summary, "- Rate per unit: 2/4 (50%)");
    assert.include(summary, "- Rate per upstream event: 2/4 (50%)");
    assert.include(summary, "- Rate per sync: 1/1 (100%)");
    assert.include(summary, "## Gate halts in ++ files (1)");
    assert.include(summary, "③ `legacy.ts`: `legacy fork delta`");
    assert.include(summary, "### Convergence (5) (5)");
    assert.include(
      summary,
      "- override-anchor `alpha` `src/a.ts`: override alpha.one: anchor changed",
    );
    assert.include(summary, "### Sibling drift (6) (1)");
    assert.include(summary, "- `up/sib.ts` -> `pp/sib.ts`: changed");
    assert.include(summary, "Legend: Rate per unit:");
    const old = renderDryRunSummary(base, null);
    assert.notInclude(old, "Rate per unit");
    assert.notInclude(old, "## Signals");
  });

  it("report accepts schemaVersion 4 and rejects 3", () => {
    const real = {
      tag: TAG,
      baseSha: sha("b"),
      upstreamSha: sha("c"),
      headSha: sha("e"),
      headTree: sha("f"),
      mergeBaseSha: sha("d"),
      incomingPaths: ["upstream.txt"],
      impact: emptyImpact(sha("c")),
    };
    const current: DryRunReport = {
      schemaVersion: 4,
      requestedTag: TAG,
      tag: TAG,
      baseSha: real.baseSha,
      mergeBaseSha: real.mergeBaseSha,
      upstreamSha: real.upstreamSha,
      mergeCommit: sha("a"),
      tree: real.headTree,
      status: "clean",
      incomingPaths: ["upstream.txt"],
      impact: real.impact,
      conflicts: [],
      seamRefreshProblems: [],
      windowsPackages: [],
      resolver: { paths: [], stops: [] },
    };
    assert.deepEqual(validateHotspotReport(current, real), []);
    assert.isNotEmpty(validateHotspotReport({ ...current, schemaVersion: 3 as 4 }, real));
  });

  it.effect("report decodes the committed sync history with the pre-stats strict decoder", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const text = yield* fs.readFileString(
        NodeURL.fileURLToPath(new URL(`../${SYNC_HISTORY_PATH}`, import.meta.url)),
      );
      const strict = yield* decodePreStatsHistory(text);
      assert.isAbove(strict.syncs.length, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("report sync history decoding ignores an unknown key", () =>
    Effect.gen(function* () {
      const text = jsonText({
        version: 1,
        extra: true,
        syncs: [{ tag: TAG, conflicts: [], dropped: [], futureField: 1 }],
      });
      const history = yield* parseSyncHistory(text);
      assert.deepEqual(
        history.syncs.map((entry) => entry.tag),
        [TAG],
      );
      assert.isTrue((yield* Effect.flip(decodePreStatsHistory(text))) !== undefined);
    }),
  );

  it("report sync stats upsert replaces the entry of the same tag", () => {
    const entry = (rate: number, tag = TAG) => ({
      tag,
      rates: {
        unit: { hit: rate, total: 4 },
        event: { hit: 0, total: 0 },
        sync: { hit: 0, total: 1 },
      },
      stops: [],
      gateHalts: [],
      signals: { convergence: [], drift: [] },
    });
    const first = upsertSyncStatsEntry(
      { version: 1, syncs: [entry(1), entry(0, "v0.0.1")] },
      entry(3),
    );
    assert.deepEqual(
      first.syncs.map((sync) => [sync.tag, sync.rates.unit.hit]),
      [
        ["v0.0.1", 0],
        [TAG, 3],
      ],
    );
  });

  it.live(
    "report dry run records rates and signals and verify upserts the sync-stats sidecar",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* makeRepositoryFixture({
            variant: "clean",
            baseFiles: { "sib.ts": "export const sib = 1;\n" },
            forkFiles: { "pp.ts": "export const ppName = 1;\n" },
            siblings: [
              {
                feature: "demo",
                upstream: "sib.ts",
                plusplus: "pp.ts",
                fingerprint: PLACEHOLDER_FINGERPRINT,
              },
            ],
            extraUpstreamFiles: {
              "sib.ts": "export const sib = 2;\n",
              "extra.ts": "export const ppName = 3;\n",
            },
          });
          const spawner = yield* localFetchSpawner(fixture);
          const path = yield* Path.Path;
          const paths = dryRunPaths(fixture, path);

          const report = yield* withSpawner(spawner)(
            dryRunUpstreamSync({
              tag: TAG,
              cwd: fixture.cwd,
              ...paths,
              githubOutput: false,
              windowsPackages: [],
            }),
          );
          assert.equal(report.status, "clean");
          assert.deepEqual(report.rates?.unit, { hit: 0, total: 0 });
          assert.deepEqual(report.rates?.event, { hit: 0, total: 1 });
          assert.deepEqual(report.rates?.sync, { hit: 0, total: 1 });
          assert.deepEqual(report.signals?.drift, [
            { upstream: "sib.ts", plusplus: "pp.ts", state: "changed" },
          ]);
          assert.deepEqual(report.gateHalts, []);
          const kinds = report.signals?.convergence.map((signal) => signal.kind);
          assert.deepEqual(kinds, ["export-name", "registry-commits"]);
          assert.equal(report.signals?.convergence[0]?.path, "extra.ts");
          assert.include(report.signals?.convergence[0]?.detail, "pp.ts");
          assert.equal(report.signals?.convergence[1]?.feature, "demo");

          yield* fixture.git(["switch", "--detach", fixture.forkHead]);
          const options = { tag: TAG, cwd: fixture.cwd };
          yield* Effect.gen(function* () {
            yield* prepareUpstreamSync(options);
            yield* verifyUpstreamSync(options);
            const readStats = Effect.gen(function* () {
              return yield* parseSyncStats(yield* fixture.git(["show", `:${SYNC_STATS_PATH}`]));
            });
            const stats = yield* readStats;
            assert.deepEqual(
              stats.syncs.map((sync) => sync.tag),
              [TAG],
            );
            assert.equal(stats.syncs[0]?.upstreamRef, fixture.upstreamHead);
            assert.deepEqual(stats.syncs[0]?.rates, report.rates);
            assert.deepEqual(stats.syncs[0]?.signals, report.signals);
            // The history keeps its shape: no key beyond the pre-stats schema.
            const historyText = yield* fixture.git(["show", `:${SYNC_HISTORY_PATH}`]);
            yield* decodePreStatsHistory(historyText);
            yield* verifyUpstreamSync(options);
            assert.equal((yield* readStats).syncs.length, 1);
          }).pipe(withSpawner(spawner));
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it("report events count a conflicted file with two ungrouped seams once, with no commit event", () => {
    const seam = (id: string) => ({
      id,
      feature: "alpha",
      mechanism: "hook" as const,
      anchor: { symbol: id },
      fingerprint: PLACEHOLDER_FINGERPRINT,
    });
    const { rates } = computeSyncStats({
      ...facts,
      registry: {
        ...facts.registry,
        files: { "src/two.ts": { delta: [1, 1], seams: [seam("one"), seam("two")] } },
        siblings: [],
      },
      incomingPaths: ["src/two.ts"],
      impact: null,
      conflicts: [{ path: "src/two.ts", stages: [1, 2, 3] }],
      resolver: undefined,
      workflowHalts: [],
      commits: [{ sha: "4".repeat(40), paths: ["src/two.ts"] }],
    });
    assert.deepEqual(rates.event, { hit: 1, total: 1 });
    assert.deepEqual(rates.unit, { hit: 1, total: 1 });
  });

  it.live("report export names compare against fork-added files, not modified upstream files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({
          variant: "clean",
          baseFiles: { "seam.ts": "export const seamName = 1;\n" },
          forkFiles: {
            "seam.ts": "export const seamName = 1;\nexport const forkOnlyInSeam = 1;\n",
            "pp.ts": "export const ppName = 1;\n",
          },
          registryFiles: {
            "seam.ts": {
              delta: [1, 1],
              seams: [
                {
                  id: "demo.seam",
                  feature: "demo",
                  mechanism: "hook",
                  anchor: { symbol: "seamName" },
                  fingerprint: PLACEHOLDER_FINGERPRINT,
                },
              ],
            },
          },
          extraUpstreamFiles: {
            "added.ts":
              "export const seamName = 2;\nexport const forkOnlyInSeam = 2;\nexport const ppName = 3;\n",
          },
        });
        const spawner = yield* localFetchSpawner(fixture);
        const path = yield* Path.Path;
        const report = yield* withSpawner(spawner)(
          dryRunUpstreamSync({
            tag: TAG,
            cwd: fixture.cwd,
            ...dryRunPaths(fixture, path),
            githubOutput: false,
            windowsPackages: [],
          }),
        );
        const details = (report.signals?.convergence ?? [])
          .filter((signal) => signal.kind === "export-name")
          .map((signal) => signal.detail);
        assert.equal(details.length, 1);
        assert.include(details[0], "ppName");
        assert.include(details[0], "pp.ts");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("report sync-stats keeps prepare's stops and conflicts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({ variant: "clean" });
        const spawner = yield* localFetchSpawner(fixture);
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* fixture.git(["switch", "--detach", fixture.forkHead]);
        const options = { tag: TAG, cwd: fixture.cwd };
        yield* Effect.gen(function* () {
          yield* prepareUpstreamSync(options);
          const recordPath = path.join(fixture.cwd, ".git", "upstream-sync.resolver.json");
          const record = JSON.parse(yield* fs.readFileString(recordPath));
          assert.deepEqual(record.stops, []);
          assert.deepEqual(record.conflicts, []);
          yield* fs.writeFileString(
            recordPath,
            JSON.stringify({
              ...record,
              stops: [
                { stop: 4, path: "app.ts", reason: "lockfile regeneration failed" },
                { stop: 3, path: "stray.txt", reason: "stray conflict" },
              ],
              conflicts: [{ path: "app.ts", stages: [2, 3] }],
            }),
          );
          yield* verifyUpstreamSync(options);
          const stats = yield* parseSyncStats(yield* fixture.git(["show", `:${SYNC_STATS_PATH}`]));
          const entry = stats.syncs[0];
          assert.deepEqual(
            entry?.stops.map((stop) => [stop.stop, stop.path]),
            [
              [4, "app.ts"],
              [3, "stray.txt"],
            ],
          );
          assert.deepEqual(
            entry?.gateHalts.map((halt) => [halt.stop, halt.path]),
            [[4, "app.ts"]],
          );
          assert.deepEqual(entry?.rates.sync, { hit: 1, total: 1 });
        }).pipe(withSpawner(spawner));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("upstream-sync already integrated events", () => {
  it.live("emits the terminal event as JSONL and keeps the human message", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fixture = yield* makeRepositoryFixture({ variant: "clean" });
        const spawner = yield* localFetchSpawner(fixture);
        const integratedTag = "v1.2.2";
        yield* fixture.git(["tag", integratedTag, `${fixture.forkHead}^`]);
        yield* fixture.git([
          "push",
          fixture.upstreamLocalUrl,
          `refs/tags/${integratedTag}:refs/tags/${integratedTag}`,
        ]);
        const options = { tag: integratedTag, cwd: fixture.cwd };

        const jsonl = yield* captureStdout(
          withSpawner(spawner)(prepareUpstreamSync({ ...options, events: "jsonl" })),
        );
        assert.deepStrictEqual(jsonl.value, { branch: null });
        assert.deepStrictEqual(
          jsonl.lines.map((line) => decodeSyncEvent(line)),
          [{ _tag: "syncAlreadyIntegrated", tag: integratedTag, baseRef: "origin/main" }],
        );

        const human = yield* captureStdout(withSpawner(spawner)(prepareUpstreamSync(options)));
        assert.deepStrictEqual(human.lines, [
          `${integratedTag} is already integrated into origin/main; no merge is needed.`,
        ]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("upstream-sync jsonl failure reporting", () => {
  it("keeps stdout decodable and reports the failure on stderr", () => {
    const repoRoot = NodeURL.fileURLToPath(new URL("..", import.meta.url));
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "scripts/upstream-sync.ts",
        "verify",
        "--tag",
        "bogus",
        "--cwd",
        repoRoot,
        "--events",
        "jsonl",
      ],
      { cwd: repoRoot, encoding: "utf8" },
    );

    assert.notStrictEqual(result.status, 0);
    assert.notStrictEqual(result.stderr.trim(), "");
    for (const line of result.stdout.split(/\r?\n/).filter((entry) => entry.trim() !== "")) {
      decodeSyncEvent(line);
    }
  });
});

describe("upstream-sync jsonl workflow note", () => {
  it.live("routes the unlisted-workflow note to stderr and keeps stdout empty", () =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        native.spawn(
          ChildProcess.isStandardCommand(command) && command.command === "gh"
            ? fakeGhCommand({ stdout: "", stderr: "", exitCode: 0 })
            : command,
        ),
      );
      const stdout: Array<string> = [];
      const stderr: Array<string> = [];
      yield* withSpawner(spawner)(
        requireForgeWorkflowsDisabled(
          process.cwd(),
          { disabled: ["release.yml"], allowed: [] },
          { events: "jsonl" },
        ),
      ).pipe(
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => void stdout.push(args.join(" ")),
          error: (...args: ReadonlyArray<unknown>) => void stderr.push(args.join(" ")),
        }),
      );
      assert.deepStrictEqual(stdout, []);
      assert.match(stderr.join(" "), /Workflow gate: GitHub does not list/);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("upstream-sync i18n overlay gate", () => {
  const overlayCheckSpawner = (check: { readonly stderr: string; readonly exitCode: number }) =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      return ChildProcessSpawner.make((command) => {
        const [script, subcommand] = ChildProcess.isStandardCommand(command) ? command.args : [];
        if (script !== "scripts/plusplus-i18n.ts" || subcommand !== "check") {
          return native.spawn(command);
        }
        return native.spawn(fakeGhCommand({ stdout: "", ...check }));
      });
    });

  it.live("passes when the ++ overlay check exits 0", () =>
    Effect.gen(function* () {
      const spawner = yield* overlayCheckSpawner({ stderr: "", exitCode: 0 });
      yield* withSpawner(spawner)(
        requireI18nOverlay(NodeURL.fileURLToPath(new URL("..", import.meta.url)), "v9.9.9"),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("halts with the check output when the ++ overlay check fails", () =>
    Effect.gen(function* () {
      const spawner = yield* overlayCheckSpawner({
        stderr: "apps/web: abc is missing from the overlay en.json",
        exitCode: 1,
      });
      const error = yield* withSpawner(spawner)(
        requireI18nOverlay(NodeURL.fileURLToPath(new URL("..", import.meta.url)), "v9.9.9"),
      ).pipe(Effect.flip);
      assert.match(error.message, /i18n overlay gate \(halt ④\).*v9\.9\.9/);
      assert.include(error.message, "abc is missing from the overlay en.json");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
