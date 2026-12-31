import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Flag, Command } from "effect/cli";
import { ChildProcessSpawner, ChildProcess } from "effect/process";

import { UpstreamSyncStop, UpstreamSyncAction } from "@t3tools/contracts/plusplus/upstreamSync";

import type { RegistryWorkflows } from "../seamRegistry.ts";

export const EXPECTED_REMOTES = {
  origin: "WianVDM/t3code",
} as const;
// Tags are read by URL: no `upstream` remote, no git config write.
export const UPSTREAM_URL = "https://github.com/pingdotgg/t3code.git";

export const TAG_REF_PREFIX = "refs/tags/";
// Namespaced so a same-named fork tag is never clobbered by the upstream release.
export const UPSTREAM_RELEASE_REF_PREFIX = "refs/upstream-sync/";
export const DEFAULT_BASE_REF = "origin/main";
export const FULL_OBJECT_SHA_PATTERN = /^[0-9a-f]{40}$/;

// seamRegistry.ts exports equivalents of these two, but importing it would load the TypeScript
// compiler into the server process.
const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const collectStreamAsString = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (accumulator, chunk) => accumulator + chunk,
    ),
  );

// The effect diagnostics forbid JSON.stringify inside Effect generators, so
// every stringification goes through these pure helpers.
export const jsonText = (value: unknown): string => JSON.stringify(value);
export const prettyJsonText = (value: unknown): string => JSON.stringify(value, null, 2);

// Key order never decides equality between a decoded artifact and a recomputation.
export const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, child: unknown) =>
    child !== null && typeof child === "object" && !Array.isArray(child)
      ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => compareText(a, b)))
      : child,
  );

export class UpstreamSyncError extends Schema.TaggedError<UpstreamSyncError>()(
  "UpstreamSyncError",
  {
    message: Schema.String,
    stops: Schema.optionalKey(Schema.Array(UpstreamSyncStop)),
    // A gate's event carries these in place of the message's truncated first line.
    detail: Schema.optionalKey(Schema.String),
    action: Schema.optionalKey(UpstreamSyncAction),
  },
) {}

// A stop only the user can clear, whose steps are in the stop's own text.
export const USER_ACTION_WITHOUT_COMMANDS: UpstreamSyncAction = { kind: "user", commands: [] };

const SHELL_SAFE_WORD = /^[\w./:@%+=,-]+$/;

export const shellQuote = (word: string): string =>
  SHELL_SAFE_WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;

export class GitCommandError extends Schema.TaggedError<GitCommandError>()("GitCommandError", {
  args: Schema.Array(Schema.String),
  exitCode: Schema.Number,
  stdout: Schema.String,
  stderr: Schema.String,
}) {
  override get message(): string {
    const details = [this.stderr.trim(), this.stdout.trim()]
      .filter((output) => output.length > 0)
      .join("\n");
    return `git ${this.args.join(" ")} exited with code ${this.exitCode}.${details ? `\n${details}` : ""}`;
  }
}

export interface UpstreamSyncOptions {
  readonly tag: string;
  readonly cwd: string;
  // `jsonl` prints one UpstreamSyncEvent per line on stdout and nothing else there.
  readonly events?: "jsonl" | undefined;
}

export const indentLines = (lines: ReadonlyArray<string>): string =>
  lines.map((line) => `  ${line}`).join("\n");

export const upstreamReleaseRef = (tag: string): string => `${UPSTREAM_RELEASE_REF_PREFIX}${tag}`;

// A detached child leads its own process group, which a kill of the script's group misses.
const IN_SCRIPT_PROCESS_GROUP = { detached: false } as const;

export const runProcess = Effect.fn("upstream-sync.runProcess")(function* (
  cwd: string,
  invocation: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env?: Readonly<Record<string, string | undefined>>;
  },
) {
  const { args } = invocation;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const command = ChildProcess.make(invocation.command, args, {
    ...IN_SCRIPT_PROCESS_GROUP,
    cwd,
    stdin: "ignore",
    env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...invocation.env },
    extendEnv: true,
  });
  const child = yield* spawner.spawn(command).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed to start ${invocation.command} ${args.join(" ")}: ${String(cause)}`,
        }),
    ),
  );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectStreamAsString(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed while reading ${invocation.command} ${args.join(" ")}: ${String(cause)}`,
        }),
    ),
  );
  return { stdout, stderr, exitCode };
}, Effect.scoped);

export const runGit = (cwd: string, args: ReadonlyArray<string>) =>
  runProcess(cwd, { command: "git", args });

export const git = Effect.fn("upstream-sync.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
) {
  const result = yield* runGit(cwd, args);
  if (result.exitCode !== 0) {
    return yield* new GitCommandError({ args: [...args], ...result });
  }
  return result.stdout;
});

// The address as stored: `git remote get-url` applies `url.*.insteadOf`, which hides a fork clone
// whose fetches are redirected.
export const storedOriginUrl = Effect.fn("upstream-sync.storedOriginUrl")(function* (cwd: string) {
  // A fetch uses the first of several addresses, where `--get` would report the last.
  const args = ["config", "--get-all", "remote.origin.url"];
  const result = yield* runGit(cwd, args);
  if (result.exitCode === 0) return result.stdout.split("\n", 1)[0]!.trim();
  if (result.exitCode !== CONFIG_KEY_MISSING_EXIT_CODE) {
    return yield* new GitCommandError({ args, ...result });
  }
  // Outside a repository `git config` also reports the key as missing; this fails there instead.
  yield* git(cwd, ["rev-parse", "--git-dir"]);
  return yield* new UpstreamSyncError({
    message: `This checkout has no origin remote. Expected ${EXPECTED_REMOTES.origin}.`,
  });
});

