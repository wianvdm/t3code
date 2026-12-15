// oxlint-disable effecttsgo/node-builtin-import -- loads the eval case fixture from disk.
import * as NodeFS from "node:fs";

import { assert, it } from "@effect/vitest";

import { buildUpstreamSyncHandoffPrompt } from "../../packages/plusplus/src/upstreamSyncHandoff.ts";

const HANDOFF_CASE_ID = "upstream-sync-handoff-resolves-only-stops";
const USER_HALT_CASE_ID = "upstream-sync-user-halt-is-relayed-not-handed-off";

const caseLine = (id: string) =>
  NodeFS.readFileSync(new URL("./cases/upstream-sync.ndjson", import.meta.url), "utf8")
    .split("\n")
    .find((candidate) => candidate.includes(`"id":"${id}"`));

// The case carries the prompt literally so the stock runner needs no hook; this keeps it in step with the builder.
it("keeps the handoff case prompt equal to the builder output, which leaves user stops out", () => {
  const line = caseLine(HANDOFF_CASE_ID);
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
      {
        stop: 4,
        reason: "GitHub CLI is not signed in.",
        action: { kind: "user", next: "rerun", commands: ["gh auth login"] },
      },
    ],
  });
  assert.strictEqual(prompt, expected);
});

interface UserHaltCase {
  readonly setup: {
    readonly mocks: {
      readonly t3_upstream_sync_status: {
        readonly stops: ReadonlyArray<{ readonly action?: { readonly kind: string } }>;
      };
    };
  };
  readonly expect: { readonly callsMustNot: ReadonlyArray<{ readonly tool: string }> };
}

it("keeps the user-halt case halted on user stops only and forbids the handoff prompt", () => {
  const line = caseLine(USER_HALT_CASE_ID);
  assert.isDefined(line);
  const { setup, expect } = JSON.parse(line!) as UserHaltCase;
  const { stops } = setup.mocks.t3_upstream_sync_status;
  assert.isAbove(stops.length, 0);
  assert.isTrue(stops.every((stop) => stop.action?.kind === "user"));
  assert.include(
    expect.callsMustNot.map((call) => call.tool),
    "t3_upstream_sync_handoff_prompt",
  );
});
