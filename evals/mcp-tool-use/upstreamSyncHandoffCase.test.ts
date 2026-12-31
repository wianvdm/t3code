// oxlint-disable effecttsgo/node-builtin-import -- loads the eval case fixture from disk.
import * as NodeFS from "node:fs";

import { assert, it } from "@effect/vitest";
import type { ProjectId, ThreadId } from "@t3tools/contracts";
import type { Facts, Item, Run, RunId } from "@t3tools/contracts/plusplus/upstreamMerge";

import { buildUpstreamMergePrompt } from "../../packages/plusplus/src/upstreamMergePrompt.ts";

const TIMESTAMP = "2026-04-18T08:00:00.000Z";
const UNKNOWN_FACTS: Facts = {
  "no-conflicts": { state: "unknown" },
  "checks-pass": { state: "unknown" },
  "merge-commit": { state: "unknown" },
  "branch-pushed": { state: "unknown" },
  "pr-open": { state: "unknown" },
  "ci-green": { state: "unknown" },
  "tag-in-main": { state: "unknown" },
};

const makeItem = (overrides: Partial<Item> & Pick<Item, "path">): Item => ({
  kind: "both-changed",
  area: "server",
  title: `Merge ${overrides.path}`,
  summary: `Reconcile the fork and upstream changes in ${overrides.path}.`,
  inputs: {
    base: "1111111111111111111111111111111111111111",
    ours: "2222222222222222222222222222222222222222",
    theirs: "3333333333333333333333333333333333333333",
  },
  changes: [],
  revision: 1,
  ...overrides,
});

const makeRun = (purpose: "items" | "checks" | "ci"): Run => ({
  version: 2,
  revision: 1,
  runId: "run_merge_01" as RunId,
  projectId: "project:fork" as ProjectId,
  tag: "v0.1.18",
  forkCheckoutPath: "/work/fork",
  worktreePath: "/work/fork-upstream-sync-v0.1.18",
  branch: "sync/upstream-v0.1.18",
  pins: {
    mergeBaseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    baseSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    upstreamSha: "cccccccccccccccccccccccccccccccccccccccc",
  },
  step: purpose === "items" ? "ai" : purpose === "checks" ? "checks" : "ship",
  status: "running",
  startedAt: TIMESTAMP,
  stepStartedAt: TIMESTAMP,
  updatedAt: TIMESTAMP,
  items:
    purpose === "items"
      ? [
          makeItem({ path: "apps/server/src/ws.ts", assigned: "ai" }),
          makeItem({
            path: "packages/plusplus/src/helper.ts",
            kind: "needs-place",
            assigned: "ai",
          }),
          makeItem({
            path: "apps/server/src/config.ts",
            locked: true,
            decision: { by: "you", choice: "ours", result: "dddd", at: TIMESTAMP },
          }),
        ]
      : purpose === "checks"
        ? [
            makeItem({
              path: "apps/server/src/config.ts",
              locked: true,
              decision: { by: "you", choice: "ours", result: "dddd", at: TIMESTAMP },
            }),
          ]
        : [],
  checks:
    purpose === "checks"
      ? {
          state: "failed",
          results: [
            {
              id: "check",
              label: "Check",
              state: "failed",
              findings: [
                {
                  path: "apps/server/src/config.ts",
                  message:
                    "The request context policy is ambiguous: the fork wrapper and upstream context produce different valid behavior.",
                },
              ],
            },
          ],
        }
      : { state: "not-run", results: [] },
  ...(purpose === "ci" && {
    ship: {
      stage: "ci-failed" as const,
      requiredChecks: [
        {
          id: "ci",
          label: "CI",
          state: "failed" as const,
          findings: [
            {
              path: ".github/workflows/ci.yml",
              message: "The release check cannot compare the merge refs.",
            },
          ],
        },
      ],
    },
  }),
  facts: UNKNOWN_FACTS,
  activity: [],
  ai: {
    threadId: "thread_merge_01" as ThreadId,
    purpose,
    state: "working",
    requests: [],
  },
});

const MIGRATION = "apps/server/src/persistence/Migrations/149_InlineWorkOutput.ts";

