// oxlint-disable effecttsgo/node-builtin-import -- runs the script against temp git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  checkForkBoundaries,
  classifyPath,
  collectChanges,
  expiredOverrides,
  facadeBypassFindings,
  isGrepNoMatch,
  parseGrepHit,
  designationFromEnv,
  isDesignatedSyncPr,
  isExemptRun,
  isViolation,
  localSyncTagFromEnv,
  parseArguments,
  parseNameStatusZ,
  renderReport,
  replayIdentityProblems,
  seamAnchorProblems,
  sharedModuleGroupFindings,
  summarizeRegistryChanges,
  touchedPaths,
  zeroDeltaClassOf,
  zeroDeltaTotals,
  type BoundaryFinding,
  type BoundaryRun,
  type CheckOptions,
  type PathFacts,
} from "./check-fork-boundaries.ts";
import {
  SEAM_REGISTRY_PATH,
  fingerprintOf,
  locateRegion,
  serializeRegistry,
  type Delta,
  type RegistryFile,
  type Seam,
  type SeamAnchor,
  type SeamOp,
  type SeamRegistry,
  type Sibling,
} from "./seamRegistry.ts";
import { replaySeams } from "./seamReplay.ts";

const WRONG_FINGERPRINT = "sha256:0000000000000000";
const UPSTREAM_REF = "a".repeat(40);

const UPSTREAM_APP = "export function App() {\n  const first = 1;\n  return first;\n}\n";
const FORK_APP = UPSTREAM_APP.replace("const first = 1;", "const first = 1;\n  const hook = true;");
const UPSTREAM_MAIN = "export const main = 1;\nconst shared = 1;\nconst shared2 = 2;\n";
const MAIN_ANCHOR: SeamAnchor = { symbol: "main" };
const MIGRATION_REGISTRY_PATH = "apps/server/src/persistence/Migrations.ts";
const APPLIED_MIGRATION_PATH = "apps/server/src/persistence/Migrations/001_initial.ts";
const MIGRATION_TEST_PATH = "apps/server/src/persistence/Migrations/001_initial.test.ts";
const UPSTREAM_MIGRATION_PATH = "apps/server/src/persistence/Migrations/006_projection.ts";

const fingerprintAt = (path: string, text: string, anchor: SeamAnchor): string => {
  const lookup = locateRegion(path, text, anchor);
  assert.strictEqual(lookup._tag, "Found");
  return fingerprintOf(lookup._tag === "Found" ? lookup.text : "");
};

const seam = (id: string, anchor: SeamAnchor, fingerprint: string): Seam => ({
  id: `demo.${id}`,
  feature: "demo",
  mechanism: "hook",
  anchor,
  fingerprint,
});

const registryOf = (
  files: Record<string, RegistryFile>,
  siblings: ReadonlyArray<Sibling> = [],
  upstreamRef = UPSTREAM_REF,
): SeamRegistry => ({
  version: 1,
  upstreamRef,
  features: { demo: { title: "Demo" } },
  files,
  siblings,
});

const legacy = (added: number, removed: number): RegistryFile => ({
  delta: [added, removed],
  legacy: true,
});

const APP_HOOK_ANCHOR: SeamAnchor = {
  node: { symbol: "App", kind: "VariableStatement", text: "const first = 1;" },
};
const appEntry: RegistryFile = {
  delta: [1, 0],
  seams: [
    {
      ...seam("hook", APP_HOOK_ANCHOR, fingerprintAt("App.tsx", UPSTREAM_APP, APP_HOOK_ANCHOR)),
      op: { kind: "insertStatement", text: "const hook = true;", position: "after" },
    },
  ],
};

const GUIDE_PATH = "docs/guide.md";
const TEST_RESIDUAL_PATH = "apps/server/src/demo.test.ts";
const UPSTREAM_TEST = "export const answer = 41;\n";
const UPSTREAM_GUIDE = "# guide\n";
const GUIDE_ANCHOR: SeamAnchor = { text: "# guide" };
const GUIDE_ENTRY: RegistryFile = {
  delta: [1, 0],
  seams: [
    {
      ...seam("guide", GUIDE_ANCHOR, fingerprintAt(GUIDE_PATH, UPSTREAM_GUIDE, GUIDE_ANCHOR)),
      op: { kind: "replaceText", lines: ["# guide", "fork", ""] },
    },
  ],
};

const verdictsByPath = (findings: ReadonlyArray<BoundaryFinding>) => {
  const grouped: Record<string, Array<string>> = {};
  for (const finding of findings) (grouped[finding.path] ??= []).push(finding.verdict);
  return grouped;
};

const baseFacts: PathFacts = {
  path: "apps/server/src/main.ts",
  change: "M",
  upstreamOwned: true,
  entry: undefined,
  // A legacy entry the base already carries, larger than any row's own.
  baseEntry: legacy(9, 9),
  forkPointEntry: undefined,
  delta: undefined,
  anchorProblems: [],
  replayProblems: [],
};

describe("zeroDeltaClassOf", () => {
  const rows: ReadonlyArray<readonly [string, string | undefined]> = [
    ["README.md", "docs"],
    ["docs/internals/architecture.mdx", "docs"],
    ["packages/shared/README.md", "docs"],
    ["apps/web/src/i18n/translations/en.json", "i18n"],
    ["apps/mobile/src/i18n/translations/fr.json", "i18n"],
    ["apps/web/src/i18n/translations/nested/en.json", undefined],
    [".github/workflows/ci.yml", "workflows"],
    ["apps/server/src/main.test.ts", "tests"],
    ["apps/web/src/routes/_chat.settings.browser.tsx", undefined],
    ["packages/shared/src/__tests__/main.ts", "tests"],
    ["apps/server/src/main.ts", undefined],
    ["apps/web/src/i18n/en.json", undefined],
  ];
  it.each(rows)("classifies %s", (path, expected) => {
    assert.strictEqual(zeroDeltaClassOf(path), expected);
  });

  it("totals files and added lines per class", () => {
    const totals = zeroDeltaTotals(
      registryOf({
        "docs/guide.md": legacy(2, 1),
        "apps/web/src/i18n/translations/en.json": legacy(3, 0),
        ".github/workflows/ci.yml": legacy(4, 1),
        "apps/server/src/main.test.ts": legacy(5, 2),
        "apps/server/src/main.ts": legacy(6, 3),
      }),
    );
    assert.deepStrictEqual(totals, {
      docs: { files: 1, added: 2 },
      i18n: { files: 1, added: 3 },
      workflows: { files: 1, added: 4 },
      tests: { files: 1, added: 5 },
    });
  });
});

describe("expiredOverrides", () => {
  it("lists overrides whose expiry is before today, but not future expiries", () => {
    const override = (id: string, expires: string): Seam => ({
      ...seam(id, MAIN_ANCHOR, WRONG_FINGERPRINT),
      mechanism: "override",
      reason: "temporary replacement",
      issue: 184,
      expires,
    });
    const registry = registryOf({
      "a.ts": {
        delta: [1, 0],
        seams: [override("past", "2026-01-01"), override("future", "2026-01-03")],
      },
    });
    assert.deepStrictEqual(expiredOverrides(registry, "2026-01-02"), [
      { path: "a.ts", id: "demo.past", expires: "2026-01-01" },
    ]);
  });
});

describe("classifyPath", () => {
  const rows: ReadonlyArray<readonly [string, Partial<PathFacts>, ReadonlyArray<string>]> = [
    ["a ++-owned path is allowed", { upstreamOwned: false }, ["ALLOW_OWNED"]],
    ["a ++-owned deletion is allowed", { upstreamOwned: false, change: "D" }, ["ALLOW_OWNED"]],
    ["a delta with no entry is unregistered", { delta: [1, 1] }, ["UNREGISTERED"]],
    ["an entry with no delta is stale", { entry: legacy(1, 1) }, ["STALE_ENTRY"]],
    ["a ++-owned key is stale", { upstreamOwned: false, entry: legacy(1, 1) }, ["STALE_ENTRY"]],
    ["a restored file with no entry is upstream-equal", {}, ["ALLOW_UPSTREAM_EQUAL"]],
    ["added over the recorded budget", { entry: legacy(4, 1), delta: [5, 1] }, ["DELTA_EXCEEDED"]],
    [
      "removed over the recorded budget",
      { entry: legacy(4, 1), delta: [4, 2] },
      ["DELTA_EXCEEDED"],
    ],
    ["equal to the budget", { entry: legacy(4, 1), delta: [4, 1] }, ["ALLOW_REGISTERED"]],
    ["below the budget", { entry: legacy(4, 1), delta: [2, 0] }, ["DELTA_MISMATCH"]],
    [
      "above in one component, below in the other",
      { entry: legacy(4, 3), delta: [5, 1] },
      ["DELTA_EXCEEDED"],
    ],
    [
      "a deleted upstream path",
      { change: "D", entry: legacy(0, 3), delta: [0, 3] },
      ["UPSTREAM_DELETED"],
    ],
    [
      "a deleted, unregistered upstream path collects both failures",
      { change: "D", delta: [0, 3] },
      ["UPSTREAM_DELETED", "UNREGISTERED"],
    ],
    [
      "a new legacy entry",
      { entry: legacy(1, 1), baseEntry: undefined, delta: [1, 1] },
      ["LEGACY_ADDED"],
    ],
    [
      "an existing legacy entry raised with its delta",
      { entry: legacy(4, 1), baseEntry: legacy(3, 1), delta: [4, 1] },
      ["ALLOW_REGISTERED"],
    ],
    [
      "an existing legacy delta that grows without the entry being raised",
      { entry: legacy(3, 1), baseEntry: legacy(3, 1), delta: [4, 1] },
      ["DELTA_EXCEEDED"],
    ],
    [
      "a legacy delta that shrinks against the base",
      { entry: legacy(2, 1), baseEntry: legacy(3, 1), delta: [2, 1] },
      ["ALLOW_REGISTERED"],
    ],
    [
      "a seams entry converted to legacy",
      { entry: legacy(1, 0), baseEntry: appEntry, delta: [1, 0] },
      ["LEGACY_ADDED"],
    ],
    [
      "a branch's untouched legacy entry the base has since replaced",
      { entry: legacy(1, 0), baseEntry: appEntry, forkPointEntry: legacy(1, 0), delta: [1, 0] },
      ["LEGACY_ADDED"],
    ],
    [
      "a broken anchor on a registered path",
      { entry: legacy(1, 1), delta: [1, 1], anchorProblems: ["demo.hook: anchor is missing"] },
      ["ANCHOR_BROKEN"],
    ],
    [
      "an exceeded delta and a broken anchor collect both",
      { entry: legacy(1, 1), delta: [2, 1], anchorProblems: ["demo.hook: anchor is missing"] },
      ["DELTA_EXCEEDED", "ANCHOR_BROKEN"],
    ],
  ];
  it.each(rows)("%s", (_name, facts, expected) => {
    const findings = classifyPath({ ...baseFacts, ...facts });
    assert.deepStrictEqual(
      findings.map((finding) => finding.verdict),
      expected,
    );
  });

  it("tells a stale branch to rebase when the base changed its legacy entry", () => {
    const stale = classifyPath({
      ...baseFacts,
      entry: legacy(1, 0),
      baseEntry: undefined,
      forkPointEntry: legacy(1, 0),
      delta: [1, 0],
    });
    assert.include(stale[0]?.detail, "rebase onto the base");
    const added = classifyPath({
      ...baseFacts,
      entry: legacy(1, 0),
      baseEntry: undefined,
      forkPointEntry: undefined,
      delta: [1, 0],
    });
    assert.include(added[0]?.detail, "bootstrap-only");
  });

  it("shows actual against recorded for an exceeded delta", () => {
    const [finding] = classifyPath({ ...baseFacts, entry: legacy(4, 1), delta: [5, 1] });
    assert.include(finding?.detail, "+5 -1");
    assert.include(finding?.detail, "+4 -1");
  });
});

