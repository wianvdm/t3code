import { expect, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

import { probeCodexSkillsForCwd } from "./CodexProvider.ts";

const bridgedCodexSettings: ServerSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  contextBridge: {
    enabled: true,
    defaultSource: "claudeAgent",
    routes: { codex: { skills: "claudeAgent" } },
  },
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * An in-memory Codex app-server that scripts `initialize` and `skills/list`,
 * recording every method the client sends.
 */
const makeFakeCodexAppServer = () =>
  Effect.gen(function* () {
    const methods: string[] = [];
    const output = yield* Queue.unbounded<Uint8Array>();
    const respond = (message: unknown) =>
      Queue.offer(output, encoder.encode(`${JSON.stringify(message)}\n`));
    let buffered = "";
    const handleLine = (line: string) =>
      Effect.gen(function* () {
        const request = JSON.parse(line) as {
          id?: number | string;
          method?: string;
          params?: { cwds?: string[] };
        };
        if (typeof request.method === "string") methods.push(request.method);
        if (request.id === undefined || request.method === undefined) return;
        if (request.method === "initialize") {
          yield* respond({
            id: request.id,
            result: {
              userAgent: "codex-cli 9.9.9",
              codexHome: "/fake/codex-home",
              platformFamily: "windows",
              platformOs: "windows",
            },
          });
          return;
        }
        if (request.method === "skills/list") {
          yield* respond({
            id: request.id,
            result: {
              data: [
                {
                  cwd: request.params?.cwds?.[0] ?? "",
                  errors: [],
                  skills: [
                    {
                      name: "native-skill",
                      path: "/fake/codex-home/skills/native-skill/SKILL.md",
                      description: "Native Codex skill",
                      enabled: true,
                      scope: "user",
                    },
                  ],
                },
              ],
            },
          });
          return;
        }
        yield* respond({
          id: request.id,
          error: { code: -32601, message: `${request.method} is not scripted` },
        });
      });
    const spawner = ChildProcessSpawner.make(() =>
      Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(900_100_001),
          exitCode: Effect.never,
          exitStatus: Effect.never,
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.forEach((chunk: Uint8Array | string) =>
            Effect.gen(function* () {
              buffered +=
                typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
              const lines = buffered.split("\n");
              buffered = lines.pop() ?? "";
              yield* Effect.forEach(
                lines.filter((candidate) => candidate.trim().length > 0),
                handleLine,
              );
            }),
          ),
          stdout: Stream.fromQueue(output),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      ),
    );
    return { methods, spawner };
  });

it.effect("merges bridged skills into the workspace probe without syncing extra roots", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-codex-probe-" });
    const userHome = path.join(tempRoot, "home");
    const cwd = path.join(tempRoot, "project");
    const writeSkill = (root: string, name: string) =>
      fs
        .makeDirectory(path.join(root, name), { recursive: true })
        .pipe(
          Effect.andThen(
            fs.writeFileString(
              path.join(root, name, "SKILL.md"),
              `---\nname: ${name}\ndescription: ${name} description\n---\n\nBody.\n`,
            ),
          ),
        );
    yield* writeSkill(path.join(userHome, ".claude", "skills"), "bridged-global");
    yield* writeSkill(path.join(cwd, ".claude", "skills"), "bridged-project");
    const host = yield* ProviderHost.ProviderHost;
    const { methods, spawner } = yield* makeFakeCodexAppServer();
    const skills = yield* probeCodexSkillsForCwd({
      binaryPath: path.join(tempRoot, "codex"),
      cwd,
      host,
    }).pipe(
      Effect.scoped,
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.HomeDirectory, userHome),
    );
    const byName = Object.fromEntries(skills.map((skill) => [skill.name, skill]));
    expect(skills.map((skill) => skill.name)).toEqual([
      "bridged-global",
      "bridged-project",
      "native-skill",
    ]);
    expect(byName["bridged-global"]?.scope).toBe("user");
    expect(byName["bridged-project"]?.scope).toBe("project");
    expect(methods).toContain("skills/list");
    expect(methods).not.toContain("skills/extraRoots/set");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        TestProviderHost.layer({ settings: bridgedCodexSettings }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
    ),
  ),
);
