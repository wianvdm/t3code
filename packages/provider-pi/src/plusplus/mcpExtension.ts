/**
 * Imports packages only, never the facade: the tag runs while server/mcpExtensionSource.ts
 * evaluates, so a cycle back to it hits the temporal dead zone. Extension body code must not
 * import t3code modules; Pi resolves its own packages from the user install.
 */
import { PI_T3_PROJECT_INSTRUCTIONS_COMMAND } from "@t3tools/plusplus/projectInstructions";
import type { BridgedInstructionsResolution } from "@t3tools/provider-core/server/contextBridge";

export const T3_PI_CONTEXT_BRIDGE_REPORT_PATH_ENV = "T3_PI_CONTEXT_BRIDGE_REPORT_PATH";

/**
 * The resolved context bridge routes for a pi session launch, embedded into
 * the generated extension. `instructions` is null when the instructions route
 * is native; `skillRoots` is empty when the skills route is native.
 */
export type PiContextBridgeExtensionPayload = {
  readonly instructions: BridgedInstructionsResolution | null;
  readonly skillRoots: ReadonlyArray<string>;
};

type Splice = {
  readonly anchor: string;
  readonly replacement: string;
};

const before = (anchor: string, text: string): Splice => ({
  anchor,
  replacement: text + anchor,
});

const after = (anchor: string, text: string): Splice => ({
  anchor,
  replacement: anchor + text,
});

const CONTEXT_BRIDGE_PLACEHOLDER = "const CONTEXT_BRIDGE = null;\n";

const PROJECT_TRUST_HANDLER_HEAD = String.raw`  let projectTrustChecked = false;
  pi.on("before_agent_start", (_event, ctx) => {
    if (projectTrustChecked) return;
`;

const PROJECT_TRUST_HANDLER_HEAD_PLUS = String.raw`  // MCP setup can return early, so project instructions share this always-loaded agent-start hook.
  let projectTrustChecked = false;
  let projectInstructions = "";
  pi.on("before_agent_start", (event, ctx) => {
    let projectPrompt: { systemPrompt: string } | undefined;
    const sections = event.systemPromptOptions?.sections;
    if (sections && typeof sections === "object" && event.systemPromptOptions?.forceSystemPrompt === undefined) {
      if (projectInstructions.length === 0) delete sections.t3_project_instructions;
      else sections.t3_project_instructions = projectInstructions;
    } else if (projectInstructions.length > 0 && !event.systemPrompt.includes(projectInstructions)) {
      projectPrompt = { systemPrompt: event.systemPrompt + "\n\n" + projectInstructions };
    }
    if (projectTrustChecked) return projectPrompt;
`;

const TRUST_CHECK_RETURN = `"-na")) return;\n`;

const TRUST_NOTICE_END = String.raw`      "warning",
    );
  });

  // Keep skill chips`;

const TRUST_NOTICE_END_PLUS = String.raw`      "warning",
    );
    return projectPrompt;
  });

  // Keep skill chips`;