describe("seamAnchorProblems", () => {
  const fingerprint = fingerprintAt("main.ts", UPSTREAM_MAIN, MAIN_ANCHOR);

  it("passes a resolved anchor with the upstream fingerprint", () => {
    assert.deepStrictEqual(
      seamAnchorProblems("main.ts", UPSTREAM_MAIN, [seam("ok", MAIN_ANCHOR, fingerprint)]),
      [],
    );
  });

  it("reports a wrong fingerprint, a missing anchor, an ambiguous anchor, and an absent file", () => {
    const seams = [
      seam("stale", MAIN_ANCHOR, WRONG_FINGERPRINT),
      seam("missing", { text: "nowhere" }, fingerprint),
      seam("ambiguous", { text: "const shared" }, fingerprint),
    ];
    const problems = seamAnchorProblems("main.ts", UPSTREAM_MAIN, seams);
    assert.strictEqual(problems.length, 3);
    assert.include(problems[0], "does not match upstream");
    assert.include(problems[1], "anchor is missing");
    assert.include(problems[2], "anchor is ambiguous");
    assert.deepStrictEqual(
      seamAnchorProblems("main.ts", undefined, seams).map((problem) =>
        problem.includes("absent at the upstream ref"),
      ),
      [true, true, true],
    );
  });
});

describe("summarizeRegistryChanges", () => {
  const NO_DELTAS = new Map<string, Delta>();
  const sibling: Sibling = {
    feature: "demo",
    upstream: "docs/guide.md",
    plusplus: "docs/fork.md",
    fingerprint: WRONG_FINGERPRINT,
  };
  const twoSeams: RegistryFile = {
    delta: [2, 0],
    seams: [
      seam("one", MAIN_ANCHOR, WRONG_FINGERPRINT),
      seam("two", MAIN_ANCHOR, WRONG_FINGERPRINT),
    ],
  };
  const oneSeam: RegistryFile = {
    delta: [2, 0],
    seams: [seam("one", MAIN_ANCHOR, WRONG_FINGERPRINT)],
  };

  it("lists added entries, raises per component, new seam ids and new siblings", () => {
    const base = registryOf({
      "a.ts": legacy(1, 1),
      "b.ts": legacy(1, 1),
      "c.ts": legacy(1, 1),
      "d.ts": oneSeam,
    });
    const head = registryOf(
      {
        "a.ts": legacy(2, 1),
        "b.ts": legacy(1, 2),
        "c.ts": legacy(1, 1),
        "d.ts": twoSeams,
        "e.ts": legacy(3, 0),
      },
      [sibling],
    );
    assert.deepStrictEqual(
      summarizeRegistryChanges(base, head, NO_DELTAS).map(({ path, kind, detail }) => [
        path,
        kind,
        detail,
      ]),
      [
        ["a.ts", "raised", "+1 -1 -> +2 -1"],
        ["b.ts", "raised", "+1 -1 -> +1 -2"],
        ["d.ts", "new seam", "demo.two (hook)"],
        ["docs/guide.md", "new sibling", "docs/fork.md (demo)"],
        ["e.ts", "added", "legacy, delta +3 -0"],
      ],
    );
  });

  it("lists edits that do not grow the registry: changed or removed seams, seams to legacy, changed siblings", () => {
    const reanchored = seam("one", { text: "elsewhere" }, WRONG_FINGERPRINT);
    const base = registryOf(
      {
        "a.ts": oneSeam,
        "b.ts": twoSeams,
        "c.ts": oneSeam,
        "d.ts": oneSeam,
        "e.ts": legacy(1, 0),
      },
      [sibling],
    );
    const head = registryOf(
      {
        "a.ts": { delta: [2, 0], seams: [reanchored] },
        "b.ts": oneSeam,
        "c.ts": legacy(2, 0),
        "d.ts": oneSeam,
      },
      [{ ...sibling, plusplus: "docs/other.md" }],
    );
    assert.deepStrictEqual(
      summarizeRegistryChanges(base, head, NO_DELTAS).map(({ path, kind, detail }) => [
        path,
        kind,
        detail,
      ]),
      [
        ["a.ts", "changed", "demo.one: anchor changed"],
        ["b.ts", "changed", "demo.two: removed"],
        ["c.ts", "changed", "seams -> legacy"],
        ["docs/guide.md", "changed", "docs/other.md (demo): record changed"],
        ["e.ts", "changed", "entry removed"],
      ],
    );
  });

  it("lists an edit to a schema v2 seam field as a reviewed change", () => {
    const withV2Fields = {
      ...seam("one", MAIN_ANCHOR, WRONG_FINGERPRINT),
      group: "first",
      op: { kind: "wrapCall", callee: "wrap" },
      issue: 1,
      expires: "2030-01-01",
    } satisfies Seam;
    const edits: ReadonlyArray<[string, Seam]> = [
      ["group", { ...withV2Fields, group: "second" }],
      ["op", { ...withV2Fields, op: { kind: "wrapCall", callee: "other" } }],
      ["issue", { ...withV2Fields, issue: 2 }],
      ["expires", { ...withV2Fields, expires: "2031-01-01" }],
      ["permanent", { ...withV2Fields, permanent: true }],
    ];
    const base = registryOf({ "a.ts": { delta: [2, 0], seams: [withV2Fields] } });
    for (const [field, edited] of edits) {
      const head = registryOf({ "a.ts": { delta: [2, 0], seams: [edited] } });
      assert.deepStrictEqual(
        summarizeRegistryChanges(base, head, NO_DELTAS).map(({ path, kind, detail }) => [
          path,
          kind,
          detail,
        ]),
        [["a.ts", "changed", `demo.one: ${field} changed`]],
      );
    }
  });

  it("shows the file's actual delta on added and raised rows", () => {
    const base = registryOf({ "a.ts": legacy(1, 1) });
    const head = registryOf({ "a.ts": legacy(9, 1), "b.ts": legacy(9, 9) });
    const actual = new Map<string, Delta>([
      ["a.ts", [2, 1]],
      ["b.ts", [3, 0]],
    ]);
    assert.deepStrictEqual(
      summarizeRegistryChanges(base, head, actual).map(({ path, kind, detail }) => [
        path,
        kind,
        detail,
      ]),
      [
        ["a.ts", "raised", "+1 -1 -> +2 -1"],
        ["b.ts", "added", "legacy, delta +3 -0"],
      ],
    );
  });

  it("lists a sibling removed from the head", () => {
    const base = registryOf({}, [sibling]);
    const head = registryOf({});
    assert.deepStrictEqual(
      summarizeRegistryChanges(base, head, NO_DELTAS).map(({ path, kind, detail }) => [
        path,
        kind,
        detail,
      ]),
      [["docs/guide.md", "changed", "docs/fork.md (demo): removed"]],
    );
  });

  it("lists every seam of an added entry and omits unchanged or lowered entries", () => {
    const base = registryOf({ "a.ts": legacy(5, 5), "b.ts": legacy(2, 2) });
    const head = registryOf({ "a.ts": legacy(1, 1), "b.ts": legacy(2, 2), "d.ts": twoSeams });
    assert.deepStrictEqual(
      summarizeRegistryChanges(base, head, NO_DELTAS).map(({ path, kind }) => `${path} ${kind}`),
      ["d.ts added", "d.ts new seam", "d.ts new seam"],
    );
  });
});

describe("touchedPaths", () => {
  it("adds paths whose registry entry was added, removed or edited, but not untouched ones", () => {
    const base = registryOf({ "a.ts": legacy(1, 1), "b.ts": legacy(1, 1), "c.ts": legacy(1, 1) });
    const head = registryOf({ "a.ts": legacy(2, 1), "c.ts": legacy(1, 1), "d.ts": legacy(1, 1) });
    const touched = touchedPaths([{ status: "M", path: "docs/x.md" }], base, head);
    assert.deepStrictEqual(
      [...touched.entries()],
      [
        ["docs/x.md", "M"],
        ["a.ts", undefined],
        ["b.ts", undefined],
        ["d.ts", undefined],
      ],
    );
  });
});

describe("isDesignatedSyncPr", () => {
  const rows: ReadonlyArray<
    readonly [string, string | undefined, string | undefined, string | undefined, boolean]
  > = [
    ["verified designation with a passing merge validation", "true", "false", "success", true],
    ["an invalid designation", "true", "true", "success", false],
    ["a failed merge validation", "true", "false", "failure", false],
    ["a skipped merge validation", "true", "false", "skipped", false],
    ["a cancelled merge validation", "true", "false", "cancelled", false],
    ["no sync claim", "false", "false", "success", false],
    ["empty strings", "", "", "", false],
    ["unset variables", undefined, undefined, undefined, false],
  ];
  it.each(rows)("%s", (_name, upstreamSync, designationError, syncMerge, expected) => {
    assert.strictEqual(isDesignatedSyncPr({ upstreamSync, designationError, syncMerge }), expected);
  });

  it("exempts only a run with --head", () => {
    const env = {
      UPSTREAM_SYNC: "true",
      SYNC_DESIGNATION_ERROR: "false",
      SYNC_MERGE_RESULT: "success",
    };
    assert.isTrue(isExemptRun("a".repeat(40), env));
    assert.isFalse(isExemptRun(undefined, env));
  });

  it("takes the local sync tag only for a working-tree run", () => {
    const env = { UPSTREAM_SYNC_FINISH_TAG: "v9.9.9" };
    assert.strictEqual(localSyncTagFromEnv(undefined, env), "v9.9.9");
    assert.isUndefined(localSyncTagFromEnv("a".repeat(40), env));
    assert.isUndefined(localSyncTagFromEnv(undefined, { UPSTREAM_SYNC_FINISH_TAG: "" }));
    assert.isUndefined(localSyncTagFromEnv(undefined, {}));
  });

  it("reads only the three designation variables from the environment", () => {
    assert.deepStrictEqual(
      designationFromEnv({
        UPSTREAM_SYNC: "true",
        SYNC_DESIGNATION_ERROR: "false",
        SYNC_MERGE_RESULT: "success",
        GITHUB_EVENT_PATH: "/event.json",
      }),
      { upstreamSync: "true", designationError: "false", syncMerge: "success" },
    );
  });
});

describe("parseArguments", () => {
  it("defaults the base ref and reads --head and --summary", () => {
    assert.deepStrictEqual(parseArguments([]), {
      baseRef: "origin/main",
      headSha: undefined,
      summaryPath: undefined,
    });
    assert.deepStrictEqual(parseArguments(["abc", "--head", "def", "--summary", "out.md"]), {
      baseRef: "abc",
      headSha: "def",
      summaryPath: "out.md",
    });
  });

  it("rejects unknown flags, extra positionals and flags without a value", () => {
    assert.throws(() => parseArguments(["--bogus"]), /unexpected argument --bogus/);
    assert.throws(() => parseArguments(["a", "b"]), /unexpected argument b/);
    assert.throws(() => parseArguments(["--head"]), /--head needs a value/);
  });
});

const NAME_STATUS_FIXTURE = [
  "A\0docs/fork.md",
  "D\0scripts/old.ts",
  "M\0apps/web/src/main.tsx",
  "R057\0meta/app.xml\0meta/fork-app.xml",
].join("\0");

describe("parseNameStatusZ", () => {
  it("parses NUL-separated records including renames", () => {
    assert.deepStrictEqual(parseNameStatusZ(`${NAME_STATUS_FIXTURE}\0`), [
      { status: "A", path: "docs/fork.md" },
      { status: "D", path: "scripts/old.ts" },
      { status: "M", path: "apps/web/src/main.tsx" },
      { status: "R", path: "meta/fork-app.xml", upstreamPath: "meta/app.xml" },
    ]);
  });

  it("parses a typechange record", () => {
    assert.deepStrictEqual(parseNameStatusZ("T\0scripts/tool.sh\0"), [
      { status: "T", path: "scripts/tool.sh" },
    ]);
  });

  it("rejects copy statuses instead of skipping them", () => {
    assert.throws(
      () => parseNameStatusZ("C075\0meta/app.xml\0meta/fork-app.xml\0"),
      /unsupported git name-status "C075"/,
    );
  });

  it("rejects an unknown status rather than misreading the tokens that follow it", () => {
    assert.throws(
      () => parseNameStatusZ("A\0docs/fork.md\0U\0Makefile\0A\0other.md\0"),
      /unsupported git name-status "U"/,
    );
  });
});

