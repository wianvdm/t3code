// oxlint-disable effecttsgo/node-builtin-import -- Seeds real temp directories and files for the adapter under test.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type { ProjectInstructions } from "@t3tools/plusplus/projectInstructions";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import { OpenCodeSettings } from "../settings.ts";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import { makeOpenCodeAdapter } from "./adapter.ts";
import {
  bridgedSkillNames,
  scanBridgedSkillRoots,
  skillsNamed,
  syncBridgedOpenCodeSkills,
} from "./v2/adapter.ts";

const PROJECT_INSTRUCTIONS: ProjectInstructions = {
  id: "project-instructions-1",
  text: "<token_efficiency>Prefer concise changes.</token_efficiency>",
};
const CHANGED_PROJECT_INSTRUCTIONS: ProjectInstructions = {
  id: "project-instructions-2",
  text: "<token_efficiency>Prefer focused changes.</token_efficiency>",
};

const OPEN_CODE_TEST_SETTINGS = Schema.decodeSync(OpenCodeSettings)({
  serverUrl: "http://test.invalid",
});

const layerTest = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer({ cwd: "/workspace" }),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

function nativeEventStream() {
  let closed = false;
  const values: unknown[] = [];
  const waiters = new Set<(result: IteratorResult<unknown>) => void>();
  return {
    close() {
      closed = true;
      for (const resolve of waiters) resolve({ done: true, value: undefined });
      waiters.clear();
    },
    push(value: unknown) {
      const waiter = waiters.values().next().value;
      if (waiter === undefined) {
        values.push(value);
        return;
      }
      waiters.delete(waiter);
      waiter({ done: false, value });
    },
    stream: {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            if (closed) return Promise.resolve({ done: true as const, value: undefined });
            const value = values.shift();
            if (value !== undefined) {
              return Promise.resolve({ done: false as const, value });
            }
            return new Promise<IteratorResult<unknown>>((resolve) => waiters.add(resolve));
          },
        };
      },
    },
  };
}

