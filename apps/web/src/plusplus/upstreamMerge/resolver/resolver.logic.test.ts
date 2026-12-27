import type { Item } from "@t3tools/contracts/plusplus/upstreamMerge";
import { describe, expect, it } from "vite-plus/test";

import { mergeCounts } from "../mergeView.logic";
import type { Translate } from "../mergeView.logic";
import {
  ALL_ITEMS,
  buildResult,
  bulkPaths,
  changeResult,
  choiceOptions,
  EMPTY_DRAFT,
  filterItems,
  handoffTable,
  hasTwoSides,
  isDeleted,
  isEditable,
  isPlacedByHand,
  itemStatus,
  kindLabel,
  nextUndecided,
  openPath,
  queueItems,
  refusalText,
  resolveItem,
  resolveItem as resolve,
  skippedBreakdown,
  skippedRows,
  skippedTotals,
  startedItems,
  visibleItems,
  type ChoiceOption,
  type ConflictFilter,
  type Drafts,
  type ItemDraft,
} from "./resolver.logic";
import {
  contentFor,
  decideItems,
  makeDecideRun,
  manyItems,
  RESULT_CASES,
} from "./resolverFixtures";

const PLACEHOLDER = Symbol.for("gt-i18n.placeholder");
const WARNING =
  "Git still records the whole release as merged and will not offer this skipped upstream change again.";

function render(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value)) return value.map(render).join("");
  const record = value as Record<PropertyKey, unknown>;
  if (record[PLACEHOLDER] === "fragment") {
    const strings = record.strings as ReadonlyArray<string>;
    const holes = record.holes as ReadonlyArray<unknown>;
    return strings.map((part, index) => `${part}${render(holes[index])}`).join("");
  }
  if (record[PLACEHOLDER] === "plural") {
    const branches = record.branches as Record<string, unknown>;
    return render(record.value === 1 ? branches.one : branches.other);
  }
  return Object.values(record).map(render).join("");
}

const gt = ((strings: TemplateStringsArray, ...holes: ReadonlyArray<unknown>) =>
  strings.map((part, index) => `${part}${render(holes[index])}`).join("")) as unknown as Translate;

function itemAt(path: string): Item {
  const item = decideItems.find((candidate) => candidate.path === path);
  if (item === undefined) throw new Error(`Missing fixture ${path}`);
  return item;
}

function draft(overrides: Partial<ItemDraft> = {}): ItemDraft {
  return { ...EMPTY_DRAFT, ...overrides };
}

function onlyChange(item: Item): Item["changes"][number] {
  const change = item.changes[0];
  if (change === undefined) throw new Error(`Missing change for ${item.path}`);
  return change;
}

function savedHandChange(item: Item): Item {
  return { ...item, changes: [{ ...onlyChange(item), choice: "custom" }] };
}

function option(slot: ChoiceOption["slot"], choice: ChoiceOption["choice"]): ChoiceOption {
  return { slot, choice, label: choice, help: "", warning: null };
}

function labels(options: ReadonlyArray<ChoiceOption>): string[] {
  return options.map((entry) => entry.label);
}

function slots(options: ReadonlyArray<ChoiceOption>): string[] {
  return options.map((entry) => `${entry.slot}:${entry.choice}`);
}

function withFilter(overrides: Partial<ConflictFilter>): ConflictFilter {
  return { ...ALL_ITEMS, ...overrides };
}