describe("collectChanges", () => {
  it("counts a typechange as a deletion of the path", () => {
    assert.deepStrictEqual(collectChanges("T\0scripts/tool.sh\0"), [
      { status: "D", path: "scripts/tool.sh" },
    ]);
  });

  it("flattens renames and dedupes by path", () => {
    const changes = collectChanges(
      ["R090\0old/name.ts\0new/name.ts", "M\0docs/fork.md", "D\0gone.ts", "A\0docs/fork.md"].join(
        "\0",
      ),
    );
    assert.deepStrictEqual(changes, [
      { status: "D", path: "old/name.ts" },
      { status: "A", path: "new/name.ts" },
      { status: "M", path: "docs/fork.md" },
      { status: "D", path: "gone.ts" },
    ]);
  });
});

describe("renderReport", () => {
  const run: BoundaryRun = {
    base: "a".repeat(40),
    head: "working tree",
    forkPoint: "b".repeat(40),
    upstreamRef: "c".repeat(40),
    mode: "checked",
    zeroDelta: undefined,
    registryChanges: [{ path: "x`y.ts", kind: "raised", detail: "+1 -0 -> +2 -0" }],
    expiredOverrides: [],
    findings: [
      { path: "evil`|\npath.ts", verdict: "UNREGISTERED", detail: "no entry | `x`" },
      { path: "docs/fork.md", verdict: "ALLOW_OWNED", detail: "owned" },
    ],
  };

  it("lists header, registry changes, violations and allowed paths", () => {
    const report = renderReport(run);
    assert.include(report, `base \`${"a".repeat(40)}\``);
    assert.include(report, "mode: checked");
    assert.include(report, "### Registry entries this PR adds, raises or changes (1)");
    assert.include(report, "### Violations (1)");
    assert.include(report, "### Allowed (1)");
    assert.include(report, "<details>");
  });

  it("keeps backticks, pipes and newlines out of table cells", () => {
    const row = renderReport(run)
      .split("\n")
      .find((line) => line.startsWith("| UNREGISTERED"));
    assert.strictEqual(row, "| UNREGISTERED | `evil   path.ts` | `no entry    x ` |");
  });

  it("marks an exempt run and skips the registry summary", () => {
    const report = renderReport({ ...run, mode: "exempt", registryChanges: [], findings: [] });
    assert.include(report, "exempt (designated upstream-sync PR, #50 designation)");
    assert.include(report, "(skipped for a designated sync PR)");
  });

  it("lists expired overrides only when non-empty, including on sync reports", () => {
    assert.notInclude(renderReport(run), "### Expired overrides");
    const report = renderReport({
      ...run,
      mode: "exempt",
      expiredOverrides: [{ path: "a.ts", id: "demo.past", expires: "2026-01-01" }],
    });
    assert.include(report, "### Expired overrides");
    assert.include(report, "- `demo.past` (`a.ts`) expired `2026-01-01`");
  });

  it("lists zero-delta class totals as base to head", () => {
    const base = zeroDeltaTotals(registryOf({ "docs/guide.md": legacy(2, 0) }));
    const head = zeroDeltaTotals(
      registryOf({ "docs/guide.md": legacy(2, 0), "docs/other.md": legacy(1, 0) }),
    );
    const report = renderReport({ ...run, zeroDelta: { base, head } });
    assert.include(report, "### Zero-delta classes (base -> head)");
    assert.include(report, "| docs | 1 -> 2 | +2 -> +3 |");
    assert.include(report, "| i18n | 0 -> 0 | +0 -> +0 |");
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files. Git on Windows cannot
// open os.devNull as a config path, so isolation uses a real empty file.
const emptyGitConfig = NodePath.join(
  NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-env-"))),
  "empty-git-config",
);
NodeFS.writeFileSync(emptyGitConfig, "");
const fixtureConfig = {
  "core.excludesFile": emptyGitConfig,
  // The loosest stat match, so a test can force an index entry to look clean.
  "core.checkStat": "minimal",
  "core.trustctime": "false",
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyGitConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

// An upstream commit, then a fork base on top of it that edits one upstream file
// (a registered seam), deletes another, adds a ++ file, and carries the registry
// that names the upstream commit.
function boundaryFixture(
  registryOverride?: string,
  prefixes: { readonly app?: string; readonly main?: string } = {},
) {
  const upstreamApp = `${prefixes.app ?? ""}${UPSTREAM_APP}`;
  const upstreamMain = `${prefixes.main ?? ""}${UPSTREAM_MAIN}`;
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-fork-boundaries-")),
  );
  const write = (file: string, content: string) => {
    const target = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, content);
  };
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
  const commitAll = (message: string) => {
    git("add", "-A");
    git("-c", "commit.gpgsign=false", "commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  try {
    write("apps/web/src/App.tsx", upstreamApp);
    write("apps/server/src/main.ts", upstreamMain);
    write(TEST_RESIDUAL_PATH, UPSTREAM_TEST);
    write(MIGRATION_REGISTRY_PATH, "export const migrations = [];\n");
    write(UPSTREAM_MIGRATION_PATH, "export const migration = 6;\n");
    write("meta/app.xml", "<app/>\n");
    write("scripts/old.ts", "export const old = 1;\n");
    write("docs/guide.md", "# guide\n");
    git("init");
    const upstreamRef = commitAll("upstream");

    git("rm", "-f", "--quiet", "scripts/old.ts");
    write("apps/web/src/App.tsx", `${prefixes.app ?? ""}${FORK_APP}`);
    write("docs/fork.md", "# fork\n");
    if (registryOverride !== "") {
      write(
        SEAM_REGISTRY_PATH,
        registryOverride ??
          serializeRegistry(
            registryOf(
              { "apps/web/src/App.tsx": appEntry, "scripts/old.ts": legacy(0, 1) },
              [],
              upstreamRef,
            ),
          ),
      );
    }
    commitAll("fork base");
  } catch (error) {
    NodeFS.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    root,
    write,
    git,
    base: git("rev-parse", "HEAD"),
    upstreamRef: git("rev-parse", "HEAD~1"),
    commit: commitAll,
    // Re-parents HEAD as a merge whose second parent is \`parent\`, keeping the
    // index and working tree.
    mergeUpstream(parent: string) {
      const merge = git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-p", parent, "-m", "sync");
      git("reset", "--soft", merge);
    },
    // Rewrites the working-tree registry: `files` entries replace or add keys,
    // a null drops one.
    writeRegistry(
      files: Record<string, RegistryFile | null>,
      options: {
        siblings?: ReadonlyArray<Sibling>;
        upstreamRef?: string;
        identityAllowList?: ReadonlyArray<string>;
      } = {},
    ) {
      const current = JSON.parse(
        NodeFS.readFileSync(NodePath.join(root, SEAM_REGISTRY_PATH), "utf8"),
      ) as SeamRegistry;
      const merged = { ...current.files };
      for (const [path, entry] of Object.entries(files)) {
        if (entry === null) delete merged[path];
        else merged[path] = entry;
      }
      write(
        SEAM_REGISTRY_PATH,
        serializeRegistry({
          ...current,
          upstreamRef: options.upstreamRef ?? current.upstreamRef,
          files: merged,
          siblings: options.siblings ?? current.siblings,
          ...(options.identityAllowList === undefined
            ? {}
            : { identityAllowList: options.identityAllowList }),
        }),
      );
    },
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

const LOCAL_SYNC_TAG = "v9.9.9";

const releaseRef = (tag: string) => `refs/upstream-sync/${tag}`;

// Leaves the fixture mid-merge with a new upstream release, as the sync's prepare does: it
// fetches the release into refs/upstream-sync/<tag> with --no-tags, so no plain tag exists.
// MERGE_HEAD is the release and the working-tree registry names it.
function startLocalSync(project: ReturnType<typeof boundaryFixture>) {
  project.git("checkout", "--quiet", "--detach", project.upstreamRef);
  project.write("docs/guide.md", "# guide v2\n");
  const target = project.commit("upstream v2");
  project.git("update-ref", releaseRef(LOCAL_SYNC_TAG), target);
  project.git("checkout", "--quiet", "--detach", project.base);
  project.git("merge", "--no-commit", "--no-ff", "--quiet", target);
  project.writeRegistry({}, { upstreamRef: target });
  return target;
}

const runCheck = (root: string, baseRef: string, overrides: Partial<CheckOptions> = {}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* checkForkBoundaries(root, {
      baseRef,
      headSha: undefined,
      exempt: false,
      localSyncTag: undefined,
      ...overrides,
    }).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => spawner.spawn(ChildProcess.setEnv(command, env))),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

// Wall-clock it.live: these run real git subprocesses. The fixture is an
// Effect resource so it disposes even when an assertion fails.
const withFixture = (
  registryOverride?: string,
  prefixes: { readonly app?: string; readonly main?: string } = {},
) => Effect.acquireDisposable(Effect.sync(() => boundaryFixture(registryOverride, prefixes)));

const tempDir = (prefix: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix))),
    ),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );

const runOk = (root: string, baseRef: string, overrides: Partial<CheckOptions> = {}) =>
  Effect.gen(function* () {
    const result = yield* runCheck(root, baseRef, overrides);
    assert.isFalse(result.findings.some(isViolation), renderReport(result));
    return result;
  });

const runFail = (root: string, baseRef: string) => runCheck(root, baseRef).pipe(Effect.flip);

const EDITED_MAIN = UPSTREAM_MAIN.replace("main = 1", "main = 2");
const LONG_AGO_SECONDS = 978_307_200;
const MAIN_PATH = "apps/server/src/main.ts";

const mainEntry = (delta: Delta): RegistryFile => ({
  delta,
  seams: [seam("main", MAIN_ANCHOR, fingerprintAt("main.ts", UPSTREAM_MAIN, MAIN_ANCHOR))],
});

const generatedMainSeam: Seam = {
  ...seam("generated", { file: true }, fingerprintOf(UPSTREAM_MAIN)),
  mechanism: "generated",
};

const generatedMainEntry = (delta: Delta): RegistryFile => ({
  delta,
  seams: [generatedMainSeam],
});

const OVERRIDE_ANCHOR: SeamAnchor = {
  node: { symbol: "main", kind: "NumericLiteral", text: "1" },
};
const overrideEntry = (
  lifetime: Partial<Pick<Seam, "issue" | "expires" | "permanent">> = {},
): RegistryFile => ({
  delta: [1, 1],
  seams: [
    {
      ...seam("main", OVERRIDE_ANCHOR, fingerprintAt("main.ts", UPSTREAM_MAIN, OVERRIDE_ANCHOR)),
      mechanism: "override",
      reason: "upstream needs this replacement",
      op: { kind: "replaceNode", with: "2" },
      ...lifetime,
    },
  ],
});

const GROUP_EXPORT_MODULE = "@fixture/upstream";
const GROUP_EXPORT_PATHS = {
  app: "apps/web/src/App.tsx",
  main: MAIN_PATH,
} as const;
const GROUP_EXPORT_SPECIFIERS = { app: "main", main: "other" } as const;
const groupExportStatement = (path: keyof typeof GROUP_EXPORT_PATHS) =>
  `import { ${GROUP_EXPORT_SPECIFIERS[path]} } from "${GROUP_EXPORT_MODULE}";`;
const groupExportAnchor = (path: keyof typeof GROUP_EXPORT_PATHS): SeamAnchor => ({
  import: { from: GROUP_EXPORT_MODULE, specifier: GROUP_EXPORT_SPECIFIERS[path] },
});
const GROUP_EXPORT_UPSTREAM = {
  app: `${groupExportStatement("app")}\n${UPSTREAM_APP}`,
  main: `${groupExportStatement("main")}\n${UPSTREAM_MAIN}`,
};
const GROUP_EXPORT_FORK = {
  app: `${groupExportStatement("app")}\n${FORK_APP}`.replace(GROUP_EXPORT_MODULE, "@fixture/fork"),
  main: GROUP_EXPORT_UPSTREAM.main.replace(GROUP_EXPORT_MODULE, "@fixture/fork"),
};

const groupOverride = (path: keyof typeof GROUP_EXPORT_PATHS, group?: string): Seam => {
  const anchor = groupExportAnchor(path);
  return {
    ...seam(
      path,
      anchor,
      fingerprintAt(GROUP_EXPORT_PATHS[path], GROUP_EXPORT_UPSTREAM[path], anchor),
    ),
    mechanism: "override",
    reason: "the fork wraps this upstream module",
    issue: 184,
    expires: "2027-06-30",
    op: {
      kind: "replaceNode",
      with: groupExportStatement(path).replace(GROUP_EXPORT_MODULE, "@fixture/fork"),
    },
    ...(group === undefined ? {} : { group }),
  };
};

const groupExportEntries = (groups: {
  readonly app?: string;
  readonly main?: string;
}): Record<string, RegistryFile> => ({
  [GROUP_EXPORT_PATHS.app]: {
    delta: [2, 1],
    seams: [...appEntry.seams, groupOverride("app", groups.app)],
  },
  [GROUP_EXPORT_PATHS.main]: { delta: [1, 1], seams: [groupOverride("main", groups.main)] },
});

const moduleImportSeam = (mechanism: Seam["mechanism"], from: string): Seam => ({
  ...seam("module", { import: { from, specifier: "main" } }, WRONG_FINGERPRINT),
  mechanism,
});

const HOOK_OP: SeamOp = { kind: "insertStatement", text: "const hook = 1;", position: "after" };
const SHARED_ANCHOR: SeamAnchor = { node: { symbol: "shared", kind: "NumericLiteral", text: "1" } };

const hookSeam = (op?: SeamOp): Seam => ({
  ...seam("shared", SHARED_ANCHOR, fingerprintAt("main.ts", UPSTREAM_MAIN, SHARED_ANCHOR)),
  ...(op === undefined ? {} : { op }),
});

const replayedMain = replaySeams({
  path: "main.ts",
  base: UPSTREAM_MAIN,
  theirs: UPSTREAM_MAIN,
  seams: [hookSeam(HOOK_OP)],
}).text;

describe("replayIdentityProblems", () => {
  const input = (fork: string, seams: ReadonlyArray<Seam>) => ({
    path: "main.ts",
    upstream: UPSTREAM_MAIN,
    fork,
    seams,
  });

  it("passes a fork that is the replay of upstream", () => {
    assert.isDefined(replayedMain);
    assert.deepStrictEqual(
      replayIdentityProblems(input(replayedMain ?? "", [hookSeam(HOOK_OP)])),
      [],
    );
  });

  it("skips a file whose seam has no op", () => {
    assert.deepStrictEqual(replayIdentityProblems(input(EDITED_MAIN, [hookSeam()])), []);
  });

  it("names the seam that halted", () => {
    const missing = { ...hookSeam(HOOK_OP), anchor: { text: "nowhere" } };
    const [problem] = replayIdentityProblems(input(UPSTREAM_MAIN, [missing]));
    assert.include(problem, "replay identity: demo.shared halted ①:");
  });

  it("names the first line no op produces", () => {
    const [problem] = replayIdentityProblems(
      input(`${replayedMain ?? ""}const extra = 2;\n`, [hookSeam(HOOK_OP)]),
    );
    assert.include(problem, "line 5 is not produced by any op");
    assert.include(problem, "fork `const extra = 2;`");
  });
});

describe("sharedModuleGroupFindings", () => {
  it("ignores a non-override import seam on the same module", () => {
    const findings = sharedModuleGroupFindings(
      registryOf({
        [GROUP_EXPORT_PATHS.app]: {
          delta: [0, 0],
          seams: [moduleImportSeam("override", GROUP_EXPORT_MODULE)],
        },
        [GROUP_EXPORT_PATHS.main]: {
          delta: [0, 0],
          seams: [moduleImportSeam("hook", GROUP_EXPORT_MODULE)],
        },
      }),
    );
    assert.deepStrictEqual(findings, []);
  });

  it("ignores an insertImport override without a consumer specifier", () => {
    const insertImportOverride: Seam = {
      ...seam("app", { import: { from: GROUP_EXPORT_MODULE } }, WRONG_FINGERPRINT),
      mechanism: "override",
      reason: "adds a fork import",
      op: { kind: "insertImport", from: GROUP_EXPORT_MODULE, names: ["added"] },
    };
    const findings = sharedModuleGroupFindings(
      registryOf({
        [GROUP_EXPORT_PATHS.app]: { delta: [0, 0], seams: [insertImportOverride] },
        [GROUP_EXPORT_PATHS.main]: {
          delta: [0, 0],
          seams: [moduleImportSeam("override", GROUP_EXPORT_MODULE)],
        },
      }),
    );
    assert.deepStrictEqual(findings, []);
  });

  it("lets a lone override omit its group", () => {
    const findings = sharedModuleGroupFindings(
      registryOf({
        [GROUP_EXPORT_PATHS.app]: {
          delta: [0, 0],
          seams: [moduleImportSeam("override", GROUP_EXPORT_MODULE)],
        },
      }),
    );
    assert.deepStrictEqual(findings, []);
  });

  it("does not collide relative specifiers from different directories", () => {
    const findings = sharedModuleGroupFindings(
      registryOf({
        [GROUP_EXPORT_PATHS.app]: {
          delta: [0, 0],
          seams: [moduleImportSeam("override", "./upstream.ts")],
        },
        [GROUP_EXPORT_PATHS.main]: {
          delta: [0, 0],
          seams: [moduleImportSeam("override", "./upstream.ts")],
        },
      }),
    );
    assert.deepStrictEqual(findings, []);
  });
});

describe("checkForkBoundaries", () => {
  const withGroupExportFixture = (groups: { readonly app?: string; readonly main?: string }) =>
    Effect.gen(function* () {
      const project = yield* withFixture(undefined, {
        app: `${groupExportStatement("app")}\n`,
        main: `${groupExportStatement("main")}\n`,
      });
      project.write(GROUP_EXPORT_PATHS.app, GROUP_EXPORT_FORK.app);
      project.write(GROUP_EXPORT_PATHS.main, GROUP_EXPORT_FORK.main);
      project.writeRegistry(groupExportEntries(groups));
      return project;
    });

  it.live("allows owned CRUD, registered edits within budget and untracked owned files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write("docs/fork.md", "# fork v2\n");
        project.write("packages/plusplus/new.ts", "export const n = 1;\n");
        const checked = yield* runOk(project.root, project.base);
        assert.strictEqual(checked.base, project.base);
        assert.strictEqual(checked.forkPoint, project.base);
        assert.strictEqual(checked.upstreamRef, project.upstreamRef);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          "docs/fork.md": ["ALLOW_OWNED"],
          "packages/plusplus/new.ts": ["ALLOW_OWNED"],
        });
        project.git("rm", "-f", "--quiet", "docs/fork.md");
        const deleted = yield* runOk(project.root, project.base);
        assert.strictEqual(
          deleted.findings.find((finding) => finding.path === "docs/fork.md")?.verdict,
          "ALLOW_OWNED",
        );
      }),
    ),
  );

  it.live("rule 3: a text-only code anchor fails even without an op", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const anchor: SeamAnchor = { text: "export const main" };
        project.write(MAIN_PATH, EDITED_MAIN);
        project.writeRegistry({
          [MAIN_PATH]: {
            delta: [1, 1],
            seams: [seam("main", anchor, fingerprintAt(MAIN_PATH, UPSTREAM_MAIN, anchor))],
          },
        });
        const checked = yield* runCheck(project.root, project.base);
        const finding = checked.findings.find(({ verdict }) => verdict === "REGISTRY_INVALID");
        assert.strictEqual(finding?.path, SEAM_REGISTRY_PATH);
        assert.include(finding?.detail, "a text-only anchor is not allowed");
        assert.include(finding?.detail, MAIN_PATH);
      }),
    ),
  );

  it.live("rule 1: upstream zero-delta fork lines fail without an exemption", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(GUIDE_PATH, `${UPSTREAM_GUIDE}fork\n`);
        project.writeRegistry({ [GUIDE_PATH]: GUIDE_ENTRY });
        const checked = yield* runCheck(project.root, project.base);
        const finding = checked.findings.find(({ verdict }) => verdict === "ZERO_DELTA_FORK_LINES");
        assert.strictEqual(finding?.path, GUIDE_PATH);
        assert.include(finding?.detail, "docs: recorded delta +1 -0");

        const guideSeam = GUIDE_ENTRY.seams[0]!;
        project.writeRegistry({
          [GUIDE_PATH]: {
            ...GUIDE_ENTRY,
            seams: [
              {
                ...guideSeam,
                mechanism: "override",
                reason: "the fork guide replaces this upstream answer",
                issue: 184,
                expires: "2027-06-30",
              },
            ],
          },
        });
        yield* runOk(project.root, project.base);
      }),
    ),
  );

  it.live("rule 1: a mixed override and hook row is not exempt", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(GUIDE_PATH, `${UPSTREAM_GUIDE}fork\n`);
        const guideSeam = GUIDE_ENTRY.seams[0]!;
        project.writeRegistry({
          [GUIDE_PATH]: {
            ...GUIDE_ENTRY,
            seams: [
              guideSeam,
              {
                ...guideSeam,
                id: "demo.guide-override",
                mechanism: "override",
                reason: "the fork guide replaces this upstream answer",
                issue: 184,
                expires: "2027-06-30",
              },
            ],
          },
        });
        const checked = yield* runCheck(project.root, project.base);
        const finding = checked.findings.find(({ verdict }) => verdict === "ZERO_DELTA_FORK_LINES");
        assert.strictEqual(finding?.path, GUIDE_PATH);
      }),
    ),
  );

  it.live("rule 1: residuals exempt tests only and ignore ++-owned rows", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(GUIDE_PATH, `${UPSTREAM_GUIDE}fork\n`);
        project.write(TEST_RESIDUAL_PATH, `${UPSTREAM_TEST}export const fork = 42;\n`);
        project.writeRegistry({
          [GUIDE_PATH]: {
            delta: [1, 0],
            legacy: true,
            reason: "Platform skip: this upstream example is Windows-specific.",
          },
          [TEST_RESIDUAL_PATH]: {
            delta: [1, 0],
            legacy: true,
            reason: "Platform skip: this upstream test is Windows-specific.",
          },
          "docs/fork.md": { delta: [1, 0], legacy: true },
        });
        const base = project.commit("existing zero-delta residuals");
        project.write("packages/plusplus/new.ts", "export const n = 1;\n");
        const checked = yield* runCheck(project.root, base);
        assert.deepStrictEqual(
          checked.findings
            .filter(({ verdict }) => verdict === "ZERO_DELTA_FORK_LINES")
            .map(({ path }) => path),
          [GUIDE_PATH],
        );
      }),
    ),
  );

  it.live("rule 1: removing an upstream zero-delta row passes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(GUIDE_PATH, `${UPSTREAM_GUIDE}fork\n`);
        project.writeRegistry({ [GUIDE_PATH]: GUIDE_ENTRY });
        const base = project.commit("registered docs delta");
        project.write(GUIDE_PATH, UPSTREAM_GUIDE);
        project.writeRegistry({ [GUIDE_PATH]: null });
        const checked = yield* runOk(project.root, base);
        assert.strictEqual(checked.zeroDelta?.base.docs.files, 1);
        assert.strictEqual(checked.zeroDelta?.head.docs.files, 0);
      }),
    ),
  );

  it.live("rule 1: a designated sync refuses upstream zero-delta fork lines", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.mergeUpstream(project.upstreamRef);
        project.write(GUIDE_PATH, `${UPSTREAM_GUIDE}fork\n`);
        project.writeRegistry({ [GUIDE_PATH]: GUIDE_ENTRY });
        const sync = yield* runCheck(project.root, project.base, { exempt: true });
        const finding = sync.findings.find(({ verdict }) => verdict === "ZERO_DELTA_FORK_LINES");
        assert.strictEqual(finding?.path, GUIDE_PATH);
        assert.strictEqual(sync.zeroDelta?.head.docs.files, 1);
      }),
    ),
  );

  it.live("rule 4: only new or edited overrides need a lifetime", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(MAIN_PATH, EDITED_MAIN);
        project.writeRegistry({ [MAIN_PATH]: overrideEntry() });
        const existingBase = project.commit("existing override without a lifetime");

        project.writeRegistry({
          [MAIN_PATH]: overrideEntry({ issue: 184, expires: "2027-01-01" }),
        });
        project.git("add", SEAM_REGISTRY_PATH);
        const lifetimeTree = project.git("write-tree");
        const lifetimeBase = project.git(
          "commit-tree",
          lifetimeTree,
          "-p",
          "HEAD",
          "-m",
          "base adds override lifetime",
        );
        project.git("reset", "--hard", "--quiet", existingBase);
        const stale = yield* runCheck(project.root, lifetimeBase);
        assert.strictEqual(stale.forkPoint, existingBase);
        assert.deepStrictEqual(
          stale.findings
            .filter(({ verdict }) => verdict === "OVERRIDE_LIFETIME")
            .map(({ detail }) => detail),
          ["the base changed this entry after this branch forked; rebase onto the base"],
        );

        project.write("docs/fork.md", "# fork v2\n");
        yield* runOk(project.root, existingBase);

        project.git("reset", "--hard", "--quiet", project.base);
        project.write(MAIN_PATH, EDITED_MAIN);
        project.writeRegistry({ [MAIN_PATH]: overrideEntry() });
        const missing = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(
          missing.findings
            .filter(({ verdict }) => verdict === "OVERRIDE_LIFETIME")
            .map(({ detail }) => detail),
          ["override demo.main needs issue plus expires or permanent: true"],
        );

        project.writeRegistry({
          [MAIN_PATH]: overrideEntry({ issue: 184, expires: "2027-01-01" }),
        });
        yield* runOk(project.root, project.base);
        project.writeRegistry({ [MAIN_PATH]: overrideEntry({ issue: 184, permanent: true }) });
        yield* runOk(project.root, project.base);

        const permanentBase = project.commit("permanent override");
        project.writeRegistry({ [MAIN_PATH]: overrideEntry({ issue: 184 }) });
        const edited = yield* runCheck(project.root, permanentBase);
        assert.isTrue(edited.findings.some(({ verdict }) => verdict === "OVERRIDE_LIFETIME"));
      }),
    ),
  );

  it.live("rule 5: one upstream module needs one group across different specifiers", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withGroupExportFixture({});
        const missing = yield* runCheck(project.root, project.base);
        const finding = missing.findings.find(({ verdict }) => verdict === "GROUP_SPLIT");
        assert.strictEqual(finding?.path, SEAM_REGISTRY_PATH);
        assert.include(finding?.detail, `${GROUP_EXPORT_MODULE}:`);
        assert.include(finding?.detail, GROUP_EXPORT_PATHS.app);
        assert.include(finding?.detail, GROUP_EXPORT_PATHS.main);
        assert.include(finding?.detail, "demo.app: missing");
        assert.include(finding?.detail, "demo.main: missing");

        project.writeRegistry(groupExportEntries({ app: "app-export", main: "main-export" }));
        const split = yield* runCheck(project.root, project.base);
        const splitFinding = split.findings.find(({ verdict }) => verdict === "GROUP_SPLIT");
        assert.include(splitFinding?.detail, "demo.app: app-export");
        assert.include(splitFinding?.detail, "demo.main: main-export");
      }),
    ),
  );

  it.live("rule 5: consumer overrides with one shared group pass", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withGroupExportFixture({
          app: "shared-export",
          main: "shared-export",
        });
        const checked = yield* runOk(project.root, project.base);
        assert.isFalse(checked.findings.some(({ verdict }) => verdict === "GROUP_SPLIT"));
      }),
    ),
  );

  it.live("rule 5: a designated sync reports split upstream module groups", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withGroupExportFixture({
          app: "app-module",
          main: "main-module",
        });
        project.mergeUpstream(project.upstreamRef);
        const sync = yield* runCheck(project.root, project.base, { exempt: true });
        const finding = sync.findings.find(({ verdict }) => verdict === "GROUP_SPLIT");
        assert.include(finding?.detail, "demo.app: app-module");
        assert.include(finding?.detail, "demo.main: main-module");
      }),
    ),
  );

  it.live("check 1: an upstream edit needs a registry entry, read from the head registry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write("apps/server/src/main.ts", EDITED_MAIN);
        const unregistered = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(unregistered.findings), {
          "apps/server/src/main.ts": ["UNREGISTERED"],
        });

        // A PR may not add a legacy entry: it cannot satisfy the guard.
        project.writeRegistry({ [MAIN_PATH]: legacy(1, 1) });
        const legacyEntry = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(legacyEntry.findings), {
          [MAIN_PATH]: ["LEGACY_ADDED"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });

        // The PR carries a seams entry in its own registry and the edit passes.
        project.writeRegistry({ [MAIN_PATH]: generatedMainEntry([1, 1]) });
        const registered = yield* runOk(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(registered.findings), {
          [MAIN_PATH]: ["ALLOW_REGISTERED"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });
        assert.deepStrictEqual(registered.registryChanges, [
          { path: MAIN_PATH, kind: "added", detail: "seams, delta +1 -1" },
          { path: MAIN_PATH, kind: "new seam", detail: "demo.generated (generated)" },
        ]);
      }),
    ),
  );

  it.live("check 1: sees a same-size edit whose stat matches the index entry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const mainPath = NodePath.join(project.root, "apps/server/src/main.ts");
        // An entry older than any index file never counts as racy, so only a
        // rehash can see the edit; pinned mtimes make that independent of timing.
        NodeFS.utimesSync(mainPath, LONG_AGO_SECONDS, LONG_AGO_SECONDS);
        project.git("update-index", "--refresh");
        project.write("apps/server/src/main.ts", EDITED_MAIN);
        NodeFS.utimesSync(mainPath, LONG_AGO_SECONDS, LONG_AGO_SECONDS);
        assert.strictEqual(project.git("diff-files", "--name-only"), "");

        const checked = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          "apps/server/src/main.ts": ["UNREGISTERED"],
        });
      }),
    ),
  );

  it.live("check 1: a restored upstream file must lose its entry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write("apps/web/src/App.tsx", UPSTREAM_APP);
        const stale = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(stale.findings), {
          "apps/web/src/App.tsx": ["STALE_ENTRY", "REPLAY_MISMATCH"],
        });
        project.writeRegistry({ "apps/web/src/App.tsx": null });
        const removed = yield* runOk(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(removed.findings), {
          "apps/web/src/App.tsx": ["ALLOW_UPSTREAM_EQUAL"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live("check 2 and 5: growth beyond the recorded delta fails until the head raises it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(
          "apps/web/src/App.tsx",
          FORK_APP.replace("return first;", "return first;\n  // x"),
        );
        const commentAnchor: SeamAnchor = {
          node: { symbol: "App", kind: "ReturnStatement", text: "return first;" },
        };
        const commentEntry: RegistryFile = {
          ...appEntry,
          delta: [2, 0],
          seams: [
            ...appEntry.seams,
            {
              ...seam(
                "comment",
                commentAnchor,
                fingerprintAt("App.tsx", UPSTREAM_APP, commentAnchor),
              ),
              op: { kind: "insertStatement", text: "// x", position: "after" },
            },
          ],
        };
        project.writeRegistry({
          "apps/web/src/App.tsx": { ...commentEntry, delta: [1, 0] },
        });
        const exceeded = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(exceeded.findings), {
          "apps/web/src/App.tsx": ["DELTA_EXCEEDED"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });
        assert.include(exceeded.findings[0]?.detail, "+2 -0");

        // Over-raising leaves slack later edits could grow into unlisted.
        project.writeRegistry({ "apps/web/src/App.tsx": { ...commentEntry, delta: [5, 0] } });
        const overRaised = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(overRaised.findings), {
          "apps/web/src/App.tsx": ["DELTA_MISMATCH"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });

        project.writeRegistry({ "apps/web/src/App.tsx": commentEntry });
        const raised = yield* runOk(project.root, project.base);
        assert.deepStrictEqual(raised.registryChanges, [
          { path: "apps/web/src/App.tsx", kind: "raised", detail: "+1 -0 -> +2 -0" },
          { path: "apps/web/src/App.tsx", kind: "new seam", detail: "demo.comment (hook)" },
        ]);
      }),
    ),
  );

  it.live("check 2: a legacy entry may retire by conversion or by restoring upstream", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const converted = yield* withFixture();
        const oldText = "export const old = 1;\n";
        const oldAnchor: SeamAnchor = {
          node: { symbol: "old", kind: "VariableStatement", text: "export const old = 1;" },
        };
        converted.writeRegistry({
          "scripts/old.ts": {
            delta: [0, 1],
            seams: [
              {
                ...seam("old", oldAnchor, fingerprintAt("old.ts", oldText, oldAnchor)),
                op: { kind: "replaceNode", with: "" },
              },
            ],
          },
        });
        const conversion = yield* runOk(converted.root, converted.base);
        assert.deepStrictEqual(verdictsByPath(conversion.findings), {
          "scripts/old.ts": ["ALLOW_REGISTERED"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });

        const restored = yield* withFixture();
        restored.writeRegistry({ "apps/web/src/App.tsx": legacy(1, 0) });
        const legacyBase = restored.commit("base with a legacy App entry");
        restored.write("apps/web/src/App.tsx", UPSTREAM_APP);
        restored.writeRegistry({ "apps/web/src/App.tsx": null });
        const removal = yield* runOk(restored.root, legacyBase);
        assert.deepStrictEqual(verdictsByPath(removal.findings), {
          "apps/web/src/App.tsx": ["ALLOW_UPSTREAM_EQUAL"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live("check 3: deleting or renaming an upstream file fails, deleting a ++ file does not", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.git("rm", "-f", "--quiet", "apps/server/src/main.ts", "docs/fork.md");
        const deleted = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(deleted.findings), {
          "apps/server/src/main.ts": ["UPSTREAM_DELETED", "UNREGISTERED"],
          "docs/fork.md": ["ALLOW_OWNED"],
        });

        project.git("reset", "--hard", "--quiet", "HEAD");
        project.git("mv", "apps/server/src/main.ts", "apps/server/src/moved.ts");
        const renamed = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(renamed.findings), {
          "apps/server/src/main.ts": ["UPSTREAM_DELETED", "UNREGISTERED"],
          "apps/server/src/moved.ts": ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live("check 3: a typechange of an upstream file fails as a deletion", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const target = NodeChildProcess.execFileSync("git", ["hash-object", "-w", "--stdin"], {
          cwd: project.root,
          encoding: "utf8",
          env,
          input: "elsewhere",
        }).trim();
        project.git("update-index", "--cacheinfo", `120000,${target},${MAIN_PATH}`);
        project.git("commit", "--quiet", "-m", "typechange");
        const headSha = project.git("rev-parse", "HEAD");
        const checked = yield* runCheck(project.root, project.base, { headSha });
        assert.include(verdictsByPath(checked.findings)[MAIN_PATH] ?? [], "UPSTREAM_DELETED");
      }),
    ),
  );

  it.live("check 8: a registry entry for Migrations.ts fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(MIGRATION_REGISTRY_PATH, "export const migrations = [1];\n");
        project.writeRegistry({ [MIGRATION_REGISTRY_PATH]: legacy(1, 0) });
        const base = project.commit("register migration fork");
        const checked = yield* runCheck(project.root, base);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          [MIGRATION_REGISTRY_PATH]: ["MIGRATION_FORK"],
        });
      }),
    ),
  );

  it.live("check 8: renaming an applied migration fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(APPLIED_MIGRATION_PATH, "export const migration = 1;\n");
        const base = project.commit("apply migration");
        project.git(
          "mv",
          APPLIED_MIGRATION_PATH,
          "apps/server/src/persistence/Migrations/001_renamed.ts",
        );
        const checked = yield* runCheck(project.root, base);
        assert.include(
          verdictsByPath(checked.findings)[APPLIED_MIGRATION_PATH] ?? [],
          "MIGRATION_FORK",
        );
      }),
    ),
  );

  it.live("check 8: deleting an applied migration fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(APPLIED_MIGRATION_PATH, "export const migration = 1;\n");
        const base = project.commit("apply migration");
        project.git("rm", "--quiet", APPLIED_MIGRATION_PATH);
        const checked = yield* runCheck(project.root, base);
        assert.include(
          verdictsByPath(checked.findings)[APPLIED_MIGRATION_PATH] ?? [],
          "MIGRATION_FORK",
        );
      }),
    ),
  );

  it.live("check 8: deleting a migration test does not fail", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(MIGRATION_TEST_PATH, "export const test = 1;\n");
        const base = project.commit("add migration test");
        project.git("rm", "--quiet", MIGRATION_TEST_PATH);
        const checked = yield* runOk(project.root, base);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          [MIGRATION_TEST_PATH]: ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live("check 8: adding a migration does not fail", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(APPLIED_MIGRATION_PATH, "export const migration = 1;\n");
        const checked = yield* runOk(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          [APPLIED_MIGRATION_PATH]: ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live("check 2: a sync run rejects growth in the legacy count", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.mergeUpstream(project.upstreamRef);
        project.git("rm", "-f", "--quiet", MAIN_PATH);
        project.writeRegistry({ [MAIN_PATH]: legacy(0, 3) });
        const checked = yield* runCheck(project.root, project.base, { exempt: true });
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          [SEAM_REGISTRY_PATH]: ["LEGACY_GREW"],
        });
        assert.strictEqual(
          checked.findings[0]?.detail,
          "legacy entries 1 -> 2: the legacy count may only fall",
        );
      }),
    ),
  );

  it.live("check 8: a sync run rejects a Migrations.ts registry entry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.mergeUpstream(project.upstreamRef);
        project.write(MIGRATION_REGISTRY_PATH, "export const migrations = [1];\n");
        project.writeRegistry({ [MIGRATION_REGISTRY_PATH]: legacy(1, 1) });
        const checked = yield* runCheck(project.root, project.base, { exempt: true });
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          [MIGRATION_REGISTRY_PATH]: ["MIGRATION_FORK"],
          [SEAM_REGISTRY_PATH]: ["LEGACY_GREW"],
        });
      }),
    ),
  );

  it.live("check 8: a sync run allows a migration upstream deleted", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const branch = project.git("branch", "--show-current");
        project.git("checkout", "--quiet", project.upstreamRef);
        project.git("rm", "--quiet", UPSTREAM_MIGRATION_PATH);
        const upstreamRef = project.commit("upstream deletes migration");
        project.git("checkout", "--quiet", branch);
        project.mergeUpstream(upstreamRef);
        project.writeRegistry({}, { upstreamRef });
        project.git("rm", "--quiet", UPSTREAM_MIGRATION_PATH);
        const checked = yield* runCheck(project.root, project.base, { exempt: true });
        assert.deepStrictEqual(checked.findings, []);
      }),
    ),
  );

  it.live("check 4: touched entries must anchor at upstreamRef with the upstream fingerprint", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write("apps/server/src/main.ts", EDITED_MAIN);
        project.writeRegistry({
          "apps/server/src/main.ts": {
            delta: [1, 1],
            seams: [
              seam("stale", MAIN_ANCHOR, WRONG_FINGERPRINT),
              seam("missing", { symbol: "nowhere" }, WRONG_FINGERPRINT),
              seam(
                "ambiguous",
                { node: { symbol: "$file", kind: "NumericLiteral", text: "1" } },
                WRONG_FINGERPRINT,
              ),
            ],
          },
        });
        const broken = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(broken.findings)["apps/server/src/main.ts"], [
          "REPLAY_MISSING",
          "REPLAY_MISSING",
          "REPLAY_MISSING",
          "ANCHOR_BROKEN",
          "ANCHOR_BROKEN",
          "ANCHOR_BROKEN",
        ]);

        project.writeRegistry({
          "apps/server/src/main.ts": generatedMainEntry([1, 1]),
        });
        yield* runOk(project.root, project.base);

        // A head-authored fingerprint that does not match upstream never passes.
        const sibling: Sibling = {
          feature: "demo",
          upstream: "docs/guide.md",
          plusplus: "docs/fork.md",
          fingerprint: WRONG_FINGERPRINT,
        };
        project.writeRegistry({}, { siblings: [sibling] });
        const badSibling = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(badSibling.findings)["docs/guide.md"], [
          "ANCHOR_BROKEN",
        ]);
        project.writeRegistry(
          {},
          { siblings: [{ ...sibling, fingerprint: fingerprintOf("# guide\n") }] },
        );
        const goodSibling = yield* runOk(project.root, project.base);
        assert.isTrue(goodSibling.registryChanges.some(({ kind }) => kind === "new sibling"));
      }),
    ),
  );

  it.live("check 4: a fork line no op covers fails replay identity", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const opSeam = hookSeam(HOOK_OP);
        const forkText = replayedMain ?? "";
        project.write(MAIN_PATH, forkText);
        project.writeRegistry({ [MAIN_PATH]: { delta: [1, 0], seams: [opSeam] } });
        yield* runOk(project.root, project.base);

        project.write(MAIN_PATH, `${forkText}const extra = 2;\n`);
        project.writeRegistry({ [MAIN_PATH]: { delta: [2, 0], seams: [opSeam] } });
        const mismatch = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(mismatch.findings), {
          [MAIN_PATH]: ["REPLAY_MISMATCH"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live("check 4: an unchanged op'd seam does not hide a new seam's replay mismatch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const existing = hookSeam(HOOK_OP);
        project.write(MAIN_PATH, replayedMain ?? "");
        project.writeRegistry({ [MAIN_PATH]: { delta: [1, 0], seams: [existing] } });
        const base = project.commit("existing op'd seam");
        const anchor: SeamAnchor = {
          node: { symbol: "main", kind: "NumericLiteral", text: "1" },
        };
        const added: Seam = {
          ...seam("added", anchor, fingerprintAt("main.ts", UPSTREAM_MAIN, anchor)),
          op: { kind: "insertStatement", text: "const added = 2;", position: "after" },
        };
        project.writeRegistry({ [MAIN_PATH]: { delta: [1, 0], seams: [existing, added] } });
        const checked = yield* runCheck(project.root, base);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          [MAIN_PATH]: ["REPLAY_MISMATCH"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live("check 4: an op-less generated seam does not suppress replay of other seams", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const existing = hookSeam(HOOK_OP);
        project.write(MAIN_PATH, replayedMain ?? "");
        project.writeRegistry({ [MAIN_PATH]: { delta: [1, 0], seams: [existing] } });
        const base = project.commit("existing op'd seam");
        project.write(MAIN_PATH, `${replayedMain ?? ""}const extra = 2;\n`);
        project.writeRegistry({
          [MAIN_PATH]: {
            delta: [2, 0],
            seams: [existing, generatedMainSeam],
          },
        });
        const checked = yield* runCheck(project.root, base);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          [MAIN_PATH]: ["REPLAY_MISMATCH"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live("check 4: adding an op-less non-generated seam fails replay identity", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(MAIN_PATH, EDITED_MAIN);
        project.writeRegistry({ [MAIN_PATH]: mainEntry([1, 1]) });
        const checked = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          [MAIN_PATH]: ["REPLAY_MISSING"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });
        assert.strictEqual(
          checked.findings[0]?.detail,
          `demo.main (${MAIN_PATH}): a non-generated seam needs an op`,
        );
      }),
    ),
  );

  it.live("check 4: editing an op-less seam without adding an op fails replay identity", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(MAIN_PATH, EDITED_MAIN);
        project.writeRegistry({ [MAIN_PATH]: mainEntry([1, 1]) });
        const base = project.commit("existing op-less seam");
        const existing = seam(
          "main",
          MAIN_ANCHOR,
          fingerprintAt("main.ts", UPSTREAM_MAIN, MAIN_ANCHOR),
        );
        project.writeRegistry({
          [MAIN_PATH]: { delta: [1, 1], seams: [{ ...existing, reason: "edited review text" }] },
        });
        const checked = yield* runCheck(project.root, base);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          [MAIN_PATH]: ["REPLAY_MISSING"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live("check 4: adding a generated seam without an op passes replay identity", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(MAIN_PATH, EDITED_MAIN);
        project.writeRegistry({ [MAIN_PATH]: generatedMainEntry([1, 1]) });
        const checked = yield* runOk(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          [MAIN_PATH]: ["ALLOW_REGISTERED"],
          [SEAM_REGISTRY_PATH]: ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live("check 4: the head registry rejects an unchanged non-generated op-less seam", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(MAIN_PATH, EDITED_MAIN);
        project.writeRegistry({ [MAIN_PATH]: mainEntry([1, 1]) });
        const base = project.commit("existing op-less seam");
        const checked = yield* runCheck(project.root, base);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          [MAIN_PATH]: ["REPLAY_MISSING"],
        });
        assert.strictEqual(
          checked.findings[0]?.detail,
          `demo.main (${MAIN_PATH}): a non-generated seam needs an op`,
        );
      }),
    ),
  );

  it.live("check 4: an untouched entry with a stale fingerprint is not evaluated", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.writeRegistry({
          "apps/web/src/App.tsx": {
            ...appEntry,
            seams: [{ ...appEntry.seams[0]!, fingerprint: WRONG_FINGERPRINT }],
          },
        });
        const staleBase = project.commit("stale fingerprint in the base registry");
        project.write("docs/fork.md", "# fork v2\n");
        const checked = yield* runOk(project.root, staleBase);
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          "docs/fork.md": ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live("check 0: a head registry that moves upstreamRef is rejected", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.writeRegistry({}, { upstreamRef: project.base });
        const moved = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(moved.findings), {
          [SEAM_REGISTRY_PATH]: ["UPSTREAM_REF_MOVED"],
        });
      }),
    ),
  );

  it.live("check 0: a base that moved upstreamRef after the fork tells the author to rebase", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const branch = project.git("branch", "--show-current");
        project.git("checkout", "--quiet", "-b", "base-moved");
        project.writeRegistry({}, { upstreamRef: "b".repeat(40) });
        const movedBase = project.commit("base moves upstreamRef");
        project.git("checkout", "--quiet", branch);
        const moved = yield* runCheck(project.root, movedBase);
        assert.deepStrictEqual(verdictsByPath(moved.findings), {
          [SEAM_REGISTRY_PATH]: ["UPSTREAM_REF_MOVED"],
        });
        assert.include(moved.findings[0]?.detail, "rebase onto the base");
      }),
    ),
  );

  it.live("fails closed on a missing or invalid head registry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(SEAM_REGISTRY_PATH, "{oops");
        const invalid = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(invalid.findings), {
          [SEAM_REGISTRY_PATH]: ["REGISTRY_INVALID"],
        });
        project.git("rm", "-f", "--quiet", SEAM_REGISTRY_PATH);
        const missing = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(missing.findings), {
          [SEAM_REGISTRY_PATH]: ["REGISTRY_INVALID"],
        });
      }),
    ),
  );

  it.live("exempts only a designated sync run, which keeps the whole-registry check", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.mergeUpstream(project.upstreamRef);
        // A consistent registry that deletes an upstream file: check 3 would fail it.
        project.git("rm", "-f", "--quiet", "apps/server/src/main.ts");
        project.writeRegistry({
          "apps/server/src/main.ts": {
            ...overrideEntry({ issue: 184, expires: "2000-01-01" }),
            delta: [0, 3],
          },
        });
        const checked = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(checked.findings)["apps/server/src/main.ts"], [
          "UPSTREAM_DELETED",
        ]);
        const exempt = yield* runCheck(project.root, project.base, { exempt: true });
        assert.strictEqual(exempt.mode, "exempt");
        assert.deepStrictEqual(exempt.findings, []);
        assert.deepStrictEqual(exempt.expiredOverrides, [
          { path: MAIN_PATH, id: "demo.main", expires: "2000-01-01" },
        ]);

        project.writeRegistry({ "apps/server/src/main.ts": mainEntry([1, 3]) });
        const mismatched = yield* runCheck(project.root, project.base, { exempt: true });
        assert.deepStrictEqual(verdictsByPath(mismatched.findings), {
          [SEAM_REGISTRY_PATH]: ["SYNC_REGISTRY_INCONSISTENT"],
        });
        assert.include(mismatched.findings[0]?.detail, "apps/server/src/main.ts");
        assert.include(mismatched.findings[0]?.detail, "+1 -3");
        assert.include(mismatched.findings[0]?.detail, "+0 -3");

        // An unregistered edit fails as an inconsistent registry, not as check 1.
        project.git("reset", "--hard", "--quiet", "HEAD");
        project.write("apps/server/src/main.ts", EDITED_MAIN);
        const inconsistent = yield* runCheck(project.root, project.base, { exempt: true });
        assert.deepStrictEqual(verdictsByPath(inconsistent.findings), {
          [SEAM_REGISTRY_PATH]: ["SYNC_REGISTRY_INCONSISTENT"],
        });
        assert.include(inconsistent.findings[0]?.detail, "apps/server/src/main.ts");
      }),
    ),
  );

  it.live("exempts only a merge whose second parent is the registry's upstreamRef", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const notMerge = yield* runCheck(project.root, project.base, { exempt: true });
        assert.deepStrictEqual(verdictsByPath(notMerge.findings), {
          [SEAM_REGISTRY_PATH]: ["SYNC_REGISTRY_INCONSISTENT"],
        });
        assert.include(notMerge.findings[0]?.detail, "not a merge commit");

        const stray = project.git("commit-tree", "HEAD^{tree}", "-m", "stray");
        project.mergeUpstream(stray);
        const wrongParent = yield* runCheck(project.root, project.base, { exempt: true });
        assert.include(wrongParent.findings[0]?.detail, "not the merge's upstream parent");

        project.git("reset", "--soft", project.base);
        project.mergeUpstream(project.upstreamRef);
        const merged = yield* runCheck(project.root, project.base, { exempt: true });
        assert.deepStrictEqual(merged.findings, []);
      }),
    ),
  );

  it.live("a local sync accepts only the move to its own MERGE_HEAD tag", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const target = startLocalSync(project);
        const unflagged = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(unflagged.findings), {
          [SEAM_REGISTRY_PATH]: ["UPSTREAM_REF_MOVED"],
        });

        const synced = yield* runCheck(project.root, project.base, {
          localSyncTag: LOCAL_SYNC_TAG,
        });
        assert.strictEqual(synced.mode, "local-sync");
        assert.deepStrictEqual(synced.findings, []);
        assert.include(
          renderReport(synced),
          `local sync of \`${LOCAL_SYNC_TAG}\` (MERGE_HEAD ${target})`,
        );

        project.git("update-ref", releaseRef("v0.0.1"), project.upstreamRef);
        const otherTag = yield* runCheck(project.root, project.base, { localSyncTag: "v0.0.1" });
        assert.strictEqual(otherTag.mode, "checked");
        assert.deepStrictEqual(verdictsByPath(otherTag.findings), {
          [SEAM_REGISTRY_PATH]: ["UPSTREAM_REF_MOVED"],
        });
        assert.include(otherTag.findings[0]?.detail, "local sync of v0.0.1 refused");

        const missingTag = yield* runCheck(project.root, project.base, { localSyncTag: "v8.8.8" });
        assert.strictEqual(missingTag.mode, "checked");

        const elsewhere = project.git("commit-tree", "HEAD^{tree}", "-m", "elsewhere");
        project.writeRegistry({}, { upstreamRef: elsewhere });
        const otherRef = yield* runCheck(project.root, project.base, {
          localSyncTag: LOCAL_SYNC_TAG,
        });
        assert.strictEqual(otherRef.mode, "checked");
        assert.deepStrictEqual(verdictsByPath(otherRef.findings), {
          [SEAM_REGISTRY_PATH]: ["UPSTREAM_REF_MOVED"],
        });
      }),
    ),
  );

  it.live("a plain tag of the release name never designates a local sync", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const target = startLocalSync(project);
        project.git("tag", LOCAL_SYNC_TAG, target);
        project.git("update-ref", "-d", releaseRef(LOCAL_SYNC_TAG));
        const forged = yield* runCheck(project.root, project.base, {
          localSyncTag: LOCAL_SYNC_TAG,
        });
        assert.strictEqual(forged.mode, "checked");
        assert.deepStrictEqual(verdictsByPath(forged.findings), {
          [SEAM_REGISTRY_PATH]: ["UPSTREAM_REF_MOVED"],
        });
        assert.include(forged.findings[0]?.detail, "unresolved");
      }),
    ),
  );

  it.live("a local sync needs exactly one MERGE_HEAD entry", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        startLocalSync(project);
        const mergeHeadPath = NodePath.join(
          project.root,
          project.git("rev-parse", "--git-path", "MERGE_HEAD"),
        );
        NodeFS.appendFileSync(mergeHeadPath, `${project.upstreamRef}\n`);
        const octopus = yield* runCheck(project.root, project.base, {
          localSyncTag: LOCAL_SYNC_TAG,
        });
        assert.strictEqual(octopus.mode, "checked");

        NodeFS.rmSync(mergeHeadPath);
        const noMerge = yield* runCheck(project.root, project.base, {
          localSyncTag: LOCAL_SYNC_TAG,
        });
        assert.strictEqual(noMerge.mode, "checked");
        assert.include(noMerge.findings[0]?.detail, "refused");
      }),
    ),
  );

  it.live("a local sync still reports sync-branch violations", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        startLocalSync(project);
        project.write("apps/server/src/main.ts", EDITED_MAIN);
        const synced = yield* runCheck(project.root, project.base, {
          localSyncTag: LOCAL_SYNC_TAG,
        });
        assert.strictEqual(synced.mode, "local-sync");
        assert.deepStrictEqual(verdictsByPath(synced.findings), {
          [SEAM_REGISTRY_PATH]: ["SYNC_REGISTRY_INCONSISTENT"],
        });
      }),
    ),
  );

  it.live("a --head run never takes the local sync branch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        startLocalSync(project);
        const head = project.commit("sync commit");
        const committed = yield* runCheck(project.root, project.base, {
          headSha: head,
          localSyncTag: LOCAL_SYNC_TAG,
        });
        assert.strictEqual(committed.mode, "checked");
      }),
    ),
  );

  it.live("ignores an upstream-sync label, title and branch in the event payload", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        const payload = NodePath.join(
          project.root,
          "..",
          `event-${NodePath.basename(project.root)}.json`,
        );
        NodeFS.writeFileSync(
          payload,
          JSON.stringify({
            pull_request: {
              title: "upstream-sync",
              labels: [{ name: "upstream-sync" }],
              head: { ref: "sync/upstream-v9.9.9" },
            },
          }),
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(payload, { force: true })),
        );
        const designation = designationFromEnv({
          GITHUB_EVENT_PATH: payload,
          UPSTREAM_SYNC: "true",
          SYNC_DESIGNATION_ERROR: "true",
        });
        assert.isFalse(isDesignatedSyncPr(designation));
        project.write("apps/server/src/main.ts", EDITED_MAIN);
        const checked = yield* runCheck(project.root, project.base, {
          exempt: isDesignatedSyncPr(designation),
        });
        assert.deepStrictEqual(verdictsByPath(checked.findings), {
          "apps/server/src/main.ts": ["UNREGISTERED"],
        });
      }),
    ),
  );

  it.live("with --head, judges the commit and ignores a dirty working tree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write("docs/fork.md", "# fork v2\n");
        const headSha = project.commit("head: owned edit");
        project.write("apps/server/src/main.ts", EDITED_MAIN);
        const pinned = yield* runOk(project.root, project.base, { headSha });
        assert.strictEqual(pinned.head, headSha);
        assert.deepStrictEqual(verdictsByPath(pinned.findings), {
          "docs/fork.md": ["ALLOW_OWNED"],
        });
        const dirty = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(dirty.findings), {
          "apps/server/src/main.ts": ["UNREGISTERED"],
          "docs/fork.md": ["ALLOW_OWNED"],
        });
        const badHead = yield* runCheck(project.root, project.base, { headSha: "abc123" }).pipe(
          Effect.flip,
        );
        assert.include(badHead, "--head must be a full 40-hex commit sha");
      }),
    ),
  );

  it.live("diffs a stacked branch against its immediate parent only", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write("apps/server/src/main.ts", EDITED_MAIN);
        const middle = project.commit("middle: unregistered edit");
        project.write("docs/fork.md", "# fork v2\n");
        project.commit("head: owned edit");
        const againstMiddle = yield* runOk(project.root, middle);
        assert.strictEqual(againstMiddle.forkPoint, middle);
        assert.deepStrictEqual(verdictsByPath(againstMiddle.findings), {
          "docs/fork.md": ["ALLOW_OWNED"],
        });
        const againstBase = yield* runCheck(project.root, project.base);
        assert.deepStrictEqual(verdictsByPath(againstBase.findings), {
          "apps/server/src/main.ts": ["UNREGISTERED"],
          "docs/fork.md": ["ALLOW_OWNED"],
        });
      }),
    ),
  );

  it.live(
    "fails closed on a missing, malformed, or invalid base registry and unresolvable refs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const missing = yield* withFixture("");
          const missingError = yield* runFail(missing.root, missing.base);
          assert.isTrue(missingError.includes("cannot read the trusted policy"), missingError);

          const malformed = yield* withFixture("{oops");
          const malformedError = yield* runFail(malformed.root, malformed.base);
          assert.isTrue(malformedError.includes("is not valid"), malformedError);

          const unsorted = registryOf({
            "meta/app.xml": legacy(1, 1),
            "apps/web/src/App.tsx": legacy(3, 0),
          });
          const invalid = yield* withFixture(JSON.stringify(unsorted));
          const invalidError = yield* runFail(invalid.root, invalid.base);
          assert.isTrue(
            invalidError.includes("files keys must be unique and sorted"),
            invalidError,
          );

          const unknownUpstream = yield* withFixture(
            JSON.stringify(registryOf({}, [], "0".repeat(40))),
          );
          const upstreamError = yield* runFail(unknownUpstream.root, unknownUpstream.base);
          assert.isTrue(upstreamError.includes("cannot list the tree of"), upstreamError);

          const project = yield* withFixture();
          const refError = yield* runFail(project.root, "no-such-ref");
          assert.isTrue(refError.includes("cannot resolve base ref no-such-ref"), refError);

          const empty = yield* tempDir("t3-not-a-repo-");
          const repoError = yield* runFail(empty, "HEAD");
          assert.isTrue(repoError.includes("cannot resolve base ref HEAD"), repoError);
        }),
      ),
  );
});

