import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { Progress } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../config.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { findMergeBase, repairHistory } from "./history.ts";

/** Commits between the fork point and the release: more than one round of 900, less than two. */
const RELEASE_COMMITS = 2000;
const FORK_POINT = 100;
const TAG = "v1.0.0";

const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-merge-history-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const git = Effect.fn("historyTest.git")(function* (cwd: string, ...args: ReadonlyArray<string>) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver.execute({ operation: "historyTest.git", cwd, args });
  return result.stdout.trim();
});

/** One import instead of a commit command each, because every git process is slow on Windows. */
const importCommits = Effect.fn("historyTest.importCommits")(function* (
  cwd: string,
  records: ReadonlyArray<string>,
) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  yield* driver.execute({
    operation: "historyTest.import",
    cwd,
    args: ["fast-import", "--quiet"],
    stdin: records.join(""),
  });
});

const commitRecord = (ref: string, mark: number, from?: string) => {
  const name = `${ref} ${mark}`;
  const parent = from === undefined ? "" : `from ${from}\n`;
  return `commit refs/heads/${ref}\nmark :${mark}\ncommitter Test <test@example.com> ${1700000000 + mark} +0000\ndata ${name.length}\n${name}\n${parent}\n`;
};

const init = Effect.fn("historyTest.init")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(cwd);
  yield* git(cwd, "init", "-q", "-b", "main", "--template=");
});

/** A release history, and a fork of an early commit of it with one commit of its own. */
const makeRemotes = Effect.fn("historyTest.makeRemotes")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-merge-history-" });
  const upstream = path.join(root, "upstream");
  const fork = path.join(root, "fork");
  yield* init(upstream);
  yield* importCommits(upstream, [
    ...Array.from({ length: RELEASE_COMMITS }, (_, index) =>
      commitRecord("main", index + 1, index === 0 ? undefined : `:${index}`),
    ),
    `reset refs/heads/forked\nfrom :${FORK_POINT}\n\n`,
    `reset refs/tags/${TAG}\nfrom :${RELEASE_COMMITS}\n\n`,
    commitRecord("unrelated", RELEASE_COMMITS + 1),
  ]);
  const upstreamUrl = (yield* path.toFileUrl(upstream)).href;
  yield* init(fork);
  yield* git(fork, "fetch", "-q", upstreamUrl, "forked");
  const forkPoint = yield* git(fork, "rev-parse", "FETCH_HEAD");
  yield* importCommits(fork, [commitRecord("main", 1, forkPoint)]);
  const forkUrl = (yield* path.toFileUrl(fork)).href;
  return { root, upstream, upstreamUrl, forkUrl, forkPoint };
});

/** A shallow clone of the fork that then fetches the release, cut or whole. */
const makeCheckout = Effect.fn("historyTest.makeCheckout")(function* (options: {
  readonly forkDepth: number;
  readonly releaseFetch: ReadonlyArray<string>;
}) {
  const path = yield* Path.Path;
  const remotes = yield* makeRemotes();
  const cwd = path.join(remotes.root, "checkout");
  yield* git(
    remotes.root,
    "clone",
    "-q",
    "--no-checkout",
    "--template=",
    `--depth=${options.forkDepth}`,
    remotes.forkUrl,
    cwd,
  );
  // A background maintenance run would still hold files when the folder is removed.
  yield* git(cwd, "config", "maintenance.auto", "false");
  yield* git(cwd, "fetch", "-q", ...options.releaseFetch, remotes.upstreamUrl, `refs/tags/${TAG}`);
  const base = yield* git(cwd, "rev-parse", "HEAD");
  const target = yield* git(cwd, "rev-parse", "FETCH_HEAD");
  return { ...remotes, cwd, pair: { cwd, base, target } };
});

const CUT = { forkDepth: 2, releaseFetch: ["--depth=1"] };

/** Passes git calls on, noting how far each fetch reaches and each line git prints. */
const observed = Effect.fn("historyTest.observed")(function* (
  onLine: (line: string) => Effect.Effect<void>,
) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const reaches: Array<string> = [];
  const execute: typeof driver.execute = (input) => {
    if (input.args[0] !== "fetch") return driver.execute(input);
    reaches.push(input.args.find((arg) => /^--(?:deepen|unshallow)/.test(arg)) ?? "");
    const onStderrLine = (line: string) =>
      Effect.andThen(onLine(line), input.progress?.onStderrLine?.(line) ?? Effect.void);
    return driver.execute({ ...input, progress: { ...input.progress, onStderrLine } });
  };
  return { reaches, driver: GitVcsDriver.GitVcsDriver.of({ ...driver, execute }) };
});

const repair = Effect.fn("historyTest.repair")(function* (
  checkout: Effect.Success<ReturnType<typeof makeCheckout>>,
  onLine: (line: string) => Effect.Effect<void> = () => Effect.void,
) {
  const spy = yield* observed(onLine);
  const progress: Array<Progress> = [];
  const run = repairHistory({
    ...checkout.pair,
    upstreamUrl: checkout.upstreamUrl,
    tag: TAG,
    onProgress: (next) => Effect.sync(() => void progress.push(next)),
  }).pipe(Effect.provideService(GitVcsDriver.GitVcsDriver, spy.driver));
  return { run, reaches: spy.reaches, progress };
});

