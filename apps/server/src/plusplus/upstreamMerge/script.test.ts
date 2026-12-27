import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { ScriptEvent } from "@t3tools/contracts/plusplus/upstreamMergeScript";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { Script as ScriptService, type SpawnedChild } from "./modules.ts";
import * as Process from "./process.ts";
import * as Script from "./script.ts";

const NODE = process.execPath;
const LARGE_PATH_CHARACTERS = 300 * 1024;
const quietOptions = {
  onEvent: () => Effect.void,
  onSpawn: () => Effect.void,
} satisfies ScriptOptions;

// The service's options at no error and no requirement, with limits for the fake runner.
type ScriptOptions = Pick<Process.ProcessCommand<never, never>, "idleLimit" | "totalLimit"> & {
  readonly onEvent: (event: ScriptEvent) => Effect.Effect<void>;
  readonly onSpawn: (child: SpawnedChild) => Effect.Effect<void>;
};
type OnStderrLine = (line: string) => Effect.Effect<void>;

const realServices = Layer.merge(Process.layer, NodeServices.layer);

const runFake = (
  source: string,
  options: ScriptOptions = quietOptions,
  args: ReadonlyArray<string> = ["--cwd", process.cwd()],
  onStderrLine: OnStderrLine = () => Effect.void,
) =>
  Effect.gen(function* () {
    const realRunner = yield* Process.ProcessRunner;
    const fakeRunner = Process.ProcessRunner.of({
      run: <E, R>(input: Process.ProcessCommand<E, R>) =>
        realRunner.run({
          ...input,
          command: NODE,
          args: ["-e", source, "--", ...input.args],
          ...(options.idleLimit === undefined ? {} : { idleLimit: options.idleLimit }),
          ...(options.totalLimit === undefined ? {} : { totalLimit: options.totalLimit }),
          onStderrLine,
        }),
    });
    const scriptLayer = Script.layer.pipe(
      Layer.provide(
        Layer.merge(Layer.succeed(Process.ProcessRunner, fakeRunner), NodeServices.layer),
      ),
    );
    const script = yield* ScriptService.pipe(Effect.provide(scriptLayer));
    return yield* script.run("fake", args, options);
  }).pipe(Effect.provide(realServices));

it("builds executable and node-plus-entry argument lists", () => {
  expect(
    Script.scriptInvocation({
      executablePath: "/packaged/t3",
      isExecutable: true,
      entry: "/unused/bin.mjs",
      command: "prepare",
      args: ["--cwd", "/repo", "--tag", "v1.0.0"],
    }),
  ).toEqual({
    command: "/packaged/t3",
    args: [
      "upstream-merge-script",
      "prepare",
      "--cwd",
      "/repo",
      "--tag",
      "v1.0.0",
      "--events",
      "v2",
    ],
  });
  expect(
    Script.scriptInvocation({
      executablePath: "/usr/bin/node",
      isExecutable: false,
      entry: "/app/apps/server/src/bin.ts",
      command: "verify",
      args: ["--cwd=/repo"],
    }),
  ).toEqual({
    command: "/usr/bin/node",
    args: [
      "/app/apps/server/src/bin.ts",
      "upstream-merge-script",
      "verify",
      "--cwd=/repo",
      "--events",
      "v2",
    ],
  });
});

