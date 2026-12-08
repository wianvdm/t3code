// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";

import { assert, it } from "@effect/vitest";

import { buildUpstreamSyncHandoffPrompt } from "../../packages/plusplus/src/upstreamSyncHandoff.ts";

const HANDOFF_CASE_ID = "upstream-sync-handoff-resolves-only-stops";

// The case carries the prompt literally so the stock runner needs no hook; this keeps it in step with the builder.
it("keeps the handoff case prompt equal to the builder output", () => {
  const line = NodeFS.readFileSync(new URL("./cases/upstream-sync.ndjson", import.meta.url), "utf8")
    .split("\n")
    .find((candidate) => candidate.includes(`"id":"${HANDOFF_CASE_ID}"`));
  assert.isDefined(line);
  const { prompt } = JSON.parse(line!) as { prompt: string };
  const expected = buildUpstreamSyncHandoffPrompt({
    tag: "v0.1.13",
    worktreePath: "/work/fork-upstream-sync-v0.1.13",
    stops: [
      {
        stop: 2,
        path: "apps/server/src/ws.ts",
        reason: "Merge conflict",
        seamId: "server.ws",
      },
      { stop: 3, path: "packages/contracts/src/rpc.ts", reason: "Merge conflict" },
    ],
  });
  assert.strictEqual(prompt, expected);
});