describe("checkForkBoundaries identity scan", () => {
  const LEAK_PATH = "docs/upstream-link.md";
  // Split so this test file does not itself need an identityAllowList entry.
  const UPSTREAM_OWNER = "pingdotgg";
  const LEAK_TEXT = `Releases live at https://github.com/${UPSTREAM_OWNER}/t3code\n`;

  it.live("check 6: a changed file inlining the upstream repository is a violation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(LEAK_PATH, LEAK_TEXT);
        const leaked = yield* runCheck(project.root, project.base);
        const finding = leaked.findings.find(({ verdict }) => verdict === "IDENTITY_UPSTREAM");
        assert.strictEqual(finding?.path, LEAK_PATH);
        assert.isTrue(isViolation(finding!));
        assert.include(finding?.detail, "[upstream-repository]");

        project.writeRegistry({}, { identityAllowList: [LEAK_PATH] });
        yield* runOk(project.root, project.base);
      }),
    ),
  );

  it.live("check 6: a designated sync PR is scanned and its allow-list growth reported", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.writeRegistry({}, { identityAllowList: ["docs/a.md"] });
        const listedBase = project.commit("allow-list");
        project.mergeUpstream(project.upstreamRef);
        project.write(LEAK_PATH, LEAK_TEXT);
        project.writeRegistry({}, { identityAllowList: ["docs/a.md", "docs/b.md"] });
        const sync = yield* runCheck(project.root, listedBase, { exempt: true });
        assert.strictEqual(sync.mode, "exempt");
        const identity = sync.findings.filter(({ verdict }) => verdict.startsWith("IDENTITY_"));
        assert.deepStrictEqual(
          identity.map(({ path, verdict }) => [path, verdict]),
          [[LEAK_PATH, "IDENTITY_UPSTREAM"]],
        );
        assert.isTrue(identity.every(isViolation));
        assert.deepStrictEqual(
          sync.registryChanges.map(({ path, kind }) => [path, kind]),
          [["docs/b.md", "allow-list"]],
        );
      }),
    ),
  );

  it.live("check 6: an added identityAllowList entry is reported, a removed one is free", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.writeRegistry({}, { identityAllowList: ["docs/a.md", "docs/b.md"] });
        const listedBase = project.commit("allow-list");

        project.writeRegistry({}, { identityAllowList: ["docs/a.md", "docs/b.md", "docs/c.md"] });
        const added = yield* runCheck(project.root, listedBase);
        assert.deepStrictEqual(
          added.registryChanges.map(({ path, kind }) => [path, kind]),
          [["docs/c.md", "allow-list"]],
        );
        assert.isFalse(added.findings.some(isViolation));

        project.writeRegistry({}, { identityAllowList: ["docs/a.md"] });
        yield* runOk(project.root, listedBase);
      }),
    ),
  );

  it.live("check 6: removing an allow-list entry whose file still has the hit is a violation", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(LEAK_PATH, LEAK_TEXT);
        project.writeRegistry({}, { identityAllowList: [LEAK_PATH] });
        const listedBase = project.commit("allowed leak");

        project.writeRegistry({}, { identityAllowList: ["docs/a.md"] });
        const removed = yield* runCheck(project.root, listedBase);
        const finding = removed.findings.find(({ verdict }) => verdict === "IDENTITY_UPSTREAM");
        assert.strictEqual(finding?.path, LEAK_PATH);
        assert.isTrue(isViolation(finding!));
      }),
    ),
  );

  it.live(
    "check 6: the base without an allow-list is the bootstrap, so nothing counts as added",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const project = yield* withFixture();
          project.writeRegistry({}, { identityAllowList: ["docs/a.md"] });
          yield* runOk(project.root, project.base);
        }),
      ),
  );
});

