// oxlint-disable t3code/no-mock-soup-in-tests -- ++ test predates upstream's mock ban; migrate to fakes separately.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import { type CommandId, EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as ThreadHandoverService from "../../orchestration-v2/ThreadHandoverService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../orchestration-v2/ThreadSearch.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpInvocationContext from "../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../McpToolAccess.testkit.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import { threadHandoverToolkitRegistration } from "../../plusplus/mcp/toolkits.ts";

const threadId = ThreadId.make("mcp-core-thread");
const scope: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("mcp-core-environment"),
  requestNamespace: "mcp-core-session",
  thread: {
    threadId,
    providerSessionId: "mcp-core-session",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "mcp-core", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-core", version: "1" },
  },
  getClient: Effect.die("unused"),
});

it.effect("the same client request id hands over to the same command from any session", () => {
  const commandIds: CommandId[] = [];
  return Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const handover = (requestNamespace: string) =>
      server
        .callTool({
          name: "t3_thread_handover",
          arguments: { message: "continue", clientRequestId: "handover-request-1" },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            ...scope,
            requestNamespace,
          }),
          Effect.provideService(McpSchema.McpServerClient, client),
        );

    expect((yield* handover("mcp-core-session")).isError).toBe(false);
    expect((yield* handover("mcp-core-session")).isError).toBe(false);
    expect((yield* handover("mcp-core-other-session")).isError).toBe(false);

    expect(commandIds).toHaveLength(3);
    expect(commandIds[1]).toBe(commandIds[0]);
    expect(commandIds[2]).toBe(commandIds[0]);
  }).pipe(
    Effect.provide(
      threadHandoverToolkitRegistration(McpHttpServer.toolkitRegistration).pipe(
        Layer.provide(
          Layer.mock(ThreadHandoverService.ThreadHandoverService)({
            handover: (input) =>
              Effect.sync(() => {
                commandIds.push(input.commandId);
                return {
                  threadId: ThreadId.make("handover-successor"),
                  handoverId: `handover:${input.commandId}`,
                  manifestPath: "/tmp/manifest.json",
                  settlesWhenTurnEnds: false,
                };
              }),
          }),
        ),
        Layer.provide(Layer.mock(ThreadSearch.ThreadSearch)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (id) => Effect.succeed(McpToolAccessTestkit.liveThreadShell(id)),
            getProjectThreadRecords: ({ threadId: id }) =>
              Effect.succeed(
                McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
              ),
            getThreadProjection: (id) =>
              Effect.succeed(
                McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(id)),
              ),
          }),
        ),
      ),
    ),
  );
});
