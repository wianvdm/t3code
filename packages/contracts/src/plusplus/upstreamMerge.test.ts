import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Schema from "effect/Schema";

import { ProjectId, ThreadId } from "./facade.ts";
import * as Contract from "./upstreamMerge.ts";
import {
  applyChanged,
  Changed,
  type Item,
  Run,
  type RunDelta,
  Snapshot,
  type Snapshot as SnapshotType,
  UPSTREAM_MERGE_GUARDED_RPC_SCOPES,
  UPSTREAM_MERGE_SERVER_RPC_SCOPES,
  UPSTREAM_MERGE_WS_METHODS,
} from "./upstreamMerge.ts";
import { ScriptEvent } from "./upstreamMergeScript.ts";

const KIB = 1024;
/** Assumptions about the largest real item. The schema does not limit these. */
const ASSUMED_MAXIMA = {
  changes: 8,
  groupPaths: 3,
  skippedLabels: 4,
  labelLength: 40,
  pathLength: 100,
};

const decodeRunFile = Schema.decodeUnknownSync(Schema.fromJsonString(Run));
const encodeSnapshot = Schema.encodeSync(Schema.fromJsonString(Snapshot));
const encodeChanged = Schema.encodeSync(Schema.fromJsonString(Changed));

const minimalRun = {
  version: 2,
  revision: 3,
  runId: "run-1",
  projectId: ProjectId.make("project-1"),
  tag: "v0.1.18",
  forkCheckoutPath: "/repo/fork",
  worktreePath: "/repo/fork-upstream-sync-v0.1.18",
  branch: "sync/upstream-v0.1.18",
  pins: { baseSha: "a", upstreamSha: "b", mergeBaseSha: "c" },
  step: "rules",
  status: "running",
  startedAt: "2026-12-27T06:00:00.000Z",
  stepStartedAt: "2026-12-27T06:00:00.000Z",
  updatedAt: "2026-12-27T06:00:00.000Z",
  items: [],
  checks: { state: "not-run", results: [] },
  facts: {
    "no-conflicts": { state: "unknown" },
    "checks-pass": { state: "unknown" },
    "merge-commit": { state: "unknown" },
    "branch-pushed": { state: "unknown" },
    "pr-open": { state: "unknown" },
    "ci-green": { state: "unknown" },
    "tag-in-main": { state: "unknown" },
  },
  activity: [],
} satisfies Run;

/** Seeded, so sizes repeat between runs while no text repeats between items. */
const makeRandom = (seed: number) => {
  let state = seed;
  const below = (limit: number) => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((state / 2 ** 32) * limit);
  };
  const characters = (alphabet: string, length: number) =>
    Array.from({ length }, () => alphabet[below(alphabet.length)]).join("");
  const word = () => characters("abcdefghijklmnopqrstuvwxyz", 2 + below(9));
  const text = (length: number) => {
    let words = word();
    while (words.length < length) words += ` ${word()}`;
    return words.slice(0, length);
  };
  const sha = () => characters("0123456789abcdef", 40);
  const path = () => `${text(ASSUMED_MAXIMA.pathLength - 3).replaceAll(" ", "/")}.ts`;
  return { below, text, sha, path };
};

const maximalItem = (random: ReturnType<typeof makeRandom>): Item => ({
  path: random.path(),
  kind: "both-changed",
  area: random.text(60),
  title: random.text(120),
  summary: random.text(300),
  groupPaths: Array.from({ length: ASSUMED_MAXIMA.groupPaths }, random.path),
  canRebuild: true,
  upstreamDeleted: true,
  inputs: { base: random.sha(), ours: random.sha(), theirs: random.sha() },
  changes: Array.from({ length: ASSUMED_MAXIMA.changes }, (_, index) => ({
    id: `change-${index + 1}`,
    label: random.text(ASSUMED_MAXIMA.labelLength),
    line: random.below(20_000),
    choice: "upstream",
    locked: true,
  })),
  picks: random.sha(),
  decision: {
    by: "you",
    choice: "custom",
    result: random.sha(),
    at: `2026-12-27T06:${10 + random.below(50)}:${10 + random.below(50)}.${100 + random.below(900)}Z`,
    skipped: {
      whole: false,
      labels: Array.from({ length: ASSUMED_MAXIMA.skippedLabels }, () =>
        random.text(ASSUMED_MAXIMA.labelLength),
      ),
    },
  },
  assigned: "you",
  draft: random.sha(),
  locked: true,
  revision: random.below(1_000),
});

const snapshotWith = (run: Run | null): SnapshotType => ({
  _tag: "snapshot",
  access: "allowed",
  release: { state: "none", attention: "new", skipped: [] },
  run,
});

const changed = (revision: number, run?: Run | RunDelta): Changed => ({
  _tag: "changed",
  revision,
  ...(run === undefined ? {} : { run }),
});

/** Raw deflate at the default level, as the server's WebSocket negotiates permessage-deflate. */
const deflatedSize = async (text: string) => {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return (await new Response(stream).arrayBuffer()).byteLength;
};
const plainSize = (text: string) => new TextEncoder().encode(text).byteLength;

