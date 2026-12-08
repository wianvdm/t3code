import { assert, describe, it } from "@effect/vitest";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import { bridgedSkillFrontmatterName, codexTurnAdditionalContext } from "./codexAdapterHooks.ts";

const BRIDGED_CONTEXT = "<project_context>bridge</project_context>";
const runtimeValue = buildRuntimeInstructions({ harness: "Codex", model: "gpt-5.4" });
const instructions = { id: "snapshot-1", text: "<token_efficiency>first</token_efficiency>" };

describe("bridgedSkillFrontmatterName", () => {
  it("reads the name of valid frontmatter", () => {
    assert.equal(
      bridgedSkillFrontmatterName("---\nname: voice\ndescription: x\n---\n\n# voice"),
      "voice",
    );
  });

  it("reads CRLF frontmatter", () => {
    assert.equal(
      bridgedSkillFrontmatterName("---\r\nname: voice\r\ndescription: x\r\n---\r\nbody"),
      "voice",
    );
  });

  it("returns null for invalid YAML, an empty name and no frontmatter", () => {
    assert.isNull(bridgedSkillFrontmatterName("---\nname: [unclosed\n---\nbody"));
    assert.isNull(bridgedSkillFrontmatterName("---\nname: ''\n---\nbody"));
    assert.isNull(bridgedSkillFrontmatterName("# just a heading"));
  });
});

describe("codexTurnAdditionalContext", () => {
  const additionalContext = {
    t3_code_orchestration_01: { kind: "application", value: "orchestration" },
    t3_code_runtime: { kind: "application", value: runtimeValue },
    mcp_app_todos: { kind: "untrusted", value: "user data" },
  } as const;

  it("appends the bridged block to the runtime entry like buildRuntimeInstructions does", () => {
    const decorated = codexTurnAdditionalContext(additionalContext, {
      bridgedContext: BRIDGED_CONTEXT,
      projectInstructions: undefined,
    });
    assert.equal(
      decorated?.t3_code_runtime?.value,
      buildRuntimeInstructions({
        harness: "Codex",
        model: "gpt-5.4",
        bridgedContext: BRIDGED_CONTEXT,
      }),
    );
  });

  it("keeps the runtime key where it was", () => {
    const decorated = codexTurnAdditionalContext(additionalContext, {
      bridgedContext: BRIDGED_CONTEXT,
      projectInstructions: instructions,
    });
    assert.deepEqual(Object.keys(decorated ?? {}), [
      "t3_code_orchestration_01",
      "t3_code_runtime",
      "mcp_app_todos",
      "t3_project_instructions_01",
    ]);
  });

  it("leaves an untrusted t3_code_runtime entry untouched", () => {
    const untrusted = { t3_code_runtime: { kind: "untrusted", value: "from an app" } } as const;
    const decorated = codexTurnAdditionalContext(untrusted, {
      bridgedContext: BRIDGED_CONTEXT,
      projectInstructions: undefined,
    });
    assert.deepEqual(decorated, untrusted);
  });

  it("is a no-op for an empty bridge", () => {
    assert.deepEqual(
      codexTurnAdditionalContext(additionalContext, {
        bridgedContext: "",
        projectInstructions: undefined,
      }),
      additionalContext,
    );
    assert.isUndefined(
      codexTurnAdditionalContext(undefined, {
        bridgedContext: BRIDGED_CONTEXT,
        projectInstructions: undefined,
      }),
    );
  });
});