describe("facadeBypassFindings", () => {
  const UPSTREAM_PATHS = new Set([
    "apps/web/src/App.tsx",
    "apps/web/src/lib/store.ts",
    "apps/web/src/hooks/index.ts",
    "apps/web/src/legacy.ts",
  ]);
  const HEAD_PATHS = new Set([
    ...UPSTREAM_PATHS,
    "apps/web/src/plusplus/facade.ts",
    "apps/web/src/plusplus/facade.chat.ts",
    "apps/web/src/plusplus/feature.ts",
    "apps/web/src/plusplus/other.ts",
  ]);
  const FEATURE_PATH = "apps/web/src/plusplus/feature.ts";

  const bypassesIn = (path: string, text: string) =>
    facadeBypassFindings({
      lines: text.split("\n").map((line, index) => ({ path, line: index + 1, text: line })),
      headPaths: HEAD_PATHS,
      upstreamPaths: UPSTREAM_PATHS,
    });

  it("flags a relative import of an upstream-owned file", () => {
    const [finding, ...rest] = bypassesIn(FEATURE_PATH, 'import { App } from "../App";');
    assert.deepStrictEqual(rest, []);
    assert.strictEqual(finding?.verdict, "FACADE_BYPASS");
    assert.isTrue(isViolation(finding!));
    assert.strictEqual(finding?.path, FEATURE_PATH);
    assert.strictEqual(
      finding?.detail,
      'line 1 imports "../App" (upstream-owned apps/web/src/App.tsx); import it through apps/web/src/plusplus/facade.ts or facade.<area>.ts',
    );
  });

  it("flags a ~/ import and reports its line", () => {
    const [finding] = bypassesIn(
      FEATURE_PATH,
      'const a = 1;\nimport { store } from "~/lib/store";',
    );
    assert.include(finding?.detail, 'line 2 imports "~/lib/store"');
    assert.include(finding?.detail, "apps/web/src/lib/store.ts");
  });

  it("flags side-effect, dynamic, re-export and multi-line closing imports", () => {
    const findings = bypassesIn(
      FEATURE_PATH,
      [
        'import "../legacy";',
        'const lazy = () => import("../legacy");',
        'export * from "../legacy";',
        "import {",
        "  a,",
        '} from "../legacy";',
      ].join("\n"),
    );
    assert.deepStrictEqual(
      findings.map(({ detail }) => detail.split(" ")[1]),
      ["1", "2", "3", "6"],
    );
  });

  it("flags a wrapped dynamic import and require()", () => {
    const wrapped = bypassesIn(
      FEATURE_PATH,
      'const lazy = () =>\n  import(\n    "../legacy"\n  );',
    );
    assert.deepStrictEqual(
      wrapped.map(({ detail }) => detail.split(" ")[1]),
      ["3"],
    );
    assert.strictEqual(bypassesIn(FEATURE_PATH, 'const a = require("../legacy");').length, 1);
    assert.strictEqual(
      bypassesIn(FEATURE_PATH, 'const a = require(\n  "../legacy",\n);').length,
      1,
    );
  });

  it("allows an import through the facade", () => {
    assert.deepStrictEqual(bypassesIn(FEATURE_PATH, 'import { App } from "./facade";'), []);
    assert.deepStrictEqual(
      bypassesIn(FEATURE_PATH, 'import { App } from "~/plusplus/facade";'),
      [],
    );
  });

  it("allows an import through an area facade", () => {
    assert.deepStrictEqual(bypassesIn(FEATURE_PATH, 'import { Chat } from "./facade.chat";'), []);
  });

  it("lets an area facade import upstream internals", () => {
    assert.deepStrictEqual(
      bypassesIn("apps/web/src/plusplus/facade.chat.ts", 'export { App } from "../App";'),
      [],
    );
  });

  it("does not exempt facade lookalikes", () => {
    for (const path of [
      "apps/web/src/plusplus/facade.chat.helpers.ts",
      "apps/web/src/plusplus/facadeX.ts",
      "apps/web/src/plusplus/x/src/plusplus/facade.y.ts",
    ]) {
      assert.strictEqual(bypassesIn(path, 'import { store } from "~/lib/store";').length, 1);
    }
  });

  it("lets the facade import upstream internals", () => {
    assert.deepStrictEqual(
      bypassesIn("apps/web/src/plusplus/facade.ts", 'export { App } from "../App";'),
      [],
    );
  });

  it("allows an owned file importing an owned file", () => {
    assert.deepStrictEqual(bypassesIn(FEATURE_PATH, 'import { other } from "./other";'), []);
  });

  it("ignores upstream-owned importers", () => {
    assert.deepStrictEqual(
      bypassesIn("apps/web/src/App.tsx", 'import { s } from "./lib/store";'),
      [],
    );
  });

  it("ignores test files", () => {
    const text = 'import { App } from "../../App";';
    for (const path of [
      "apps/web/src/plusplus/feature.test.ts",
      "apps/web/src/plusplus/feature.browser.tsx",
      "apps/web/src/plusplus/__tests__/feature.ts",
      "apps/web/src/plusplus/test/feature.ts",
      "apps/server/src/testUtils/gitConfig.setup.ts",
      "apps/web/src/testUtils/helper.ts",
    ]) {
      assert.deepStrictEqual(bypassesIn(path, text), [], path);
    }
  });

  it("ignores package names, unresolved paths, comments and non-source files", () => {
    assert.deepStrictEqual(bypassesIn(FEATURE_PATH, 'import { x } from "effect/Effect";'), []);
    assert.deepStrictEqual(bypassesIn(FEATURE_PATH, 'import { x } from "@t3tools/shared/a";'), []);
    assert.deepStrictEqual(bypassesIn(FEATURE_PATH, 'import { x } from "../missing";'), []);
    assert.deepStrictEqual(bypassesIn(FEATURE_PATH, '// import { x } from "../App";'), []);
    assert.deepStrictEqual(bypassesIn("apps/web/src/plusplus/data.json", 'from "../App"'), []);
    assert.deepStrictEqual(bypassesIn("scripts/tool.ts", 'import { x } from "../App";'), []);
  });

  it("resolves .js specifiers to .ts and directories to index files", () => {
    assert.strictEqual(bypassesIn(FEATURE_PATH, 'import { s } from "../lib/store.js";').length, 1);
    assert.strictEqual(bypassesIn(FEATURE_PATH, 'import { s } from "../hooks";').length, 1);
    assert.include(
      bypassesIn(FEATURE_PATH, 'import { s } from "../hooks";')[0]?.detail,
      "apps/web/src/hooks/index.ts",
    );
  });

  it("ignores a resolved path outside the importer's workspace src", () => {
    const outside = new Set(["apps/web/package.json", "apps/web/src/App.tsx"]);
    const findings = facadeBypassFindings({
      lines: [{ path: FEATURE_PATH, line: 1, text: 'import pkg from "../../package.json";' }],
      headPaths: outside,
      upstreamPaths: outside,
    });
    assert.deepStrictEqual(findings, []);
  });

  it("prefers an owned file that shadows an upstream one", () => {
    const findings = facadeBypassFindings({
      lines: [{ path: FEATURE_PATH, line: 1, text: 'import { a } from "./other";' }],
      headPaths: HEAD_PATHS,
      upstreamPaths: new Set([...UPSTREAM_PATHS, "apps/web/src/plusplus/other.tsx"]),
    });
    assert.deepStrictEqual(findings, []);
  });
});

