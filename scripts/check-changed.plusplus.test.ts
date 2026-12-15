// oxlint-disable effecttsgo/node-builtin-import -- builds a real git fixture repo and runs the script as a child process.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { expect } from "vite-plus/test";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { checkJobResults, ciOnlyJobs, runInBatches, runInPatternBatches } from "./check-changed.ts";

describe("check:changed", () => {
  it("lists the CI-only jobs the remaining gates keep, in summary order", () => {
    assert.deepStrictEqual(
      ciOnlyJobs({ test: true, build: true, rust: true, release_smoke: true, windows: true }),
      ["full test suites", "build", "rust", "release smoke", "windows"],
    );
    assert.deepStrictEqual(ciOnlyJobs({ test_server: true }), ["full test suites"]);
    assert.deepStrictEqual(ciOnlyJobs({ test_web: true }), ["full test suites"]);
    assert.deepStrictEqual(ciOnlyJobs({ windows: true }), ["windows"]);
  });

  it("omits CI-only jobs whose gate is off", () => {
    assert.deepStrictEqual(ciOnlyJobs({ test: false, build: true, rust: false }), ["build"]);
    assert.deepStrictEqual(ciOnlyJobs({ windows: false }), []);
    assert.deepStrictEqual(ciOnlyJobs({}), []);
  });

  it("never reinstates the deleted mobile native gate", () => {
    // The fork's free CI graph has no mobile native job; a stray mobile_native
    // gate must not put the label back in the summary.
    const staleGate: Record<string, boolean> = { mobile_native: true };
    assert.deepStrictEqual(ciOnlyJobs(staleGate), []);
  });

  // A complete green run in the shape of GitHub's toJSON(needs). `changes`
  // carries the gates and the fail_open all-clear the shared policy reads.
  type JobEntry = { result?: string | undefined; outputs?: Record<string, string> };
  type Needs = Record<string, JobEntry>;
  const greenNeeds = (gates: Record<string, string> = {}): Needs => ({
    changes: {
      result: "success",
      outputs: { fail_open: "false", sync_designation_error: "false", ...gates },
    },
    lint: { result: "success" },
    build: { result: "success" },
    test: { result: "success" },
    test_web: { result: "success" },
    test_server: { result: "success" },
    rust: { result: "success" },
    release_smoke: { result: "success" },
    shared_persistence_compat: { result: "success" },
    windows: { result: "success" },
    sync: { result: "success" },
    divergent_tests: { result: "success" },
  });
  const withJob = (needs: Needs, job: string, entry: JobEntry): Needs => ({
    ...needs,
    [job]: entry,
  });

  it("passes the CI graph when every job, Windows included, succeeds healthy", () => {
    assert.deepStrictEqual(checkJobResults(greenNeeds({ windows: "true" })), []);
    // A server shard detects before skipping its test steps, so it normally
    // succeeds even with its gate off; success needs no gate explanation.
    assert.deepStrictEqual(checkJobResults(greenNeeds({ test_server: "false" })), []);
  });

  it("allows a skipped optional job only when every gate it represents is off", () => {
    // Build merges the build, typecheck and desktop_launch gates, so all must be off.
    assert.deepStrictEqual(
      checkJobResults(
        withJob(
          greenNeeds({ build: "false", typecheck: "false", desktop_launch: "false" }),
          "build",
          {
            result: "skipped",
          },
        ),
      ),
      [],
    );
    assert.deepStrictEqual(
      checkJobResults(withJob(greenNeeds({ windows: "false" }), "windows", { result: "skipped" })),
      [],
    );
    assert.isNotEmpty(
      checkJobResults(
        withJob(greenNeeds({ build: "true", typecheck: "false" }), "build", {
          result: "skipped",
        }),
      ),
    );
    assert.isNotEmpty(
      checkJobResults(withJob(greenNeeds({ windows: "true" }), "windows", { result: "skipped" })),
    );
    // A gate the changes job never emitted explains nothing.
    assert.isNotEmpty(checkJobResults(withJob(greenNeeds(), "windows", { result: "skipped" })));
  });

  it("fails on empty needs, a missing expected job, and an extra job", () => {
    assert.isNotEmpty(checkJobResults({}));
    for (const job of Object.keys(greenNeeds())) {
      const needs = greenNeeds();
      delete needs[job];
      assert.isNotEmpty(checkJobResults(needs), `removing ${job} must fail`);
    }
    // mobile_native_static_analysis left the graph; a stale entry in needs
    // must fail rather than pass silently.
    assert.isNotEmpty(
      checkJobResults(
        withJob(greenNeeds(), "mobile_native_static_analysis", { result: "skipped" }),
      ),
    );
  });

  it("fails closed on failure, cancellation, and missing or unknown results", () => {
    for (const result of ["failure", "cancelled", "timed_out", undefined]) {
      assert.isNotEmpty(
        checkJobResults(withJob(greenNeeds({ windows: "false" }), "windows", { result })),
        `result ${result} must fail`,
      );
    }
    // Whatever the gates say, and on always-on jobs too.
    assert.isNotEmpty(
      checkJobResults(withJob(greenNeeds({ test: "false" }), "test", { result: "cancelled" })),
    );
    assert.isNotEmpty(checkJobResults(withJob(greenNeeds(), "lint", { result: "failure" })));
  });

  it("never lets an always-on job skip", () => {
    for (const job of ["changes", "lint", "shared_persistence_compat"]) {
      assert.isNotEmpty(
        checkJobResults(withJob(greenNeeds(), job, { result: "skipped" })),
        `${job} must never skip`,
      );
    }
  });

  it("fails a fail-open detection even with every job green", () => {
    const failOpen = greenNeeds();
    failOpen.changes = { result: "success", outputs: { fail_open: "true" } };
    assert.isNotEmpty(checkJobResults(failOpen));
    // A missing all-clear is as bad as an explicit true.
    const missing = greenNeeds();
    missing.changes = { result: "success", outputs: {} };
    assert.isNotEmpty(checkJobResults(missing));
    const noOutputs = greenNeeds();
    noOutputs.changes = { result: "success" };
    assert.isNotEmpty(checkJobResults(noOutputs));
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
// Git for Windows rejects the null device as a config path, so use an empty file.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "t3-check-changed-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));
const fixtureConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

function launcherFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  write(".gitignore", "node_modules/\nrecords/\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write(
    "package.json",
    JSON.stringify({
      type: "module",
      scripts: {
        "knip:check:files": "knip --include files",
        "knip:check:exports": "knip --exports",
      },
    }),
  );
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(
    "node_modules/vite-plus/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/vite-plus/cli.js",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.writeFileSync(path.join(process.env.RECORDS, process.pid + '.json'), JSON.stringify({ args, cwd: process.cwd() }));
    console.log('fixture stdout: ' + args[0]);
    console.error('fixture stderr: ' + args[0]);
    process.exit(args.includes(process.env.FAIL_STEP) ? 23 : 0);
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform.
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8").replace(
      "vitePlusCommand(args, platform)",
      'vitePlusCommand(args, "win32")',
    ),
  );
  for (const name of ["effect", "@effect/platform-node", "@t3tools/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const records = NodePath.join(root, "records");
  NodeFS.mkdirSync(records);
  return {
    root,
    source,
    write,
    run(failStep = "", extraEnv: Record<string, string> = {}) {
      return NodeChildProcess.spawnSync(process.execPath, ["scripts/check-changed.ts", "HEAD"], {
        cwd: root,
        encoding: "utf8",
        env: {
          ...env,
          UPSTREAM_SYNC_FINISH_TAG: "",
          TEMP: NodeOS.tmpdir(),
          RECORDS: records,
          FAIL_STEP: failStep,
          ...extraEnv,
        },
      });
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      NodeFS.readdirSync(records).map((file) =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
      ),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("forwards the resolved base to the fork boundaries step", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const head = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: project.root,
    encoding: "utf8",
    env,
  }).trim();
  expect(
    project.calls().find(({ args }) => args[0] === "run" && args[1] === "check:fork-boundaries")
      ?.args,
  ).toEqual(["run", "check:fork-boundaries", head]);
});

it("propagates a failing fork boundaries step", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("check:fork-boundaries");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("FAIL  fork boundaries");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

const CACHED_RUN_MESSAGE = "Nothing changed since the last passing run.";

describe("the pass cache", () => {
  it("replays a pass for the same inputs", () => {
    using project = launcherFixture();
    project.write(project.source, "export const value = 2;\n");
    expect(project.run().status).toBe(0);
    expect(project.run().stdout).toContain(CACHED_RUN_MESSAGE);
  });

  it("never replays a pass cached without the Finish tag for a Finish run, or back", () => {
    using project = launcherFixture();
    project.write(project.source, "export const value = 2;\n");
    expect(project.run().status).toBe(0);
    const finish = project.run("", { UPSTREAM_SYNC_FINISH_TAG: "v9.9.9" });
    expect(finish.status, finish.stdout + finish.stderr).toBe(0);
    expect(finish.stdout).not.toContain(CACHED_RUN_MESSAGE);
    expect(project.run("", { UPSTREAM_SYNC_FINISH_TAG: "v9.9.9" }).stdout).toContain(
      CACHED_RUN_MESSAGE,
    );
    expect(project.run("", { UPSTREAM_SYNC_FINISH_TAG: "v9.9.10" }).stdout).not.toContain(
      CACHED_RUN_MESSAGE,
    );
  });

  it("never replays a pass cached for a release ref that has since moved or vanished", () => {
    using project = launcherFixture();
    project.write(project.source, "export const value = 2;\n");
    const git = (...args: Array<string>) =>
      NodeChildProcess.execFileSync("git", args, {
        cwd: project.root,
        encoding: "utf8",
        env,
      }).trim();
    const releaseRef = "refs/upstream-sync/v9.9.9";
    const finishEnv = { UPSTREAM_SYNC_FINISH_TAG: "v9.9.9" };
    git("update-ref", releaseRef, "HEAD");
    expect(project.run("", finishEnv).status).toBe(0);
    expect(project.run("", finishEnv).stdout).toContain(CACHED_RUN_MESSAGE);

    git("update-ref", releaseRef, git("commit-tree", "HEAD^{tree}", "-m", "elsewhere"));
    const moved = project.run("", finishEnv);
    expect(moved.status, moved.stdout + moved.stderr).toBe(0);
    expect(moved.stdout).not.toContain(CACHED_RUN_MESSAGE);
    expect(project.run("", finishEnv).stdout).toContain(CACHED_RUN_MESSAGE);

    git("update-ref", "-d", releaseRef);
    expect(project.run("", finishEnv).stdout).not.toContain(CACHED_RUN_MESSAGE);
  });

  it("never replays a pass cached outside a merge for one inside it", () => {
    using project = launcherFixture();
    project.write(project.source, "export const value = 2;\n");
    expect(project.run().status).toBe(0);
    const head = NodeChildProcess.execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: project.root,
      encoding: "utf8",
      env,
    }).trim();
    NodeFS.writeFileSync(NodePath.join(project.root, ".git", "MERGE_HEAD"), `${head}\n`);
    const merging = project.run();
    expect(merging.status, merging.stdout + merging.stderr).toBe(0);
    expect(merging.stdout).not.toContain(CACHED_RUN_MESSAGE);
    expect(project.run().stdout).toContain(CACHED_RUN_MESSAGE);
  });
});

describe("runInPatternBatches", () => {
  const WINDOWS_COMMAND_LINE_LIMIT = 32_767;
  const commandLineLength = (args: ReadonlyArray<string>) =>
    args.reduce((sum, arg) => sum + arg.length + 3, 0);
  const prefix = ["test", "run", "apps/web/src/reactCompilerCoverage.test.ts"];
  // Well over the limit: a sync of about a thousand client files.
  const patterns = Array.from(
    { length: 800 },
    (_, index) => `compiles apps/web/src/components/some/deeply/nested/file-${index}\\.tsx$`,
  );

  it.effect("splits an overlong pattern list under the Windows limit, covering every pattern", () =>
    Effect.gen(function* () {
      const whole = [...prefix, "-t", patterns.join("|")];
      assert.isAbove(commandLineLength(whole), WINDOWS_COMMAND_LINE_LIMIT);
      const calls: Array<ReadonlyArray<string>> = [];
      const result = yield* runInPatternBatches(prefix, patterns, (args) =>
        Effect.sync(() => {
          calls.push(args);
          return { ok: true, output: `batch ${calls.length}` };
        }),
      );
      assert.isAbove(calls.length, 1);
      for (const call of calls) {
        assert.deepStrictEqual(call.slice(0, prefix.length), prefix);
        assert.strictEqual(call[prefix.length], "-t");
        assert.lengthOf(call, prefix.length + 2);
        assert.isBelow(commandLineLength(call), WINDOWS_COMMAND_LINE_LIMIT);
      }
      assert.deepStrictEqual(
        calls.flatMap((call) => call[prefix.length + 1]!.split("|")),
        patterns,
      );
      assert.deepStrictEqual(result, {
        ok: true,
        output: calls.map((_, index) => `batch ${index + 1}`).join("\n"),
      });
    }),
  );

  it.effect("fails before spawning when one pattern cannot fit the budget", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      const oversized = "x".repeat(WINDOWS_COMMAND_LINE_LIMIT);
      const result = yield* runInPatternBatches(prefix, [patterns[0]!, oversized], (args) =>
        Effect.sync(() => {
          calls.push(args);
          return { ok: true, output: "" };
        }),
      );
      assert.deepStrictEqual(calls, []);
      assert.isFalse(result.ok);
      assert.include(result.output, "command-line budget");
    }),
  );

  it.effect("fails before spawning when the fixed prefix cannot fit the budget", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      const result = yield* runInPatternBatches(
        [...prefix, "y".repeat(WINDOWS_COMMAND_LINE_LIMIT)],
        patterns.slice(0, 3),
        (args) =>
          Effect.sync(() => {
            calls.push(args);
            return { ok: true, output: "" };
          }),
      );
      assert.deepStrictEqual(calls, []);
      assert.isFalse(result.ok);
      assert.include(result.output, "command-line budget");
    }),
  );

  it.effect("runs a list under the budget once, unchanged", () =>
    Effect.gen(function* () {
      const calls: Array<ReadonlyArray<string>> = [];
      yield* runInPatternBatches(prefix, patterns.slice(0, 3), (args) =>
        Effect.sync(() => {
          calls.push(args);
          return { ok: true, output: "" };
        }),
      );
      assert.deepStrictEqual(calls, [[...prefix, "-t", patterns.slice(0, 3).join("|")]]);
    }),
  );

  it.effect("fails the step when any batch fails", () =>
    Effect.gen(function* () {
      let call = 0;
      const result = yield* runInPatternBatches(prefix, patterns, () =>
        Effect.sync(() => {
          call++;
          return { ok: call !== 2, output: `batch ${call}` };
        }),
      );
      assert.isFalse(result.ok);
      assert.include(result.output, "batch 2");
    }),
  );
});

