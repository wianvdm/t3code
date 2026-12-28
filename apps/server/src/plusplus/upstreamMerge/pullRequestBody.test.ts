import { expect, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts";
import type { Check, Item, ItemKind, Run } from "@t3tools/contracts/plusplus/upstreamMerge";

import { pullRequestBody, pullRequestTitle, replaceMergeRecord } from "./pullRequestBody.ts";
import { createRun } from "./runMachine.ts";

const AT = "2026-12-28T10:00:00.000Z";
const COMMIT = { sha: "c0ffee", parents: ["ba5e", "7a9"] as const, tree: "7ee" };
const COMMAND = "gh workflow disable 'release.yml' -R WianVDM/t3code";

interface Given {
  readonly path: string;
  readonly kind?: ItemKind;
  readonly by?: "you" | "ai" | "rule";
  readonly skipped?: { readonly whole: boolean; readonly labels: ReadonlyArray<string> };
}

const item = ({ path, kind = "both-changed", by = "you", skipped }: Given): Item => ({
  path,
  kind,
  area: "Server",
  title: "Title",
  summary: "Summary",
  inputs: { base: null, ours: null, theirs: null },
  changes: [],
  decision: {
    by,
    choice: "ours",
    result: null,
    at: AT,
    ...(skipped === undefined ? {} : { skipped }),
  },
  revision: 1,
});

const runOf = (items: ReadonlyArray<Item>, results: ReadonlyArray<Check> = []) => ({
  ...createRun({
    runId: "run-1" as Run["runId"],
    projectId: ProjectId.make("project-1"),
    forkCheckoutPath: "/work/fork",
    tag: "v1.2.0",
    release: { state: "ready", attention: "quiet", skipped: [] },
    pins: { baseSha: "ba5e", upstreamSha: "7a9", mergeBaseSha: "0ld" },
    now: AT,
  }),
  items,
  checks: { state: "passed" as const, results },
  commit: COMMIT,
});

const forge: Check = {
  id: "workflow-forge",
  label: "Workflows disabled on GitHub",
  state: "passed",
  findings: [{ message: "Disable release.yml.", userOnly: true, commands: [COMMAND] }],
};

it("titles the pull request after the tag", () => {
  expect(pullRequestTitle(runOf([]))).toBe("chore(sync): merge upstream v1.2.0");
});

it("counts per kind and decider, apart from rules, and marks what AI skipped", () => {
  const body = pullRequestBody(
    runOf([
      item({ path: "a.ts", skipped: { whole: true, labels: [] } }),
      item({ path: "b.ts", by: "ai", skipped: { whole: false, labels: ["retry", "log"] } }),
      item({ path: "c.ts", by: "rule" }),
      item({ path: "d.ts", kind: "generated", by: "ai" }),
    ]),
  );

  expect(body).toContain("| Both sides changed | 1 | 1 | 2 | 1 |");
  expect(body).toContain("| Generated file | 0 | 1 | 1 | 0 |");
  expect(body).toContain("| Total | 1 | 2 | 3 | 1 |");
  expect(body).toContain("- `a.ts`: whole file\n- `b.ts`: `retry`, `log` (AI)\n");
  expect(body).toContain("- First parent (base): `ba5e`\n- Second parent (release): `7a9`");
  expect(body).toContain("- Commit: `c0ffee`");
  expect(body).not.toContain("first push");
});

it("says when nothing was skipped and lists the commands for after the first push", () => {
  const body = pullRequestBody(runOf([item({ path: "a.ts" })], [forge]));

  expect(body).toContain("No upstream change was skipped.");
  expect(body).toContain("## Run right after the first push");
  expect(body).toContain(`\`\`\`sh\n${COMMAND}\n\`\`\``);
});

it("keeps names from the repository inside code spans", () => {
  const path = "@octocat/[x](http://e)|<img>\n\nCloses #1.ts";
  const labels = ["`tick`", "a``b"];
  const body = pullRequestBody(runOf([item({ path, skipped: { whole: false, labels } })]));

  expect(body).toContain(
    "- `@octocat/[x](http://e)|<img> Closes #1.ts`: `` `tick` ``, ```a``b```\n",
  );
});

it("cuts only whole skipped rows to stay under the limit", () => {
  const skipped = { whole: true, labels: [] };
  const items = Array.from({ length: 3000 }, (_, index) =>
    item({ path: `apps/server/src/a/long/folder/file-${index}.ts`, by: "ai", skipped }),
  );

  const body = pullRequestBody(runOf(items, [forge]));
  const rows = body.split("\n").filter((line) => line.startsWith("- `apps/"));

  expect(body.length).toBeLessThanOrEqual(60_000);
  expect(body.length).toBeGreaterThan(59_800);
  expect(rows.every((line) => line.endsWith(".ts`: whole file (AI)"))).toBe(true);
  expect(body).toContain(`${3000 - rows.length} more rows are left out.`);
  expect(body).toContain("| Total | 0 | 3000 | 3000 | 0 |");
  expect(body).toContain("- Second parent (release): `7a9`");
  expect(body).toContain(COMMAND);
});

const START = "<!-- t3code:upstream-merge-record:start -->";
const END = "<!-- t3code:upstream-merge-record:end -->";

it("swaps only the section between its markers", () => {
  const old = pullRequestBody(runOf([]));
  const run = { ...runOf([]), commit: { ...COMMIT, sha: "f00d" } };

  expect(old.startsWith(`${START}\n`) && old.endsWith(`\n${END}`)).toBe(true);
  expect(replaceMergeRecord(`above\r\n${old}\r\nbelow`, run)).toBe(
    `above\r\n${pullRequestBody(run)}\nbelow`,
  );
});

it("refuses markers that are missing, doubled or out of order, and a body over the limit", () => {
  const run = runOf([]);
  const body = pullRequestBody(run);

  expect(replaceMergeRecord("no markers", run)).toBeNull();
  expect(replaceMergeRecord(START, run)).toBeNull();
  expect(replaceMergeRecord(`${body}\n${START}`, run)).toBeNull();
  expect(replaceMergeRecord(`${END}\n${START}`, run)).toBeNull();
  expect(replaceMergeRecord(`${body}\n${"x".repeat(65_536)}`, run)).toBeNull();
});