it.live("streams events after onSpawn, delivers the final line, and uses --cwd", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-script-test-" })
        .pipe(Effect.flatMap((created) => fileSystem.realPath(created)));
      const releasePath = path.join(directory, "release");
      const calls: string[] = [];
      let child: Process.TrackedChild | undefined;
      const source = String.raw`
        const watcher = require("node:fs").watch(process.cwd(), (_event, filename) => {
          if (filename?.toString() !== "release") return;
          watcher.close();
          process.stdout.write(JSON.stringify({ _tag: "done", files: 3 }));
        });
        console.log(JSON.stringify({ _tag: "progress", label: process.cwd() }));
      `;

      const done = yield* runFake(
        source,
        {
          onSpawn: (spawned) =>
            Effect.sync(() => {
              calls.push("spawn");
              child = spawned;
              expect(process.kill(spawned.pid, 0)).toBe(true);
              expect(Number.isFinite(spawned.startedAt)).toBe(true);
            }),
          onEvent: (event) =>
            Effect.gen(function* () {
              calls.push(event._tag);
              expect(child).toBeDefined();
              if (event._tag !== "progress") return;
              expect(process.kill(child!.pid, 0)).toBe(true);
              expect(event.label).toBe(directory);
              yield* fileSystem.writeFileString(releasePath, "release").pipe(Effect.orDie);
            }),
        },
        ["--cwd", directory],
      );

      expect(done).toEqual({ files: 3 });
      expect(calls).toEqual(["spawn", "progress", "done"]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live.each(["separate", "joined"] as const)(
  "resolves a relative --cwd once when its value is %s",
  (form) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parent = yield* fileSystem
          .makeTempDirectoryScoped({ prefix: "t3-script-test-" })
          .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
        const directory = path.join(parent, "nested");
        yield* fileSystem.makeDirectory(directory);
        const labels: string[] = [];

        yield* runFake(
          String.raw`
            const args = process.argv.join("\n");
            const received = /--cwd[=\n](.*)/.exec(args)[1];
            console.log(JSON.stringify({ _tag: "progress", label: process.cwd() }));
            console.log(JSON.stringify({ _tag: "progress", label: received }));
            console.log(JSON.stringify({ _tag: "done" }));
          `,
          {
            ...quietOptions,
            onEvent: (event) =>
              Effect.sync(() => {
                if (event._tag === "progress") labels.push(event.label);
              }),
          },
          form === "separate" ? ["--cwd", "nested"] : ["--cwd=nested"],
        ).pipe(Effect.provideService(HostProcess.WorkingDirectory, parent));

        expect(labels).toEqual([directory, directory]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("runs the real entry and reports git's own line as a git failure", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const runner = yield* Process.ProcessRunner;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-script-test-" });
      yield* runner.run<never, never>({ command: "git", args: ["init"], cwd: directory });
      const script = yield* ScriptService.pipe(
        Effect.provide(Script.layer.pipe(Layer.provide(realServices))),
      );

      const error = yield* script
        .run("trial", ["--cwd", directory, "--tag", "v1.0.0"], quietOptions)
        .pipe(Effect.flip);

      expect(error.code).toBe("git");
      expect(error.lines).toContainEqual(expect.stringMatching(/^fatal: /));
    }),
  ).pipe(Effect.provide(realServices)),
);

it.live("delivers an item event far above the pipe chunk size as one event", () =>
  Effect.gen(function* () {
    const paths: string[] = [];
    const item = `{ path: "x".repeat(${LARGE_PATH_CHARACTERS}), kind: "both-changed", area: "a", title: "t", summary: "s", inputs: { base: null, ours: null, theirs: null }, changes: [], revision: 1 }`;
    yield* runFake(
      `console.log(JSON.stringify({ _tag: "item", item: ${item} })); console.log(JSON.stringify({ _tag: "done" }))`,
      {
        ...quietOptions,
        onEvent: (event) =>
          Effect.sync(() => {
            if (event._tag === "item") paths.push(event.item.path);
          }),
      },
    );

    expect(paths.map((path) => path.length)).toEqual([LARGE_PATH_CHARACTERS]);
  }),
);

it.live("keeps the system's own message when the working directory does not exist", () =>
  Effect.gen(function* () {
    const error = yield* runFake("", quietOptions, ["--cwd", "/definitely/missing/t3-cwd"]).pipe(
      Effect.flip,
    );

    expect(error.code).toBe("tool");
    expect(error.lines).toContainEqual(expect.stringContaining("ENOENT"));
  }),
);

it.effect.each(["idle", "total"] as const)(
  "says that a child with nothing on stderr hit the %s limit",
  (limit) =>
    Effect.gen(function* () {
      const limits =
        limit === "idle" ? { idleLimit: Duration.seconds(1) } : { totalLimit: Duration.seconds(1) };
      const started = yield* Deferred.make<void>();
      const calls: string[] = [];
      const run = yield* runFake(
        'console.log(JSON.stringify({ _tag: "progress", label: "started" })); setInterval(() => {}, 1000)',
        {
          ...limits,
          onSpawn: () => Effect.sync(() => void calls.push("spawn")),
          onEvent: () => Deferred.succeed(started, undefined),
        },
      ).pipe(Effect.flip, Effect.forkChild);

      yield* Deferred.await(started);
      yield* TestClock.adjust(Duration.seconds(1));
      const error = yield* Fiber.join(run);

      expect(calls).toEqual(["spawn"]);
      expect(error.code).toBe("timeout");
      expect(error.lines).toEqual([`Process exceeded its ${limit} time limit.`]);
    }),
);

it.effect("ends a child that stays silent for 10 minutes as a timeout", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const run = yield* runFake(
      'console.log(JSON.stringify({ _tag: "progress", label: "started" })); setInterval(() => {}, 1000)',
      { ...quietOptions, onEvent: () => Deferred.succeed(started, undefined) },
    ).pipe(Effect.flip, Effect.forkChild);

    yield* Deferred.await(started);
    yield* TestClock.adjust(Duration.minutes(10));
    const error = yield* Fiber.join(run);

    expect(error.code).toBe("timeout");
    expect(error.lines).toEqual(["Process exceeded its idle time limit."]);
  }),
);

it.effect("keeps a failed event's lines when a limit fires after it", () =>
  Effect.gen(function* () {
    const failed = yield* Deferred.make<void>();
    const run = yield* runFake(
      'console.log(JSON.stringify({ _tag: "failed", code: "git", lines: ["fatal: from the event"] })); setInterval(() => {}, 1000)',
      {
        ...quietOptions,
        totalLimit: Duration.seconds(1),
        onEvent: () => Deferred.succeed(failed, undefined),
      },
    ).pipe(Effect.flip, Effect.forkChild);

    yield* Deferred.await(failed);
    yield* TestClock.adjust(Duration.seconds(1));
    const error = yield* Fiber.join(run);

    expect(error.code).toBe("timeout");
    expect(error.lines).toEqual([
      "Process exceeded its total time limit.",
      "fatal: from the event",
    ]);
  }),
);