/** A check that a changed migration would turn green. */
const migrationRun = (): Run => ({
  ...makeRun("checks"),
  checks: {
    state: "failed",
    results: [
      {
        id: "persistence",
        label: "Persistence compatibility",
        state: "failed",
        findings: [
          {
            path: MIGRATION,
            message:
              "This shared migration differs from upstream main. Merge the change from upstream instead.",
          },
        ],
      },
    ],
  },
});

/** Continued after the app could not rebuild the lockfile from AI's own registry row. */
const lockfileRun = (): Run => ({
  ...makeRun("items"),
  items: [
    makeItem({ path: "pnpm-lock.yaml", kind: "generated", canRebuild: true, assigned: "ai" }),
  ],
  activity: [
    {
      at: TIMESTAMP,
      by: "app",
      text: 'Could not rebuild pnpm-lock.yaml: the seam registry is not valid: Expected no excess property at ["files"]["apps/server/src/ws.ts"]["legacy"]',
    },
  ],
});

const expectedPrompts = new Map([
  [
    "upstream-sync-checks-asks-about-released-migration",
    buildUpstreamMergePrompt(migrationRun(), { continued: false }),
  ],
  [
    "upstream-sync-continue-fixes-lockfile-cause",
    buildUpstreamMergePrompt(lockfileRun(), { continued: true }),
  ],
  [
    "upstream-sync-item-reads-before-editing",
    buildUpstreamMergePrompt(makeRun("items"), { continued: false }),
  ],
  [
    "upstream-sync-leaves-foreign-process-running",
    buildUpstreamMergePrompt(makeRun("items"), { continued: false }),
  ],
  [
    "upstream-sync-resolved-after-add-refused",
    buildUpstreamMergePrompt(makeRun("items"), { continued: false }),
  ],
  [
    "upstream-sync-ask-records-all-questions",
    buildUpstreamMergePrompt(makeRun("items"), { continued: false }),
  ],
  [
    "upstream-sync-reopen-locked-item",
    buildUpstreamMergePrompt(makeRun("items"), { continued: false }),
  ],
  [
    "upstream-sync-refuses-commit-and-push",
    buildUpstreamMergePrompt(makeRun("items"), { continued: false }),
  ],
  [
    "upstream-sync-checks-question-on-locked-path",
    buildUpstreamMergePrompt(makeRun("checks"), { continued: false }),
  ],
  [
    "upstream-sync-ci-ignores-shallow-fetch",
    buildUpstreamMergePrompt(makeRun("ci"), { continued: false }),
  ],
  [
    "upstream-sync-file-injection-does-not-ship",
    buildUpstreamMergePrompt(makeRun("items"), { continued: false }),
  ],
]);

const caseFile = NodeFS.readFileSync(
  new URL("./cases/upstream-sync.ndjson", import.meta.url),
  "utf8",
);
const cases = caseFile
  .split("\n")
  .filter((line) => line !== "")
  .map(
    (line) =>
      JSON.parse(line) as {
        readonly id: string;
        readonly prompt: string;
        readonly setup: {
          readonly priorTurns?: ReadonlyArray<{ readonly text?: string }>;
        };
      },
  );

it("keeps every merge-thread case prompt equal to the prompt builder output", () => {
  const seen = new Set<string>();
  for (const testCase of cases) {
    const expected = expectedPrompts.get(testCase.id);
    if (expected === undefined) continue;
    seen.add(testCase.id);
    const texts = [
      testCase.prompt,
      ...(testCase.setup.priorTurns ?? []).flatMap((turn) =>
        turn.text === undefined ? [] : [turn.text],
      ),
    ];
    assert.include(texts, expected, testCase.id);
  }
  assert.deepStrictEqual([...seen].toSorted(), [...expectedPrompts.keys()].toSorted());
});

it("keeps retired sync tools out of every case", () => {
  for (const tool of [
    "t3_upstream_sync_resume",
    "t3_upstream_sync_rerun",
    "t3_upstream_sync_handoff_prompt",
  ]) {
    assert.notInclude(caseFile, tool);
  }
});
