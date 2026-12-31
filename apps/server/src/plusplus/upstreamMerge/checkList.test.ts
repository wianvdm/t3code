import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { Item, Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { UPSTREAM_URL } from "../../../../../scripts/upstreamSync/core.ts";
import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import {
  capFindings,
  type CheckId,
  commandChecks,
  MAX_FINDINGS,
  queuedChecks,
  regenerateTranslations,
  type Subject,
} from "./checkList.ts";
import { RunStore } from "./modules.ts";
import * as Process from "./process.ts";

const TAG = "v1.2.3";
const BUDGET = "apps/server/src/provider/agentContextBudget.json";
const CATALOG = "apps/web/src/plusplus/i18n/translations/de.json";
const ENGLISH = "apps/web/src/plusplus/i18n/translations/en.json";
const BOUNDARIES = "scripts/check-fork-boundaries.ts";
const CLEAN = {
  ELECTRON_RUN_AS_NODE: undefined,
  UPSTREAM_SYNC: undefined,
  SYNC_DESIGNATION_ERROR: undefined,
  SYNC_MERGE_RESULT: undefined,
  UPSTREAM_SYNC_FINISH_TAG: undefined,
  VITEST_MAX_WORKERS: undefined,
  UPDATE_SNAPSHOT: undefined,
  NODE_ENV: undefined,
  T3_RUN_DIVERGENT_TESTS: undefined,
};
const RAN_OUT_OF_TIME =
  "It ran out of time. That can be a busy computer or a real hang. Close other programs and run the checks again. If it repeats, it is a real fault.";
const SYNC = {
  UPSTREAM_SYNC: "true",
  SYNC_DESIGNATION_ERROR: "false",
  SYNC_MERGE_RESULT: "success",
};

interface Answer {
  readonly exitCode?: number;
  readonly stdout?: ReadonlyArray<string>;
  readonly stderr?: ReadonlyArray<string>;
}

interface Call {
  readonly name: string;
  readonly folder: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly limited: boolean;
}

type Behaviour = (
  name: string,
) =>
  | Answer
  | Effect.Effect<Answer, Process.ProcessSpawnError | Process.ProcessTimeoutError>
  | undefined;

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-checks-git-" })),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const BASE_FILES: Readonly<Record<string, string>> = {
  "package.json": "{}\n",
  "apps/server/package.json": "{}\n",
  "apps/web/package.json": "{}\n",
  "apps/marketing/package.json": "{}\n",
  "apps/marketing/vite.config.ts": 'tasks: { typecheck: { command: "astro check" } }\n',
  "packages/plusplus/package.json": '{"scripts":{"typecheck":"tsrs"}}\n',
  "packages/plusplus-extensions/package.json": '{"scripts":{"test":"vp test"}}\n',
  "scripts/plusplus-i18n.ts": "// script\n",
  "apps/marketing/src/page.astro": "a\n",
  "apps/server/src/a.ts": "a\n",
  "apps/server/src/a.test.ts": "a\n",
  "apps/server/src/ab.test.ts": "a\n",
  "apps/server/src/b.test.ts": "a\n",
  "apps/server/src/rule.ts": "a\n",
  "apps/server/src/rule.test.ts": "a\n",
  "apps/server/src/x.plusplus.test.ts": "a\n",
  "apps/web/src/untouched.plusplus.test.ts": "a\n",
  ".github/scripts/gate.cjs": "a\n",
  ".github/scripts/gate.test.cjs": "a\n",
  [BUDGET]: '{"toolBytes":100,"appendBytes":50}\n',
  [CATALOG]: "{}\n",
};

const makeFixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-checks-" });

  const write = Effect.fnUntraced(function* (file: string, content: string) {
    const target = path.join(folder, file);
    yield* fs.makeDirectory(path.dirname(target), { recursive: true });
    yield* fs.writeFileString(target, content);
  }, Effect.orDie);
  const git = (...args: ReadonlyArray<string>) =>
    driver.execute({ operation: "checkList.test", cwd: folder, args }).pipe(
      Effect.map((result) => result.stdout.trim()),
      Effect.orDie,
    );
  const commitAll = (message: string) =>
    git("add", "--all").pipe(
      Effect.andThen(git("commit", "--quiet", "-m", message)),
      Effect.andThen(git("rev-parse", "HEAD")),
    );

  yield* git("init", "--quiet", "--initial-branch=main");
  yield* git("config", "user.name", "Test");
  yield* git("config", "user.email", "test@example.com");
  yield* git("config", "commit.gpgsign", "false");
  yield* git("config", "core.autocrlf", "false");
  for (const [file, content] of Object.entries(BASE_FILES)) yield* write(file, content);
  yield* commitAll("start");
  yield* git("switch", "--quiet", "-c", "upstream");
  yield* write("apps/server/src/upstream.ts", "upstream\n");
  const upstreamSha = yield* commitAll("upstream");
  yield* git("switch", "--quiet", "main");
  yield* write("fork.txt", "fork\n");
  const baseSha = yield* commitAll("fork");
  yield* git("merge", "--quiet", "--no-commit", "--no-ff", "upstream");

  let behaviour: Behaviour = () => undefined;
  const calls: Call[] = [];
  const tracked: string[] = [];
  const output: string[] = [];

  const layerRunner = Layer.succeed(Process.ProcessRunner, {
    run: <E, R>(command: Process.ProcessCommand<E, R>) =>
      Effect.gen(function* () {
        const name = [command.command, ...command.args].join(" ");
        calls.push({
          name,
          folder: path.relative(folder, command.cwd).replaceAll("\\", "/"),
          env: command.env ?? {},
          limited: command.idleLimit !== undefined && command.totalLimit !== undefined,
        });
        yield* command.onSpawn?.({ pid: 1, startedAt: 1 }) ?? Effect.void;
        const chosen = behaviour(name);
        const answer = Effect.isEffect(chosen) ? yield* chosen : (chosen ?? {});
        yield* Effect.forEach(answer.stdout ?? [], (line) => command.onStdoutLine!(line));
        yield* Effect.forEach(answer.stderr ?? [], (line) => command.onStderrLine!(line));
        return {
          exitCode: answer.exitCode ?? 0,
          stdoutTail: answer.stdout ?? [],
          stderrTail: answer.stderr ?? [],
          errorLines: [],
        };
      }),
  });
  let activity: Run["activity"] = [];
  const store: Pick<RunStore["Service"], "trackChild" | "appendOutput" | "change"> = {
    change: (_runId, _allowed, change) =>
      Effect.sync(() => {
        const next = change(run());
        activity = next.activity;
        return next;
      }),
    trackChild: (_runId, child) => Effect.sync(() => void tracked.push(child.label)),
    appendOutput: (_runId, _step, text) => Effect.sync(() => void output.push(text)),
  };
  const layers = Layer.mergeAll(layerRunner, Layer.succeed(RunStore, store as RunStore["Service"]));

  let items: ReadonlyArray<Pick<Item, "path" | "decision">> = [];
  const run = () =>
    ({
      runId: "run-1",
      tag: TAG,
      forkCheckoutPath: folder,
      worktreePath: folder,
      pins: { baseSha, upstreamSha, mergeBaseSha: baseSha },
      items,
      activity,
    }) as unknown as Run;
  const check = (id: CheckId, subject: Subject = "pending") =>
    Effect.suspend(() => commandChecks(run(), subject).find((each) => each.id === id)!.run).pipe(
      Effect.provide(layers),
    );

  return {
    folder,
    baseSha,
    upstreamSha,
    write,
    git,
    calls,
    tracked,
    output,
    check,
    all: (subject: Subject) =>
      Effect.forEach(commandChecks(run(), subject), (each) => each.run).pipe(
        Effect.provide(layers),
      ),
    regenerate: Effect.suspend(() => regenerateTranslations(run())).pipe(Effect.provide(layers)),
    behave: (next: Behaviour) => {
      behaviour = next;
      calls.length = 0;
      output.length = 0;
    },
    lines: () => activity.map(({ text }) => text),
    setItems: (next: ReadonlyArray<Pick<Item, "path" | "decision">>) => {
      items = next;
    },
  };
});

const withFixture = <A, E, R>(
  body: (fixture: Effect.Success<typeof makeFixture>) => Effect.Effect<A, E, R>,
) => makeFixture.pipe(Effect.flatMap(body), Effect.scoped, Effect.provide(layerGit));

const failing = (stdout: ReadonlyArray<string>): Behaviour => {
  return () => ({ exitCode: 1, stdout });
};

// Lines as `vp check` and tsc print them without a terminal.
const toolOutput = (windowsRoot: string) => [
  "$ effect-tsgo vp check",
  "error: Formatting issues found",
  "apps/web/src/format.ts (4ms)",
  "  x eslint(no-unused-vars): Variable 'unused' is declared but never used.",
  "   ,-[apps/server/src/lint.ts:3:7]",
  " 3 | const unused = 1;",
  "   `----",
  "\u001b[31mapps/web/src/colour.ts\u001b[0m(12,4): error TS2322: broken",
  `${windowsRoot}\\apps\\web\\src\\windows.ts:5:1 - error TS1005: ';' expected.`,
  "src/page.astro:2:1 - error ts(2322): broken",
  "Found 2 errors and 0 warnings in 1 file (1.9s, 8 threads)",
];
const TOOL_PLACES = [
  ["apps/web/src/format.ts", undefined],
  ["apps/server/src/lint.ts", 3],
  ["apps/web/src/colour.ts", 12],
  ["apps/web/src/windows.ts", 5],
  ["apps/marketing/src/page.astro", 2],
];

