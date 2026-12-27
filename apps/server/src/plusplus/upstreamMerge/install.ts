// oxlint-disable effecttsgo/node-builtin-import -- One running hash over many files; the merge services have no Digest.
import * as NodeCrypto from "node:crypto";

import { type Finding, MergeFailure, type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { GitVcsDriver } from "../facade.server.ts";
import { RunStore } from "./modules.ts";
import { failureLines, ProcessRunner, type ProcessResult, spawnCause } from "./process.ts";

const LOCKFILE = "pnpm-lock.yaml";
/** Read from the folder's root whether git tracks them or not. */
const ROOT_INPUTS = [
  LOCKFILE,
  "pnpm-workspace.yaml",
  ".npmrc",
  ".pnpmfile.cjs",
  ".node-version",
  ".nvmrc",
  ".tool-versions",
];
const INPUT_NAMES = new Set([...ROOT_INPUTS, "package.json"]);
const PATCHES = "patches";
/** Read-only copies of other projects, which no workspace includes. */
const VENDORED = ".repos/";
const STAMP_FILE = "upstream-merge-install.json";
const READ_CONCURRENCY = 32;
const MAX_OUTPUT_CHARACTERS = 1024 * 1024;
const STALE_LOCKFILE_PATTERN = /ERR_PNPM_(?:OUTDATED_LOCKFILE|LOCKFILE_CONFIG_MISMATCH)/;

interface VpCommand {
  readonly label: string;
  readonly args: ReadonlyArray<string>;
  readonly idleLimit: Duration.Duration;
  readonly totalLimit: Duration.Duration;
}

const INSTALL_LIMITS = { idleLimit: Duration.minutes(10), totalLimit: Duration.minutes(30) };

// `vp exec node` would not do: before an install it writes a lockfile.
const READ_NODE_VERSION: VpCommand = {
  label: "Read the Node version",
  args: ["node", "--version"],
  idleLimit: Duration.minutes(2),
  totalLimit: Duration.minutes(5),
};
// Scripts are off because the root `prepare` writes into the config the checkout shares.
const INSTALL: VpCommand = {
  label: "Install dependencies",
  args: ["i", "--ignore-scripts", "--frozen-lockfile"],
  ...INSTALL_LIMITS,
};
// The native modules the checks load. Other build scripts only fetch what mobile builds need.
const REBUILD: VpCommand = {
  label: "Rebuild native modules",
  args: ["pm", "rebuild", "esbuild", "node-pty", "sharp"],
  ...INSTALL_LIMITS,
};

export type InstallServices =
  | RunStore
  | ProcessRunner
  | GitVcsDriver.GitVcsDriver
  | FileSystem.FileSystem
  | Path.Path;

export type InstallResult =
  | { readonly state: "current" | "installed" }
  | { readonly state: "failed"; readonly findings: ReadonlyArray<Finding> };

class InstallCommandFailed extends Schema.TaggedError<InstallCommandFailed>()(
  "InstallCommandFailed",
  { lines: Schema.Array(Schema.String) },
) {}

const Stamp = Schema.fromJsonString(Schema.Struct({ inputs: Schema.String }));
const decodeStamp = Schema.decodeUnknownOption(Stamp);
const encodeStamp = Schema.encodeSync(Stamp);

const operationFailed = (cause: { readonly message: string }) =>
  new MergeFailure({ code: "operation_failed", message: cause.message });

const isInstallInput = (path: string) =>
  !path.startsWith(VENDORED) &&
  (path.startsWith(`${PATCHES}/`) || INPUT_NAMES.has(path.slice(path.lastIndexOf("/") + 1)));

/** Before this holds, a file the install reads may still have conflict markers. */
export const isInstallSettled = (run: Run): boolean =>
  !run.items.some((item) => item.decision === undefined && isInstallInput(item.path));

/** Keeps the last part of a command's output. */
const makeOutput = () => {
  const lines: string[] = [];
  let characters = 0;
  return {
    add: (line: string) => {
      lines.push(line);
      characters += line.length + 1;
      while (characters > MAX_OUTPUT_CHARACTERS && lines.length > 1) {
        characters -= (lines.shift()?.length ?? 0) + 1;
      }
    },
    text: () => lines.join("\n"),
  };
};

// pnpm prints some of its errors to stdout.
const toolErrorLines = (result: ProcessResult) => {
  const lines = [
    ...result.stdoutTail.filter((line) => line.includes("ERR_")),
    ...failureLines(result),
  ];
  return lines.length > 0 ? lines : result.stdoutTail;
};

/** The command's stdout. */
const runVp = Effect.fn("MergeInstall.runVp")(function* (run: Run, command: VpCommand) {
  const runner = yield* ProcessRunner;
  const store = yield* RunStore;
  const name = ["vp", ...command.args].join(" ");
  const output = makeOutput();
  const keep = (line: string) => Effect.sync(() => output.add(line));
  const saveOutput = Effect.suspend(() =>
    store.appendOutput(run.runId, "checks", `$ ${name}\n${output.text()}\n`),
  );
  const result = yield* Effect.scoped(
    runner.run({
      command: "vp",
      args: command.args,
      cwd: run.worktreePath,
      // Without a terminal pnpm refuses to replace node_modules unless CI is set.
      env: { ELECTRON_RUN_AS_NODE: undefined, CI: "true" },
      idleLimit: command.idleLimit,
      totalLimit: command.totalLimit,
      onSpawn: (child) => store.trackChild(run.runId, { ...child, label: command.label }),
      onStdoutLine: keep,
      onStderrLine: keep,
    }),
  ).pipe(
    Effect.catchTags({
      ProcessSpawnError: (error) =>
        Effect.fail(new InstallCommandFailed({ lines: [error.message, spawnCause(error)] })),
      ProcessTimeoutError: (error) =>
        Effect.fail(
          new InstallCommandFailed({
            lines: [`${name} exceeded its ${error.limit} time limit.`, ...failureLines(error)],
          }),
        ),
    }),
    Effect.ensuring(saveOutput),
  );
  if (result.exitCode === 0) return result.stdoutTail;
  return yield* new InstallCommandFailed({
    lines: [`${name} ended with code ${result.exitCode}.`, ...toolErrorLines(result)],
  });
});

const findingOf = ({ lines }: InstallCommandFailed): Finding => {
  const message = lines.join("\n");
  return STALE_LOCKFILE_PATTERN.test(message) ? { path: LOCKFILE, message } : { message };
};

const askGit = Effect.fn("MergeInstall.askGit")(function* (run: Run, args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const { stdout } = yield* driver
    .execute({ operation: "MergeInstall.askGit", cwd: run.worktreePath, args })
    .pipe(Effect.mapError(operationFailed));
  return stdout;
});

const listFiles = (run: Run, args: ReadonlyArray<string>) =>
  askGit(run, ["ls-files", "-z", ...args]).pipe(
    Effect.map((stdout) => stdout.split("\0").filter((file) => file !== "")),
  );

const listInputs = Effect.fn("MergeInstall.listInputs")(function* (run: Run) {
  const manifests = yield* listFiles(run, [
    "--",
    ":(glob)**/package.json",
    `:(exclude)${VENDORED}`,
  ]);
  const patches = yield* listFiles(run, ["--cached", "--others", "--", PATCHES]);
  // A file in conflict is listed once per stage.
  return [...new Set([...ROOT_INPUTS, ...manifests, ...patches])].toSorted();
});

const readInput = Effect.fn("MergeInstall.readInput")(function* (run: Run, file: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const content = yield* fs.readFile(path.join(run.worktreePath, file)).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeedNone,
    ),
    Effect.mapError(operationFailed),
  );
  return { file, content };
});

