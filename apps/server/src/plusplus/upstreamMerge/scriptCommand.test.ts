// oxlint-disable effecttsgo/node-builtin-import -- launches the real CLI and creates disposable Git fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { describe, expect, it } from "vite-plus/test";

const binPath = NodeURL.fileURLToPath(new URL("../../bin.ts", import.meta.url));
const tag = "v1.2.3";
const expectedOrigin = "https://github.com/WianVDM/t3code.git";
const scriptLoadMarker = "UPSTREAM_MERGE_SCRIPT_COMMAND_LOADED";

const runGit = (cwd: string, args: ReadonlyArray<string>): string => {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  if (result.status === 0) return result.stdout.trim();
  throw new Error(
    `git ${args.join(" ")} failed (${result.status ?? result.error?.message}):\n${result.stderr}`,
  );
};

const runCli = (args: ReadonlyArray<string>, nodeArgs: ReadonlyArray<string> = []) =>
  NodeChildProcess.spawnSync(process.execPath, [...nodeArgs, binPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, CI: "1", NO_COLOR: "1" },
  });

const makePendingRepository = (): string => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-script-command-"));
  runGit(directory, ["init", "--initial-branch=main"]);
  runGit(directory, ["config", "user.name", "Script Command Test"]);
  runGit(directory, ["config", "user.email", "script-command@example.invalid"]);
  NodeFS.writeFileSync(NodePath.join(directory, "tracked.txt"), "pending\n");
  runGit(directory, ["add", "tracked.txt"]);
  runGit(directory, ["commit", "-m", "Upstream fixture"]);
  const upstreamHead = runGit(directory, ["rev-parse", "HEAD"]);
  runGit(directory, ["tag", tag]);
  runGit(directory, ["update-ref", `refs/upstream-sync/${tag}`, upstreamHead]);
  runGit(directory, ["remote", "add", "origin", expectedOrigin]);
  NodeFS.mkdirSync(NodePath.join(directory, "plusplus"));
  const registry = {
    version: 2,
    upstreamRef: upstreamHead,
    features: {},
    files: {},
    siblings: [],
  };
  NodeFS.writeFileSync(
    NodePath.join(directory, "plusplus", "seams.json"),
    `${JSON.stringify(registry)}\n`,
  );
  runGit(directory, ["add", "plusplus/seams.json"]);
  runGit(directory, ["commit", "-m", "Fork fixture"]);
  NodeFS.writeFileSync(NodePath.join(directory, ".git", "MERGE_HEAD"), `${upstreamHead}\n`);
  NodeFS.writeFileSync(
    NodePath.join(directory, ".git", "upstream-sync.resolver.json"),
    '{"paths":{}}\n',
  );
  return directory;
};

const decodeStdout = (stdout: string): ReadonlyArray<unknown> =>
  stdout
    .split(/\r?\n/)
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown);

const scriptArgs = (command: string, cwd: string): ReadonlyArray<string> => [
  "upstream-merge-script",
  command,
  "--tag",
  tag,
  "--cwd",
  cwd,
  "--events",
  "jsonl",
];

describe("upstream-merge-script source entry", () => {
  it("keeps jsonl stdout decodable and sends logs and failure causes to stderr", () => {
    const directory = makePendingRepository();
    try {
      const success = runCli(scriptArgs("resolve", directory));
      expect(success.status, `${success.stdout}\n${success.stderr}`).toBe(0);
      expect(decodeStdout(success.stdout)).toEqual([
        {
          _tag: "syncStarted",
          tag,
          upstreamRef: runGit(directory, ["rev-parse", `${tag}^{commit}`]),
          pathCount: 0,
        },
        { _tag: "syncReady" },
      ]);

      NodeFS.rmSync(NodePath.join(directory, ".git", "upstream-sync.resolver.json"));
      const failure = runCli([...scriptArgs("resolve", directory), "--log-level", "debug"]);
      expect(failure.status, `${failure.stdout}\n${failure.stderr}`).toBe(1);
      expect(decodeStdout(failure.stdout)).toEqual([]);
      expect(failure.stderr).toContain("Reading the resolver record failed.");
      expect(failure.stderr).toContain("No resolver record was found.");
    } finally {
      NodeFS.rmSync(directory, { recursive: true, force: true });
    }
  });

  it("hides the subcommand from root help", () => {
    const result = runCli(["--help"]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).not.toContain("upstream-merge-script");
  });

  it("does not load the script command for another command", () => {
    const hook = `
      import { registerHooks } from "node:module";
      registerHooks({
        resolve(specifier, context, next) {
          if (specifier.endsWith("/scriptCommand.ts")) {
            console.error(${JSON.stringify(scriptLoadMarker)});
          }
          return next(specifier, context);
        },
      });
    `;
    const hookUrl = `data:text/javascript,${encodeURIComponent(hook)}`;
    const result = runCli(["thread", "list", "--help"], ["--import", hookUrl]);
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stderr).not.toContain(scriptLoadMarker);

    const control = runCli(["upstream-merge-script", "--help"], ["--import", hookUrl]);
    expect(control.status, `${control.stdout}\n${control.stderr}`).toBe(0);
    expect(control.stderr).toContain(scriptLoadMarker);
  });
});