it.layer(layerGit)("history", (it) => {
  it.effect("finds no merge base across the cut, and one in a shallow repository that has it", () =>
    Effect.gen(function* () {
      const cut = yield* makeCheckout(CUT);
      expect(yield* findMergeBase(cut.pair)).toBeNull();

      const whole = yield* makeCheckout({ forkDepth: 2, releaseFetch: [] });
      expect(yield* git(whole.cwd, "rev-parse", "--is-shallow-repository")).toBe("true");
      expect(yield* findMergeBase(whole.pair)).toBe(whole.forkPoint);

      const unknown = { ...cut.pair, target: "0".repeat(40) };
      const error = yield* Effect.flip(findMergeBase(unknown));
      expect(error).toMatchObject({
        code: "operation_failed",
        message: expect.stringContaining("fatal:"),
      });
    }),
  );

  it.effect("deepens 900 then 1800 commits until the merge base appears, with progress", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkout = yield* makeCheckout(CUT);
      // Stands for the last fetch of the user, which a repair in their checkout must not replace.
      const fetchHead = path.join(checkout.cwd, ".git", "FETCH_HEAD");
      yield* fs.writeFileString(fetchHead, "kept\n");
      const repaired = yield* repair(checkout);

      expect(yield* repaired.run).toBe(checkout.forkPoint);
      expect(yield* fs.readFileString(fetchHead)).toBe("kept\n");
      expect(repaired.reaches).toEqual(["--deepen=900", "--deepen=1800"]);
      expect(repaired.progress).toContainEqual({ label: "Getting older history" });
      expect(repaired.progress).toContainEqual(
        expect.objectContaining({ done: expect.any(Number), total: expect.any(Number) }),
      );
    }),
  );

  it.effect("names the way out when the base branch's own history is cut", () =>
    Effect.gen(function* () {
      // The boundary is the fork's own commit, which the release repository cannot deepen.
      const checkout = yield* makeCheckout({ forkDepth: 1, releaseFetch: ["--depth=1"] });
      const repaired = yield* repair(checkout);

      const error = yield* Effect.flip(repaired.run);
      expect(error.message).toContain("git fetch --unshallow origin");
      // Deepening that adds nothing ends with one unshallow.
      expect(repaired.reaches).toEqual([
        "--deepen=900",
        "--deepen=1800",
        "--deepen=3600",
        "--unshallow",
      ]);
      yield* git(checkout.cwd, "fetch", "-q", "--unshallow", "origin");
      expect(yield* findMergeBase(checkout.pair)).toBe(checkout.forkPoint);
    }),
  );

  it.effect("fails for unrelated histories in a complete repository without fetching", () =>
    Effect.gen(function* () {
      const remotes = yield* makeRemotes();
      const pair = { cwd: remotes.upstream, base: "unrelated", target: TAG };
      const repaired = yield* repair({ ...remotes, cwd: remotes.upstream, pair });

      const error = yield* Effect.flip(repaired.run);
      expect(error.message).toContain("share no history");
      expect(repaired.reaches).toEqual([]);
    }),
  );

  it.effect("keeps git's fatal line when the fetch fails, and leaves another git's lock", () =>
    Effect.gen(function* () {
      const checkout = yield* makeCheckout(CUT);
      const repaired = yield* repair({ ...checkout, upstreamUrl: `${checkout.upstreamUrl}-gone` });

      const error = yield* Effect.flip(repaired.run);
      expect(error.message).toContain("fatal:");

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const lock = path.join(checkout.cwd, ".git", "shallow.lock");
      yield* fs.writeFileString(lock, "");
      const locked = yield* repair(checkout);
      const refused = yield* Effect.flip(locked.run);
      expect(refused.message).toContain("shallow.lock");
      expect(refused.message).toContain("delete that file and try again");
      expect(yield* fs.exists(lock)).toBe(true);
    }),
  );

  it.effect("interrupting stops git and leaves the repository ready for another repair", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const checkout = yield* makeCheckout(CUT);
      // Holds the sending side after git has locked the shallow file and before any object moves.
      // Git takes this hook only from a config file outside the repository.
      const hook = path.join(checkout.root, "hold.sh").replaceAll("\\", "/");
      const config = path.join(checkout.root, "hold.gitconfig");
      yield* fs.writeFileString(hook, "echo held >&2\nsleep 20\n");
      yield* fs.writeFileString(config, `[uploadpack]\n\tpackObjectsHook = sh \\"${hook}\\"\n`);
      const holding = { ...(yield* HostProcess.Environment), GIT_CONFIG_GLOBAL: config };
      const held = yield* Deferred.make<void>();
      const stopped = yield* repair(checkout, (line) =>
        line.includes("held") ? Effect.asVoid(Deferred.succeed(held, undefined)) : Effect.void,
      );
      const fiber = yield* stopped.run.pipe(
        Effect.provideService(HostProcess.Environment, holding),
        Effect.forkScoped,
      );
      yield* Deferred.await(held);
      const lock = path.join(checkout.cwd, ".git", "shallow.lock");
      expect(yield* fs.exists(lock)).toBe(true);
      yield* Fiber.interrupt(fiber);

      expect(yield* fs.exists(lock)).toBe(false);
      const again = yield* repair(checkout);
      expect(yield* again.run).toBe(checkout.forkPoint);
      // Live: ending a process waits on real timers.
    }).pipe(TestClock.withLive),
  );
});
