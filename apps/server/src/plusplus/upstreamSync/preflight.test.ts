import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  deleteBranchCommand,
  gitRemoteAddOriginCommand,
  gitRemoteSetUrlOriginCommand,
  originIsFork,
  parseGitHubRepository,
  preflightHalt,
} from "./preflight.ts";
import type { ProcessResult } from "./processRunner.ts";
import type { PreflightProbe } from "./preflight.ts";

const ok = (stdout = ""): ProcessResult => ({ exitCode: 0, stdout, stderr: "" });
const failed: ProcessResult = { exitCode: 2, stdout: "", stderr: "error: No such remote" };

const TAG_PROBE_KEY =
  "git ls-remote --exit-code https://github.com/pingdotgg/t3code.git refs/tags/v1.2.3";

const healthy: Record<string, ProcessResult> = {
  "node --version": ok("v24.0.0\n"),
  "vp --version": ok("1.8.0\n"),
  "git remote get-url origin": ok("https://github.com/WianVDM/t3code.git\n"),
  [TAG_PROBE_KEY]: ok("0123456789abcdef\trefs/tags/v1.2.3\n"),
  "git rev-parse --verify --quiet refs/heads/sync/upstream-v1.2.3": { ...failed, exitCode: 1 },
};

const probeOf =
  (answers: Record<string, ProcessResult>): PreflightProbe =>
  (command, args) =>
    Effect.succeed(answers[[command, ...args].join(" ")] ?? failed);

const FORK_CHECKOUT = "/srv/my repo/t3code";
const FORK_URL = "https://github.com/WianVDM/t3code.git";

const haltFor = (answers: Record<string, ProcessResult>) =>
  preflightHalt(probeOf({ ...healthy, ...answers }), "v1.2.3", FORK_CHECKOUT);

const reasonFor = (answers: Record<string, ProcessResult>) =>
  haltFor(answers).pipe(Effect.map((halt) => halt?.reason));

it("reads the repository out of every GitHub remote form", () => {
  for (const remote of [
    "https://github.com/WianVDM/t3code.git",
    "https://github.com/WianVDM/t3code/",
    "ssh://git@github.com/WianVDM/t3code",
    "git@github.com:WianVDM/t3code.git",
  ]) {
    expect(parseGitHubRepository(remote)).toBe("wianvdm/t3code");
  }
  expect(parseGitHubRepository("https://example.com/WianVDM/t3code.git")).toBeUndefined();
  expect(parseGitHubRepository("not a url")).toBeUndefined();
});

it.effect("passes when every check holds", () =>
  Effect.gen(function* () {
    expect(yield* reasonFor({})).toBeUndefined();
  }),
);

it.effect("passes when the checkout has no upstream remote", () =>
  Effect.gen(function* () {
    const probed: Array<string> = [];
    const probe: PreflightProbe = (command, args) => {
      probed.push([command, ...args].join(" "));
      return probeOf({ ...healthy, "git remote get-url upstream": failed })(command, args);
    };
    expect(yield* preflightHalt(probe, "v1.2.3", FORK_CHECKOUT)).toBeUndefined();
    expect(probed).not.toContain("git remote get-url upstream");
  }),
);

it.effect("ignores an upstream remote that points elsewhere", () =>
  Effect.gen(function* () {
    expect(
      yield* reasonFor({
        "git remote get-url upstream": ok("https://github.com/someone/t3code.git"),
      }),
    ).toBeUndefined();
  }),
);

it.effect("names the exact command for a missing or wrong origin remote", () =>
  Effect.gen(function* () {
    expect(yield* reasonFor({ "git remote get-url origin": failed })).toBe(
      'Remote "origin" is missing. Run: git remote add origin https://github.com/WianVDM/t3code.git',
    );
    expect(
      yield* reasonFor({
        "git remote get-url origin": ok("https://github.com/pingdotgg/t3code.git"),
      }),
    ).toBe(
      'Remote "origin" must point to WianVDM/t3code. Run: git remote set-url origin https://github.com/WianVDM/t3code.git',
    );
  }),
);

it.effect("halts when the upstream tag does not exist", () =>
  Effect.gen(function* () {
    expect(yield* reasonFor({ [TAG_PROBE_KEY]: { exitCode: 2, stdout: "", stderr: "" } })).toBe(
      "Upstream tag v1.2.3 was not found at https://github.com/pingdotgg/t3code.git. Discard this run, then start again with an existing release tag.",
    );
  }),
);

it.effect("distinguishes a tag lookup failure from a missing tag", () =>
  Effect.gen(function* () {
    expect(
      yield* reasonFor({
        [TAG_PROBE_KEY]: {
          exitCode: 128,
          stdout: "",
          stderr:
            "\nfatal: unable to access 'https://github.com/pingdotgg/t3code.git/': Could not resolve host\nsecond line",
        },
      }),
    ).toBe(
      "Could not check upstream tag v1.2.3 at https://github.com/pingdotgg/t3code.git: fatal: unable to access 'https://github.com/pingdotgg/t3code.git/': Could not resolve host. Check the network connection and GitHub access, then resume.",
    );
    expect(yield* reasonFor({ [TAG_PROBE_KEY]: { exitCode: 1, stdout: "", stderr: "" } })).toBe(
      "Could not check upstream tag v1.2.3 at https://github.com/pingdotgg/t3code.git: exited with code 1. Check the network connection and GitHub access, then resume.",
    );
  }),
);