describe("runInBatches", () => {
  // CreateProcess's limit; quoting adds at most two characters and a space per argument.
  const WINDOWS_COMMAND_LINE_LIMIT = 32_767;
  const commandLineLength = (args: ReadonlyArray<string>) =>
    args.reduce((sum, arg) => sum + arg.length + 3, 0);
  const prefix = ["fmt", "--check", "--no-error-on-unmatched-pattern"];
  const files = Array.from(
    { length: 1152 },
    (_, index) => `apps/web/src/components/some/deeply/nested/file-${index}.tsx`,
  );
  const isFile = (arg: string) => files.includes(arg);

  it.effect(
    "splits an overlong file list under the Windows limit, keeping every file in order",
    () =>
      Effect.gen(function* () {
        assert.isAbove(commandLineLength([...prefix, ...files]), WINDOWS_COMMAND_LINE_LIMIT);
        const calls: Array<ReadonlyArray<string>> = [];
        const result = yield* runInBatches([...prefix, ...files], isFile, (args) =>
          Effect.sync(() => {
            calls.push(args);
            return { ok: true, output: `batch ${calls.length}` };
          }),
        );
        assert.isAbove(calls.length, 1);
        for (const call of calls) {
          assert.deepStrictEqual(call.slice(0, prefix.length), prefix);
          assert.isBelow(commandLineLength(call), WINDOWS_COMMAND_LINE_LIMIT);
        }
        assert.deepStrictEqual(
          calls.flatMap((call) => call.slice(prefix.length)),
          files,
        );
        assert.deepStrictEqual(result, {
          ok: true,
          output: calls.map((_, index) => `batch ${index + 1}`).join("\n"),
        });
      }),
  );

  it.effect("fails the step when any batch fails and keeps every batch's output", () =>
    Effect.gen(function* () {
      let call = 0;
      const result = yield* runInBatches([...prefix, ...files], isFile, () =>
        Effect.sync(() => {
          call++;
          return { ok: call !== 2, output: `batch ${call}` };
        }),
      );
      assert.isFalse(result.ok);
      assert.include(result.output, "batch 2");
      assert.include(result.output, `batch ${call}`);
    }),
  );

  it.effect("runs an overlong command with nothing after its last option once", () =>
    Effect.gen(function* () {
      const args = ["test", "run", ...files, "-t", "pattern"];
      const calls: Array<ReadonlyArray<string>> = [];
      const result = yield* runInBatches(args, isFile, (batch) =>
        Effect.sync(() => {
          calls.push(batch);
          return { ok: false, output: "failed" };
        }),
      );
      assert.deepStrictEqual(calls, [args]);
      assert.isFalse(result.ok);
    }),
  );

  it.effect("never splits an overlong command that ends in non-file arguments", () =>
    Effect.gen(function* () {
      const filters = files.flatMap((file) => ["--filter", file.replace(/\.tsx$/, "")]);
      const args = ["run", "--parallel", ...filters, "typecheck"];
      assert.isAbove(commandLineLength(args), WINDOWS_COMMAND_LINE_LIMIT);
      const calls: Array<ReadonlyArray<string>> = [];
      yield* runInBatches(args, isFile, (batch) =>
        Effect.sync(() => {
          calls.push(batch);
          return { ok: true, output: "" };
        }),
      );
      assert.deepStrictEqual(calls, [args]);
    }),
  );

  it.effect("runs a command under the budget once, unchanged", () =>
    Effect.gen(function* () {
      const args = ["test", "run", "a.test.ts", "-t", "pattern"];
      const calls: Array<ReadonlyArray<string>> = [];
      const result = yield* runInBatches(args, isFile, (batch) =>
        Effect.sync(() => {
          calls.push(batch);
          return { ok: false, output: "failed" };
        }),
      );
      assert.deepStrictEqual(calls, [args]);
      assert.deepStrictEqual(result, { ok: false, output: "failed" });
    }),
  );
});
