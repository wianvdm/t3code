import { assert, describe, it } from "@effect/vitest";
import { Check, Item } from "@t3tools/contracts/plusplus/upstreamMerge";
import type { UpstreamSyncStop } from "@t3tools/contracts/plusplus/upstreamSync";
import * as Schema from "effect/Schema";

import type { PathClass, PathDecision, ResolverStop } from "../upstreamResolver.ts";
import { findWorkflowGateIssues } from "./gates.ts";
import { itemsOf, notedCountOf, workflowCheckOf } from "./items.ts";

const decodeItem = Schema.decodeUnknownSync(Item);
const decodeCheck = Schema.decodeUnknownSync(Check);

const FORBIDDEN_TEXT = /seam|anchor|registry|stop \d|group|[①-⑳]/i;
const TWO_SIDES = { base: "base", ours: "ours", theirs: "theirs" };

const decision = (
  path: string,
  stops: ReadonlyArray<Omit<ResolverStop, "path">>,
  fields: Partial<PathDecision> = {},
): PathDecision => ({
  path,
  class: "seamed" satisfies PathClass,
  rule: "rule",
  action: { _tag: "Stop" },
  seamResults: [],
  stops: stops.map((entry) => ({ ...entry, path })),
  flags: [],
  ...fields,
});

const halted = (path: string, stop: ResolverStop["stop"], fields: Partial<PathDecision> = {}) =>
  decision(path, [{ stop, reason: "s1.id: anchor lost" }], fields);

interface Case {
  readonly decisions?: ReadonlyArray<PathDecision>;
  readonly stops?: ReadonlyArray<UpstreamSyncStop>;
  readonly inputs?: ReadonlyMap<string, Item["inputs"]>;
}

const build = ({ decisions = [], stops = [], inputs }: Case) =>
  itemsOf({
    decisions,
    stops,
    inputs: inputs ?? new Map(decisions.map((entry) => [entry.path, TWO_SIDES])),
    workspaces: new Map([
      ["apps/web", "@t3tools/web"],
      ["apps/web/nested", "@t3tools/nested"],
    ]),
  }).map((item) => {
    decodeItem(item);
    assert.notMatch(`${item.title} ${item.summary}`, FORBIDDEN_TEXT);
    return item;
  });

const only = (input: Case): Item => {
  const items = build(input);
  assert.lengthOf(items, 1);
  return items[0]!;
};

const removedUpstream = (path: string) => new Map([[path, { ...TWO_SIDES, theirs: null }]]);