describe("run files of another build", () => {
  it("decodes without the optional fields and ignores fields it does not know", () => {
    const file = JSON.stringify({
      ...minimalRun,
      newer: { field: true },
      pins: { ...minimalRun.pins, newer: 1 },
      facts: { ...minimalRun.facts, "newer-fact": { state: "yes" } },
    });
    expect(decodeRunFile(file)).toEqual(minimalRun);
  });

  it("keeps the user mark for new builds and ignores it in older ones", () => {
    const file = JSON.stringify({
      ...minimalRun,
      commit: { sha: "a", parents: ["b", "c"], tree: "d", byUser: true },
    });
    expect(decodeRunFile(file).commit).toEqual({
      sha: "a",
      parents: ["b", "c"],
      tree: "d",
      byUser: true,
    });

    const OlderRun = Schema.Struct({
      ...Run.fields,
      commit: Schema.optionalKey(Contract.MergeCommit),
    });
    const decodeOlder = Schema.decodeUnknownSync(Schema.fromJsonString(OlderRun));
    expect(decodeOlder(file).commit).toEqual({ sha: "a", parents: ["b", "c"], tree: "d" });
  });

  it("refuses a literal it does not know, so the file is listed as unreadable", () => {
    const withStep = JSON.stringify({ ...minimalRun, step: "newer-step" });
    expect(() => decodeRunFile(withStep)).toThrow(/step/);
  });

  it("refuses a run id that could leave the state folder", () => {
    expect(() => decodeRunFile(JSON.stringify({ ...minimalRun, runId: "../other" }))).toThrow(
      /runId/,
    );
  });
});

describe("literals other builds and issues rely on", () => {
  it.each([
    ["Step", Contract.Step, "rules decide ai checks commit ship land"],
    [
      "Status",
      Contract.Status,
      "running waiting stopped interrupted done removing discarded closed",
    ],
    ["Actor", Contract.Actor, "rule you ai app"],
    [
      "FactName",
      Contract.FactName,
      "no-conflicts checks-pass merge-commit branch-pushed pr-open ci-green tag-in-main",
    ],
    [
      "ItemKind",
      Contract.ItemKind,
      "both-changed needs-place upstream-deleted fork-test generated",
    ],
    ["ChangeChoice", Contract.ChangeChoice, "upstream ours both custom"],
    ["Choice", Contract.Choice, "upstream ours both custom reapply rebuild"],
    ["decided by", Contract.ItemDecision.fields.by, "you ai rule"],
    ["Checks.state", Contract.Checks.fields.state, "not-run running failed passed"],
    ["Check.state", Contract.Check.fields.state, "queued running passed failed skipped"],
    ["AiPurpose", Contract.AiPurpose, "items checks ci"],
    ["AiWork.state", Contract.AiWork.fields.state, "working waiting stopped finished"],
    ["Request.kind", Contract.Request.fields.kind, "question reopen"],
    ["ReopenAnswer", Contract.ReopenAnswer, "ai keep me"],
    [
      "Ship.stage",
      Contract.Ship.fields.stage,
      "push open-pr ci ci-failed push-fix pr-closed main-moved ready",
    ],
    ["Fact.state", Contract.Fact.fields.state, "unknown no yes failed"],
    ["StopCode", Contract.StopCode, "git folder install tool ai github timeout cancelled"],
    ["Stop.action", Contract.Stop.fields.action, "retry rebuild none"],
    ["RemovalReason", Contract.RemovalReason, "discard close rebuild"],
    ["Removal.stage", Contract.Removal.fields.stage, "stop-work folder branch verify"],
    ["Release.state", Contract.Release.fields.state, "none checking ready blocked failed"],
    ["Release.attention", Contract.Release.fields.attention, "new quiet"],
    ["BlockerKind", Contract.BlockerKind, "history folder tools app-outdated"],
    ["Blocker.fix", Contract.Blocker.fields.fix, "idle running failed"],
    ["Access", Contract.Access, "allowed denied unknown"],
    ["OfferTarget", Contract.OfferTarget, "later skip show"],
    [
      "DecideManyInput.choice",
      Contract.DecideManyInput.fields.choice,
      "upstream ours both custom reapply rebuild ai",
    ],
    [
      "MergeFailure.code",
      Contract.MergeFailure.fields.code,
      "access_denied access_unknown invalid_tag project_not_found run_not_found run_active invalid_state stale locked blocked has_files save_failed operation_failed",
    ],
  ])("%s", (_name, schema, expected) => {
    expect(schema.literals.join(" ")).toBe(expected);
  });

  it.each([
    ["SubscriptionEvent", Contract.SubscriptionEvent, "snapshot changed"],
    ["ScriptEvent", ScriptEvent, "progress item noted trial check committed done failed"],
  ])("%s tags", (_name, union, expected) => {
    expect(union.members.map((member) => member.fields._tag.schema.literal).join(" ")).toBe(
      expected,
    );
  });

  it("accepts a blocker with or without the commits its removal would lose", () => {
    const blocker = { kind: "folder", message: "Remove it", fix: "idle" } as const;
    const decode = Schema.decodeUnknownSync(Contract.Blocker);
    expect(decode({ ...blocker, commits: ["abc"] })).toEqual({ ...blocker, commits: ["abc"] });
    expect(decode(blocker)).toEqual(blocker);
  });

  it("accepts a folder confirmation with or without the exact shown losses", () => {
    const input = { projectId: ProjectId.make("project-1"), kind: "folder" } as const;
    const confirmed = { files: ["package.json"], commits: ["abc"] };
    const decode = Schema.decodeUnknownSync(Contract.FixBlockerInput);
    expect(decode({ ...input, confirmFiles: 1, confirmed })).toEqual({
      ...input,
      confirmFiles: 1,
      confirmed,
    });
    expect(decode({ ...input, confirmFiles: 1 })).toEqual({ ...input, confirmFiles: 1 });
  });

  it("gives every method exactly one scope", () => {
    const scoped = [
      ...Object.keys(UPSTREAM_MERGE_SERVER_RPC_SCOPES),
      ...Object.keys(UPSTREAM_MERGE_GUARDED_RPC_SCOPES),
    ];
    expect(scoped.toSorted()).toEqual(Object.values(UPSTREAM_MERGE_WS_METHODS).toSorted());
  });
});