const CONTEXT_BRIDGE_BLOCK = String.raw`  // T3 Context Bridge with pi as the target. The resolved route payload is
  // embedded at launch. Dedup is dynamic: the block merges only when the
  // assembled prompt does not already contain it (pi-native loads, an earlier
  // CLI extension). Pi runs CLI extensions before user extensions, so a later
  // extension can still re-add the same content; before_provider_request sees
  // the final serialized payload regardless of handler order, so exact
  // duplicate blocks are stripped there on every request, and the conflict
  // census report is written for the server on the first one.
  const contextBridge = CONTEXT_BRIDGE as {
    readonly instructions: {
      readonly source: string;
      readonly block: string;
      readonly files: ReadonlyArray<{
        readonly path: string;
        readonly tier: string;
        readonly status: string;
        readonly reason?: string;
      }>;
    } | null;
    readonly skillRoots: ReadonlyArray<string>;
  } | null;
  const bridgeBlock = contextBridge?.instructions?.block ?? "";
  let bridgePromptInjected = false;
  let bridgePromptAlreadyPresent = false;
  let bridgeDuplicatesStripped = 0;
  let bridgeReportQueued = false;

  if (contextBridge !== null && bridgeBlock.length > 0) {
    pi.on("before_agent_start", (event) => {
      const sections = event.systemPromptOptions?.sections;
      if (sections && typeof sections === "object" && event.systemPromptOptions?.forceSystemPrompt === undefined) {
        const present =
          event.systemPrompt.includes(bridgeBlock) ||
          Object.values(sections).some(
            (section) => typeof section === "string" && section.includes(bridgeBlock),
          );
        if (present) {
          bridgePromptAlreadyPresent = true;
          return undefined;
        }
        sections.t3_context_bridge = bridgeBlock;
        bridgePromptInjected = true;
        return undefined;
      }
      if (event.systemPrompt.includes(bridgeBlock)) {
        bridgePromptAlreadyPresent = true;
        return undefined;
      }
      bridgePromptInjected = true;
      return { systemPrompt: event.systemPrompt + "\n\n" + bridgeBlock };
    });
  }

  if (contextBridge !== null && contextBridge.skillRoots.length > 0) {
    // resources_discover exposes the bridged skill roots to pi read-only;
    // nothing is copied into pi's own directories.
    const skillRoots = contextBridge.skillRoots;
    pi.on("resources_discover", () => ({ skillPaths: [...skillRoots] }));
  }

  const stripDuplicateBridgeBlocks = (
    value: unknown,
  ): { readonly value: unknown; readonly stripped: number } => {
    if (typeof value === "string") {
      const first = value.indexOf(bridgeBlock);
      if (first === -1) return { value, stripped: 0 };
      const after = value.slice(first + bridgeBlock.length);
      const stripped = after.split(bridgeBlock).length - 1;
      if (stripped === 0) return { value, stripped: 0 };
      return {
        value: value.slice(0, first + bridgeBlock.length) + after.split(bridgeBlock).join(""),
        stripped,
      };
    }
    if (Array.isArray(value)) {
      let stripped = 0;
      let changed = false;
      const next = value.map((item) => {
        const result = stripDuplicateBridgeBlocks(item);
        stripped += result.stripped;
        if (result.value !== item) changed = true;
        return result.value;
      });
      return { value: changed ? next : value, stripped };
    }
    if (typeof value === "object" && value !== null) {
      let stripped = 0;
      let changed = false;
      const next: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value)) {
        const result = stripDuplicateBridgeBlocks(item);
        stripped += result.stripped;
        if (result.value !== item) changed = true;
        next[key] = result.value;
      }
      return { value: changed ? next : value, stripped };
    }
    return { value, stripped: 0 };
  };

  const sourceRef = (info: unknown) => {
    if (typeof info !== "object" || info === null) return undefined;
    const record = info as {
      readonly path?: unknown;
      readonly source?: unknown;
      readonly scope?: unknown;
      readonly origin?: unknown;
    };
    return {
      path: record.path,
      source: record.source,
      scope: record.scope,
      origin: record.origin,
    };
  };

  const queueContextBridgeReport = (ctx: ExtensionContext) => {
    if (bridgeReportQueued || contextBridge === null) return;
    bridgeReportQueued = true;
    const reportPath = env(REPORT_PATH_ENV);
    if (reportPath === undefined) return;
    const commands = typeof pi.getCommands === "function" ? pi.getCommands() : [];
    const tools = typeof pi.getAllTools === "function" ? pi.getAllTools() : [];
    const mcpServers = typeof pi.getMcpServers === "function" ? pi.getMcpServers() : [];
    const commandEntry = (command: { name: string; source?: string; sourceInfo?: unknown }) => ({
      name: command.name,
      source: command.source,
      sourceInfo: sourceRef(command.sourceInfo),
    });
    const report = {
      version: 1,
      targetDriver: "pi",
      source: contextBridge.instructions?.source ?? null,
      instructions: {
        blockInjected: bridgePromptInjected,
        skippedAlreadyPresent: bridgePromptAlreadyPresent,
        duplicatesStripped: bridgeDuplicatesStripped,
        files: contextBridge.instructions?.files ?? [],
      },
      skillRoots: contextBridge.skillRoots,
      census: {
        commands: commands.map(commandEntry),
        skills: commands.filter((command) => command.source === "skill").map(commandEntry),
        tools: tools.map((tool) => ({
          name: tool.name,
          exposure: tool.exposure,
          sourceInfo: sourceRef(tool.sourceInfo),
        })),
        mcpServers: mcpServers.map((server) => ({
          name: server.name,
          extensionPath: server.extensionPath,
        })),
      },
    };
    void (async () => {
      await NodeFSP.mkdir(NodePath.dirname(reportPath), { recursive: true });
      await NodeFSP.writeFile(reportPath, JSON.stringify(report, null, 2));
    })().catch(() => {
      ctx.ui.notify("t3-code context bridge report failed to write.", "warning");
    });
  };

`;