describe("itemsOf", () => {
  it("maps stop numbers on a two-sided file", () => {
    assert.strictEqual(only({ decisions: [halted("src/a.ts", 1)] }).kind, "needs-place");
    for (const stop of [2, 3, 4] as const) {
      assert.strictEqual(only({ decisions: [halted("src/a.ts", stop)] }).kind, "both-changed");
    }
  });

  it("prefers a lost place over an overlap on the same path", () => {
    const stops = [
      { stop: 2, reason: "overlap" },
      { stop: 1, reason: "lost" },
    ] as const;
    assert.strictEqual(only({ decisions: [decision("src/a.ts", stops)] }).kind, "needs-place");
  });

  it("carries the blobs, a fixed revision and no changes", () => {
    const item = only({ decisions: [halted("src/a.ts", 3)] });
    assert.deepStrictEqual(item.inputs, TWO_SIDES);
    assert.deepStrictEqual(item.changes, []);
    assert.strictEqual(item.revision, 1);
  });

  it("uses null blobs, and no deletion, for a path that was not read", () => {
    const item = only({ stops: [{ stop: 4, path: "src/a.ts", reason: "gate" }] });
    assert.deepStrictEqual(item.inputs, { base: null, ours: null, theirs: null });
    assert.strictEqual(item.kind, "both-changed");
    assert.isUndefined(item.upstreamDeleted);
  });

  it("marks a file upstream removed", () => {
    const item = only({
      decisions: [halted("src/a.ts", 1, { class: "seamed-deleted" })],
      inputs: removedUpstream("src/a.ts"),
    });
    assert.strictEqual(item.kind, "upstream-deleted");
    assert.isTrue(item.upstreamDeleted);
  });

  it("does not call a file upstream never had deleted", () => {
    const item = only({
      decisions: [halted("src/a.ts", 4)],
      inputs: new Map([["src/a.ts", { base: null, ours: "ours", theirs: null }]]),
    });
    assert.strictEqual(item.kind, "both-changed");
  });

  it("keeps fork-test and generated kinds when upstream removed the file", () => {
    for (const [path, kind] of [
      ["src/a.test.ts", "fork-test"],
      ["pnpm-lock.yaml", "generated"],
    ] as const) {
      const item = only({ decisions: [halted(path, 3)], inputs: removedUpstream(path) });
      assert.strictEqual(item.kind, kind);
      assert.isTrue(item.upstreamDeleted);
    }
  });

  it("says upstream removed a file, and asks for the decision", () => {
    for (const path of ["src/a.test.ts", "pnpm-lock.yaml"]) {
      const item = only({ decisions: [halted(path, 3)], inputs: removedUpstream(path) });
      assert.match(item.title, /^Upstream removed /);
      assert.notMatch(item.title, /changed upstream|needs an update/);
      assert.include(item.summary, "Decide whether to keep");
    }
  });

  it("says a file that can be rebuilt is rebuilt after the others", () => {
    const rebuildable = only({ decisions: [halted("pnpm-lock.yaml", 3)] });
    assert.include(rebuildable.summary, "can be rebuilt once the other files are settled");
    const other = only({ decisions: [halted("src/gen.ts", 4, { class: "generated" })] });
    assert.notInclude(other.summary, "rebuilt");
  });

  it("treats test, spec and story paths as fork tests", () => {
    for (const path of ["src/a.test.tsx", "src/a.spec.ts", "stories/A.story.ts"]) {
      assert.strictEqual(only({ decisions: [halted(path, 3)] }).kind, "fork-test");
    }
  });

  it("offers a rebuild only for files that have one", () => {
    const lockfile = only({ stops: [{ stop: 4, path: "pnpm-lock.yaml", reason: "install" }] });
    assert.strictEqual(lockfile.kind, "generated");
    assert.isTrue(lockfile.canRebuild);
    const other = only({ decisions: [halted("src/gen.ts", 4, { class: "generated" })] });
    assert.strictEqual(other.kind, "generated");
    assert.isUndefined(other.canRebuild);
  });

  it("lists the other files of a group and makes no item for them", () => {
    const groupPaths = ["src/a.ts", "src/b.ts"];
    const item = only({
      decisions: [
        decision("src/a.ts", [{ stop: 1, reason: "lost", group: "g", groupPaths }]),
        decision("src/b.ts", []),
      ],
    });
    assert.deepStrictEqual(item.groupPaths, ["src/b.ts"]);
  });

  it("makes one item per path from decisions and stops together", () => {
    const item = only({
      decisions: [halted("src/a.ts", 2)],
      stops: [{ stop: 4, path: "src/a.ts", reason: "gate" }],
    });
    assert.strictEqual(item.path, "src/a.ts");
  });

  it("reads the paths of a stop without a single path", () => {
    const items = build({ stops: [{ stop: 4, paths: ["a.ts", "b.ts"], reason: "gate" }] });
    assert.deepStrictEqual(
      items.map((item) => [item.path, item.groupPaths]),
      [
        ["a.ts", ["b.ts"]],
        ["b.ts", ["a.ts"]],
      ],
    );
  });

  it("makes no item for a group member that replayed cleanly", () => {
    const paths = ["src/a.ts", "src/b.ts", "src/c.ts"];
    const items = build({
      decisions: [halted("src/a.ts", 1), decision("src/b.ts", [])],
      stops: [{ stop: 1, paths, reason: "lost" }],
    });
    assert.deepStrictEqual(
      items.map((item) => [item.path, item.groupPaths]),
      [
        ["src/a.ts", ["src/b.ts", "src/c.ts"]],
        ["src/c.ts", ["src/a.ts", "src/b.ts"]],
      ],
    );
  });

  it("makes no item for flags or for decisions without a stop", () => {
    const flagged = decision("src/a.ts", [], {
      flags: [
        { flag: 5, reason: "moved" },
        { flag: 6, reason: "drifted" },
      ],
    });
    assert.deepStrictEqual(build({ decisions: [flagged] }), []);
    assert.deepStrictEqual(build({ stops: [{ stop: 6, path: "src/a.ts", reason: "drift" }] }), []);
    assert.strictEqual(notedCountOf([flagged, decision("src/b.ts", [])]), 2);
  });

  it("names the area after the longest workspace, then the first folder, then the file", () => {
    const areaOf = (path: string) => only({ decisions: [halted(path, 2)] }).area;
    assert.strictEqual(areaOf("apps/web/nested/a.ts"), "@t3tools/nested");
    assert.strictEqual(areaOf("apps/web/src/a.ts"), "@t3tools/web");
    assert.strictEqual(areaOf("apps/webby/a.ts"), "apps");
    assert.strictEqual(areaOf("README.md"), "README.md");
  });

  it("cuts overlong text without splitting a character", () => {
    const item = only({ decisions: [halted(`${"𝔘".repeat(200)}/${"𝔘".repeat(200)}`, 2)] });
    assert.isAtMost(item.area.length, 60);
    assert.isAtMost(item.title.length, 120);
    assert.isAtMost(item.summary.length, 300);
    for (const text of [item.area, item.title, item.summary]) assert.isTrue(text.isWellFormed());
  });
});

describe("workflowCheckOf", () => {
  const issuesFor = (after: ReadonlyArray<readonly [string, string]>) =>
    findWorkflowGateIssues({
      before: new Map(),
      after: new Map(after),
      workflows: { allowed: ["ci.yml"], disabled: [] },
    });

  it("passes without issues", () => {
    assert.deepStrictEqual(decodeCheck(workflowCheckOf([])), {
      id: "workflow",
      label: "Upstream workflows",
      state: "passed",
      findings: [],
    });
  });

  it("fails with one user-only finding per issue", () => {
    const check = decodeCheck(workflowCheckOf(issuesFor([["new.yml", "on: push"]])));
    assert.strictEqual(check.state, "failed");
    assert.deepStrictEqual(check.findings, [
      {
        path: ".github/workflows/new.yml",
        message: "new workflow new.yml",
        userOnly: true,
        commands: ["gh workflow disable new.yml -R WianVDM/t3code"],
      },
    ]);
  });

  it("offers to disable the caller of a new call", () => {
    const check = workflowCheckOf(issuesFor([["ci.yml", "uses: ./.github/workflows/called.yml"]]));
    assert.lengthOf(check.findings, 1);
    assert.deepStrictEqual(check.findings[0]!.commands, [
      "gh workflow disable ci.yml -R WianVDM/t3code",
    ]);
  });
});
