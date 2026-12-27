import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as Process from "./process.ts";
import * as Script from "./script.ts";

const NODE = process.execPath;
const LARGE_PATH_CHARACTERS = 300 * 1024;
const quietOptions = {
  onEvent: () => Effect.void,
  onSpawn: () => Effect.void,
} satisfies ScriptOptions;

type ScriptOptions = Parameters<Script.Script["Service"]["run"]>[2];

const realServices = Layer.merge(Process.layer, NodeServices.layer);

const runFake = (
  source: string,
  options: ScriptOptions = quietOptions,
  args: ReadonlyArray<string> = ["--cwd", process.cwd()],
) =>
  Effect.gen(function* () {
    const realRunner = yield* Process.ProcessRunner;
    const fakeRunner = Process.ProcessRunner.of({
      run: <E, R>(input: Process.ProcessCommand<E, R>) =>
        realRunner.run({ ...input, command: NODE, args: ["-e", source] }),
    });
    const scriptLayer = Script.layer.pipe(
      Layer.provide(
        Layer.merge(Layer.succeed(Process.ProcessRunner, fakeRunner), NodeServices.layer),
      ),
    );
    const script = yield* Script.Script.pipe(Effect.provide(scriptLayer));
    return yield* script.run("fake", args, options);
  }).pipe(Effect.provide(realServices));

const runFakeForLimit = (source: string, options: ScriptOptions) =>
  Effect.gen(function* () {
    const realRunner = yield* Process.ProcessRunner;
    const fakeRunner = Process.ProcessRunner.of({
      run: <E, R>(input: Process.ProcessCommand<E, R>) => {
        const command = { ...input, command: NODE, args: ["-e", source] };
        delete command.onSpawn;
        return realRunner.run(command);
      },
    });
    const scriptLayer = Script.layer.pipe(
      Layer.provide(
        Layer.merge(Layer.succeed(Process.ProcessRunner, fakeRunner), NodeServices.layer),
      ),
    );
    const script = yield* Script.Script.pipe(Effect.provide(scriptLayer));
    return yield* script.run("fake", ["--cwd", process.cwd()], options);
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
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-script-test-" });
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

it.live.each(["idle", "total"] as const)("says that a silent child hit the %s limit", (limit) =>
  Effect.gen(function* () {
    const limits =
      limit === "idle" ? { idleLimit: Duration.seconds(1) } : { totalLimit: Duration.seconds(1) };
    const error = yield* runFakeForLimit("setInterval(() => {}, 1000)", {
      ...quietOptions,
      ...limits,
    }).pipe(Effect.flip);

    expect(error.code).toBe("timeout");
    expect(error.lines).toEqual([`Process exceeded its ${limit} time limit.`]);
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

it.live.each(["idle", "total"] as const)(
  "maps the %s limit to timeout with lines seen so far",
  (limit) =>
    Effect.gen(function* () {
      const limits =
        limit === "idle" ? { idleLimit: Duration.seconds(1) } : { totalLimit: Duration.seconds(2) };
      const error = yield* runFakeForLimit(
        'console.error("fatal: before timeout"); setInterval(() => {}, 1000)',
        { ...quietOptions, ...limits },
      ).pipe(Effect.flip);

      expect(error.code).toBe("timeout");
      expect(error.lines).toEqual(["fatal: before timeout"]);
    }),
);

it.live("maps a child that cannot start to tool", () =>
  Effect.gen(function* () {
    const error = yield* Effect.gen(function* () {
      const script = yield* Script.Script;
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