const makeHarness = Effect.fn("OpenCodeProjectInstructions.makeHarness")(function* (
  suffix: string,
  client: object,
) {
  const instanceId = ProviderInstanceId.make(`opencode-${suffix}`);
  const threadId = ThreadId.make(`thread-opencode-${suffix}`);
  const modelSelection = { instanceId, model: "anthropic/claude-sonnet", options: [] };
  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/workspace",
  });
  const adapter = yield* makeOpenCodeAdapter({
    instanceId,
    settings: OPEN_CODE_TEST_SETTINGS,
    environment: {},
  }).pipe(
    Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
      connectToOpenCodeServer: () => Effect.succeed({ url: "http://test.invalid", external: true }),
      createOpenCodeSdkClient: () => Effect.succeed(client),
    } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
  );
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`session-opencode-${suffix}`),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  let turnOrdinal = 0;
  const startTurn = (text: string, projectInstructions?: ProjectInstructions) => {
    turnOrdinal += 1;
    const suffixWithOrdinal = turnOrdinal === 1 ? suffix : `${suffix}-${turnOrdinal}`;
    return runtime.startTurn({
      appThread: {
        id: threadId,
        projectId: ProjectId.make(`project-opencode-${suffix}`),
        title: suffix,
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-opencode-${suffixWithOrdinal}`),
      runOrdinal: turnOrdinal,
      providerTurnOrdinal: turnOrdinal,
      attemptId: RunAttemptId.make(`attempt-opencode-${suffixWithOrdinal}`),
      rootNodeId: NodeId.make(`node-opencode-${suffixWithOrdinal}`),
      providerThread,
      message: {
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make(`message-opencode-${suffixWithOrdinal}`),
        text,
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
      ...(projectInstructions === undefined ? {} : { projectInstructions }),
    });
  };
  return { providerThread, runtime, startTurn, threadId };
});

describe("OpenCode 1.x project instructions", () => {
  it.effect("repeats, changes and withdraws the block across prompts and steers", () =>
    Effect.gen(function* () {
      const prompts: Array<{
        readonly system?: string;
        readonly parts?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
      }> = [];
      const nativeEvents = nativeEventStream();
      const harness = yield* makeHarness("enabled", {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          get: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          messages: async () => ({ data: [] }),
          promptAsync: async (input: (typeof prompts)[number]) => {
            prompts.push(input);
            return { data: true };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });

      const finishTurn = Effect.fnUntraced(function* (ordinal: number) {
        const terminal = yield* harness.runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
          Effect.forkChild,
        );
        yield* Effect.sync(() => {
          nativeEvents.push({
            type: "message.updated",
            properties: {
              info: {
                id: `assistant-${ordinal}`,
                sessionID: "root",
                role: "assistant",
                time: { created: ordinal, completed: ordinal },
              },
            },
          });
          nativeEvents.push({ type: "session.idle", properties: { sessionID: "root" } });
        });
        assert.equal((yield* Fiber.join(terminal))._tag, "Some");
      });

      yield* harness.startTurn("hello", PROJECT_INSTRUCTIONS);
      const turnEvent = yield* harness.runtime.events.pipe(
        Stream.filter((event) => event.type === "provider_turn.updated"),
        Stream.runHead,
      );
      const providerTurnId =
        turnEvent._tag === "Some" && turnEvent.value.type === "provider_turn.updated"
          ? turnEvent.value.providerTurn.id
          : assert.fail("the turn emitted no provider_turn.updated event");
      yield* harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: RunId.make("run-opencode-enabled"),
        providerThread: harness.providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-opencode-enabled-steer"),
          text: "steer",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });

      assert.isTrue(prompts[0]?.system?.endsWith(PROJECT_INSTRUCTIONS.text));
      assert.equal(prompts[1]?.system, prompts[0]?.system);
      assert.equal(prompts[0]?.parts?.[0]?.text, "hello");
      assert.equal(prompts[1]?.parts?.[0]?.text, "steer");

      yield* finishTurn(1);
      yield* harness.startTurn("changed", CHANGED_PROJECT_INSTRUCTIONS);
      assert.lengthOf(prompts, 3);
      assert.isTrue(prompts[2]?.system?.endsWith(CHANGED_PROJECT_INSTRUCTIONS.text));
      assert.notInclude(prompts[2]?.system ?? "", PROJECT_INSTRUCTIONS.text);

      yield* finishTurn(2);
      yield* harness.startTurn("disabled");
      const disabledPrompts = prompts.slice(3);
      assert.lengthOf(disabledPrompts, 1);
      assert.notInclude(disabledPrompts[0]?.system ?? "", "<token_efficiency>");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps native command prompts free of a system field", () =>
    Effect.gen(function* () {
      const commands: Array<Record<string, unknown>> = [];
      const nativeEvents = nativeEventStream();
      const harness = yield* makeHarness("native-command", {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        command: { list: async () => ({ data: [{ name: "review" }] }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          command: async (input: Record<string, unknown>) => {
            commands.push(input);
            return { data: true };
          },
          promptAsync: async () => ({ data: true }),
        },
      });

      yield* harness.startTurn("/review staged changes", PROJECT_INSTRUCTIONS);

      assert.equal(commands.length, 1);
      assert.equal(commands[0]?.command, "review");
      assert.equal(commands[0]?.arguments, "staged changes");
      assert.isFalse("system" in commands[0]!);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );
});

describe("OpenCode2Adapter bridged skill discovery", () => {
  const withTempHome = <A>(use: (home: string) => A): A => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-opencode-bridged-"));
    try {
      return use(home);
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
    }
  };
  const writeSkill = (root: string, name: string) => {
    const directory = NodePath.join(root, name);
    NodeFS.mkdirSync(directory, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(directory, "SKILL.md"), `---\nname: ${name}\n---\n`);
  };
  const tryLinkDirectory = (target: string, linkPath: string): boolean => {
    NodeFS.mkdirSync(NodePath.dirname(linkPath), { recursive: true });
    try {
      NodeFS.symlinkSync(target, linkPath, "junction");
      return true;
    } catch {
      return false;
    }
  };
  const junctionLinkCreatesDirectoryEntries = (home: string): boolean => {
    const probeSource = NodePath.join(home, "junction-probe", "source");
    const probeLink = NodePath.join(home, "junction-probe", "link");
    NodeFS.mkdirSync(probeSource, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(probeSource, "marker"), "probe");
    if (!tryLinkDirectory(probeSource, probeLink)) return false;
    return NodeFS.readdirSync(probeLink).includes("marker");
  };
  const bridgeSettings = (skills?: string) => ({
    enabled: true,
    defaultSource: "claudeAgent",
    routes: { opencode: skills === undefined ? {} : { skills } },
  });

  it("discovers a Claude global skill through the default bridge route", () =>
    withTempHome((home) => {
      writeSkill(NodePath.join(home, ".claude", "skills"), "voice");
      const names = bridgedSkillNames({
        settings: bridgeSettings("default"),
        cwd: undefined,
        userHome: home,
      });
      assert.deepStrictEqual([...names], ["voice"]);
      // The structured reference the adapter sends for a `$voice` mention.
      assert.deepStrictEqual(
        [...names].map((id) => ({ id })),
        [{ id: "voice" }],
      );
    }));

  it("discovers project skills from the claudeAgent source relative to the cwd", () =>
    withTempHome((home) => {
      const project = NodePath.join(home, "project");
      writeSkill(NodePath.join(project, ".claude", "skills"), "review");
      NodeFS.mkdirSync(NodePath.join(project, ".claude", "skills", "not-a-skill"), {
        recursive: true,
      });
      const names = bridgedSkillNames({
        settings: bridgeSettings("claudeAgent"),
        cwd: project,
        userHome: home,
      });
      assert.deepStrictEqual([...names], ["review"]);
    }));

  it("stays native when the skills route is native or the source is the target", () =>
    withTempHome((home) => {
      writeSkill(NodePath.join(home, ".claude", "skills"), "voice");
      for (const skills of [undefined, "native", "opencode"] as const) {
        const names = bridgedSkillNames({
          settings: bridgeSettings(skills),
          cwd: undefined,
          userHome: home,
        });
        assert.deepStrictEqual([...names], []);
      }
      const disabled = bridgedSkillNames({
        settings: { enabled: false, defaultSource: "claudeAgent", routes: {} },
        cwd: undefined,
        userHome: home,
      });
      assert.deepStrictEqual([...disabled], []);
    }));

  it("tolerates missing roots and non-skill entries", () =>
    withTempHome((home) => {
      const root = NodePath.join(home, "skills");
      NodeFS.mkdirSync(root, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(root, "README.md"), "not a skill");
      assert.deepStrictEqual(
        [
          ...scanBridgedSkillRoots({
            global: [NodePath.join(home, "missing"), root],
            project: [],
          }),
        ],
        [],
      );
    }));

  it("resolves $voice into structured native skill references without modifying text", () =>
    withTempHome((home) => {
      writeSkill(NodePath.join(home, ".claude", "skills"), "voice");
      const names = bridgedSkillNames({
        settings: bridgeSettings("default"),
        cwd: undefined,
        userHome: home,
      });
      const text = "Please run $voice to check speech";
      const referenced = skillsNamed(text, names);
      assert.deepStrictEqual(referenced, ["voice"]);
      assert.deepStrictEqual(
        referenced.map((id) => ({ id })),
        [{ id: "voice" }],
      );
    }));

  it("ignores unknown or unbridged $skill mentions", () => {
    const known = new Set<string>();
    const text = "Please run $voice to check speech";
    const referenced = skillsNamed(text, known);
    assert.deepStrictEqual(referenced, []);
  });

  it("synchronizes global Claude skills into OpenCode's native discovery home with ownership tracking", () =>
    withTempHome((home) => {
      writeSkill(NodePath.join(home, ".claude", "skills"), "voice");
      const result = syncBridgedOpenCodeSkills({
        settings: bridgeSettings("default"),
        cwd: undefined,
        userHome: home,
      });
      assert.deepStrictEqual([...result.synchronizedGlobal], ["voice"]);
      const targetSkillFile = NodePath.join(
        home,
        ".config",
        "opencode",
        "skills",
        "voice",
        "SKILL.md",
      );
      assert.isTrue(NodeFS.existsSync(targetSkillFile));
      assert.include(NodeFS.readFileSync(targetSkillFile, "utf8"), "name: voice");

      const markerFile = NodePath.join(
        home,
        ".config",
        "opencode",
        "skills",
        ".t3-context-bridge.json",
      );
      assert.isTrue(NodeFS.existsSync(markerFile));
      const marker = JSON.parse(NodeFS.readFileSync(markerFile, "utf8"));
      assert.deepStrictEqual(marker, { owned: ["voice"] });
    }));

  it("synchronizes project Claude skills into OpenCode project discovery home", () =>
    withTempHome((home) => {
      const project = NodePath.join(home, "project");
      writeSkill(NodePath.join(project, ".claude", "skills"), "review");
      const result = syncBridgedOpenCodeSkills({
        settings: bridgeSettings("claudeAgent"),
        cwd: project,
        userHome: home,
      });
      assert.deepStrictEqual([...result.synchronizedProject], ["review"]);
      const targetSkillFile = NodePath.join(project, ".opencode", "skills", "review", "SKILL.md");
      assert.isTrue(NodeFS.existsSync(targetSkillFile));

      const markerFile = NodePath.join(project, ".opencode", "skills", ".t3-context-bridge.json");
      assert.isTrue(NodeFS.existsSync(markerFile));
      const marker = JSON.parse(NodeFS.readFileSync(markerFile, "utf8"));
      assert.deepStrictEqual(marker, { owned: ["review"] });
    }));

  it("preserves pre-existing user-owned skills without overwriting or deleting them", () =>
    withTempHome((home) => {
      const userSkillsDir = NodePath.join(home, ".config", "opencode", "skills", "user-custom");
      NodeFS.mkdirSync(userSkillsDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(userSkillsDir, "SKILL.md"), "user owned content");

      writeSkill(NodePath.join(home, ".claude", "skills"), "voice");
      const result = syncBridgedOpenCodeSkills({
        settings: bridgeSettings("default"),
        cwd: undefined,
        userHome: home,
      });
      assert.deepStrictEqual([...result.synchronizedGlobal], ["voice"]);

      // Both user custom skill and bridged skill exist
      assert.isTrue(NodeFS.existsSync(NodePath.join(userSkillsDir, "SKILL.md")));
      assert.equal(
        NodeFS.readFileSync(NodePath.join(userSkillsDir, "SKILL.md"), "utf8"),
        "user owned content",
      );
      assert.isTrue(
        NodeFS.existsSync(
          NodePath.join(home, ".config", "opencode", "skills", "voice", "SKILL.md"),
        ),
      );

      // Marker file only tracks the bridge-owned skill
      const markerFile = NodePath.join(
        home,
        ".config",
        "opencode",
        "skills",
        ".t3-context-bridge.json",
      );
      const marker = JSON.parse(NodeFS.readFileSync(markerFile, "utf8"));
      assert.deepStrictEqual(marker, { owned: ["voice"] });
    }));

  it("reverts only bridge-owned skills when route is native or disabled", () =>
    withTempHome((home) => {
      const userSkillsDir = NodePath.join(home, ".config", "opencode", "skills", "user-custom");
      NodeFS.mkdirSync(userSkillsDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(userSkillsDir, "SKILL.md"), "user owned content");

      writeSkill(NodePath.join(home, ".claude", "skills"), "voice");
      syncBridgedOpenCodeSkills({
        settings: bridgeSettings("default"),
        cwd: undefined,
        userHome: home,
      });

      // Now revert by setting route to native
      syncBridgedOpenCodeSkills({
        settings: bridgeSettings("native"),
        cwd: undefined,
        userHome: home,
      });

      // Bridged skill is removed
      assert.isFalse(
        NodeFS.existsSync(NodePath.join(home, ".config", "opencode", "skills", "voice")),
      );
      // User skill is preserved untouched
      assert.isTrue(NodeFS.existsSync(NodePath.join(userSkillsDir, "SKILL.md")));
      // Marker file was removed because no bridge-owned skills remain
      assert.isFalse(
        NodeFS.existsSync(
          NodePath.join(home, ".config", "opencode", "skills", ".t3-context-bridge.json"),
        ),
      );
    }));

  it("copies a symlinked source skill into a real owned destination and reverts only the copy", () =>
    withTempHome((home) => {
      if (!junctionLinkCreatesDirectoryEntries(home)) return;
      const claudeSkills = NodePath.join(home, ".claude", "skills");
      writeSkill(claudeSkills, "linked");
      if (
        !tryLinkDirectory(
          NodePath.join(claudeSkills, "linked"),
          NodePath.join(claudeSkills, "voice"),
        )
      ) {
        return;
      }

      const result = syncBridgedOpenCodeSkills({
        settings: bridgeSettings("default"),
        cwd: undefined,
        userHome: home,
      });
      assert.deepStrictEqual([...result.synchronizedGlobal], ["linked"]);

      const destination = NodePath.join(home, ".config", "opencode", "skills", "linked");
      assert.isFalse(NodeFS.lstatSync(destination).isSymbolicLink());
      assert.isTrue(NodeFS.statSync(destination).isDirectory());
      assert.include(NodeFS.readFileSync(NodePath.join(destination, "SKILL.md"), "utf8"), "linked");
      assert.include([...result.synchronizedGlobal], "linked");

      const userSkillDir = NodePath.join(home, ".config", "opencode", "skills", "user-custom");
      NodeFS.mkdirSync(userSkillDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(userSkillDir, "SKILL.md"), "user owned content");

      syncBridgedOpenCodeSkills({
        settings: bridgeSettings("native"),
        cwd: undefined,
        userHome: home,
      });
      assert.isFalse(NodeFS.existsSync(destination));
      assert.isTrue(NodeFS.statSync(NodePath.join(claudeSkills, "linked")).isDirectory());
      assert.equal(
        NodeFS.readFileSync(NodePath.join(userSkillDir, "SKILL.md"), "utf8"),
        "user owned content",
      );
    }));

  it("leaves a pre-existing symlinked target skills directory untouched", () =>
    withTempHome((home) => {
      const skillsDir = NodePath.join(home, ".config", "opencode", "skills");
      const realSkills = NodePath.join(home, "real-skills");
      NodeFS.mkdirSync(realSkills, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(realSkills, "SKILL.md"), "pre-existing user content");
      if (!tryLinkDirectory(realSkills, skillsDir)) return;

      writeSkill(NodePath.join(home, ".claude", "skills"), "voice");
      const result = syncBridgedOpenCodeSkills({
        settings: bridgeSettings("default"),
        cwd: undefined,
        userHome: home,
      });

      assert.deepStrictEqual([...result.synchronizedGlobal], []);
      assert.isTrue(
        result.warnings.some((warning) => warning.includes("is a link or non-directory")),
      );
      assert.isTrue(NodeFS.lstatSync(skillsDir).isSymbolicLink());
      assert.deepStrictEqual(NodeFS.readdirSync(realSkills), ["SKILL.md"]);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(realSkills, "SKILL.md"), "utf8"),
        "pre-existing user content",
      );

      const reverted = syncBridgedOpenCodeSkills({
        settings: bridgeSettings("native"),
        cwd: undefined,
        userHome: home,
      });
      assert.deepStrictEqual([...reverted.synchronizedGlobal], []);
      assert.isTrue(NodeFS.lstatSync(skillsDir).isSymbolicLink());
      assert.deepStrictEqual(NodeFS.readdirSync(realSkills), ["SKILL.md"]);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(realSkills, "SKILL.md"), "utf8"),
        "pre-existing user content",
      );
    }));

  it("proves daemon-visible catalog discovery sees synchronized skills", () =>
    withTempHome((home) => {
      writeSkill(NodePath.join(home, ".claude", "skills"), "voice");
      syncBridgedOpenCodeSkills({
        settings: bridgeSettings("default"),
        cwd: undefined,
        userHome: home,
      });

      // OpenCode daemon scans its discovery home (~/.config/opencode/skills)
      const daemonSkillsDir = NodePath.join(home, ".config", "opencode", "skills");
      const entries = NodeFS.readdirSync(daemonSkillsDir, { withFileTypes: true });
      const daemonCatalog = entries
        .filter(
          (e) =>
            e.isDirectory() &&
            NodeFS.existsSync(NodePath.join(daemonSkillsDir, e.name, "SKILL.md")),
        )
        .map((e) => ({ id: e.name, path: NodePath.join(daemonSkillsDir, e.name, "SKILL.md") }));

      assert.deepStrictEqual(daemonCatalog, [
        { id: "voice", path: NodePath.join(daemonSkillsDir, "voice", "SKILL.md") },
      ]);
      const referenced = skillsNamed("Please run $voice", new Set(daemonCatalog.map((s) => s.id)));
      assert.deepStrictEqual(referenced, ["voice"]);
      assert.deepStrictEqual(
        referenced.map((id) => ({ id })),
        [{ id: "voice" }],
      );
    }));
});
