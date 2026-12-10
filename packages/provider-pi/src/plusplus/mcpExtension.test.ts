import { assert, describe, it } from "@effect/vitest";

import { PI_T3_MCP_EXTENSION_SOURCE } from "../server/mcpExtensionSource.ts";
import { makePiExtensionBuilder, plusPlusPiExtension } from "./mcpExtension.ts";

const TRUST_AND_PROVIDER_ANCHORS = [
  "const ORCHESTRATION_INSTRUCTIONS = 1;",
  "const PULL_REQUEST_LINKING_INSTRUCTIONS = 2;",
  "const PROTOCOL = 3;",
  "  let projectTrustChecked = false;",
  '  pi.on("before_agent_start", (_event, ctx) => {',
  "    if (projectTrustChecked) return;",
  '    if (untrusted && !process.argv.some((arg) => arg === "-na")) return;',
  '      "warning",',
  "    );",
  "  });",
  "",
  "  // Keep skill chips",
  "  // Pi has no service tier setting",
  "  let serviceTier: string | undefined;",
  '  pi.on("before_provider_request", (event, ctx) => {',
  "    const payload = event.payload;",
  '    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return;',
  "    const replacement = { ...payload } as Record<string, unknown>;",
  "    if (changed) return replacement;",
  "  });",
  "",
];

/** Calls the tag as `` plusPlusPiExtension`${text}` `` would, without a template literal. */
const tag = (text: string) => {
  const strings = Object.assign([text], { raw: [text] });
  return plusPlusPiExtension(strings);
};

describe("plusPlusPiExtension", () => {
  const stock = TRUST_AND_PROVIDER_ANCHORS.join("\n");

  it("splices the ++ blocks into a stock text in place", () => {
    const decorated = tag(stock);
    const positions = [
      "const REPORT_PATH_ENV =",
      "const ORCHESTRATION_INSTRUCTIONS =",
      "const CONTEXT_BRIDGE = null;",
      "const PULL_REQUEST_LINKING_INSTRUCTIONS =",
      "const PROJECT_INSTRUCTIONS_COMMAND =",
      "const PROTOCOL =",
      "let projectInstructions",
      "return projectPrompt;",
      "// T3 Context Bridge with pi as the target.",
      "// Pi has no service tier setting",
      "let serviceTier: string | undefined;",
      "pi.registerCommand(PROJECT_INSTRUCTIONS_COMMAND",
      "let current: unknown = event.payload;",
      "if (changed) return replacement;",
    ].map((marker) => decorated.indexOf(marker));
    assert.isTrue(positions.every((position) => position !== -1));
    assert.deepEqual(
      positions,
      [...positions].sort((a, b) => a - b),
    );
    assert.include(decorated, '"-na")) return projectPrompt;');
    assert.isAbove(
      decorated.lastIndexOf("return current === event.payload ? undefined : current;"),
      decorated.indexOf("if (changed) return replacement;"),
    );
  });

  it("keeps the untagged text where no splice applies", () => {
    const decorated = tag(stock);
    assert.include(decorated, "  // Keep skill chips");
    assert.include(decorated, '  pi.on("before_provider_request", (event, ctx) => {');
  });

  it("throws naming an anchor that is missing", () => {
    assert.throws(
      () => tag(stock.replace("const PROTOCOL = 3;", "")),
      'Pi extension anchor "const PROTOCOL = " found 0 times',
    );
  });

  it("throws naming an anchor that occurs twice", () => {
    assert.throws(
      () => tag(`${stock}\nconst PROTOCOL = 4;`),
      'Pi extension anchor "const PROTOCOL = " found 2 times',
    );
  });

  it("uses cooked strings, so a line continuation joins the lines", () => {
    assert.isFalse(PI_T3_MCP_EXTENSION_SOURCE.startsWith("\\"));
    assert.isTrue(PI_T3_MCP_EXTENSION_SOURCE.startsWith("import { stripFrontmatter"));
  });

  it("emits a literal backslash-n pair for the payload separators", () => {
    assert.include(PI_T3_MCP_EXTENSION_SOURCE, 'systemPrompt + "\\n\\n" + projectInstructions');
    assert.include(PI_T3_MCP_EXTENSION_SOURCE, 'systemPrompt + "\\n\\n" + bridgeBlock');
  });
});

describe("PI_T3_MCP_EXTENSION_SOURCE", () => {
  it.each([
    "const REPORT_PATH_ENV =",
    "const CONTEXT_BRIDGE = null;",
    "const PROJECT_INSTRUCTIONS_COMMAND =",
    "let projectInstructions",
    "// T3 Context Bridge with pi as the target.",
    "pi.registerCommand(PROJECT_INSTRUCTIONS_COMMAND",
    "let current: unknown = event.payload;",
  ])("contains %s exactly once", (marker) => {
    assert.equal(PI_T3_MCP_EXTENSION_SOURCE.split(marker).length - 1, 1);
  });
});

describe("makePiExtensionBuilder", () => {
  const source = "head\nconst CONTEXT_BRIDGE = null;\ntail\n";
  const build = makePiExtensionBuilder(source);

  it("returns the source unchanged without a payload", () => {
    assert.equal(build(), source);
    assert.equal(build({ contextBridge: undefined }), source);
  });

  it("embeds the payload as JSON and keeps replacement patterns and backslashes intact", () => {
    const skillRoots = ["C:\\skills\\$&", "/tmp/$1"];
    const built = build({ contextBridge: { instructions: null, skillRoots } });
    const line = built
      .split("\n")
      .find((candidate) => candidate.startsWith("const CONTEXT_BRIDGE"));
    assert.equal(
      line,
      `const CONTEXT_BRIDGE = ${JSON.stringify({ instructions: null, skillRoots })};`,
    );
    assert.equal(built.split("const CONTEXT_BRIDGE =").length - 1, 1);
  });
});