describe("sizes on the wire", () => {
  // Live, because a test console swallows the printed sizes.
  it.live("keeps 500 and 125 maximal items and one changed item in bounds", () =>
    Effect.gen(function* () {
      const random = makeRandom(273);
      const items = Array.from({ length: 500 }, () => maximalItem(random));
      const snapshot = encodeSnapshot(snapshotWith({ ...minimalRun, items }));
      const smallerSnapshot = encodeSnapshot(
        snapshotWith({ ...minimalRun, items: items.slice(0, 125) }),
      );
      const change = encodeChanged(
        changed(4, { updatedAt: minimalRun.updatedAt, items: items.slice(0, 1) }),
      );
      const snapshotPlain = plainSize(snapshot);
      const snapshotDeflated = yield* Effect.promise(() => deflatedSize(snapshot));
      const smallerSnapshotPlain = plainSize(smallerSnapshot);
      const smallerSnapshotDeflated = yield* Effect.promise(() => deflatedSize(smallerSnapshot));
      const changePlain = plainSize(change);
      yield* Effect.logInfo("upstream merge wire sizes in bytes", {
        snapshotPlain,
        snapshotDeflated,
        smallerSnapshotPlain,
        smallerSnapshotDeflated,
        changePlain,
      });

      expect(changePlain).toBeLessThan(64 * KIB);
      expect(smallerSnapshotDeflated).toBeLessThan(256 * KIB);
      expect(snapshotDeflated).toBeLessThan(640 * KIB);
      expect(snapshotPlain).toBeLessThan(1536 * KIB);
    }).pipe(Effect.provide(Logger.layer([Logger.consolePretty()]))),
  );
});

describe("applyChanged", () => {
  const random = makeRandom(1);
  const [first, second] = [maximalItem(random), maximalItem(random)];
  const held = snapshotWith({
    ...minimalRun,
    items: [first, second],
    ai: {
      threadId: ThreadId.make("thread-1"),
      purpose: "items",
      state: "working",
      requests: [],
    },
  });

  it("applies a saved change: replaced items, cleared fields and the next revision", () => {
    const settled = { ...second, revision: second.revision + 1 };
    const next = applyChanged(
      held,
      changed(4, { updatedAt: "2026-12-27T06:05:00.000Z", ai: null, items: [settled] }),
    );
    expect(next?.run).toEqual({
      ...minimalRun,
      revision: 4,
      updatedAt: "2026-12-27T06:05:00.000Z",
      items: [first, settled],
    });
  });

  it("subscribes again when a saved change was missed, also when only progress shows it", () => {
    const progress = { progress: { label: "Checking files", done: 1 } };
    expect(applyChanged(held, changed(3, progress))?.run?.progress).toEqual(progress.progress);
    expect(applyChanged(held, changed(4, progress))).toBeNull();
    expect(applyChanged(held, changed(4))).toBeNull();
    expect(applyChanged(held, changed(5, { updatedAt: minimalRun.updatedAt }))).toBeNull();
  });

  it("takes a new run at any revision and drops a closed one", () => {
    const other = { ...minimalRun, runId: "run-2", revision: 1 };
    expect(applyChanged(held, changed(1, other))?.run).toEqual(other);
    expect(applyChanged(held, changed(1, { ...other, status: "closed" }))?.run).toBeNull();
    const closed = applyChanged(
      held,
      changed(4, { updatedAt: minimalRun.updatedAt, status: "closed" }),
    );
    expect(closed?.run).toBeNull();
    expect(closed && applyChanged(closed, changed(0))?.run).toBeNull();
  });
});