describe("choice options", () => {
  it("offers the exact both-changed copy and slots", () => {
    const options = choiceOptions(itemAt("src/feature.ts"), null, gt);
    expect(slots(options)).toEqual(["upstream:upstream", "ours:ours", "both:both", "ai:ai"]);
    expect(options.map(({ label, help, warning }) => ({ label, help, warning }))).toEqual([
      {
        label: "Take upstream",
        help: "Use upstream's version for this change.",
        warning: null,
      },
      {
        label: "Keep ours",
        help: `Your fork keeps its version. ${WARNING}`,
        warning: WARNING,
      },
      {
        label: "Keep both",
        help: "Put both changes in the result, then review the lines.",
        warning: null,
      },
      {
        label: "Leave for AI",
        help: "AI will work on this item and can ask you to reopen a decision.",
        warning: null,
      },
    ]);
  });

  it("offers the exact hand-placement copy", () => {
    const options = choiceOptions(itemAt("src/rewritten.ts"), null, gt);
    expect(slots(options)).toEqual(["ours:by-hand", "upstream:upstream", "ai:ai"]);
    expect(labels(options)).toEqual([
      "Place my change by hand",
      "Drop my change, use upstream's code",
      "Let AI place my change",
    ]);
    expect(options.map((entry) => entry.help)).toEqual([
      "Edit your fork's lines and place them in upstream's rewritten code.",
      "Use upstream's rewritten code and drop your fork's change.",
      "AI will place your fork's change and can ask you to reopen a decision.",
    ]);
  });

  it("uses deleted-file choices for every kind upstream removed", () => {
    for (const path of ["src/removed.ts", "test/removed.test.ts"]) {
      const options = choiceOptions(itemAt(path), null, gt);
      expect(slots(options)).toEqual(["ours:ours", "upstream:upstream", "ai:ai"]);
      expect(labels(options)).toEqual([
        "Keep my file",
        "Delete it too, drop my changes",
        "Let AI move my changes to the new code",
      ]);
      expect(options[0]).toMatchObject({
        help: `Keep the file and your changes, skipping upstream's deletion. ${WARNING}`,
        warning: WARNING,
      });
      expect(options[1]?.help).toBe("Accept upstream's deletion and drop your fork's changes.");
      expect(options[2]?.help).toBe(
        "AI will move your changes and can ask you to reopen a decision.",
      );
    }
  });

  it("offers the exact fork-test copy", () => {
    const options = choiceOptions(itemAt("test/feature.test.ts"), null, gt);
    expect(slots(options)).toEqual(["ours:reapply", "upstream:upstream", "ai:ai"]);
    expect(labels(options)).toEqual([
      "Re-apply my edit",
      "Use upstream's file, drop my edit",
      "Leave for AI",
    ]);
    expect(options.map((entry) => entry.help)).toEqual([
      "Re-apply your deliberate test edit on upstream's file.",
      "Use upstream's file and drop your deliberate test edit.",
      "AI will work on this item and can ask you to reopen a decision.",
    ]);
    expect(options.every((entry) => entry.warning === null)).toBe(true);
  });

  it("offers rebuild and no-rebuild generated choices", () => {
    const rebuild = choiceOptions(itemAt("src/generated/schema.ts"), null, gt);
    expect(slots(rebuild)).toEqual(["upstream:rebuild", "ours:ours", "ai:ai"]);
    expect(labels(rebuild)).toEqual(["Rebuild it", "Keep my file as it is", "Leave for AI"]);
    expect(rebuild.map((entry) => entry.help)).toEqual([
      "Rebuild this generated file from the settled sources.",
      `Keep the current generated file, skipping upstream's generated changes. ${WARNING}`,
      "AI will work on this item and can ask you to reopen a decision.",
    ]);
    expect(rebuild[1]?.warning).toBe(WARNING);

    const manual = choiceOptions(itemAt("src/generated/manual.ts"), null, gt);
    expect(slots(manual)).toEqual(["ours:by-hand", "ai:ai"]);
    expect(labels(manual)).toEqual(["Merge it by hand", "Let AI merge it"]);
    expect(manual.map((entry) => entry.help)).toEqual([
      "There is no rebuild step for this file. Enter the merged lines yourself.",
      "AI will merge the two versions and can ask you to reopen a decision.",
    ]);
  });

  it.each([
    { binary: true, tooLarge: false },
    { binary: false, tooLarge: true },
  ])("removes two-sided and hand editing for limited content: %o", (limits) => {
    expect(slots(choiceOptions(itemAt("src/feature.ts"), limits, gt))).toEqual([
      "upstream:upstream",
      "ours:ours",
      "ai:ai",
    ]);
    expect(slots(choiceOptions(itemAt("src/rewritten.ts"), limits, gt))).toEqual([
      "upstream:upstream",
      "ai:ai",
    ]);
    expect(slots(choiceOptions(itemAt("src/generated/manual.ts"), limits, gt))).toEqual(["ai:ai"]);
  });

  it("labels kinds and identifies their capabilities", () => {
    expect(
      (["both-changed", "needs-place", "upstream-deleted", "fork-test", "generated"] as const).map(
        (kind) => kindLabel(kind, gt),
      ),
    ).toEqual([
      "Both sides changed",
      "Your change needs a new place",
      "Upstream deleted this file",
      "Your own test edit",
      "Generated file",
    ]);
    expect(hasTwoSides(itemAt("src/feature.ts"))).toBe(true);
    expect(hasTwoSides(itemAt("test/removed.test.ts"))).toBe(false);
    expect(isDeleted(itemAt("test/removed.test.ts"))).toBe(true);
    expect(isPlacedByHand(itemAt("src/rewritten.ts"))).toBe(true);
    expect(isPlacedByHand(itemAt("src/generated/manual.ts"))).toBe(true);
    expect(isPlacedByHand(itemAt("src/generated/schema.ts"))).toBe(false);
  });
});

