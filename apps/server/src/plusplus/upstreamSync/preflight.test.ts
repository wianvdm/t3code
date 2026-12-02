import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { originIsFork, parseGitHubRepository, preflightHaltReason } from "./preflight.ts";
import type { ProcessResult } from "./processRunner.ts";
import type { PreflightProbe } from "./preflight.ts";

const ok = (stdout = ""): ProcessResult => ({ exitCode: 0, stdout, stderr: "" });
const failed: ProcessResult = { exitCode: 2, stdout: "", stderr: "error: No such remote" };

const healthy: Record<string, ProcessResult> = {
  "node --version": ok("v24.0.0\n"),
  "vp --version": ok("1.8.0\n"),
  "git remote get-url origin": ok("https://github.com/WianVDM/t3code.git\n"),
  "git remote get-url upstream": ok("git@github.com:pingdotgg/t3code.git\n"),
  "git rev-parse --verify --quiet refs/heads/sync/upstream-v1.2.3": { ...failed, exitCode: 1 },
};

const probeOf =
  (answers: Record<string, ProcessResult>): PreflightProbe =>
  (command, args) =>
    Effect.succeed(answers[[command, ...args].join(" ")] ?? failed);

const reasonFor = (answers: Record<string, ProcessResult>) =>
  preflightHaltReason(probeOf({ ...healthy, ...answers }), "v1.2.3");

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

it.effect("names the exact command for a missing upstream remote", () =>
  Effect.gen(function* () {
    expect(yield* reasonFor({ "git remote get-url upstream": failed })).toBe(
      'Remote "upstream" is missing. Run: git remote add upstream https://github.com/pingdotgg/t3code.git',
    );
  }),
);

it.effect("names the exact command for a wrong upstream or origin remote", () =>
  Effect.gen(function* () {
    expect(
      yield* reasonFor({
        "git remote get-url upstream": ok("https://github.com/someone/t3code.git"),
      }),
    ).toBe(
      'Remote "upstream" must point to pingdotgg/t3code. Run: git remote set-url upstream https://github.com/pingdotgg/t3code.git',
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

it.effect("halts when node is not on PATH, whether it fails or cannot start", () =>
  Effect.gen(function* () {
    const reason =
      "node is not on PATH. Install Node.js or add it to PATH for the server, then resume.";
    expect(yield* reasonFor({ "node --version": failed })).toBe(reason);
    const unstartable: PreflightProbe = () => Effect.fail({} as never);
    expect(yield* preflightHaltReason(unstartable, "v1.2.3")).toBe(reason);
  }),
);

it.effect("halts when vp cannot start, whether it fails or has no runnable executable", () =>
  Effect.gen(function* () {
    const reason =
      "vp cannot start from the server's PATH. Install Vite+ or put its native vp executable on PATH, then resume.";
    expect(yield* reasonFor({ "vp --version": failed })).toBe(reason);
    const unstartableVp: PreflightProbe = (command, args) =>
      command === "vp" ? Effect.fail({} as never) : probeOf(healthy)(command, args);
    expect(yield* preflightHaltReason(unstartableVp, "v1.2.3")).toBe(reason);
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
