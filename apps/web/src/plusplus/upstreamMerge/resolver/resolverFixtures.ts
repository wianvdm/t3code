/* oxlint-disable t3code/no-untranslated-copy -- Fake server-authored merge content stays English. */
import { ProjectId } from "@t3tools/contracts";
import type {
  ChangeDecision,
  Decision,
  Item,
  ItemContent,
  ItemKind,
  Run,
  Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";

const TIME = "2026-12-27T08:00:00.000Z";
const LARGE_LINE_COUNT = 5_000;
const MANY_CHANGE_COUNT = 20;
const largeUpstream = Array.from(
  { length: LARGE_LINE_COUNT },
  (_, index) => `export const upstreamLine${index + 1} = ${index + 1};`,
);
const largeOurs = Array.from(
  { length: LARGE_LINE_COUNT },
  (_, index) => `export const forkLine${index + 1} = ${index + 1};`,
);
const KINDS: ReadonlyArray<ItemKind> = [
  "both-changed",
  "needs-place",
  "upstream-deleted",
  "fork-test",
  "generated",
];
const AREAS = ["Application", "Tests", "Generated"] as const;

type ItemOverrides = Partial<Omit<Item, "path" | "kind" | "title" | "revision">> & {
  readonly path?: string;
  readonly kind?: ItemKind;
  readonly title?: string;
  readonly revision?: number;
};

function makeItem(path: string, kind: ItemKind, overrides: ItemOverrides = {}): Item {
  return {
    path,
    kind,
    area: "Application",
    title: `Settle ${path.split("/").at(-1)}`,
    summary: "Upstream and the fork changed this example in different ways.",
    inputs: { base: `base:${path}`, ours: `ours:${path}`, theirs: `theirs:${path}` },
    changes: [{ id: "change-1", label: "Update the exported value", line: 3 }],
    revision: 1,
    ...overrides,
  };
}

function makeContent(
  path: string,
  overrides: Partial<Omit<ItemContent, "path">> = {},
): ItemContent {
  return {
    path,
    changes: [
      {
        id: "change-1",
        label: "Update the exported value",
        line: 3,
        before: ["const enabled = true;"],
        base: ["export const value = 'base';"],
        upstream: ["export const value = 'upstream';"],
        ours: ["export const value = 'fork';"],
        after: ["export default value;"],
      },
    ],
    result: null,
    binary: false,
    tooLarge: false,
    ...overrides,
  };
}

const manyChangeItems = Array.from({ length: MANY_CHANGE_COUNT }, (_, index) => ({
  id: `change-${index + 1}`,
  label: `Update handler ${index + 1}`,
  line: index * 4 + 3,
}));

const manyChangeContent = manyChangeItems.map((change, index) => ({
  ...change,
  before: [`function handler${index + 1}() {`],
  base: [`  return base${index + 1};`],
  upstream: [`  return upstream${index + 1};`],
  ours: [`  return fork${index + 1};`],
  after: ["}"],
}));

export const decideItems: Item[] = [
  makeItem("src/feature.ts", "both-changed", {
    area: "Application",
    title: "Choose the feature defaults",
    changes: [
      { id: "change-1", label: "Change the retry default", line: 3 },
      { id: "change-2", label: "Rename the status label", line: 12 },
    ],
  }),
  makeItem("src/rewritten.ts", "needs-place", {
    title: "Place the fork's retry guard",
    summary: "Upstream rewrote the surrounding function around the fork's guard.",
  }),
  makeItem("src/removed.ts", "upstream-deleted", {
    title: "Keep or remove the legacy server",
    inputs: { base: "base:removed", ours: "ours:removed", theirs: null },
    decision: {
      by: "you",
      choice: "ours",
      result: "result:removed",
      at: TIME,
      skipped: { whole: true, labels: ["Remove the legacy server"] },
    },
  }),
  makeItem("test/feature.test.ts", "fork-test", {
    area: "Tests",
    title: "Re-apply the deliberate test expectation",
  }),
  makeItem("test/removed.test.ts", "fork-test", {
    area: "Tests",
    title: "Move the fork's test edit",
    upstreamDeleted: true,
    inputs: { base: "base:removed-test", ours: "ours:removed-test", theirs: null },
  }),
  makeItem("src/generated/schema.ts", "generated", {
    area: "Generated",
    title: "Rebuild the generated schema",
    canRebuild: true,
    assigned: "ai",
  }),
  makeItem("src/generated/manual.ts", "generated", {
    area: "Generated",
    title: "Merge the checked-in generated client",
    canRebuild: false,
    changes: [],
  }),
  makeItem("src/no-excerpt.ts", "needs-place", {
    title: "Place a fork edit without an excerpt",
    changes: [],
    assigned: "you",
  }),
  makeItem("assets/logo.png", "both-changed", {
    area: "Application",
    title: "Choose the binary logo",
    changes: [],
  }),
  makeItem("assets/large.txt", "both-changed", {
    area: "Application",
    title: "Choose the oversized fixture",
    changes: [],
  }),
  makeItem("src/generated/large.ts", "both-changed", {
    area: "Generated",
    title: "Resolve the five-thousand-line generated module",
  }),
  makeItem("src/many-changes.ts", "both-changed", {
    title: "Resolve twenty handler changes",
    changes: manyChangeItems,
  }),
  makeItem("src/ai.ts", "both-changed", {
    title: "AI selected the upstream API",
    decision: {
      by: "ai",
      choice: "upstream",
      result: "result:ai",
      at: TIME,
    },
  }),
  makeItem("src/rule.ts", "both-changed", {
    title: "A rule replayed this file",
    decision: { by: "rule", choice: "upstream", result: "result:rule", at: TIME },
  }),
];

const contents: Readonly<Record<string, ItemContent>> = {
  "src/feature.ts": makeContent("src/feature.ts", {
    changes: [
      {
        id: "change-1",
        label: "Change the retry default",
        line: 3,
        before: ["export interface Options {"],
        base: ["  retries: 1;"],
        upstream: ["  retries: 3;"],
        ours: ["  retries: 2;"],
        after: ["}", "", "export const status = {"],
      },
      {
        id: "change-2",
        label: "Rename the status label",
        line: 12,
        before: ["export const status = {"],
        base: ["  ready: 'Ready',"],
        upstream: ["  ready: 'Available',"],
        ours: ["  ready: 'Ready to sync',"],
        after: ["};"],
      },
    ],
  }),
  "src/rewritten.ts": makeContent("src/rewritten.ts", {
    changes: [
      {
        id: "change-1",
        label: "Place the retry guard",
        line: 8,
        before: ["export async function load() {"],
        base: ["  return request();"],
        upstream: ["  const response = await request();", "  return response.data;"],
        ours: ["  if (!canRequest()) return null;", "  return request();"],
        after: ["}"],
      },
    ],
  }),
  "src/removed.ts": makeContent("src/removed.ts", {
    changes: [
      {
        id: "change-1",
        label: "Remove the legacy server",
        line: 1,
        before: [],
        base: ["export const server = createServer();"],
        upstream: [],
        ours: ["export const server = createServer({ fork: true });"],
        after: [],
      },
    ],
    result: "export const server = createServer({ fork: true });\n",
  }),
  "test/feature.test.ts": makeContent("test/feature.test.ts", {
    changes: [
      {
        id: "change-1",
        label: "Keep the fork's test expectation",
        line: 5,
        before: ["it('loads the feature', () => {"],
        base: ["  expect(load()).toBe('base');"],
        upstream: ["  expect(load()).toBe('upstream');"],
        ours: ["  expect(load()).toBe('fork fixture');"],
        after: ["});"],
      },
    ],
  }),
  "test/removed.test.ts": makeContent("test/removed.test.ts", {
    changes: [
      {
        id: "change-1",
        label: "Upstream removed the test file",
        line: 1,
        before: [],
        base: ["expect(status()).toBe('base');"],
        upstream: [],
        ours: ["expect(status()).toBe('fork fixture');"],
        after: [],
      },
    ],
  }),
  "src/generated/schema.ts": makeContent("src/generated/schema.ts", {
    result: "export const generatedSchema = { version: 2 };\n",
  }),
  "src/generated/manual.ts": makeContent("src/generated/manual.ts", {
    changes: [],
    result: "export const generatedClient = createClient('fork');\n",
  }),
  "src/no-excerpt.ts": makeContent("src/no-excerpt.ts", {
    changes: [],
    result: "export const placedByFork = true;\n",
  }),
  "assets/logo.png": makeContent("assets/logo.png", { changes: [], binary: true }),
  "assets/large.txt": makeContent("assets/large.txt", { changes: [], tooLarge: true }),
  "src/generated/large.ts": makeContent("src/generated/large.ts", {
    changes: [
      {
        id: "change-1",
        label: "Regenerate five thousand lines",
        line: 1,
        before: [],
        base: [],
        upstream: largeUpstream,
        ours: largeOurs,
        after: [],
      },
    ],
    result: `${largeOurs.join("\n")}\n`,
  }),
  "src/many-changes.ts": makeContent("src/many-changes.ts", { changes: manyChangeContent }),
  "src/ai.ts": makeContent("src/ai.ts", {
    result: "export const value = 'upstream';\nexport default value;\n",
  }),
  "src/rule.ts": makeContent("src/rule.ts", {
    result: "export const value = 'upstream';\nexport default value;\n",
  }),
};

export function contentFor(path: string): ItemContent {
  return contents[path] ?? makeContent(path);
}

export function manyItems(count: number): Item[] {
  return Array.from({ length: count }, (_, index) => {
    const kind = KINDS[index % KINDS.length] ?? "both-changed";
    const path = `src/generated/many-${index + 1}.ts`;
    const base = makeItem(path, kind, {
      area: AREAS[index % AREAS.length] ?? "Application",
      title: `Merge item ${index + 1}`,
      ...(kind === "generated" ? { canRebuild: index % 2 === 0 } : {}),
    });
    switch (index % 6) {
      case 1:
        return { ...base, assigned: "ai" as const };
      case 2:
        return {
          ...base,
          decision: {
            by: "you" as const,
            choice: "ours" as const,
            result: `result:${path}`,
            at: TIME,
          },
        };
      case 3:
        return {
          ...base,
          decision: {
            by: "ai" as const,
            choice: "upstream" as const,
            result: `result:${path}`,
            at: TIME,
          },
        };
      case 4:
        return { ...base, assigned: "you" as const };
      case 5:
        return {
          ...base,
          decision: {
            by: "rule" as const,
            choice: "upstream" as const,
            result: `result:${path}`,
            at: TIME,
          },
        };
      default:
        return base;
    }
  });
}

export function makeDecideRun(overrides: Partial<Run> = {}): Run {
  return {
    version: 2,
    revision: 1,
    runId: "run-decide",
    projectId: ProjectId.make("project-1"),
    tag: "v9.9.0",
    previousTag: "v9.8.0",
    forkCheckoutPath: "/work/app",
    worktreePath: "/work/app-sync-v9.9.0",
    branch: "sync/upstream-v9.9.0",
    pins: { baseSha: "sha-base", upstreamSha: "sha-upstream", mergeBaseSha: "sha-merge-base" },
    step: "decide",
    status: "waiting",
    startedAt: TIME,
    stepStartedAt: TIME,
    updatedAt: TIME,
    files: 12,
    estimate: 5,
    items: decideItems,
    checks: { state: "not-run", results: [] },
    facts: {
      "no-conflicts": { state: "no" },
      "checks-pass": { state: "unknown" },
      "merge-commit": { state: "unknown" },
      "branch-pushed": { state: "unknown" },
      "pr-open": { state: "unknown" },
      "ci-green": { state: "unknown" },
      "tag-in-main": { state: "unknown" },
    },
    activity: [],
    ...overrides,
  };
}

export function decideSnapshot(run: Run): Snapshot {
  return {
    _tag: "snapshot",
    access: "allowed",
    release: { state: "none", attention: "quiet", skipped: [] },
    run,
    unreadable: [],
  };
}

type ResultSegment =
  | { readonly lines: string[] }
  | {
      readonly change: {
        readonly base: string[];
        readonly upstream: string[];
        readonly ours: string[];
      };
      readonly decision: ChangeDecision | null;
    };

const exampleChange = {
  base: ["b"],
  upstream: ["X"],
  ours: ["Y"],
};

function example(
  decision: ChangeDecision | null,
  fork = "a\nY\nc\n",
): {
  readonly fork: string;
  readonly segments: ReadonlyArray<ResultSegment>;
} {
  return {
    fork,
    segments: [{ lines: ["a"] }, { change: exampleChange, decision }, { lines: ["c"] }],
  };
}

/** The saved choice of each change; no `choice` means the change is undecided. */
type SavedChanges = ReadonlyArray<{
  readonly id: string;
  readonly choice?: ChangeDecision["choice"];
}>;

export const TAKE_BACK_CASES: ReadonlyArray<{
  readonly name: string;
  readonly before: NonNullable<Item["decision"]> & { readonly changes: SavedChanges };
  readonly sent: Decision;
  readonly expected: {
    readonly decided: boolean;
    readonly draft: string | null;
    readonly changes: SavedChanges;
  };
}> = [
  {
    name: "edit completed whole-file text",
    before: { by: "you", choice: "custom", result: "sha-file-before", at: TIME, changes: [] },
    sent: { text: "export const merged = 'draft';", complete: false },
    expected: { decided: false, draft: "export const merged = 'draft';", changes: [] },
  },
  {
    name: "empty a decided change",
    before: {
      by: "you",
      choice: "ours",
      result: "sha-change-before",
      at: TIME,
      changes: [{ id: "change-1", choice: "ours" }],
    },
    sent: { changes: [{ id: "change-1", choice: "custom" }] },
    expected: { decided: false, draft: null, changes: [{ id: "change-1" }] },
  },
  {
    name: "empty one of two decided changes",
    before: {
      by: "you",
      choice: "custom",
      result: "sha-two-before",
      at: TIME,
      changes: [
        { id: "change-1", choice: "ours" },
        { id: "change-2", choice: "upstream" },
      ],
    },
    sent: { changes: [{ id: "change-1", choice: "custom" }] },
    expected: {
      decided: false,
      draft: null,
      changes: [{ id: "change-1" }, { id: "change-2", choice: "upstream" }],
    },
  },
  {
    name: "confirm empty text after emptying a change",
    before: {
      by: "you",
      choice: "ours",
      result: "sha-change-before",
      at: TIME,
      changes: [{ id: "change-1", choice: "ours" }],
    },
    sent: { changes: [{ id: "change-1", choice: "custom", text: "" }] },
    expected: { decided: true, draft: null, changes: [{ id: "change-1", choice: "custom" }] },
  },
  {
    name: "complete whole-file text again",
    before: { by: "you", choice: "custom", result: "sha-file-before", at: TIME, changes: [] },
    sent: { text: "export const merged = 'complete';", complete: true },
    expected: { decided: true, draft: null, changes: [] },
  },
];

/** What the server makes of the changes it is sent: the item's choice, and no mark for AI. */
export const DECISION_CASES: ReadonlyArray<{
  readonly name: string;
  readonly before: { readonly assigned: "ai" | null; readonly changes: SavedChanges };
  readonly sent: Decision;
  readonly expected: {
    readonly choice: NonNullable<Item["decision"]>["choice"];
    readonly assigned: "ai" | null;
    readonly changes: SavedChanges;
  };
}> = [
  everyChange("ours"),
  everyChange("upstream"),
  everyChange("both"),
  {
    name: "mixed choices are custom",
    before: { assigned: null, changes: [{ id: "change-1" }, { id: "change-2" }] },
    sent: {
      changes: [
        { id: "change-1", choice: "ours" },
        { id: "change-2", choice: "upstream" },
      ],
    },
    expected: {
      choice: "custom",
      assigned: null,
      changes: [
        { id: "change-1", choice: "ours" },
        { id: "change-2", choice: "upstream" },
      ],
    },
  },
  {
    name: "a decision removes the mark for AI",
    before: { assigned: "ai", changes: [{ id: "change-1" }, { id: "change-2" }] },
    sent: {
      changes: [
        { id: "change-1", choice: "ours" },
        { id: "change-2", choice: "ours" },
      ],
    },
    expected: {
      choice: "ours",
      assigned: null,
      changes: [
        { id: "change-1", choice: "ours" },
        { id: "change-2", choice: "ours" },
      ],
    },
  },
];

function everyChange(choice: "upstream" | "ours" | "both") {
  const changes = [
    { id: "change-1", choice },
    { id: "change-2", choice },
  ];
  return {
    name: `every change sent as ${choice}`,
    before: { assigned: null, changes: [{ id: "change-1" }, { id: "change-2" }] },
    sent: { changes },
    expected: { choice, assigned: null, changes },
  };
}

export const RESULT_CASES: ReadonlyArray<{
  readonly name: string;
  readonly fork: string;
  readonly segments: ReadonlyArray<ResultSegment>;
  readonly expected: string | null;
}> = [
  { name: "upstream", ...example({ id: "change", choice: "upstream" }), expected: "a\nX\nc\n" },
  { name: "ours", ...example({ id: "change", choice: "ours" }), expected: "a\nY\nc\n" },
  { name: "both", ...example({ id: "change", choice: "both" }), expected: "a\nX\nY\nc\n" },
  {
    name: "only the upstream line ticked",
    ...example({ id: "change", choice: "custom", upstreamLines: [1], oursLines: [] }),
    expected: "a\nX\nc\n",
  },
  {
    name: "nothing ticked",
    ...example({ id: "change", choice: "custom", upstreamLines: [], oursLines: [] }),
    expected: null,
  },
  {
    name: "CRLF fork file and LF upstream line",
    ...example({ id: "change", choice: "upstream" }, "a\r\nY\r\nc\r\n"),
    expected: "a\r\nX\r\nc\r\n",
  },
  {
    name: "fork file without final newline",
    ...example({ id: "change", choice: "ours" }, "a\nY\nc"),
    expected: "a\nY\nc",
  },
  {
    name: "empty custom text is decided and empty",
    ...example({ id: "change", choice: "custom", text: "" }),
    expected: "a\nc\n",
  },
  {
    name: "custom without text or ticked lines is undecided",
    ...example({ id: "change", choice: "custom" }),
    expected: null,
  },
  // One trailing newline of typed text is not a line of its own.
  {
    name: "typed text on an LF fork file",
    ...example({ id: "change", choice: "custom", text: "P\nQ\n" }),
    expected: "a\nP\nQ\nc\n",
  },
  {
    name: "typed text on a CRLF fork file",
    ...example({ id: "change", choice: "custom", text: "P\nQ\n" }, "a\r\nY\r\nc\r\n"),
    expected: "a\r\nP\r\nQ\r\nc\r\n",
  },
  {
    name: "ticks on both sides, upstream's lines first",
    fork: "a\nY1\nY2\nc\n",
    segments: [
      { lines: ["a"] },
      {
        change: { base: ["b"], upstream: ["X1", "X2"], ours: ["Y1", "Y2"] },
        decision: { id: "change", choice: "custom", upstreamLines: [2], oursLines: [1] },
      },
      { lines: ["c"] },
    ],
    expected: "a\nX2\nY1\nc\n",
  },
  {
    name: "two changes with an empty side",
    fork: "fork-start\nmiddle\n",
    segments: [
      {
        change: { base: ["start"], upstream: [], ours: ["fork-start"] },
        decision: { id: "first", choice: "both" },
      },
      { lines: ["middle"] },
      {
        change: { base: ["end"], upstream: ["upstream-end"], ours: [] },
        decision: { id: "second", choice: "both" },
      },
    ],
    expected: "fork-start\nmiddle\nupstream-end\n",
  },
  {
    name: "whole-file custom empty text",
    fork: "a\nY\nc\n",
    segments: [
      {
        change: { base: ["a", "b", "c"], upstream: ["a", "X", "c"], ours: ["a", "Y", "c"] },
        decision: { id: "whole", choice: "custom", text: "" },
      },
    ],
    expected: "",
  },
];

type WholeChoiceName = "upstream" | "ours" | "both" | "reapply" | "rebuild";

/**
 * What the server saves for every whole choice, computed with its own functions (decisions.ts and
 * mergeResult.ts), so the page is held to them without importing server code.
 */
export const WHOLE_CHOICE_CASES: ReadonlyArray<{
  readonly name: string;
  readonly item: Partial<Item> & Pick<Item, "kind">;
  readonly changes: ReadonlyArray<ItemContent["changes"][number]>;
  /** The server's merged file: its lines between the changes, null where a change goes. */
  readonly context: ReadonlyArray<ReadonlyArray<string> | null>;
  readonly allowed: ReadonlyArray<WholeChoiceName>;
  readonly saves: ReadonlyArray<{
    readonly choice: Exclude<WholeChoiceName, "rebuild">;
    /** Null where the file is removed. */
    readonly file: string | null;
    readonly lines: ReadonlyArray<ReadonlyArray<string>>;
  }>;
}> = [
  {
    name: "both sides changed one line",
    item: {
      kind: "both-changed",
    },
    changes: [
      {
        id: "d70b52e0e3ee6b12",
        label: "up",
        line: 2,
        before: ["keep"],
        base: ["base"],
        upstream: ["up"],
        ours: ["fork"],
        after: [],
      },
    ],
    context: [["keep"], null],
    allowed: ["upstream", "ours", "both"],
    saves: [
      {
        choice: "upstream",
        file: "keep\nup\n",
        lines: [["up"]],
      },
      {
        choice: "ours",
        file: "keep\nfork\n",
        lines: [["fork"]],
      },
      {
        choice: "both",
        file: "keep\nup\nfork\n",
        lines: [["up", "fork"]],
      },
    ],
  },
  {
    name: "changes on separate lines",
    item: {
      kind: "both-changed",
    },
    changes: [
      {
        id: "ad88ce11ae1c3dd5",
        label: "fork one",
        line: 2,
        before: ["head"],
        base: ["one"],
        upstream: ["one"],
        ours: ["fork one"],
        after: ["mid"],
      },
      {
        id: "581ec606abe11782",
        label: "up two",
        line: 4,
        before: ["mid"],
        base: ["two"],
        upstream: ["up two"],
        ours: ["two"],
        after: ["tail"],
      },
    ],
    context: [["head"], null, ["mid"], null, ["tail"]],
    allowed: ["upstream", "ours", "both"],
    saves: [
      {
        choice: "upstream",
        file: "head\none\nmid\nup two\ntail\n",
        lines: [["one"], ["up two"]],
      },
      {
        choice: "ours",
        file: "head\nfork one\nmid\ntwo\ntail\n",
        lines: [["fork one"], ["two"]],
      },
      {
        choice: "both",
        file: "head\none\nfork one\nmid\nup two\ntwo\ntail\n",
        lines: [
          ["one", "fork one"],
          ["up two", "two"],
        ],
      },
    ],
  },
  {
    name: "a file your fork removed",
    item: {
      kind: "both-changed",
    },
    changes: [
      {
        id: "29e2282cf587fa2f",
        label: "Your fork removed this file",
        line: 1,
        before: [],
        base: ["old"],
        upstream: ["new"],
        ours: [],
        after: [],
      },
    ],
    context: [null],
    allowed: ["upstream", "ours", "both"],
    saves: [
      {
        choice: "upstream",
        file: "new\n",
        lines: [["new"]],
      },
      {
        choice: "ours",
        file: null,
        lines: [[]],
      },
      {
        choice: "both",
        file: "new\n",
        lines: [["new"]],
      },
    ],
  },
  {
    name: "a file upstream added",
    item: {
      kind: "both-changed",
    },
    changes: [
      {
        id: "5cfdf9866e8300ac",
        label: "Upstream added this file",
        line: 1,
        before: [],
        base: [],
        upstream: ["new"],
        ours: [],
        after: [],
      },
    ],
    context: [null],
    allowed: ["upstream", "ours", "both"],
    saves: [
      {
        choice: "upstream",
        file: "new\n",
        lines: [["new"]],
      },
      {
        choice: "ours",
        file: null,
        lines: [[]],
      },
      {
        choice: "both",
        file: "new\n",
        lines: [["new"]],
      },
    ],
  },
  {
    name: "a fork test with a clash",
    item: {
      kind: "fork-test",
    },
    changes: [
      {
        id: "d70b52e0e3ee6b12",
        label: "up",
        line: 2,
        before: ["keep"],
        base: ["base"],
        upstream: ["up"],
        ours: ["fork"],
        after: [],
      },
    ],
    context: [["keep"], null],
    allowed: ["reapply", "upstream"],
    saves: [
      {
        choice: "reapply",
        file: "keep\nfork\n",
        lines: [["fork"]],
      },
      {
        choice: "upstream",
        file: "keep\nup\n",
        lines: [["up"]],
      },
    ],
  },
  {
    name: "a fork test partly yours",
    item: {
      kind: "fork-test",
    },
    changes: [
      {
        id: "ad88ce11ae1c3dd5",
        label: "fork one",
        line: 2,
        before: ["head"],
        base: ["one"],
        upstream: ["one"],
        ours: ["fork one"],
        after: ["mid"],
      },
      {
        id: "581ec606abe11782",
        label: "up two",
        line: 4,
        before: ["mid"],
        base: ["two"],
        upstream: ["up two"],
        ours: ["two"],
        after: ["tail"],
      },
    ],
    context: [["head"], null, ["mid"], null, ["tail"]],
    allowed: ["reapply", "upstream"],
    saves: [
      {
        choice: "reapply",
        file: "head\nfork one\nmid\nup two\ntail\n",
        lines: [["fork one"], ["up two"]],
      },
      {
        choice: "upstream",
        file: "head\none\nmid\nup two\ntail\n",
        lines: [["one"], ["up two"]],
      },
    ],
  },
  {
    name: "a fork test you removed",
    item: {
      kind: "fork-test",
    },
    changes: [
      {
        id: "29e2282cf587fa2f",
        label: "Your fork removed this file",
        line: 1,
        before: [],
        base: ["old"],
        upstream: ["new"],
        ours: [],
        after: [],
      },
    ],
    context: [null],
    allowed: ["reapply", "upstream"],
    saves: [
      {
        choice: "reapply",
        file: null,
        lines: [[]],
      },
      {
        choice: "upstream",
        file: "new\n",
        lines: [["new"]],
      },
    ],
  },
  {
    name: "a change needing a place",
    item: {
      kind: "needs-place",
    },
    changes: [
      {
        id: "ad88ce11ae1c3dd5",
        label: "fork one",
        line: 2,
        before: ["head"],
        base: ["one"],
        upstream: ["one"],
        ours: ["fork one"],
        after: ["mid"],
      },
      {
        id: "581ec606abe11782",
        label: "up two",
        line: 4,
        before: ["mid"],
        base: ["two"],
        upstream: ["up two"],
        ours: ["two"],
        after: ["tail"],
      },
    ],
    context: [["head"], null, ["mid"], null, ["tail"]],
    allowed: ["upstream"],
    saves: [
      {
        choice: "upstream",
        file: "head\none\nmid\nup two\ntail\n",
        lines: [["one"], ["up two"]],
      },
    ],
  },
  {
    name: "a file upstream deleted",
    item: {
      kind: "upstream-deleted",
    },
    changes: [
      {
        id: "7c3e906c9dfc7143",
        label: "Upstream removed this file",
        line: 1,
        before: [],
        base: ["old"],
        upstream: [],
        ours: ["old", "fork"],
        after: [],
      },
    ],
    context: [null],
    allowed: ["ours", "upstream"],
    saves: [
      {
        choice: "ours",
        file: "old\nfork\n",
        lines: [["old", "fork"]],
      },
      {
        choice: "upstream",
        file: null,
        lines: [[]],
      },
    ],
  },
  {
    name: "a fork test upstream deleted",
    item: {
      kind: "fork-test",
      upstreamDeleted: true,
    },
    changes: [
      {
        id: "7c3e906c9dfc7143",
        label: "Upstream removed this file",
        line: 1,
        before: [],
        base: ["old"],
        upstream: [],
        ours: ["old", "fork"],
        after: [],
      },
    ],
    context: [null],
    allowed: ["ours", "upstream"],
    saves: [
      {
        choice: "ours",
        file: "old\nfork\n",
        lines: [["old", "fork"]],
      },
      {
        choice: "upstream",
        file: null,
        lines: [[]],
      },
    ],
  },
  {
    name: "a rebuildable file",
    item: {
      kind: "generated",
      canRebuild: true,
    },
    changes: [
      {
        id: "ad88ce11ae1c3dd5",
        label: "fork one",
        line: 2,
        before: ["head"],
        base: ["one"],
        upstream: ["one"],
        ours: ["fork one"],
        after: ["mid"],
      },
      {
        id: "581ec606abe11782",
        label: "up two",
        line: 4,
        before: ["mid"],
        base: ["two"],
        upstream: ["up two"],
        ours: ["two"],
        after: ["tail"],
      },
    ],
    context: [["head"], null, ["mid"], null, ["tail"]],
    allowed: ["rebuild", "ours"],
    saves: [
      {
        choice: "ours",
        file: "head\nfork one\nmid\ntwo\ntail\n",
        lines: [["fork one"], ["two"]],
      },
    ],
  },
  {
    name: "a file with no rebuild step",
    item: {
      kind: "generated",
      canRebuild: false,
    },
    changes: [
      {
        id: "d70b52e0e3ee6b12",
        label: "up",
        line: 2,
        before: ["keep"],
        base: ["base"],
        upstream: ["up"],
        ours: ["fork"],
        after: [],
      },
    ],
    context: [["keep"], null],
    allowed: [],
    saves: [],
  },
  {
    name: "a file without changes",
    item: {
      kind: "both-changed",
    },
    changes: [],
    context: [["same"]],
    allowed: ["upstream", "ours", "both"],
    saves: [
      {
        choice: "upstream",
        file: "same\n",
        lines: [],
      },
      {
        choice: "ours",
        file: "same\n",
        lines: [],
      },
      {
        choice: "both",
        file: "same\n",
        lines: [],
      },
    ],
  },
];

/** The whole choices the server accepts for a binary or oversized file. */
export const UNREADABLE_CHOICE_CASES: ReadonlyArray<{
  readonly item: Partial<Item> & Pick<Item, "kind">;
  readonly allowed: ReadonlyArray<WholeChoiceName>;
}> = [
  {
    item: {
      kind: "both-changed",
    },
    allowed: ["upstream", "ours"],
  },
  {
    item: {
      kind: "fork-test",
    },
    allowed: ["upstream", "ours"],
  },
  {
    item: {
      kind: "needs-place",
    },
    allowed: ["upstream", "ours"],
  },
  {
    item: {
      kind: "upstream-deleted",
    },
    allowed: ["upstream", "ours"],
  },
  {
    item: {
      kind: "generated",
      canRebuild: true,
    },
    allowed: ["upstream", "ours", "rebuild"],
  },
  {
    item: {
      kind: "generated",
      canRebuild: false,
    },
    allowed: ["upstream", "ours"],
  },
];