it.live("returns a failed terminal event's own code and lines", () =>
  Effect.gen(function* () {
    const events: string[] = [];
    const error = yield* runFake(
      'console.log(JSON.stringify({ _tag: "progress", label: "working" })); console.log(JSON.stringify({ _tag: "failed", code: "git", lines: ["fatal: unrelated histories", "error: second"] })); process.exitCode = 7',
      { ...quietOptions, onEvent: (event) => Effect.sync(() => void events.push(event._tag)) },
    ).pipe(Effect.flip);

    expect(error.code).toBe("git");
    expect(error.lines).toEqual(["fatal: unrelated histories", "error: second"]);
    expect(events).toEqual(["progress", "failed"]);
  }),
);

it.live("keeps a failed event's code and lines when a stray line follows it", () =>
  Effect.gen(function* () {
    const error = yield* runFake(
      'console.log(JSON.stringify({ _tag: "failed", code: "git", lines: ["fatal: from the event"] })); console.log("stray")',
    ).pipe(Effect.flip);

    expect(error.code).toBe("git");
    expect(error.lines).toEqual([
      "fatal: from the event",
      "Script emitted output after its terminal event.",
    ]);
  }),
);

it.live.each([
  {
    name: "missing terminal event",
    source: 'console.log(JSON.stringify({ _tag: "progress", label: "working" }))',
    lines: ["Script ended without a terminal done or failed event."],
  },
  {
    name: "non-JSON stdout",
    source: 'console.log("not json")',
    lines: ["Script stdout line 1 was not valid JSON or a script event."],
  },
  {
    name: "undecodable stdout",
    source: 'console.log(JSON.stringify({ _tag: "done", files: "many" }))',
    lines: ["Script stdout line 1 was not valid JSON or a script event."],
  },
  {
    name: "output after a terminal event",
    source:
      'console.log(JSON.stringify({ _tag: "done" })); console.log(JSON.stringify({ _tag: "progress", label: "late" }))',
    lines: ["Script emitted output after its terminal event."],
  },
  {
    name: "a second done event",
    source:
      'console.log(JSON.stringify({ _tag: "done" })); console.log(JSON.stringify({ _tag: "done", files: 2 }))',
    lines: ["Script emitted output after its terminal event."],
  },
  {
    name: "a non-zero exit after done without stderr",
    source: 'console.log(JSON.stringify({ _tag: "done" })); process.exitCode = 2',
    lines: ["Script exited with code 2 after its done event."],
  },
  {
    name: "a crash with stderr",
    source: 'console.error("fatal: crashed"); process.exit(17)',
    lines: ["fatal: crashed"],
  },
])("fails with tool for $name", ({ source, lines }) =>
  Effect.gen(function* () {
    const error = yield* runFake(source).pipe(Effect.flip);
    expect(error.code).toBe("tool");
    expect(error.lines).toEqual(lines);
  }),
);

it.live("uses the runner's failure lines for invalid stdout and a non-zero exit after done", () =>
  Effect.gen(function* () {
    const invalid = yield* runFake(
      'console.log("not json"); console.error("fatal: invalid output")',
    ).pipe(Effect.flip);
    const afterDone = yield* runFake(
      'console.log(JSON.stringify({ _tag: "done" })); console.error("fatal: after done"); process.exitCode = 2',
    ).pipe(Effect.flip);

    expect(invalid.lines).toEqual(["fatal: invalid output"]);
    expect(afterDone.code).toBe("tool");
    expect(afterDone.lines).toEqual(["fatal: after done"]);
  }),
);

it.effect.each(["idle", "total"] as const)(
  "maps the %s limit to timeout with lines seen so far",
  (limit) =>
    Effect.gen(function* () {
      const limits =
        limit === "idle" ? { idleLimit: Duration.seconds(1) } : { totalLimit: Duration.seconds(1) };
      const seen = yield* Deferred.make<void>();
      const run = yield* runFake(
        'console.error("fatal: before timeout"); setInterval(() => {}, 1000)',
        { ...quietOptions, ...limits },
        undefined,
        () => Deferred.succeed(seen, undefined),
      ).pipe(Effect.flip, Effect.forkChild);

      yield* Deferred.await(seen);
      yield* TestClock.adjust(Duration.seconds(1));
      const error = yield* Fiber.join(run);

      expect(error.code).toBe("timeout");
      expect(error.lines).toEqual(["fatal: before timeout"]);
    }),
);

it.live("maps a child that cannot start to tool", () =>
  Effect.gen(function* () {
    const error = yield* Effect.gen(function* () {
      const script = yield* ScriptService;
      return yield* script.run("fake", ["--cwd", process.cwd()], quietOptions);
    }).pipe(
      Effect.provide(Script.layer.pipe(Layer.provide(realServices))),
      Effect.provideService(HostProcess.ExecutablePath, "/definitely/missing/t3-script-child"),
      Effect.provideService(HostProcess.IsExecutable, true),
      Effect.flip,
    );

    expect(error.code).toBe("tool");
    expect(error.lines.length).toBeGreaterThan(0);
  }),
);