describe("queuedChecks", () => {
  it("lists every check of the merge once, group by group", () => {
    const checks = queuedChecks();
    expect(checks.map((check) => check.id)).toEqual([
      "check",
      "typecheck",
      "boundaries",
      "identity-scan",
      "workflow",
      "workflow-forge",
      "context-budget",
      "tests",
      "release-smoke",
      "persistence-compat",
      "projection-table-set",
      "replay-identity",
      "install",
      "merge-state",
      "seam-refresh",
      "i18n-regenerate",
      "i18n-overlay",
      "lockfile-scope",
    ]);
    expect(checks.every((check) => check.state === "queued" && check.findings.length === 0)).toBe(
      true,
    );
  });
});

describe("commandChecks", () => {
  it.live("runs each tool with its own arguments and environment", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        test.setItems([
          { path: "apps/server/src/a.ts" },
          { path: ".github/scripts/gate.cjs" },
          {
            path: "apps/server/src/rule.ts",
            decision: { by: "rule", choice: "ours", result: null, at: "2026-01-01T00:00:00Z" },
          },
        ]);

        const ends = yield* test.all("pending");

        expect(ends.map((end) => end.state)).toEqual(Array.from(ends, () => "passed"));
        expect(test.calls.map((call) => [call.folder, call.name])).toEqual([
          ["", "vp run check"],
          ["packages/plusplus", "vp run typecheck"],
          ["apps/marketing", "vp run typecheck"],
          ["", `vp exec node ${BOUNDARIES} ${test.baseSha}`],
          [
            "",
            "vp test run --passWithNoTests --maxWorkers=2 --reporter=verbose apps/server/src/a.test.ts apps/server/src/x.plusplus.test.ts",
          ],
          ["", "vp exec node --test .github/scripts/gate.test.cjs"],
          ["", "vp exec node scripts/release-smoke.ts"],
          [
            "",
            `git fetch --no-tags --no-recurse-submodules --no-write-fetch-head ${UPSTREAM_URL} +refs/heads/main:refs/upstream-sync/compat-main`,
          ],
          [
            "",
            `vp exec node .github/scripts/check-shared-persistence-compat.cjs refs/upstream-sync/compat-main ${test.upstreamSha}`,
          ],
        ]);
        expect(test.calls.filter((call) => /--depth|--shallow/.test(call.name))).toEqual([]);
        expect(test.calls.every((call) => call.limited)).toBe(true);
        expect(test.tracked).toHaveLength(test.calls.length);
        expect(test.output).toHaveLength(test.calls.length);
        const environmentOf = (part: string) =>
          test.calls.find((call) => call.name.includes(part))!.env;
        expect(environmentOf(BOUNDARIES)).toStrictEqual({
          ...CLEAN,
          UPSTREAM_SYNC_FINISH_TAG: TAG,
        });
        expect(environmentOf("git fetch")).toStrictEqual({ ...CLEAN, GIT_TERMINAL_PROMPT: "0" });
        for (const call of test.calls) {
          if (call.name.includes(BOUNDARIES) || call.name.startsWith("git")) continue;
          expect(call.env).toStrictEqual(CLEAN);
        }
      }),
    ),
  );

  it.live("judges a committed merge through a throwaway commit of the staged tree", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        yield* test.git("commit", "--quiet", "-m", "merge");
        yield* test.write("fork.txt", "staged fix\n");
        yield* test.git("add", "fork.txt");
        const head = yield* test.git("rev-parse", "HEAD");
        test.behave(() => undefined);

        expect(yield* test.check("boundaries", "committed")).toEqual({
          state: "passed",
          findings: [],
        });

        const [call] = test.calls;
        const checked = call!.name.split(" ").at(-1)!;
        expect(call!.name).toBe(`vp exec node ${BOUNDARIES} ${test.baseSha} --head ${checked}`);
        expect(call!.env).toStrictEqual({ ...CLEAN, ...SYNC });
        expect(yield* test.git("rev-parse", `${checked}^{tree}`)).toBe(
          yield* test.git("write-tree"),
        );
        expect(yield* test.git("rev-list", "--parents", "-n", "1", checked)).toBe(
          `${checked} ${test.baseSha} ${test.upstreamSha}`,
        );
        expect(yield* test.git("rev-parse", "HEAD")).toBe(head);

        test.behave(() => undefined);
        yield* test.all("committed");
        const exempt = test.calls.filter((each) => each.env.UPSTREAM_SYNC !== undefined);
        expect(exempt.map((each) => each.name.split(" ")[3])).toEqual([BOUNDARIES]);
      }),
    ),
  );

  it.live("fails a committed merge whose HEAD does not have the pinned parents", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const { baseSha, upstreamSha } = test;
        yield* test.git("commit", "--quiet", "-m", "merge");
        const tree = yield* test.git("write-tree");
        const other = yield* test.git("commit-tree", tree, "-p", baseSha, "-m", "other");
        const wrongHeads = [
          [baseSha],
          [upstreamSha, baseSha],
          [baseSha, other],
          [baseSha, upstreamSha, other],
        ];
        for (const parents of wrongHeads) {
          const flags = parents.flatMap((parent) => ["-p", parent]);
          const head = yield* test.git("commit-tree", tree, ...flags, "-m", "wrong");
          yield* test.git("update-ref", "HEAD", head);
          test.behave(() => undefined);

          const end = yield* test.check("boundaries", "committed");

          expect(end.state).toBe("failed");
          expect(test.calls.map((call) => call.env)).toStrictEqual([CLEAN]);
        }

        // A replace ref must not lend the parents of a real merge to an ordinary commit.
        const merge = yield* test.git(
          "commit-tree",
          tree,
          "-p",
          baseSha,
          "-p",
          upstreamSha,
          "-m",
          "real",
        );
        yield* test.git("update-ref", "HEAD", other);
        yield* test.git("replace", other, merge);
        test.behave(() => undefined);
        expect((yield* test.check("boundaries", "committed")).state).toBe("failed");
        expect(test.calls.map((call) => call.env)).toStrictEqual([CLEAN]);

        // Nor may a line that an encoding smuggled into the header.
        yield* test.git("replace", "-d", other);
        const encoding = `i18n.commitEncoding=UTF-8\nparent ${upstreamSha}`;
        const args = ["-c", encoding, "commit-tree", tree, "-p", baseSha, "-m", "odd"];
        const odd = yield* test.git(...args);
        expect(yield* test.git("cat-file", "commit", odd)).toContain(`parent ${upstreamSha}`);
        yield* test.git("update-ref", "HEAD", odd);
        test.behave(() => undefined);
        expect((yield* test.check("boundaries", "committed")).state).toBe("failed");
        expect(test.calls.map((call) => call.env)).toStrictEqual([CLEAN]);

        // Nor may a grafts line, which no option of git's history walk turns off.
        yield* test.git("update-ref", "HEAD", other);
        yield* test.write(".git/info/grafts", `${other} ${baseSha} ${upstreamSha}\n`);
        test.behave(() => undefined);
        expect((yield* test.check("boundaries", "committed")).state).toBe("failed");
        expect(test.calls.map((call) => call.env)).toStrictEqual([CLEAN]);
      }),
    ),
  );

  it.live("reports each failing vitest test once, with its assertion and location", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const root = test.folder.replaceAll("\\", "/");
        const file = "scripts/build-desktop-artifact.test.ts";
        const first = ` FAIL  |root| ${file} > build-desktop-artifact > rejects a sidecar whose extracted server bundle cannot resolve`;
        const second = ` FAIL  |root| ${file} > build-desktop-artifact > rejects a macOS app whose packaged server bundle cannot resolve`;
        const assertion =
          "AssertionError: expected 'Refusing to report success: C:\\Users\\…' to include 't3code-deliberately-missing-package'";
        test.behave(
          failing([
            `stdout | ${file} > build-desktop-artifact > rejects a sidecar whose extracted server bundle cannot resolve`,
            `    at ${root}/${file}:802:16 {`,
            "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯",
            first,
            assertion,
            ` ❯ ${file}:802:16`,
            '    802|         assert.include(error.output, "t3code-deliberately-missing-pack…',
            " ❯ ~effect/Effect/successCont node_modules/.pnpm/effect@4.2.0/node_modules/effect/src/internal/effect.ts:1587:28",
            second,
            assertion,
            ` ❯ ${file}:836:16`,
            " ❯ FiberImpl.runLoop node_modules/.pnpm/effect@4.2.0/node_modules/effect/src/internal/effect.ts:741:43",
          ]),
        );

        const { findings } = yield* test.check("tests");

        expect(findings).toEqual([
          { path: file, line: 802, message: `${first.trim()}\n${assertion}` },
          { path: file, line: 836, message: `${second.trim()}\n${assertion}` },
        ]);
      }),
    ),
  );

  it.live("reports an unhandled error beside a failing vitest test", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const vitest = "node_modules/.pnpm/vitest@5.1.2/node_modules/vitest/dist/chunks/run.js";
        const origin =
          'This error originated in "scripts/a.test.ts" test file. It doesn\'t mean the error was thrown inside the file itself, but while it was running.';
        test.behave(
          failing([
            "⎯⎯⎯⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯⎯⎯⎯",
            "",
            " FAIL  |root| scripts/a.test.ts > fails",
            "AssertionError: expected 1 to be 2 // Object.is equality",
            "",
            " ❯ scripts/a.test.ts:5:13",
            "      5|   expect(1).toBe(2);",
            "       |             ^",
            "",
            "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/1]⎯",
            "",
            "⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯",
            "",
            "Vitest caught 2 unhandled errors during the test run.",
            "This might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.",
            "",
            "⎯⎯⎯⎯ Unhandled Rejection ⎯⎯⎯⎯⎯",
            "TypeError: two",
            "lines",
            ` ❯ runWithTimeout ${vitest}:3339:10`,
            " ❯ scripts/a.test.ts:9:23",
            '      9|   void Promise.reject(new TypeError("two\\nlines"));',
            "       |                       ^",
            ` ❯ ${vitest}:1695:35`,
            "",
            origin,
            "",
            "⎯⎯⎯⎯⎯ Uncaught Exception ⎯⎯⎯⎯⎯",
            "Error: boom",
            " ❯ Timeout._onTimeout scripts/boom.ts:3:11",
            "      3|     throw new Error(message);",
            "       |           ^",
            " ❯ listOnTimeout node:internal/timers:685:17",
            "",
            origin,
            "⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯",
          ]),
        );

        const { findings } = yield* test.check("tests");

        expect(findings).toEqual([
          {
            path: "scripts/a.test.ts",
            line: 5,
            message:
              "FAIL  |root| scripts/a.test.ts > fails\nAssertionError: expected 1 to be 2 // Object.is equality",
          },
          { path: "scripts/a.test.ts", line: 9, message: "TypeError: two" },
          { path: "scripts/boom.ts", line: 3, message: "Error: boom" },
        ]);
      }),
    ),
  );

  it.live("says that a test over its time limit may be a busy computer", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const browser =
          " FAIL  |@t3tools/web (browser) (chromium)| src/Panel.browser.test.tsx > offers the actions";
        // Vitest names tests with the same error one under another, above that error.
        const first = " FAIL  |t3| src/a.test.ts > a rebuild killed after deregistration";
        const second = " FAIL  |t3| src/a.test.ts > a rebuild killed before the write";
        const hook = " FAIL  |t3| src/b.test.ts [ src/b.test.ts ]";
        const testLimit = "TestTimeoutError: Test timed out in 120000ms.";
        const hookLimit = "Error: Hook timed out in 60000ms.";
        test.behave(
          failing([
            // A passed or skipped test's name is not a location.
            " ✓  |t3| src/a.test.ts > reads src/quiet.ts:3:7 12ms",
            " ↓  |t3| src/a.test.ts > reads src/skipped.ts:4:1",
            browser,
            "Error: Test timed out in 15000ms.",
            first,
            second,
            testLimit,
            hook,
            hookLimit,
          ]),
        );

        const { findings } = yield* test.check("tests");

        expect(findings).toEqual(
          [
            ["src/Panel.browser.test.tsx", browser, "Error: Test timed out in 15000ms."],
            ["apps/server/src/a.test.ts", first, testLimit],
            ["apps/server/src/a.test.ts", second, testLimit],
            ["apps/server/src/b.test.ts", hook, hookLimit],
          ].map(([path, line, limit]) => ({
            path,
            message: `${line!.trim()}\n${limit}\n${RAN_OUT_OF_TIME}`,
          })),
        );
      }),
    ),
  );

  it.live("says that a test browser that could not start is no failing test", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const error =
          'Error: Failed to connect to the browser session "fdd119f0-0656-4369-85f5-2fc97469a745" [@t3tools/web (browser) (chromium)] within the timeout.';
        test.behave(
          failing([
            "⎯⎯⎯⎯⎯⎯ Unhandled Errors ⎯⎯⎯⎯⎯⎯",
            "",
            "Vitest caught 1 unhandled error during the test run.",
            "This might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.",
            "",
            "⎯⎯⎯⎯⎯⎯ Unhandled Error ⎯⎯⎯⎯⎯⎯⎯",
            error,
            " ❯ Timeout.<anonymous> node_modules/.pnpm/vitest@5.1.2/node_modules/vitest/dist/chunks/cli-api.9v9AxcPO.js:5619:33",
            " ❯ listOnTimeout node:internal/timers:685:17",
            "",
            " Test Files  119 passed | 5 skipped (135)",
            "      Tests  1093 passed | 124 skipped (1217)",
            "     Errors  1 error",
          ]),
        );

        const { findings } = yield* test.check("tests");

        expect(findings).toEqual([
          {
            message: `The test browser could not start. This is not a failing test. Close other programs, then run the checks again.\n${error}`,
          },
        ]);
      }),
    ),
  );

  it.live("reads paths and lines from what each tool prints", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const windowsRoot = test.folder.replaceAll("/", "\\");
        test.behave(failing(toolOutput(windowsRoot)));
        const checked = yield* test.check("check");
        expect(checked.state).toBe("failed");
        expect(checked.findings.map(({ path, line }) => [path, line])).toEqual(TOOL_PLACES);
        expect(checked.findings[1]!.message).toContain("Variable 'unused' is declared");

        test.setItems([{ path: "apps/server/src/a.ts" }]);
        test.behave(
          failing([
            " FAIL  |t3| src/a.test.ts > sample > fails",
            "AssertionError: expected 1 to be 2 // Object.is equality",
            " ❯ src/a.test.ts:8:15",
          ]),
        );
        const tested = yield* test.check("tests");
        expect(tested.findings.map(({ path, line }) => [path, line])).toEqual([
          ["apps/server/src/a.test.ts", 8],
        ]);
        expect(tested.findings[0]!.message).toContain("AssertionError: expected 1 to be 2");

        test.behave((name) =>
          name === "vp run typecheck"
            ? {
                exitCode: 2,
                stdout: [
                  "src/a.ts(3,7): error TS2322: Type 'number' is not assignable to type 'string'.",
                  "../shared/src/b.ts(9,1): error TS2304: Cannot find name 'b'.",
                ],
              }
            : undefined,
        );
        const typed = yield* test.check("typecheck");
        expect(typed.findings.map(({ path, line }) => [path, line])).toEqual([
          ["packages/plusplus/src/a.ts", 3],
          ["packages/shared/src/b.ts", 9],
          ["apps/marketing/src/a.ts", 3],
          ["apps/shared/src/b.ts", 9],
        ]);

        test.behave(
          failing([
            "## Fork boundaries",
            "",
            "### Registry entries this PR adds, raises or changes (1)",
            "| raised | `apps/web/src/quiet.ts` | `+1 -0 -> +2 -0` |",
            "### Violations (2)",
            "| Verdict | Path | Detail |",
            "| :-- | :-- | :-- |",
            "| UNREGISTERED | `apps/web/src/b.ts` | `fork delta +2 -1 has no registry entry` |",
            "| IDENTITY_UPSTREAM | `docs/c.md` | `line 12 [repo] link; fix it` |",
            "- ALLOW_OWNED `apps/web/src/d.ts`: `absent at upstreamRef`",
          ]),
        );
        const bounded = yield* test.check("boundaries");
        expect(bounded.findings).toEqual([
          {
            path: "apps/web/src/b.ts",
            message: "UNREGISTERED: fork delta +2 -1 has no registry entry",
          },
          {
            path: "docs/c.md",
            line: 12,
            message: "IDENTITY_UPSTREAM: line 12 [repo] link; fix it",
          },
        ]);
      }),
    ),
  );

  it.live("offers no path for a finding in an installed dependency", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const line =
          "../../node_modules/.pnpm/a@1/node_modules/a/index.d.ts(3,1): error TS1: broken";
        test.behave(failing([line]));

        const { findings } = yield* test.check("check");

        expect(findings).toEqual([{ message: line }]);
      }),
    ),
  );

  it.live("waits a moment for another git that holds the index", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const driver = yield* GitVcsDriver.GitVcsDriver;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const lock = path.join(test.folder, ".git", "index.lock");
        yield* test.git("commit", "--quiet", "-m", "merge");
        yield* test.write(".git/index.lock", "");
        // The other git finishes right after our first try.
        const released: GitVcsDriver.GitVcsDriver["Service"] = {
          ...driver,
          execute: (input) =>
            driver
              .execute(input)
              .pipe(
                Effect.tap((result) =>
                  result.exitCode === 0 ? Effect.void : fileSystem.remove(lock).pipe(Effect.orDie),
                ),
              ),
        };

        const end = yield* test
          .check("boundaries", "committed")
          .pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, released));

        expect(end.state).toBe("passed");
      }),
    ),
  );

  it.live("says who may hold the index when its lock stays, and leaves the lock", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* test.git("commit", "--quiet", "-m", "merge");
        yield* test.write(".git/index.lock", "");

        const failure = yield* test.check("boundaries", "committed").pipe(Effect.flip);

        expect(failure.message).toContain("index.lock");
        expect(failure.message).toContain("Another git process holds the lock or was cut off.");
        expect(yield* fileSystem.exists(path.join(test.folder, ".git", "index.lock"))).toBe(true);
      }),
    ),
  );

  it.live("caps findings at the limit and keeps the whole output", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const lines = Array.from(
          { length: MAX_FINDINGS + 7 },
          (_, index) => `apps/web/src/a.ts(${index + 1},1): error TS1: broken`,
        );
        test.behave(failing(lines));

        const { findings } = yield* test.check("check");

        expect(findings).toHaveLength(MAX_FINDINGS);
        expect(findings.at(-1)!.message).toContain("7 more findings are in the full output.");
        expect(test.output).toEqual([`$ vp run check\n${lines.join("\n")}\n`]);
        expect(capFindings(findings)).toEqual(findings);
      }),
    ),
  );

  it.live("reports a command that gave no location, timed out or did not start", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        test.behave(() => ({ stdout: ["apps/web/src/a.ts(1,1): error TS1: printed"] }));
        expect(yield* test.check("release-smoke")).toEqual({ state: "passed", findings: [] });

        test.behave(() => ({ exitCode: 3, stderr: ["release failed", ""] }));
        const silent = yield* test.check("release-smoke");
        expect(silent.findings).toEqual([
          { message: "vp exec node scripts/release-smoke.ts ended with code 3.\nrelease failed" },
        ]);

        test.behave(() =>
          Effect.fail(
            new Process.ProcessTimeoutError({
              limit: "idle",
              stderrTail: ["still waiting"],
              errorLines: [],
            }),
          ),
        );
        const late = yield* test.check("check");
        expect(late.state).toBe("failed");
        expect(late.findings[0]!.message).toBe(
          `vp run check exceeded its idle time limit of 20m. ${RAN_OUT_OF_TIME}\nstill waiting`,
        );

        test.behave(() =>
          Effect.fail(
            new Process.ProcessTimeoutError({ limit: "total", stderrTail: [], errorLines: [] }),
          ),
        );
        expect((yield* test.check("check")).findings).toEqual([
          { message: `vp run check exceeded its total time limit of 45m. ${RAN_OUT_OF_TIME}` },
        ]);

        test.behave(() =>
          Effect.fail(new Process.ProcessSpawnError({ command: "vp", cause: "missing" })),
        );
        const absent = yield* test.check("check");
        expect(absent.findings).toEqual([
          {
            message:
              "vp could not start. This is not a failing test. Close other programs, then run the checks again.\nFailed to start vp.\nmissing",
          },
        ]);
      }),
    ),
  );

  it.live("leaves context growth to the maintainer", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const budget = Effect.fnUntraced(function* (content: string) {
          yield* test.write(BUDGET, content);
          yield* test.git("add", BUDGET);
          return yield* test.check("context-budget");
        });
        const clean = { state: "passed", findings: [] };

        expect(yield* budget('{"toolBytes":90,"appendBytes":50,"newBytes":9}')).toEqual(clean);
        const grown = yield* budget('{"toolBytes":101,"appendBytes":50}');
        expect(grown.state).toBe("passed");
        expect(grown.findings).toEqual([
          {
            path: BUDGET,
            userOnly: true,
            message: expect.stringContaining("toolBytes: 100 -> 101"),
          },
        ]);
        yield* test.git("rm", "--quiet", "--force", BUDGET);
        expect(yield* test.check("context-budget")).toEqual(clean);
      }),
    ),
  );

  it.live("splits many tests so that no command line gets too long", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const files = Array.from(
          { length: 260 },
          (_, index) => `apps/server/src/${"long-name-".repeat(9)}${index}.plusplus.test.ts`,
        );
        for (const file of files) yield* test.write(file, "a\n");
        yield* test.git("add", "--all");

        yield* test.check("tests");

        expect(test.calls.length).toBeGreaterThan(1);
        expect(test.calls.every((call) => call.name.length < 32_000)).toBe(true);
        const ran = test.calls.flatMap((call) => call.name.split(" ").slice(6));
        expect(ran.toSorted()).toEqual([...files, "apps/server/src/x.plusplus.test.ts"].toSorted());
      }),
    ),
  );

  it.live("stops the persistence check when the fetch fails", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const reason = "fatal: unable to access 'https://github.com/': Could not resolve host";
        test.behave(() => ({ exitCode: 128, stderr: [reason] }));

        const end = yield* test.check("persistence-compat");

        expect(end.state).toBe("failed");
        expect(end.findings[0]!.message).toContain(reason);
        expect(test.calls).toHaveLength(1);
      }),
    ),
  );
});