describe("result construction", () => {
  it.each(RESULT_CASES)("$name", ({ fork, segments, expected }) => {
    expect(buildResult({ fork, segments })).toBe(expected);
  });

  it("makes the whole file undecided when one change is undecided", () => {
    const change = { base: ["b"], upstream: ["X"], ours: ["Y"] };
    expect(
      buildResult({
        fork: "a\nb\nc\n",
        segments: [
          { change, decision: { id: "one", choice: "upstream" } },
          { change, decision: null },
        ],
      }),
    ).toBeNull();
  });

  it("counts omitted upstream lines as a multiset", () => {
    const item = itemAt("src/feature.ts");
    const content = {
      ...contentFor(item.path),
      changes: [
        {
          ...contentFor(item.path).changes[0]!,
          upstream: ["same", "same", "upstream"],
        },
      ],
    };
    const resolved = resolveItem({
      item,
      content,
      draft: draft({
        changes: {
          "change-1": { upstreamLines: [1, 2], oursLines: [], text: null },
        },
      }),
    });
    expect(resolved.changes[0]?.result).toEqual(["same", "same"]);
    expect(resolved.changes[0]?.leavesOutUpstream).toBe(true);
  });

  it("treats empty custom text as decided and no ticks as undecided", () => {
    const change = { base: ["b"], upstream: ["X"], ours: ["Y"] };
    expect(changeResult(change, { id: "one", choice: "custom", text: "" })).toEqual([]);
    expect(changeResult(change, { id: "one", choice: "custom" })).toBeNull();
  });
});