const PROJECT_INSTRUCTIONS_COMMAND_BLOCK = `  pi.registerCommand(PROJECT_INSTRUCTIONS_COMMAND, {
    description: "Set T3 Code's project instructions for the next agent start",
    handler: async (args) => {
      projectInstructions = Buffer.from(args.trim(), "base64url").toString("utf8");
    },
  });
`;

const PROVIDER_REQUEST_HEAD = String.raw`    const payload = event.payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;
    const replacement = { ...payload } as Record<string, unknown>;
`;

const PROVIDER_REQUEST_HEAD_PLUS = String.raw`    let current: unknown = event.payload;
    if (contextBridge !== null && bridgeBlock.length > 0) {
      const stripped = stripDuplicateBridgeBlocks(current);
      if (stripped.stripped > 0) {
        bridgeDuplicatesStripped += stripped.stripped;
        current = stripped.value;
      }
    }
    if (contextBridge !== null) queueContextBridgeReport(ctx);
    if (typeof current !== "object" || current === null || Array.isArray(current)) {
      return current === event.payload ? undefined : current;
    }
    const replacement = { ...current } as Record<string, unknown>;
`;

const PROVIDER_REQUEST_TAIL = "    if (changed) return replacement;\n";

const spliceTable: ReadonlyArray<Splice> = [
  before(
    "const ORCHESTRATION_INSTRUCTIONS = ",
    `const REPORT_PATH_ENV = ${JSON.stringify(T3_PI_CONTEXT_BRIDGE_REPORT_PATH_ENV)};\n`,
  ),
  before("const PULL_REQUEST_LINKING_INSTRUCTIONS = ", CONTEXT_BRIDGE_PLACEHOLDER),
  before(
    "const PROTOCOL = ",
    `const PROJECT_INSTRUCTIONS_COMMAND = ${JSON.stringify(PI_T3_PROJECT_INSTRUCTIONS_COMMAND)};\n`,
  ),
  { anchor: PROJECT_TRUST_HANDLER_HEAD, replacement: PROJECT_TRUST_HANDLER_HEAD_PLUS },
  { anchor: TRUST_CHECK_RETURN, replacement: `"-na")) return projectPrompt;\n` },
  { anchor: TRUST_NOTICE_END, replacement: TRUST_NOTICE_END_PLUS },
  before("  // Pi has no service tier setting", CONTEXT_BRIDGE_BLOCK),
  after("  let serviceTier: string | undefined;\n", PROJECT_INSTRUCTIONS_COMMAND_BLOCK),
  { anchor: PROVIDER_REQUEST_HEAD, replacement: PROVIDER_REQUEST_HEAD_PLUS },
  after(PROVIDER_REQUEST_TAIL, "    return current === event.payload ? undefined : current;\n"),
];

function occurrences(text: string, anchor: string): number {
  return text.split(anchor).length - 1;
}

/**
 * Tag for Pi's extension template: rebuilds the stock text from the cooked strings, then splices
 * ++ additions at upstream anchors. A missing or repeated anchor throws at module load, so an
 * upstream sync that moves a line fails tests instead of shipping a stock extension.
 */
export function plusPlusPiExtension(
  strings: TemplateStringsArray,
  ...values: ReadonlyArray<unknown>
): string {
  const stock = strings.reduce(
    (text, part, index) => text + part + (index < values.length ? String(values[index]) : ""),
    "",
  );
  return spliceTable.reduce((text, { anchor, replacement }) => {
    const found = occurrences(text, anchor);
    if (found !== 1) {
      throw new Error(`Pi extension anchor ${JSON.stringify(anchor)} found ${found} times`);
    }
    return text.replace(anchor, () => replacement);
  }, stock);
}

/**
 * Builds the per-session extension: the shared source with the one
 * `CONTEXT_BRIDGE` placeholder replaced by the session's payload. Takes the
 * source as an argument so this module never imports `server/mcpExtensionSource.ts`.
 */
export const makePiExtensionBuilder =
  (source: string) =>
  (options?: { readonly contextBridge?: PiContextBridgeExtensionPayload | undefined }): string => {
    const contextBridge = options?.contextBridge;
    if (contextBridge === undefined) return source;
    const contextBridgeLine = `const CONTEXT_BRIDGE = ${JSON.stringify(contextBridge)};\n`;
    return source.replace(CONTEXT_BRIDGE_PLACEHOLDER, () => contextBridgeLine);
  };