export const REGISTRY_TOO_NEW_MESSAGE =
  "This checkout needs a newer version of T3 Code to merge upstream releases: update the app, then try again.";

export const WORKFLOWS_DIRECTORY = ".github/workflows";
export const NO_REGISTRY_WORKFLOWS: RegistryWorkflows = { disabled: [], allowed: [] };
const PATH_CHUNK_SIZE = 100;
const CONFIG_KEY_MISSING_EXIT_CODE = 1;
export const INDEX_ABSENT = "absent";
export const GATE_FAILED_STOP = 4;

const collectBytes = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  stream.pipe(
    Stream.runFold(
      () => [] as Array<Uint8Array>,
      (chunks, chunk) => {
        chunks.push(chunk);
        return chunks;
      },
    ),
    Effect.map((chunks) => Buffer.concat(chunks)),
  );

// Binary-safe git read with stdin; `git` decodes stdout as text, which loses blob bytes.
export const gitBytes = Effect.fn("upstream-sync.gitBytes")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  input: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner
    .spawn(
      ChildProcess.make("git", args, {
        ...IN_SCRIPT_PROCESS_GROUP,
        cwd,
        stdin: Stream.make(new TextEncoder().encode(input)),
        env: { GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
        extendEnv: true,
      }),
    )
    .pipe(
      Effect.mapError(
        (cause) =>
          new UpstreamSyncError({
            message: `Failed to start git ${args.join(" ")}: ${String(cause)}`,
          }),
      ),
    );
  const [stdout, stderr, exitCode] = yield* Effect.all(
    [
      collectBytes(child.stdout),
      collectStreamAsString(child.stderr),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new UpstreamSyncError({
          message: `Failed while reading git ${args.join(" ")}: ${String(cause)}`,
        }),
    ),
  );
  if (exitCode !== 0) {
    return yield* new GitCommandError({ args: [...args], exitCode, stdout: "", stderr });
  }
  return stdout;
}, Effect.scoped);

function chunked<Item>(items: ReadonlyArray<Item>): Array<Array<Item>> {
  const chunks: Array<Array<Item>> = [];
  for (let start = 0; start < items.length; start += PATH_CHUNK_SIZE) {
    chunks.push(items.slice(start, start + PATH_CHUNK_SIZE));
  }
  return chunks;
}

// Chunked so a release with hundreds of paths stays under the Windows command line limit.
export const gitPaths = Effect.fn("upstream-sync.gitPaths")(function* (
  cwd: string,
  command: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
) {
  for (const chunk of chunked(paths)) {
    yield* git(cwd, ["--literal-pathspecs", ...command, "--", ...chunk]);
  }
});

export const LOCKFILE_PATH = "pnpm-lock.yaml";

// Additive real-merge validation for designated sync PRs (#50). Metadata is
// validated before any git work; the head must be the exact two-parent merge
// of the current PR base and the namespaced upstream tag commit.
export const SYNC_BRANCH_PREFIX = "sync/upstream-";

export const asSyncError = (cause: { readonly message: string }): UpstreamSyncError =>
  new UpstreamSyncError({ message: cause.message });
export const COMMIT_RECORD_START = "\u0001";

const sharedFlags = {
  tag: Flag.String("tag").pipe(
    Flag.withDescription(
      'Upstream tag in vX.Y.Z form; dry-run also accepts vX.Y.Z-nightly.YYYYMMDD.N or "latest".',
    ),
    // Optional at the parser level so resolve-outcome needs no tag; every
    // tag-taking command rejects a missing value with the error below.
    Flag.optional,
  ),
  cwd: Flag.String("cwd").pipe(
    Flag.withDescription("Repository directory."),
    Flag.withDefault("."),
  ),
  events: Flag.Literals("events", ["jsonl", "v2"]).pipe(
    Flag.withDescription("Print one JSON event per line on stdout instead of text."),
    Flag.optional,
  ),
};

// Commands only know `jsonl`: a `v2` run is handled around the whole command.
export const jsonlEventsOf = (events: Option.Option<"jsonl" | "v2">): "jsonl" | undefined =>
  Option.getOrUndefined(events) === "jsonl" ? "jsonl" : undefined;

export const upstreamSyncRootCommand = Command.make("upstream-sync").pipe(
  Command.withSharedFlags(sharedFlags),
);

export const missingTagError = () =>
  new UpstreamSyncError({ message: "Missing required flag --tag." });

export const runWithSharedOptions = Effect.fn("upstream-sync.runWithSharedOptions")(function* <
  A,
  E,
  R,
>(operation: (options: UpstreamSyncOptions) => Effect.Effect<A, E, R>) {
  const options = yield* upstreamSyncRootCommand;
  const tag = Option.getOrUndefined(options.tag);
  if (tag === undefined) return yield* missingTagError();
  yield* operation({ tag, cwd: options.cwd, events: jsonlEventsOf(options.events) });
});