describe("resolved items and statuses", () => {
  it("applies a whole choice with a change edit winning over it", () => {
    const item = itemAt("src/feature.ts");
    const resolved = resolve({
      item,
      content: contentFor(item.path),
      draft: draft({
        picked: "ours",
        changes: {
          "change-2": { upstreamLines: [1], oursLines: [], text: null },
        },
      }),
    });
    expect(resolved.picked).toBe("custom");
    expect(resolved.changes.map((change) => change.result)).toEqual([
      ["  retries: 2;"],
      ["  ready: 'Available',"],
    ]);
    expect(resolved.decidedChanges).toBe(2);
    expect(resolved.decidedBy).toBe("you");
    expect(resolved.status).toBe("you");
  });

  it("keeps an unticked change undecided over the whole choice", () => {
    const item = itemAt("src/feature.ts");
    const resolved = resolve({
      item,
      content: contentFor(item.path),
      draft: draft({
        picked: "both",
        changes: {
          "change-1": { upstreamLines: [], oursLines: [], text: null },
        },
      }),
    });
    expect(resolved.changes[0]?.result).toBeNull();
    expect(resolved.changes[1]?.result).not.toBeNull();
    expect(resolved.status).toBe("partial");
    expect(resolved.decidedChanges).toBe(1);
  });

  it("lets a local edit make a previously decided item partial", () => {
    const item: Item = {
      ...itemAt("src/feature.ts"),
      decision: {
        by: "you",
        choice: "both",
        result: "result:feature",
        at: "2026-12-27T08:00:00.000Z",
      },
    };
    const local = draft({
      changes: {
        "change-1": { upstreamLines: [], oursLines: [], text: null },
      },
    });
    const resolved = resolve({ item, content: contentFor(item.path), draft: local });
    expect(resolved.decidedBy).toBeNull();
    expect(resolved.status).toBe("partial");
    expect(itemStatus(item, local)).toBe("partial");
  });

  it("clears saved choices optimistically and works without content", () => {
    const item = itemAt("src/removed.ts");
    const resolved = resolve({ item, content: null, draft: draft({ cleared: true }) });
    expect(resolved.status).toBe("undecided");
    expect(resolved.decidedBy).toBeNull();
    expect(resolved.picked).toBeNull();
    expect(resolved.totalChanges).toBe(1);
    expect(resolved.changes).toEqual([]);
  });

  it("prefills hand editors but stays started until every editor is non-blank", () => {
    const item = itemAt("src/rewritten.ts");
    const started = resolve({
      item,
      content: contentFor(item.path),
      draft: draft({ picked: "ours" }),
    });
    expect(started.byHand).toBe(true);
    expect(started.status).toBe("started");
    expect(started.changes[0]?.text).toBe("  if (!canRequest()) return null;\n  return request();");
    expect(started.decidedBy).toBeNull();

    const finished = resolve({
      item,
      content: contentFor(item.path),
      draft: draft({
        picked: "ours",
        changes: {
          "change-1": {
            upstreamLines: [],
            oursLines: [],
            text: "  if (!canRequest()) return null;\n  return (await request()).data;",
          },
        },
      }),
    });
    expect(finished.status).toBe("you");
    expect(finished.picked).toBe("ours");
    expect(finished.decidedBy).toBe("you");
    expect(finished.changes[0]?.result).toEqual([
      "  if (!canRequest()) return null;",
      "  return (await request()).data;",
    ]);
  });

  it("uses the status badge priority and carries locks", () => {
    expect(itemStatus(itemAt("src/no-excerpt.ts"), EMPTY_DRAFT)).toBe("waiting");
    expect(itemStatus(itemAt("src/generated/schema.ts"), EMPTY_DRAFT)).toBe("for-ai");
    expect(itemStatus(itemAt("src/removed.ts"), EMPTY_DRAFT)).toBe("you");
    expect(itemStatus(itemAt("src/ai.ts"), EMPTY_DRAFT)).toBe("ai");
    expect(itemStatus(itemAt("src/rule.ts"), EMPTY_DRAFT)).toBe("rule");
    const locked = { ...itemAt("src/removed.ts"), locked: true as const };
    expect(resolve({ item: locked, content: null, draft: EMPTY_DRAFT }).locked).toBe(true);
  });

  it("keeps the fixture tally invariant and AI filter semantics", () => {
    const run = makeDecideRun();
    const items = visibleItems(run);
    const counts = mergeCounts({ ...run, items });
    const drafts: Drafts = {};
    const sum = ["you", "ai", "for-ai"].reduce(
      (total, status) =>
        total +
        items.filter((item) => itemStatus(item, drafts[item.path] ?? EMPTY_DRAFT) === status)
          .length,
      items.filter((item) =>
        ["waiting", "started", "partial", "undecided"].includes(
          itemStatus(item, drafts[item.path] ?? EMPTY_DRAFT),
        ),
      ).length,
    );
    expect(sum).toBe(counts.total);
    expect(counts.you + counts.ai + counts.forAi + counts.undecided).toBe(counts.total);
    const undecided = filterItems(items, withFilter({ status: "undecided" }), drafts);
    expect(undecided).not.toContain(itemAt("src/generated/schema.ts"));
    const ai = filterItems(items, withFilter({ status: "ai" }), drafts);
    expect(ai).toContain(itemAt("src/generated/schema.ts"));
    expect(ai).toContain(itemAt("src/ai.ts"));
  });
});

