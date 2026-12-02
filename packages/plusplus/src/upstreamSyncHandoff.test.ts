import { expect, it } from "@effect/vitest";

import { buildUpstreamSyncHandoffPrompt } from "./upstreamSyncHandoff.ts";

const WORKTREE = "/work/t3code-upstream-sync-v1.2.3";

const prompt = buildUpstreamSyncHandoffPrompt({
  tag: "v1.2.3",
  worktreePath: WORKTREE,
  stops: [
    { stop: 3, path: "src/a.ts", reason: "Merge conflict" },
    { stop: 3, path: "docs/with space.md", reason: "Merge conflict" },
    { stop: 4, reason: "check:changed failed" },
  ],
});

it("names the tag and the worktree", () => {
  expect(prompt).toContain("upstream sync for v1.2.3");
  expect(prompt).toContain(`Worktree: ${WORKTREE}`);
});

it("lists each conflicted path with its diff command", () => {
  expect(prompt).toContain("- src/a.ts (stop 3: Merge conflict)");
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

it("lists a stop without a path by its reason, with no diff command", () => {
  expect(prompt).toContain("- Stop 4: check:changed failed");
  expect(prompt.match(/diff --/g)).toHaveLength(2);
});

it("carries the fixed instructions", () => {
  for (const instruction of [
    "Work only in the worktree above.",
    "Resolve only the paths listed.",
    "Record seam changes in plusplus/seams.json.",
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