describe("facadeBypassFindings shadowing", () => {
  it("resolves against the head tree before testing ownership", () => {
    const findings = facadeBypassFindings({
      lines: [{ path: "apps/web/src/plusplus/f.ts", line: 1, text: 'import { x } from "../x";' }],
      headPaths: new Set(["apps/web/src/x.tsx", "apps/web/src/plusplus/f.ts"]),
      upstreamPaths: new Set(["apps/web/src/x.ts"]),
    });
    assert.deepStrictEqual(findings, []);
  });
});

describe("git grep plumbing", () => {
  it("parseGrepHit strips the tree prefix and splits the -z record", () => {
    assert.deepStrictEqual(
      parseGrepHit('abc123:apps/web/src/a.ts\x007\x00import x from "./b";', "abc123"),
      [{ path: "apps/web/src/a.ts", line: 7, text: 'import x from "./b";' }],
    );
  });

  it("parseGrepHit keeps NUL bytes inside the text and drops short records", () => {
    const [hit] = parseGrepHit("t:a.ts\x001\x00x\x00y", "t");
    assert.strictEqual(hit?.text, "x\x00y");
    assert.deepStrictEqual(parseGrepHit("t:a.ts", "t"), []);
  });

  it("treats only exit code 1 as no match", () => {
    assert.isTrue(isGrepNoMatch("fork-boundaries: git grep -n exited with code 1: "));
    assert.isFalse(
      isGrepNoMatch("fork-boundaries: git grep -n exited with code 128: fatal: bad object"),
    );
    assert.isFalse(isGrepNoMatch("fork-boundaries: git grep exited with code 10: "));
  });
});