describe("server-saved drafts and unconfirmed text", () => {
  it("F1 restores a server-saved hand draft as started and undecided", () => {
    const item: Item = { ...itemAt("src/rewritten.ts"), draft: "sha-saved-draft" };
    const resolved = resolve({ item, content: contentFor(item.path), draft: EMPTY_DRAFT });
    expect(resolved).toMatchObject({ byHand: true, status: "started", decidedBy: null });
    expect(itemStatus(item, EMPTY_DRAFT)).toBe("started");
    expect(filterItems([item], withFilter({ status: "undecided" }), {})).toEqual([item]);
    expect(startedItems([item], {})).toEqual([item]);
    expect(nextUndecided({ queue: [item], drafts: {}, path: item.path })).toBe(item.path);
    expect(
      bulkPaths({
        items: [item],
        drafts: {},
        option: option("upstream", "upstream"),
        scope: ALL_ITEMS,
      }),
    ).toEqual([]);
    expect(
      bulkPaths({
        items: [item],
        drafts: {},
        option: option("ai", "ai"),
        scope: ALL_ITEMS,
      }),
    ).toEqual([item.path]);

    const waiting: Item = { ...item, assigned: "you" };
    expect(resolve({ item: waiting, content: null, draft: EMPTY_DRAFT })).toMatchObject({
      byHand: true,
      status: "waiting",
    });
    expect(resolve({ item, content: null, draft: draft({ cleared: true }) }).byHand).toBe(false);
    expect(resolve({ item, content: null, draft: draft({ picked: "upstream" }) }).byHand).toBe(
      false,
    );
    expect(itemStatus({ ...item, assigned: "ai" }, EMPTY_DRAFT)).toBe("for-ai");
  });

  it("F2 keeps whole-file text unconfirmed until the server completes it", () => {
    const item = itemAt("src/generated/manual.ts");
    const local = draft({ picked: "ours", text: "export const merged = true;" });
    const resolved = resolve({ item, content: contentFor(item.path), draft: local });
    expect(resolved).toMatchObject({
      byHand: true,
      status: "started",
      decidedBy: null,
      text: "export const merged = true;",
    });
    expect(itemStatus(item, local)).toBe("started");

    const completed: Item = {
      ...item,
      decision: {
        by: "you",
        choice: "custom",
        result: "sha-complete",
        at: "2026-12-27T08:00:00.000Z",
      },
    };
    expect(resolve({ item: completed, content: null, draft: EMPTY_DRAFT })).toMatchObject({
      byHand: true,
      status: "you",
      decidedBy: "you",
    });
  });

  it("F3 treats trimmed-blank local change text as unconfirmed but saved empty text as decided", () => {
    const item = itemAt("src/feature.ts");
    const local = draft({
      changes: {
        "change-1": { upstreamLines: [], oursLines: [], text: "  \n" },
      },
    });
    const resolved = resolve({ item, content: contentFor(item.path), draft: local });
    expect(resolved.changes[0]).toMatchObject({
      decided: false,
      result: null,
      text: "  \n",
    });
    expect(resolved.decidedChanges).toBe(0);
    expect(itemStatus(item, local)).toBe("undecided");

    const savedItem = savedHandChange(itemAt("src/generated/large.ts"));
    const baseContent = contentFor(savedItem.path);
    const change = baseContent.changes[0];
    if (change === undefined) throw new Error("Missing saved empty content");
    const saved = resolve({
      item: savedItem,
      content: { ...baseContent, changes: [{ ...change, text: "" }] },
      draft: EMPTY_DRAFT,
    });
    expect(saved.changes[0]).toMatchObject({ decided: true, result: [], text: "" });
  });

  it("F4 counts saved custom hand changes without deciding the reloaded item", () => {
    const item = savedHandChange(itemAt("src/rewritten.ts"));
    const baseContent = contentFor(item.path);
    const change = baseContent.changes[0];
    if (change === undefined) throw new Error("Missing saved hand content");
    const content = {
      ...baseContent,
      changes: [{ ...change, text: "  return placeByHand(request);" }],
    };
    const resolved = resolve({ item, content, draft: EMPTY_DRAFT });
    expect(resolved).toMatchObject({
      byHand: true,
      status: "started",
      decidedBy: null,
      decidedChanges: 1,
      totalChanges: 1,
    });
    expect(resolved.changes[0]?.decided).toBe(true);
    expect(resolve({ item, content: null, draft: EMPTY_DRAFT })).toMatchObject({
      byHand: true,
      status: "started",
      decidedChanges: 1,
      totalChanges: 1,
    });
  });
});

