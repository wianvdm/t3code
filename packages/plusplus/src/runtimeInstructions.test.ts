import { assert, describe, it } from "@effect/vitest";

import { appendRuntimeContext } from "./runtimeInstructions.ts";

describe("appendRuntimeContext", () => {
  it("appends bridged context, then project instructions", () => {
    assert.equal(
      appendRuntimeContext(
        {
          bridgedContext: "<project_context>bridge</project_context>",
          projectInstructions: "<token_efficiency>instructions</token_efficiency>",
        },
        "base",
      ),
      "base\n\n<project_context>bridge</project_context>\n\n<token_efficiency>instructions</token_efficiency>",
    );
  });

  it("skips absent and empty blocks, leaving the base text unchanged", () => {
    assert.equal(appendRuntimeContext({}, "base"), "base");
    assert.equal(
      appendRuntimeContext({ bridgedContext: "", projectInstructions: "" }, "base"),
      "base",
    );
    assert.equal(
      appendRuntimeContext(
        { projectInstructions: "<token_efficiency>x</token_efficiency>" },
        "base",
      ),
      "base\n\n<token_efficiency>x</token_efficiency>",
    );
  });
});