it.effect("checks the tag before the branch, so a bad tag halts without a branch probe", () =>
  Effect.gen(function* () {
    const probed: Array<string> = [];
    const probe: PreflightProbe = (command, args) => {
      probed.push([command, ...args].join(" "));
      return probeOf({ ...healthy, [TAG_PROBE_KEY]: { exitCode: 2, stdout: "", stderr: "" } })(
        command,
        args,
      );
    };
    yield* preflightHalt(probe, "v1.2.3", FORK_CHECKOUT);
    expect(probed.some((key) => key.startsWith("git rev-parse"))).toBe(false);
  }),
);

it.effect("halts when node is not on PATH, whether it fails or cannot start", () =>
  Effect.gen(function* () {
    const reason =
      "node is not on PATH. Install Node.js or add it to PATH for the server, then resume.";
    expect(yield* reasonFor({ "node --version": failed })).toBe(reason);
    const unstartable: PreflightProbe = () => Effect.fail({} as never);
    expect((yield* preflightHalt(unstartable, "v1.2.3", FORK_CHECKOUT))?.reason).toBe(reason);
  }),
);

it.effect("halts when vp cannot start, whether it fails or has no runnable executable", () =>
  Effect.gen(function* () {
    const reason =
      "vp cannot start from the server's PATH. Install Vite+ or put its native vp executable on PATH, then resume.";
    expect(yield* reasonFor({ "vp --version": failed })).toBe(reason);
    const unstartableVp: PreflightProbe = (command, args) =>
      command === "vp" ? Effect.fail({} as never) : probeOf(healthy)(command, args);
    expect((yield* preflightHalt(unstartableVp, "v1.2.3", FORK_CHECKOUT))?.reason).toBe(reason);
  }),
);

it.effect("halts when the sync branch already exists", () =>
  Effect.gen(function* () {
    expect(
      yield* reasonFor({ "git rev-parse --verify --quiet refs/heads/sync/upstream-v1.2.3": ok() }),
    ).toBe("Branch sync/upstream-v1.2.3 already exists. Run: git branch -D sync/upstream-v1.2.3");
  }),
);

it.effect("tells whether origin is the fork", () =>
  Effect.gen(function* () {
    expect(yield* originIsFork(probeOf(healthy))).toBe(true);
    expect(yield* originIsFork(probeOf({ "git remote get-url origin": failed }))).toBe(false);
    expect(
      yield* originIsFork(
        probeOf({ "git remote get-url origin": ok("https://github.com/pingdotgg/t3code.git") }),
      ),
    ).toBe(false);
  }),
);

it.effect("returns no halt when every check passes", () =>
  Effect.gen(function* () {
    expect(yield* haltFor({})).toBeUndefined();
  }),
);

it.effect("routes a missing node or vp to the user, who resumes with no commands", () =>
  Effect.gen(function* () {
    const resume = { kind: "user", next: "resume", commands: [] };
    expect((yield* haltFor({ "node --version": failed }))?.action).toEqual(resume);
    expect((yield* haltFor({ "vp --version": failed }))?.action).toEqual(resume);
  }),
);

it.effect("hands a missing or wrong origin to the user with the remote command and cwd", () =>
  Effect.gen(function* () {
    expect((yield* haltFor({ "git remote get-url origin": failed }))?.action).toEqual({
      kind: "user",
      next: "resume",
      commands: [`git remote add origin ${FORK_URL}`],
      cwd: FORK_CHECKOUT,
    });
    expect(
      (yield* haltFor({
        "git remote get-url origin": ok("https://github.com/pingdotgg/t3code.git"),
      }))?.action,
    ).toEqual({
      kind: "user",
      next: "resume",
      commands: [`git remote set-url origin ${FORK_URL}`],
      cwd: FORK_CHECKOUT,
    });
  }),
);

it.effect("discards a run whose upstream tag is missing, and resumes after a lookup failure", () =>
  Effect.gen(function* () {
    expect(
      (yield* haltFor({ [TAG_PROBE_KEY]: { exitCode: 2, stdout: "", stderr: "" } }))?.action,
    ).toEqual({ kind: "user", next: "discard", commands: [] });
    expect(
      (yield* haltFor({ [TAG_PROBE_KEY]: { exitCode: 128, stdout: "", stderr: "offline" } }))
        ?.action,
    ).toEqual({ kind: "user", next: "resume", commands: [] });
  }),
);

it.effect("hands an existing sync branch to the user with the delete command and cwd", () =>
  Effect.gen(function* () {
    expect(
      (yield* haltFor({ "git rev-parse --verify --quiet refs/heads/sync/upstream-v1.2.3": ok() }))
        ?.action,
    ).toEqual({
      kind: "user",
      next: "resume",
      commands: ["git branch -D sync/upstream-v1.2.3"],
      cwd: FORK_CHECKOUT,
    });
  }),
);

it("shell-quotes the command builders", () => {
  expect(gitRemoteAddOriginCommand("https://x/a b.git")).toBe(
    "git remote add origin 'https://x/a b.git'",
  );
  expect(gitRemoteSetUrlOriginCommand("u'v")).toBe(`git remote set-url origin 'u'\\''v'`);
  expect(deleteBranchCommand("sync/a b")).toBe("git branch -D 'sync/a b'");
});