describe("filtering, selection and bulk rules", () => {
  const items = visibleItems(makeDecideRun());

  it("filters kind and area for the one-at-a-time queue", () => {
    const filter = withFilter({ kind: "both-changed", area: "Generated", status: "ai" });
    expect(queueItems(items, filter).map((item) => item.path)).toEqual(["src/generated/large.ts"]);
  });

  it("keeps a selected matching item open, then chooses undecided code first", () => {
    const selectedPath = "src/feature.ts";
    expect(
      openPath({ items, filter: ALL_ITEMS, drafts: {}, view: "side-by-side", selectedPath }),
    ).toBe(selectedPath);
    expect(
      openPath({ items, filter: ALL_ITEMS, drafts: {}, view: "side-by-side", selectedPath: null }),
    ).toBe(selectedPath);
    expect(
      openPath({
        items,
        filter: withFilter({ status: "undecided" }),
        drafts: { [selectedPath]: draft({ picked: "upstream" }) },
        view: "side-by-side",
        selectedPath,
      }),
    ).toBe("src/rewritten.ts");
    expect(
      openPath({
        items: [itemAt("src/no-excerpt.ts")],
        filter: ALL_ITEMS,
        drafts: {},
        view: "side-by-side",
        selectedPath: null,
      }),
    ).toBe("src/no-excerpt.ts");
    expect(
      openPath({
        items,
        filter: withFilter({ kind: "upstream-deleted", status: "ai" }),
        drafts: {},
        view: "side-by-side",
        selectedPath: null,
      }),
    ).toBeNull();
  });

  it("uses only kind and area to retain one-at-a-time selection", () => {
    const selectedPath = "src/feature.ts";
    expect(
      openPath({
        items,
        filter: withFilter({ status: "undecided" }),
        drafts: { [selectedPath]: draft({ picked: "upstream" }) },
        view: "one-at-a-time",
        selectedPath,
      }),
    ).toBe(selectedPath);
  });

  it("finds the next undecided item after the current path and wraps", () => {
    const queue = [
      itemAt("src/feature.ts"),
      itemAt("src/rewritten.ts"),
      itemAt("test/feature.test.ts"),
    ];
    expect(nextUndecided({ queue, drafts: {}, path: "test/feature.test.ts" })).toBe(
      "src/feature.ts",
    );
    expect(
      nextUndecided({
        queue,
        drafts: { "src/feature.ts": draft({ picked: "ai" }) },
        path: "test/feature.test.ts",
      }),
    ).toBe("src/rewritten.ts");
    expect(
      nextUndecided({
        queue,
        drafts: Object.fromEntries(queue.map((item) => [item.path, draft({ picked: "ai" })])),
        path: "src/feature.ts",
      }),
    ).toBeNull();
  });

  it("limits ordinary bulk choices to wholly unchosen items", () => {
    const scope = withFilter({ kind: "both-changed" });
    const paths = bulkPaths({ items, drafts: {}, option: option("upstream", "upstream"), scope });
    expect(paths).toContain("src/feature.ts");
    expect(paths).not.toContain("src/ai.ts");
    expect(paths).not.toContain("src/rule.ts");
    expect(
      bulkPaths({
        items,
        drafts: { "src/feature.ts": draft({ picked: "ours" }) },
        option: option("upstream", "upstream"),
        scope,
      }),
    ).not.toContain("src/feature.ts");
    expect(
      bulkPaths({
        items,
        drafts: {},
        option: option("ours", "by-hand"),
        scope: withFilter({ kind: "needs-place" }),
      }),
    ).toEqual([]);
    expect(
      bulkPaths({
        items,
        drafts: {},
        option: option("upstream", "upstream"),
        scope: withFilter({ kind: "upstream-deleted" }),
      }),
    ).toEqual([]);
  });

  it("leaves all remaining non-user items for AI, including partial custom work", () => {
    const paths = bulkPaths({
      items,
      drafts: {
        "src/feature.ts": draft({
          changes: { "change-1": { upstreamLines: [1], oursLines: [], text: null } },
        }),
      },
      option: option("ai", "ai"),
      scope: ALL_ITEMS,
    });
    expect(paths).toContain("src/feature.ts");
    expect(paths).toContain("src/rewritten.ts");
    expect(paths).not.toContain("src/generated/schema.ts");
    expect(paths).not.toContain("src/no-excerpt.ts");
    expect(paths).not.toContain("src/removed.ts");
    expect(paths).not.toContain("src/ai.ts");
  });
});

describe("editing permission and refusals", () => {
  it("allows decide and unlocked AI items only while the run is live", () => {
    const item = itemAt("src/feature.ts");
    expect(isEditable(makeDecideRun(), item)).toBe(true);
    expect(isEditable(makeDecideRun({ step: "ai" }), item)).toBe(true);
    expect(isEditable(makeDecideRun({ step: "rules" }), item)).toBe(false);
    expect(isEditable(makeDecideRun({ step: "checks" }), item)).toBe(false);
    expect(isEditable(makeDecideRun({ status: "stopped" }), item)).toBe(false);
    expect(isEditable(makeDecideRun({ status: "interrupted" }), item)).toBe(false);
    expect(isEditable(makeDecideRun({ status: "removing" }), item)).toBe(false);
    expect(isEditable(makeDecideRun(), { ...item, locked: true })).toBe(false);
    expect(isEditable(makeDecideRun(), itemAt("src/ai.ts"))).toBe(false);
  });

  it("returns the three exact refusals", () => {
    const run = makeDecideRun();
    expect(refusalText(run, itemAt("src/feature.ts"), gt)).toBeNull();
    expect(refusalText(makeDecideRun({ step: "rules" }), itemAt("src/feature.ts"), gt)).toBe(
      "Items can be decided once the rules are done, and until the checks start.",
    );
    expect(refusalText(run, itemAt("src/ai.ts"), gt)).toBe("AI has already resolved this item.");
    expect(refusalText(run, { ...itemAt("src/removed.ts"), locked: true as const }, gt)).toBe(
      "Your choice is locked. It can change only if AI asks to reopen it.",
    );
  });
});