describe("regenerateTranslations", () => {
  it.live("stages the overlay catalogs it rewrites and nothing else", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const current = yield* test.regenerate;
        expect(current).toEqual({ state: "passed", findings: [], changed: false });
        expect(test.calls.map((call) => call.name)).toEqual([
          "vp exec node scripts/plusplus-i18n.ts check",
          `vp fmt --check ${CATALOG}`,
        ]);

        const staged = () => test.git("diff", "--cached", "--name-only", "HEAD");
        const before = yield* staged();
        yield* test.write("apps/web/src/plusplus/i18n/translations/notes.txt", "scratch\n");
        const generate: Behaviour = (name) =>
          name.endsWith(" check")
            ? { exitCode: 1, stderr: ["de.json is stale"] }
            : test.write(CATALOG, '{"key":"Wert"}\n').pipe(Effect.as({}));
        test.behave(generate);

        expect(yield* test.regenerate).toEqual({ state: "passed", findings: [], changed: true });
        expect((yield* staged()).split("\n").toSorted()).toEqual(
          [...before.split("\n"), CATALOG].toSorted(),
        );

        // Generated by a pass that was cut off before it staged.
        yield* test.write(CATALOG, '{"key":"Neu"}\n');
        test.behave(() => undefined);
        const taken = {
          path: CATALOG,
          message: "It had an unstaged change, which is now part of the merge.",
          userOnly: true,
        };
        expect(yield* test.regenerate).toEqual({
          state: "passed",
          findings: [taken],
          changed: true,
        });
        expect(yield* test.git("show", `:${CATALOG}`)).toBe('{"key":"Neu"}');
        expect(yield* test.regenerate).toEqual({ state: "passed", findings: [], changed: false });

        // The script writes one array item a line, which the format check refuses.
        test.behave((name) => {
          if (name.endsWith(" check")) return { exitCode: 1 };
          const isFormat = name === `vp fmt ${CATALOG}`;
          const text = isFormat ? '{ "key": ["Neu"] }\n' : '{\n  "key": [\n    "Neu"\n  ]\n}\n';
          return test.write(CATALOG, text).pipe(Effect.as({}));
        });
        expect((yield* test.regenerate).changed).toBe(true);
        expect(yield* test.git("show", `:${CATALOG}`)).toBe('{ "key": ["Neu"] }');

        // Not when the script wrote over such a change.
        const named = test.lines().length;
        yield* test.write(CATALOG, '{"key":"Hand"}\n');
        test.behave(generate);
        expect((yield* test.regenerate).findings).toEqual([]);
        expect(test.lines()).toHaveLength(named + 1);

        test.behave(() => ({ exitCode: 1, stderr: ["gt failed"] }));
        const broken = yield* test.regenerate;
        expect([broken.state, broken.changed]).toEqual(["failed", false]);

        yield* test.git("rm", "--quiet", "--force", "scripts/plusplus-i18n.ts");
        expect((yield* test.regenerate).state).toBe("skipped");
      }),
    ),
  );

  it.live("keeps and names the catalogs edited by hand before it writes over them", () =>
    withFixture(
      Effect.fnUntraced(function* (test) {
        const shown = Effect.fnUntraced(function* (line = "") {
          const texts: Array<string> = [];
          for (const [, file, id] of line.matchAll(/(\w+\.json) \(git show ([0-9a-f]+)\)/gu)) {
            texts.push(`${file}: ${yield* test.git("show", id!)}`);
          }
          return texts;
        });
        const generate =
          (text: string): Behaviour =>
          (name) => {
            if (name.endsWith(" check")) return { exitCode: 1 };
            if (!name.endsWith(" generate")) return undefined;
            return test
              .write(ENGLISH, `{"key":"${text}"}\n`)
              .pipe(Effect.andThen(test.write(CATALOG, '{"key":"Von Hand"}\n')), Effect.as({}));
          };
        yield* test.write(ENGLISH, '{"key":"By hand"}\n');
        yield* test.git("add", ENGLISH);
        yield* test.write(CATALOG, '{"key":"Von Hand","stale":"Alt"}\n');
        test.behave(generate("Source"));
        expect(yield* test.regenerate).toEqual({ state: "passed", findings: [], changed: true });
        expect(test.lines()).toHaveLength(1);
        expect(yield* shown(test.lines()[0])).toEqual([
          'en.json: {"key":"By hand"}',
          'de.json: {"key":"Von Hand","stale":"Alt"}',
        ]);

        // What it wrote itself is no edit.
        test.behave(generate("New source"));
        yield* test.regenerate;
        expect(test.lines()).toHaveLength(1);

        // An edit that stands in the file is part of the merge until something writes over it.
        yield* test.write(CATALOG, '{"key":"Besser"}\n');
        test.behave(() => undefined);
        expect((yield* test.regenerate).findings.map(({ path }) => path)).toEqual([CATALOG]);
        expect(test.lines()).toHaveLength(1);
        test.behave((name) => {
          if (name.startsWith("vp fmt --check")) return { exitCode: 1 };
          if (!name.startsWith("vp fmt")) return undefined;
          return test.write(CATALOG, '{ "key": "Besser" }\n').pipe(Effect.as({}));
        });
        expect((yield* test.regenerate).findings).toEqual([]);
        expect(yield* shown(test.lines()[1])).toEqual(['de.json: {"key":"Besser"}']);
      }),
    ),
  );
});
