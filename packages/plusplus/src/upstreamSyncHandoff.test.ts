import { expect, it } from "@effect/vitest";

import { buildUpstreamSyncHandoffPrompt } from "./upstreamSyncHandoff.ts";

const WORKTREE = "/work/t3code-upstream-sync-v1.2.3";

const prompt = buildUpstreamSyncHandoffPrompt({
  tag: "v1.2.3",
  worktreePath: WORKTREE,
  stops: [
    { stop: 2, path: "src/a.ts", reason: "Merge conflict", seamId: "demo.a" },
    { stop: 3, path: "docs/with space.md", reason: "Merge conflict" },
    { stop: 4, reason: "check:changed failed" },
  ],
});

it("names the tag and the worktree", () => {
  expect(prompt).toContain("upstream sync for v1.2.3");
  expect(prompt).toContain(`Worktree: ${WORKTREE}`);
});

it("lists each path with its stop, seam resolution, and diff command", () => {
  expect(prompt).toContain("- src/a.ts (seam demo.a): stop ② (2, genuine overlap); Merge conflict");
  expect(prompt).toContain(
    "Resolve: adapt the seam's op to replay against the new upstream, or drop the seam if upstream now ships the behaviour; record either change in plusplus/seams.json.",
  );
  expect(prompt).toContain("- docs/with space.md: stop ③ (3, no ops to replay); Merge conflict");
  expect(prompt).toContain(`git -C '${WORKTREE}' diff -- 'src/a.ts'`);
  expect(prompt).toContain(`git -C '${WORKTREE}' diff -- 'docs/with space.md'`);
});

it("escapes embedded single quotes so a path cannot break out of its quotes", () => {
  const quoted = buildUpstreamSyncHandoffPrompt({
    tag: "v1.2.3",
    worktreePath: "/work/it's",
    stops: [{ stop: 3, path: "a'; rm -rf x; '.ts", reason: "Merge conflict" }],
  });
  expect(quoted).toContain(`git -C '/work/it'\\''s' diff -- 'a'\\''; rm -rf x; '\\''.ts'`);
});

it("lists a gate stop with its resolution and no diff command", () => {
  expect(prompt).toContain("- stop ④ (4, gate failed): check:changed failed");
  expect(prompt).toContain(
    "Resolve: fix the failing gate in code; edit plusplus/seams.json only when the stop's reason says to fix an anchor or register a fork delta.",
  );
  expect(prompt).not.toContain("not in plusplus/seams.json");
  expect(prompt.match(/diff --/g)).toHaveLength(2);
});

it("excludes user stops and keeps class-C gate wording", () => {
  const mixed = buildUpstreamSyncHandoffPrompt({
    tag: "v1.2.3",
    worktreePath: WORKTREE,
    stops: [
      {
        stop: 3,
        path: "src/user.ts",
        reason: "user reason",
        action: { kind: "user", commands: [] },
      },
      {
        stop: 2,
        path: "src/agent.ts",
        reason: "agent reason",
        action: { kind: "agent", commands: [] },
      },
      { stop: 3, path: "src/plain.ts", reason: "plain reason" },
      { stop: 4, reason: "gate reason" },
    ],
  });
  expect(mixed).not.toContain("src/user.ts");
  expect(mixed).not.toContain("user reason");
  expect(mixed).toContain("- src/agent.ts: stop ② (2, genuine overlap); agent reason");
  expect(mixed).toContain("- src/plain.ts: stop ③ (3, no ops to replay); plain reason");
  expect(mixed).toContain("- stop ④ (4, gate failed): gate reason");
  expect(mixed).toContain(
    "Resolve: fix the failing gate in code; edit plusplus/seams.json only when the stop's reason says to fix an anchor or register a fork delta.",
  );
});

it("carries the fixed instructions", () => {
  for (const instruction of [
    "Work only in the worktree above.",
    "Resolve only the paths listed.",
    "Record seam changes in plusplus/seams.json.",
    "`node scripts/upstream-sync.ts --tag v1.2.3 resolve`",
    "`node scripts/upstream-sync.ts --tag v1.2.3 verify`",
    "Never run finish, push, tag or open a PR.",
    "Report how you resolved each path.",
  ]) {
    expect(prompt).toContain(instruction);
  }
});

it("holds only the names and commands, never diff content", () => {
  expect(prompt).not.toMatch(/^(@@|\+\+\+|---)/m);
  expect(prompt.split("\n").filter((line) => line.startsWith("+"))).toEqual([]);
});