describe("skipped changes and handoff", () => {
  it("creates whole and partial rows with the prototype copy and AI badges", () => {
    const feature = itemAt("src/feature.ts");
    const custom: Item = {
      ...feature,
      decision: {
        by: "ai",
        choice: "custom",
        result: "result:custom",
        at: "2026-12-27T08:00:00.000Z",
        skipped: { whole: false, labels: ["First omission", "Second omission"] },
      },
    };
    const generated: Item = {
      ...itemAt("src/generated/schema.ts"),
      decision: {
        by: "you",
        choice: "ours",
        result: "result:generated",
        at: "2026-12-27T08:00:00.000Z",
        skipped: { whole: true, labels: [] },
      },
    };
    const rows = skippedRows([itemAt("src/removed.ts"), custom, generated], gt);
    expect(rows).toEqual([
      {
        path: "src/removed.ts",
        text: "Kept your file, skipping upstream's deletion. Remove the legacy server",
        byAi: false,
      },
      {
        path: "src/feature.ts",
        text: "Your result leaves out upstream's change. First omission",
        byAi: true,
      },
      {
        path: "src/feature.ts",
        text: "Your result leaves out upstream's change. Second omission",
        byAi: true,
      },
      {
        path: "src/generated/schema.ts",
        text: "Kept your generated file, skipping upstream's generated changes.",
        byAi: false,
      },
    ]);
    expect(skippedTotals([itemAt("src/removed.ts"), custom, generated])).toEqual({
      files: 3,
      whole: 2,
      partly: 1,
    });
  });

  it("formats every skipped breakdown variant", () => {
    expect(skippedBreakdown({ files: 0, whole: 0, partly: 0 }, gt)).toBe("No files");
    expect(skippedBreakdown({ files: 1, whole: 1, partly: 0 }, gt)).toBe("1 whole file");
    expect(skippedBreakdown({ files: 2, whole: 2, partly: 0 }, gt)).toBe("2 whole files");
    expect(skippedBreakdown({ files: 1, whole: 0, partly: 1 }, gt)).toBe("1 file partly");
    expect(skippedBreakdown({ files: 2, whole: 0, partly: 2 }, gt)).toBe("2 files partly");
    expect(skippedBreakdown({ files: 3, whole: 2, partly: 1 }, gt)).toBe("2 whole files, 1 partly");
  });

  it("lists unfinished hand work and all kind rows in the handoff table", () => {
    const drafts = { "src/rewritten.ts": draft({ picked: "ours" }) };
    expect(startedItems(decideItems, drafts)).toEqual([itemAt("src/rewritten.ts")]);
    const table = handoffTable(visibleItems(makeDecideRun()));
    expect(table.map((row) => row.kind)).toEqual([
      "both-changed",
      "needs-place",
      "upstream-deleted",
      "fork-test",
      "generated",
    ]);
    expect(table.find((row) => row.kind === "upstream-deleted")).toEqual({
      kind: "upstream-deleted",
      you: 1,
      ai: 0,
    });
    expect(table.reduce((total, row) => total + row.you + row.ai, 0)).toBe(
      visibleItems(makeDecideRun()).length,
    );
  });
});

describe("shared fixtures", () => {
  it("covers large, binary, oversized and twenty-change content", () => {
    expect(contentFor("assets/logo.png").binary).toBe(true);
    expect(contentFor("assets/large.txt").tooLarge).toBe(true);
    expect(contentFor("src/generated/large.ts").result?.trimEnd().split("\n")).toHaveLength(5_000);
    expect(contentFor("src/many-changes.ts").changes).toHaveLength(20);
    expect(contentFor("src/no-excerpt.ts").changes).toEqual([]);
    expect(manyItems(125)).toHaveLength(125);
    expect(new Set(manyItems(125).map((item) => item.kind)).size).toBe(5);
  });
});