const hashInputs = Effect.fn("MergeInstall.hashInputs")(function* (run: Run, nodeVersion: string) {
  const files = yield* listInputs(run);
  const inputs = yield* Effect.forEach(files, (file) => readInput(run, file), {
    concurrency: READ_CONCURRENCY,
  });
  const hash = NodeCrypto.createHash("sha256").update(nodeVersion);
  for (const { file, content } of inputs) {
    // The length keeps one file's bytes from reading as the next file's name.
    const length = Option.match(content, { onNone: () => "absent", onSome: (b) => b.length });
    hash.update(`\0${file}\0${length}\0`);
    if (Option.isSome(content)) hash.update(content.value);
  }
  return hash.digest("hex");
});

const findStampPath = (run: Run) =>
  askGit(run, ["rev-parse", "--path-format=absolute", "--git-path", STAMP_FILE]).pipe(
    Effect.map((stdout) => stdout.trim()),
  );

interface Install {
  readonly stampPath: string;
  readonly inputs: string;
}

const isCurrent = Effect.fn("MergeInstall.isCurrent")(function* (run: Run, install: Install) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // A stamp that cannot be read proves nothing, so the install is done again.
  const text = yield* fs.readFileString(install.stampPath).pipe(Effect.orElseSucceed(() => ""));
  if (!Option.exists(decodeStamp(text), (stamp) => stamp.inputs === install.inputs)) return false;
  return yield* fs
    .exists(path.join(run.worktreePath, "node_modules", ".modules.yaml"))
    .pipe(Effect.mapError(operationFailed));
});

const writeStamp = Effect.fn("MergeInstall.writeStamp")(function* ({ stampPath, inputs }: Install) {
  const fs = yield* FileSystem.FileSystem;
  const temporary = `${stampPath}.tmp`;
  yield* fs.writeFileString(temporary, encodeStamp({ inputs }));
  yield* fs.rename(temporary, stampPath);
}, Effect.mapError(operationFailed));

/** Installs the merge folder's dependencies, unless what they come from is unchanged. */
export const ensureInstalled = Effect.fn("MergeInstall.ensureInstalled")(
  function* (
    run: Run,
  ): Effect.fn.Return<InstallResult, MergeFailure | InstallCommandFailed, InstallServices> {
    const fs = yield* FileSystem.FileSystem;
    const nodeVersion = (yield* runVp(run, READ_NODE_VERSION)).join("\n");
    const install = {
      stampPath: yield* findStampPath(run),
      inputs: yield* hashInputs(run, nodeVersion),
    };
    if (yield* isCurrent(run, install)) return { state: "current" };

    yield* fs.remove(install.stampPath, { force: true }).pipe(Effect.mapError(operationFailed));
    yield* runVp(run, INSTALL);
    yield* runVp(run, REBUILD);
    // Inputs that moved meanwhile leave no stamp, so the next call installs again.
    if ((yield* hashInputs(run, nodeVersion)) === install.inputs) yield* writeStamp(install);
    return { state: "installed" };
  },
  Effect.catchTags({
    InstallCommandFailed: (failed) =>
      Effect.succeed<InstallResult>({ state: "failed", findings: [findingOf(failed)] }),
  }),
);