describe("checkForkBoundaries facade imports", () => {
  const FEATURE_PATH = "apps/web/src/plusplus/feature.ts";
  const FACADE_PATH = "apps/web/src/plusplus/facade.ts";

  const bypassesOf = (run: BoundaryRun) =>
    run.findings.filter(({ verdict }) => verdict === "FACADE_BYPASS");

  it.live("check 7: a new ++ file importing an upstream module directly fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.write(FEATURE_PATH, 'import { App } from "../App";\nexport const x = App;\n');
        const direct = yield* runCheck(project.root, project.base);
        const [finding] = bypassesOf(direct);
        assert.strictEqual(finding?.path, FEATURE_PATH);
        assert.isTrue(isViolation(finding!));
        assert.include(finding?.detail, "apps/web/src/App.tsx");
        assert.include(renderReport(direct), "FACADE_BYPASS");

        project.write(FACADE_PATH, 'export { App } from "../App";\n');
        project.write(FEATURE_PATH, 'import { App } from "./facade";\nexport const x = App;\n');
        yield* runOk(project.root, project.base);
      }),
    ),
  );

  it.live("check 7: a designated sync PR runs it too", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* withFixture();
        project.mergeUpstream(project.upstreamRef);
        project.write(FEATURE_PATH, 'import { App } from "~/App";\nexport const x = App;\n');
        const sync = yield* runCheck(project.root, project.base, { exempt: true });
        assert.strictEqual(sync.mode, "exempt");
        assert.strictEqual(bypassesOf(sync)[0]?.path, FEATURE_PATH);
      }),
    ),
  );
});
