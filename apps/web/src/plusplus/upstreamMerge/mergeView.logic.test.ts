import * as Schema from "effect/Schema";
import { Snapshot, type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { initializeGT } from "gt-react/testing";
import { describe, expect, it } from "vite-plus/test";

import { mergeCheckCount, mergeItemCount, mergeSastDate } from "./mergeCopy";
import { mergeFixtures, type FixtureName, type MergeFixture } from "./mergeFixtures";
import {
  mergeCounts,
  mergeRunView,
  mergeView,
  type MergeSource,
  type Tone,
  type Translate,
} from "./mergeView.logic";

const PLACEHOLDER = Symbol.for("gt-i18n.placeholder");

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

type Expectation = readonly [
  screen: FixtureName | "load-failed",
  tone: Tone,
  label: string | null,
  detail: string | null,
  badge: boolean,
  headline: string,
];

const expectations = {
  "no-access": [
    "no-access",
    "idle",
    null,
    null,
    false,
    "Upstream merge is not available for this checkout.",
  ],
  "access-unknown": [
    "access-unknown",
    "failed",
    null,
    null,
    false,
    "Could not check your GitHub access.",
  ],
  idle: ["idle", "idle", null, null, false, ""],
  rest: ["rest", "idle", null, null, false, ""],
  found: ["found", "new", "v9.9.0 is out", "New release", true, "v9.9.0 is out."],
  later: [
    "later",
    "idle",
    "Upstream",
    "v9.9.0 available",
    false,
    "v9.9.0 is here when you want it.",
  ],
  skipped: [
    "skipped",
    "idle",
    null,
    null,
    false,
    "You skipped v9.9.0. It stays quiet until a newer release comes out.",
  ],
  "release-checking": [
    "release-checking",
    "new",
    "v9.9.0 is out",
    "New release",
    true,
    "Checking if v9.9.0 can merge.",
  ],
  "release-check-failed": [
    "release-check-failed",
    "failed",
    "v9.9.0 is out",
    "New release",
    false,
    "Could not check v9.9.0.",
  ],
  "blocked-history": [
    "blocked-history",
    "new",
    "v9.9.0 is out",
    "Cannot start yet",
    true,
    "v9.9.0 is out, but it cannot start yet.",
  ],
  "blocked-folder": [
    "blocked-folder",
    "new",
    "v9.9.0 is out",
    "Cannot start yet",
    true,
    "v9.9.0 is out, but it cannot start yet.",
  ],
  "blocked-tools": [
    "blocked-tools",
    "new",
    "v9.9.0 is out",
    "Cannot start yet",
    true,
    "v9.9.0 is out, but it cannot start yet.",
  ],
  "blocked-app-outdated": [
    "blocked-app-outdated",
    "new",
    "v9.9.0 is out",
    "Cannot start yet",
    true,
    "v9.9.0 is out, but it cannot start yet.",
  ],
  rules: [
    "rules",
    "working",
    "Merge v9.9.0",
    "Rules are running",
    false,
    "Rules are checking 34,198 files.",
  ],
  decide: [
    "decide",
    "ready",
    "Merge v9.9.0",
    "Ready: 2 undecided",
    false,
    "You decided 1 of 5 items.",
  ],
  "self-decide": [
    "self-decide",
    "ready",
    "Merge v9.9.0",
    "Ready for the checks",
    false,
    "You decided all 5 items.",
  ],
  handoff: [
    "handoff",
    "ready",
    "Merge v9.9.0",
    "Ready to hand over",
    false,
    "Check what goes to AI: 3 items.",
  ],
  "ai-question": [
    "ai-question",
    "waiting",
    "Merge v9.9.0",
    "Waiting for you: 1 question",
    false,
    "AI has a question.",
  ],
  "ai-working": [
    "ai-working",
    "working",
    "Merge v9.9.0",
    "2 left for AI",
    false,
    "AI is working. 2 items left for AI.",
  ],
  "ai-two-requests": [
    "ai-question",
    "waiting",
    "Merge v9.9.0",
    "Waiting for you: 1 question",
    false,
    "AI has a question.",
  ],
  "ai-answered": [
    "checks",
    "ready",
    "Merge v9.9.0",
    "Ready for the checks",
    false,
    "Every item is decided.",
  ],
  "ai-working-resumed": [
    "ai-working",
    "working",
    "Merge v9.9.0",
    "2 left for AI",
    false,
    "AI is working. 2 items left for AI.",
  ],
  "ai-yours-only": [
    "yours-to-decide",
    "waiting",
    "Merge v9.9.0",
    "Waiting for you: 1 item",
    false,
    "One item is yours to decide.",
  ],
  "ai-reopen": [
    "ai-reopen",
    "waiting",
    "Merge v9.9.0",
    "Waiting for you: 1 choice",
    false,
    "AI asks to reopen one of your choices.",
  ],
  "yours-to-decide": [
    "yours-to-decide",
    "waiting",
    "Merge v9.9.0",
    "Waiting for you: 1 item",
    false,
    "AI works on. One item is yours to decide.",
  ],
  "ai-stopped": [
    "ai-stopped",
    "failed",
    "Merge v9.9.0",
    "Stopped: AI",
    false,
    "AI stopped with 2 items left.",
  ],
  checks: [
    "checks",
    "ready",
    "Merge v9.9.0",
    "Ready for the checks",
    false,
    "Every item is decided.",
  ],
  "checks-running": [
    "checks-running",
    "working",
    "Merge v9.9.0",
    "Checks are running",
    false,
    "Checks are running",
  ],
  "checks-failed": [
    "checks-failed",
    "failed",
    "Merge v9.9.0",
    "2 checks failed",
    false,
    "2 checks failed.",
  ],
  "self-checks": [
    "self-checks",
    "failed",
    "Merge v9.9.0",
    "2 checks failed",
    false,
    "2 checks failed.",
  ],
  "ai-fixing-checks": [
    "ai-fixing-checks",
    "working",
    "Merge v9.9.0",
    "AI is fixing 2 checks",
    false,
    "AI is fixing 2 checks",
  ],
  "checks-pass": ["checks-pass", "ready", "Merge v9.9.0", "Checks pass", false, "All checks pass."],
  "checks-findings": [
    "checks-failed",
    "failed",
    "Merge v9.9.0",
    "2 checks failed",
    false,
    "2 checks failed.",
  ],
  "checks-pass-warning": [
    "checks-pass",
    "ready",
    "Merge v9.9.0",
    "Checks pass",
    false,
    "All checks pass.",
  ],
  "checks-pass-fixed": [
    "checks-pass",
    "ready",
    "Merge v9.9.0",
    "Checks pass",
    false,
    "All checks pass.",
  ],
  complete: [
    "complete",
    "ready",
    "Merge v9.9.0",
    "Merged locally",
    false,
    "v9.9.0 is merged on this machine. Main has not changed yet.",
  ],
  "self-complete": [
    "self-complete",
    "ready",
    "Merge v9.9.0",
    "Merged locally",
    false,
    "v9.9.0 is merged on this machine. Main has not changed yet.",
  ],
  "ship-push": [
    "ship-push",
    "ready",
    "Merge v9.9.0",
    "Ready to push",
    false,
    "The merge commit is ready.",
  ],
  "self-ship": [
    "self-ship",
    "ready",
    "Merge v9.9.0",
    "Ready to push",
    false,
    "The merge commit is ready.",
  ],
  "push-refused": [
    "push-refused",
    "failed",
    "Merge v9.9.0",
    "Stopped: Push and PR",
    false,
    "error: push refused",
  ],
  "ship-pr": ["ship-pr", "ready", "Merge v9.9.0", "Ready for a PR", false, "The branch is pushed."],
  "pr-refused": [
    "pr-refused",
    "failed",
    "Merge v9.9.0",
    "Stopped: Push and PR",
    false,
    "error: pull request refused",
  ],
  "pr-closed": ["pr-closed", "failed", "Merge v9.9.0", "PR closed", false, "PR #42 was closed."],
  "ship-ci": [
    "ship-ci",
    "working",
    "Merge v9.9.0",
    "CI is running",
    false,
    "PR #42 is open and CI is running.",
  ],
  "ci-failed": [
    "ci-failed",
    "failed",
    "Merge v9.9.0",
    "2 checks failed on the pull request",
    false,
    "2 checks failed on the pull request",
  ],
  "ci-findings": [
    "ci-failed",
    "failed",
    "Merge v9.9.0",
    "2 checks failed on the pull request",
    false,
    "2 checks failed on the pull request",
  ],
  "push-fix": [
    "ship-push",
    "ready",
    "Merge v9.9.0",
    "Ready to push",
    false,
    "The merge commit is ready.",
  ],
  "ship-push-warnings": [
    "ship-pr",
    "ready",
    "Merge v9.9.0",
    "Ready for a PR",
    false,
    "The branch is pushed.",
  ],
  "ship-ci-warnings": [
    "ship-ci",
    "working",
    "Merge v9.9.0",
    "CI is running",
    false,
    "PR #42 is open and CI is running.",
  ],
  "ship-budget-label": [
    "ci-failed",
    "failed",
    "Merge v9.9.0",
    "1 check failed on the pull request",
    false,
    "1 check failed on the pull request",
  ],
  "ship-merge-missing-check": [
    "ship-merge",
    "ready",
    "Merge v9.9.0",
    "Ready to merge",
    false,
    "CI is green.",
  ],
  "ship-merge-other-sha": [
    "ship-merge",
    "ready",
    "Merge v9.9.0",
    "Ready to merge",
    false,
    "CI is green.",
  ],
  "ship-merge": ["ship-merge", "ready", "Merge v9.9.0", "Ready to merge", false, "CI is green."],
  "merge-refused": [
    "merge-refused",
    "failed",
    "Merge v9.9.0",
    "Stopped: Merge into main",
    false,
    "error: merge refused",
  ],
  "main-moved": [
    "main-moved",
    "failed",
    "Merge v9.9.0",
    "Stopped: Merge into main",
    false,
    "error: main moved",
  ],
  merged: [
    "merged",
    "done",
    "Merge v9.9.0",
    "Merged into main",
    false,
    "v9.9.0 is merged into main.",
  ],
  "merged-newer": [
    "merged",
    "done",
    "Merge v9.9.0",
    "Merged into main",
    false,
    "v9.9.0 is merged into main.",
  ],
  "self-merged": [
    "self-merged",
    "done",
    "Merge v9.9.0",
    "Merged into main",
    false,
    "v9.9.0 is merged into main.",
  ],
  outside: [
    "outside",
    "done",
    "Merge v9.9.0",
    "Merged into main",
    false,
    "v9.9.0 was merged into main outside the app.",
  ],
  "outside-no-pr": [
    "outside",
    "done",
    "Merge v9.9.0",
    "Merged into main",
    false,
    "v9.9.0 was merged into main outside the app.",
  ],
  stopped: ["stopped", "failed", "Merge v9.9.0", "Stopped: Rules", false, "Rules stopped."],
  resume: [
    "resume",
    "ready",
    "Merge v9.9.0",
    "Stopped, ready to continue",
    false,
    "The app restarted during Checks.",
  ],
  "resume-rules": [
    "resume",
    "ready",
    "Merge v9.9.0",
    "Stopped, ready to continue",
    false,
    "The app restarted during Rules.",
  ],
  "resume-checks": [
    "resume",
    "ready",
    "Merge v9.9.0",
    "Stopped, ready to continue",
    false,
    "The app restarted during Checks.",
  ],
  "resume-ship": [
    "resume",
    "ready",
    "Merge v9.9.0",
    "Stopped, ready to continue",
    false,
    "The app restarted during Push and PR.",
  ],
  discard: [
    "discard",
    "waiting",
    "Merge v9.9.0",
    "Discard?",
    false,
    "Discard this merge? Nothing is removed until you confirm.",
  ],
  "discard-with-commit": [
    "discard",
    "waiting",
    "Merge v9.9.0",
    "Discard?",
    false,
    "Discard this merge? Nothing is removed until you confirm.",
  ],
  "discard-pr-closed": [
    "discard",
    "waiting",
    "Merge v9.9.0",
    "Discard?",
    false,
    "Discard this merge? Nothing is removed until you confirm.",
  ],
  "discard-removing": [
    "discard-removing",
    "working",
    "Merge v9.9.0",
    "Removing the folder",
    false,
    "The merge folder is being removed.",
  ],
  "discard-gone": [
    "discard-gone",
    "done",
    "Merge v9.9.0",
    "Discarded",
    false,
    "The merge is discarded. Main was never changed.",
  ],
  "removing-stop-work": [
    "discard-removing",
    "working",
    "Merge v9.9.0",
    "Removing the folder",
    false,
    "The merge folder is being removed.",
  ],
  "removing-folder": [
    "discard-removing",
    "working",
    "Merge v9.9.0",
    "Removing the folder",
    false,
    "The merge folder is being removed.",
  ],
  "removing-branch": [
    "discard-removing",
    "working",
    "Merge v9.9.0",
    "Removing the folder",
    false,
    "The merge folder is being removed.",
  ],
  "removing-verify": [
    "discard-removing",
    "working",
    "Merge v9.9.0",
    "Removing the folder",
    false,
    "The merge folder is being removed.",
  ],
  "removal-locked": [
    "removal-failed",
    "failed",
    "Merge v9.9.0",
    "Stopped: Removal",
    false,
    "The folder could not be removed.",
  ],
  "removal-failed": [
    "removal-failed",
    "failed",
    "Merge v9.9.0",
    "Stopped: Removal",
    false,
    "The folder could not be removed.",
  ],
  unreadable: ["load-failed", "failed", "Upstream", "Try again", false, "Invalid run file."],
  newer: ["ship-pr", "ready", "Merge v9.9.0", "Ready for a PR", false, "The branch is pushed."],
} satisfies Record<FixtureName, Expectation>;

const decodeSnapshot = Schema.decodeUnknownSync(Snapshot);

function source(fixture: MergeFixture, reconnecting = false): MergeSource {
  return { state: "ready", snapshot: fixture.snapshot, reconnecting };
}

function view(name: FixtureName) {
  const fixture = mergeFixtures[name];
  return mergeView(source(fixture), fixture.review, gt);
}

function updatedRunFixture(fixture: MergeFixture, update: (run: Run) => Run): MergeFixture {
  const run = fixture.snapshot.run;
  if (run === null) throw new Error("Fixture needs a run");
  return { ...fixture, snapshot: { ...fixture.snapshot, run: update(run) } };
}

describe("merge fixtures", () => {
  it("decodes every snapshot with the wire schema", () => {
    for (const fixture of Object.values(mergeFixtures)) {
      expect(() => decodeSnapshot(fixture.snapshot)).not.toThrow();
    }
  });

  it("groups file counts for the locale on screen", () => {
    const decided = updatedRunFixture(mergeFixtures.decide, (run) => ({ ...run, files: 34_198 }));
    const counts = () => [
      view("rules").headline,
      mergeView(source(decided), null, gt).steps[0]?.detail,
    ];
    expect(counts()).toEqual(["Rules are checking 34,198 files.", "34,198 files checked"]);

    initializeGT({ defaultLocale: "de" });
    using _english = { [Symbol.dispose]: () => initializeGT({ defaultLocale: "en" }) };
    expect(counts()).toEqual(["Rules are checking 34.198 files.", "34.198 files checked"]);
  });

  it("maps every fixture to its exact screen, tone, button and headline", () => {
    for (const name of Object.keys(expectations) as FixtureName[]) {
      const [screen, tone, label, detail, badge, headline] = expectations[name];
      const actual = view(name);
      expect(actual.screen, name).toBe(screen);
      expect(actual.tone, name).toBe(tone);
      expect(actual.headline, name).toBe(headline);
      expect(actual.button, name).toEqual(
        label === null || detail === null ? null : { label, detail, badge },
      );
    }
  });
});

describe("source and visibility precedence", () => {
  it("never offers Start for unavailable, loading or failed sources", () => {
    expect(mergeView({ state: "unavailable" }, null, gt)).toMatchObject({
      screen: "unavailable",
      button: null,
      offer: null,
    });
    expect(mergeView({ state: "loading" }, null, gt)).toMatchObject({
      screen: "loading",
      headline: "Loading the merge…",
      button: null,
      offer: null,
    });
    expect(
      mergeView({ state: "failed", error: "Could not load the run." }, null, gt),
    ).toMatchObject({
      screen: "load-failed",
      tone: "failed",
      headline: "Could not load the run.",
      button: { label: "Upstream", detail: "Try again", badge: false },
      offer: null,
    });
    const unexpected = { state: "unexpected" } as unknown as MergeSource;
    expect(mergeView(unexpected, null, gt)).toMatchObject({
      screen: "unavailable",
      button: null,
      offer: null,
    });
  });

  it("hides access-denied runs and everything else", () => {
    const fixture = mergeFixtures.rules;
    const denied = {
      ...fixture,
      snapshot: { ...fixture.snapshot, access: "denied" as const },
    };
    expect(mergeView(source(denied), null, gt)).toMatchObject({
      screen: "no-access",
      button: null,
      offer: null,
      steps: [],
      unreadable: [],
    });
    expect(mergeRunView(source(denied), null, gt)).toBeNull();
    expect(mergeRunView(source(mergeFixtures.found), null, gt)).toBeNull();
  });

  it("hides access-unknown offers but preserves an existing run", () => {
    expect(view("access-unknown")).toMatchObject({
      button: null,
      offer: null,
      accessUnknown: true,
    });
    const fixture = mergeFixtures.rules;
    const unknown = {
      ...fixture,
      snapshot: { ...fixture.snapshot, access: "unknown" as const },
    };
    expect(mergeView(source(unknown), null, gt)).toMatchObject({
      screen: "rules",
      button: view("rules").button,
      accessUnknown: true,
    });
  });

  it("keeps the last screen while reconnecting", () => {
    const fixture = mergeFixtures.decide;
    expect(mergeView(source(fixture, true), fixture.review, gt)).toMatchObject({
      screen: "decide",
      reconnecting: true,
      button: view("decide").button,
    });
    expect(mergeView(source(mergeFixtures.found, true), null, gt)).toMatchObject({
      screen: "found",
      offer: { tag: "v9.9.0", startable: false },
    });
  });

  it("only offers Start for a ready release that is not being checked or blocked", () => {
    expect(view("found").offer).toEqual({ tag: "v9.9.0", startable: true });
    expect(view("later").offer).toEqual({ tag: "v9.9.0", startable: true });
    expect(view("release-checking").offer).toEqual({ tag: "v9.9.0", startable: false });
    expect(view("release-check-failed").offer).toEqual({ tag: "v9.9.0", startable: false });
    expect(view("blocked-history").offer).toEqual({ tag: "v9.9.0", startable: false });
    expect(view("skipped").offer).toBeNull();
  });

  it("fails only for unreadable current-run files and retains other unreadable entries", () => {
    expect(view("unreadable")).toMatchObject({ screen: "load-failed", offer: null });
    const oldFile = { path: "/work/state/upstream-sync/old.json", error: "Old file error." };
    const undeletedFolder = {
      path: "C:\\work\\t3code-upstream-sync-v9.8.0.removing-3f2b8c1e-9a47-4d0b-8e65-1c7a2f94d3b6",
      error: "A file is in use.",
    };
    const fixture = mergeFixtures.found;
    const withOldFile = {
      ...fixture,
      snapshot: { ...fixture.snapshot, unreadable: [oldFile, undeletedFolder] },
    };
    expect(mergeView(source(withOldFile), null, gt)).toMatchObject({
      screen: "found",
      offer: { tag: "v9.9.0", startable: true },
      unreadable: [oldFile, undeletedFolder],
    });
  });

  it("says why a removal waits, but only while the folder is moved", () => {
    const label = "Something still uses the merge folder.";
    const needAt = (reason: "discard" | "rebuild", stage: "folder" | "branch") => {
      const fixture = updatedRunFixture(mergeFixtures["removing-folder"], (run) => ({
        ...run,
        progress: { label },
        removal: { from: { step: "decide", status: "waiting" }, reason, stage },
      }));
      return mergeRunView(source(fixture), null, gt)?.need;
    };
    expect([needAt("discard", "folder"), needAt("rebuild", "folder")]).toEqual([label, label]);
    expect([needAt("discard", "branch"), needAt("rebuild", "branch")]).toEqual([null, null]);
  });

  it("does not retarget an active run to a newer release", () => {
    expect(view("newer")).toMatchObject({
      screen: "ship-pr",
      offer: null,
      newerTag: "v9.10.0",
      button: { label: "Merge v9.9.0", detail: "Ready for a PR", badge: false },
    });
  });

  it("offers a newer release after a done run is seen", () => {
    const fixture = mergeFixtures.merged;
    const run = fixture.snapshot.run;
    if (run === null) throw new Error("Merged fixture needs a run");
    const newer = {
      ...fixture,
      snapshot: {
        ...fixture.snapshot,
        run: { ...run, seenAt: "2026-12-27T09:00:00.000Z" },
        release: { ...fixture.snapshot.release, tag: "v9.10.0", previousTag: run.tag },
      },
    };
    expect(mergeView(source(newer), null, gt)).toMatchObject({
      screen: "found",
      button: { label: "v9.10.0 is out", detail: "New release", badge: true },
      offer: { tag: "v9.10.0", startable: true },
    });
    expect(mergeRunView(source(newer), null, gt)).toMatchObject({
      screen: "merged",
      button: null,
      offer: null,
      newerTag: "v9.10.0",
    });
  });

  it("keeps a seen run when access is unknown or a current-run file is unreadable", () => {
    const fixture = mergeFixtures.merged;
    const run = fixture.snapshot.run;
    if (run === null) throw new Error("Merged fixture needs a run");
    const base = {
      ...fixture,
      snapshot: {
        ...fixture.snapshot,
        run: { ...run, seenAt: run.updatedAt },
        release: { ...fixture.snapshot.release, tag: "v9.10.0", previousTag: run.tag },
      },
    };
    const unknown = { ...base, snapshot: { ...base.snapshot, access: "unknown" as const } };
    expect(mergeView(source(unknown), null, gt)).toMatchObject({
      screen: "merged",
      accessUnknown: true,
      offer: null,
      button: null,
    });

    const unreadable = {
      ...base,
      snapshot: {
        ...base.snapshot,
        unreadable: [{ path: "/work/upstream-merge/runs/run-1/run.json", error: "Unreadable." }],
      },
    };
    expect(mergeView(source(unreadable), null, gt)).toMatchObject({
      screen: "merged",
      offer: null,
      button: null,
      unreadable: [{ path: "/work/upstream-merge/runs/run-1/run.json", error: "Unreadable." }],
    });
  });

  it("keeps a seen result on screen without a newer offer but hides its button", () => {
    const fixture = mergeFixtures.merged;
    const run = fixture.snapshot.run;
    if (run === null) throw new Error("Merged fixture needs a run");
    const seen = {
      ...fixture,
      snapshot: { ...fixture.snapshot, run: { ...run, seenAt: run.updatedAt } },
    };
    expect(mergeView(source(seen), null, gt)).toMatchObject({ screen: "merged", button: null });
  });

  it("offers a newer tag despite an older skipped tag", () => {
    const fixture = mergeFixtures.found;
    const newer = {
      ...fixture,
      snapshot: {
        ...fixture.snapshot,
        release: { ...fixture.snapshot.release, tag: "v9.10.0", skipped: ["v9.9.0"] },
      },
    };
    expect(mergeView(source(newer), null, gt)).toMatchObject({
      screen: "found",
      offer: { tag: "v9.10.0", startable: true },
    });
  });

  it("keeps a quiet offer quiet in every offered release state", () => {
    const names = [
      "later",
      "release-checking",
      "release-check-failed",
      "blocked-history",
      "blocked-folder",
      "blocked-tools",
      "blocked-app-outdated",
    ] as const;
    for (const name of names) {
      const fixture = mergeFixtures[name];
      const quiet = {
        ...fixture,
        snapshot: {
          ...fixture.snapshot,
          release: { ...fixture.snapshot.release, attention: "quiet" as const },
        },
      };
      expect(mergeView(source(quiet), null, gt), name).toMatchObject({
        screen: name,
        tone: "idle",
        button: { label: "Upstream", detail: "v9.9.0 available", badge: false },
      });
    }
  });

  it("rests when the closed run is gone and no release is offered", () => {
    const fixture = mergeFixtures.idle;
    const rest = {
      ...fixture,
      snapshot: {
        ...fixture.snapshot,
        release: { ...fixture.snapshot.release, mergedTag: "v9.9.0" },
      },
    };
    expect(mergeView(source(rest), null, gt)).toMatchObject({
      screen: "rest",
      button: null,
      offer: null,
    });
  });

  it("honours review only where that review is valid", () => {
    expect(view("handoff").screen).toBe("handoff");
    expect(mergeView(source(mergeFixtures["ai-working"]), "handoff", gt).screen).toBe("ai-working");
    expect(mergeView(source(mergeFixtures.merged), "discard", gt).screen).toBe("merged");
    expect(view("discard").screen).toBe("discard");
  });
});

describe("counts and steps", () => {
  it("leaves decisions editable before handoff and locks them from AI onwards", () => {
    for (const name of ["decide", "self-decide", "handoff"] as const) {
      expect(mergeFixtures[name].snapshot.run?.items.some((item) => item.locked)).toBe(false);
    }
    expect(mergeFixtures["ai-working"].snapshot.run?.items.some((item) => item.locked)).toBe(true);
  });

  it("keeps the item tallies disjoint and excludes rule-settled items", () => {
    const run = mergeFixtures.decide.snapshot.run;
    if (run === null) throw new Error("Decide fixture needs a run");
    expect(mergeCounts(run)).toEqual({
      total: 5,
      you: 1,
      ai: 1,
      forAi: 1,
      left: 3,
      undecided: 2,
      waiting: 0,
    });
    const [first, ...rest] = run.items;
    if (first === undefined) throw new Error("Decide fixture needs items");
    const withRule = {
      ...run,
      items: [
        {
          ...first,
          decision: {
            by: "rule" as const,
            choice: "upstream" as const,
            result: "sha",
            at: run.updatedAt,
          },
        },
        ...rest,
      ],
    };
    expect(mergeCounts(withRule)).toEqual({
      total: 4,
      you: 1,
      ai: 1,
      forAi: 1,
      left: 2,
      undecided: 1,
      waiting: 0,
    });
  });

  it("uses pre-handoff, post-handoff and waiting counts at the right steps", () => {
    expect(view("decide").countsLine).toBe("1 by you · 1 by AI · 1 for AI · 2 undecided");
    expect(view("ai-working").countsLine).toBe("2 by you · 1 by AI · 2 left for AI");
    expect(view("yours-to-decide").countsLine).toBe("3 by you · 1 by AI · 1 left for AI");
    expect(view("rules").countsLine).toBeNull();
    expect(view("discard-gone").countsLine).toBeNull();
  });

  it("claims no checked files until the rules finish", () => {
    const running = updatedRunFixture(mergeFixtures.rules, (run) => ({
      ...run,
      files: 7,
      progress: { label: "Checking files" },
    }));
    const result = mergeView(source(running), null, gt);
    expect(result.headline).toBe("Rules are checking files.");
    expect(result.steps[0]?.detail).toBe("Checking files");
    expect(mergeFixtures.rules.snapshot.run?.files).toBeUndefined();
    expect(view("rules").steps[0]?.detail).toBe("Checking files");
    expect(mergeFixtures.stopped.snapshot.run?.files).toBeUndefined();
    expect(view("stopped").steps[0]?.detail).toBeNull();
  });

  it("maps a waiting AI step with no work left to the checks", () => {
    const ai = mergeFixtures["ai-working"].snapshot.run?.ai;
    if (ai === undefined) throw new Error("AI fixture needs AI state");
    const waiting = updatedRunFixture(mergeFixtures.checks, (run) => ({
      ...run,
      step: "ai",
      status: "waiting",
      ai,
    }));
    expect(mergeView(source(waiting), null, gt)).toMatchObject({
      screen: "checks",
      headline: "Every item is decided.",
      button: { label: "Merge v9.9.0", detail: "Ready for the checks", badge: false },
      currentStep: { number: 4, name: "Checks" },
    });
    expect(mergeView(source(waiting), null, gt).steps[3]?.state).toBe("current");
  });

  it("builds seven named steps with details only on current, done or skipped rows", () => {
    const steps = view("self-checks").steps;
    expect(steps.map((step) => step.name)).toEqual([
      "Rules",
      "Your decisions",
      "AI",
      "Checks",
      "Merged locally",
      "Push and PR",
      "Merge into main",
    ]);
    expect(steps.map((step) => step.state)).toEqual([
      "done",
      "done",
      "skipped",
      "current",
      "waiting",
      "waiting",
      "waiting",
    ]);
    expect(steps[0]?.detail).toBe("12 files checked");
    expect(steps[1]?.detail).toBe("5 by you");
    expect(steps[2]?.detail).toBe("Not needed, you decided everything");
    expect(steps[3]?.detail).toBe("2 failed");
    expect(steps[4]?.detail).toBeNull();
    expect(view("self-checks").currentStep).toEqual({ number: 4, name: "Checks" });
    expect(view("found").steps).toEqual([]);
  });

  it("describes AI fixes and shipping progress", () => {
    expect(view("ship-pr").steps[5]?.detail).toBe("Branch pushed");
    expect(view("ship-ci").steps[5]?.detail).toBe("PR #42, CI is running");
    expect(view("ship-merge").steps[5]?.detail).toBe("PR #42, CI is green");
    expect(view("merged").steps[6]?.detail).toBe("v9.9.0 is in main");
  });

  it("keeps every running local commit in the working checks-pass screen", () => {
    const withoutCommit = updatedRunFixture(mergeFixtures["checks-pass"], (run) => ({
      ...run,
      step: "commit",
      status: "running",
    }));
    const withCommit = updatedRunFixture(mergeFixtures.complete, (run) => ({
      ...run,
      status: "running",
    }));
    for (const fixture of [withoutCommit, withCommit]) {
      expect(mergeView(source(fixture), null, gt)).toMatchObject({
        screen: "checks-pass",
        tone: "working",
        headline: "Finishing the merge locally",
        button: { label: "Merge v9.9.0", detail: "Finishing the merge locally", badge: false },
        need: null,
      });
    }
  });

  it("uses the main-moved explanation when stop lines are absent or empty", () => {
    const withoutStop = updatedRunFixture(mergeFixtures["ship-merge"], (run) => {
      if (run.ship === undefined) throw new Error("Ship fixture needs shipping state");
      return {
        ...run,
        status: "stopped",
        ship: { ...run.ship, stage: "main-moved" },
      };
    });
    const emptyStop = updatedRunFixture(mergeFixtures["main-moved"], (run) => {
      if (run.stop === undefined) throw new Error("Main-moved fixture needs a stop");
      return { ...run, stop: { ...run.stop, lines: [] } };
    });
    for (const fixture of [withoutStop, emptyStop]) {
      expect(mergeView(source(fixture), null, gt).headline).toBe(
        "Main moved, so the pull request cannot be merged.",
      );
    }
  });

  it("marks finished steps done and leaves outside steps without evidence blank", () => {
    expect(view("merged").steps.every((step) => step.state === "done")).toBe(true);
    expect(view("outside").steps.every((step) => step.state === "done")).toBe(true);
    expect(view("self-merged").steps.map((step) => step.state)).toEqual([
      "done",
      "done",
      "skipped",
      "done",
      "done",
      "done",
      "done",
    ]);

    const outside = updatedRunFixture(mergeFixtures.outside, (run) => ({ ...run, items: [] }));
    const steps = mergeView(source(outside), null, gt).steps;
    expect(steps[1]?.detail).toBeNull();
    expect(steps[3]?.detail).toBeNull();
    expect(steps[5]?.detail).toBeNull();
  });

  it("says what the checks are doing instead of offering them again", () => {
    expect(view("checks").steps[3]?.detail).toBe("Ready to run");
    expect(view("checks-running").steps[3]?.detail).toBe("Running");
    expect(view("ai-fixing-checks").steps[3]?.detail).toBe("AI is fixing them");
  });

  it("offers no merge in the step detail once the pull request is merged", () => {
    const merged = updatedRunFixture(mergeFixtures["ship-merge"], (run) => ({
      ...run,
      ship: { ...run.ship!, mergedAt: run.updatedAt },
    }));
    expect(mergeView(source(merged), null, gt).steps[6]?.detail).toBeNull();
  });

  it("keeps the checked file count unless the rules step itself halted", () => {
    for (const status of ["stopped", "interrupted"] as const) {
      const fixture = updatedRunFixture(mergeFixtures["self-checks"], (run) => ({
        ...run,
        status,
      }));
      expect(mergeView(source(fixture), null, gt).steps[0]?.detail).toBe("12 files checked");
    }
  });

  it("says a failed close stopped while closing", () => {
    const fixture = updatedRunFixture(mergeFixtures["removal-failed"], (run) => ({
      ...run,
      removal: { ...run.removal!, reason: "close" },
    }));
    expect(mergeView(source(fixture), null, gt).button?.detail).toBe("Stopped: Closing");
  });

  it("shortens commit ids in the step detail", () => {
    const fixture = updatedRunFixture(mergeFixtures.complete, (run) => {
      if (run.commit === undefined) throw new Error("Complete fixture needs a commit");
      return { ...run, commit: { ...run.commit, sha: "1234567890abcdef" } };
    });
    expect(mergeView(source(fixture), null, gt).steps[4]?.detail).toBe("Commit 1234567890");
  });

  it("allows discard before push and after a closed PR, never after push or completion", () => {
    expect(view("decide").canDiscard).toBe(true);
    expect(view("ship-push").canDiscard).toBe(true);
    expect(view("ship-pr").canDiscard).toBe(false);
    expect(view("pr-closed").canDiscard).toBe(true);
    expect(view("merged").canDiscard).toBe(false);
    expect(view("discard-removing").canDiscard).toBe(false);
    const pushedFact = updatedRunFixture(mergeFixtures["ship-push"], (run) => ({
      ...run,
      facts: { ...run.facts, "branch-pushed": { state: "yes" } },
    }));
    expect(mergeView(source(pushedFact), null, gt).canDiscard).toBe(false);
  });

  it("treats an unlocked user decision as waiting for Done", () => {
    expect(view("yours-to-decide")).toMatchObject({
      screen: "yours-to-decide",
      need: "Decide src/file-4.ts.",
    });
    const onlyFinishing = updatedRunFixture(mergeFixtures["yours-to-decide"], (run) => {
      const finishing = run.items.find((item) => item.path === "src/file-4.ts");
      if (finishing === undefined) throw new Error("Fixture needs a finishing item");
      return { ...run, items: [finishing] };
    });
    expect(mergeView(source(onlyFinishing), null, gt)).toMatchObject({
      screen: "yours-to-decide",
      need: "Press Done when src/file-4.ts is right.",
    });
  });

  it("counts an item waiting for Done only in the waiting-for-you sentence", () => {
    const mixed = updatedRunFixture(mergeFixtures["yours-to-decide"], (run) => {
      const [, , forAi, finishing] = run.items;
      const waiting = mergeFixtures.decide.snapshot.run?.items[0];
      if (forAi === undefined || finishing === undefined || waiting === undefined) {
        throw new Error("Fixtures need items");
      }
      return {
        ...run,
        items: [
          finishing,
          { ...waiting, path: "src/waiting.ts", assigned: "you" },
          forAi,
          { ...forAi, path: "src/other.ts" },
        ],
      };
    });
    const run = mixed.snapshot.run;
    if (run === null) throw new Error("Mixed fixture needs a run");
    const counts = mergeCounts(run);
    expect(counts).toMatchObject({ total: 4, you: 1, left: 3, undecided: 1, waiting: 1 });
    expect(counts.you + counts.ai + counts.forAi + counts.undecided).toBe(counts.total);
    const result = mergeView(source(mixed), null, gt);
    expect(result.button?.detail).toBe("Waiting for you: 2 items");
    expect(result.countsLine).toBe("1 by you · 0 by AI · 2 left for AI · 1 waiting for you");
    expect(result.steps[2]?.detail).toBe("0 by AI, 2 left for AI");
  });

  it("derives merge into main and its refusal from the shipping stage", () => {
    expect(view("ship-merge")).toMatchObject({
      screen: "ship-merge",
      currentStep: { number: 7, name: "Merge into main" },
    });
    expect(view("ship-merge").steps[6]?.detail).toBe("Ready to merge");
    const mainMoved = updatedRunFixture(mergeFixtures["ship-merge"], (run) => {
      if (run.ship === undefined) throw new Error("Ship fixture needs shipping state");
      return { ...run, ship: { ...run.ship, stage: "main-moved" } };
    });
    expect(mergeView(source(mainMoved), null, gt)).toMatchObject({
      button: { detail: "Stopped: Merge into main" },
      currentStep: { number: 7, name: "Merge into main" },
    });
    expect(mergeView(source(mainMoved), null, gt).steps[6]?.detail).toBeNull();
    expect(view("merge-refused").steps[6]?.detail).toBeNull();
    expect(
      view("ship-merge")
        .steps.slice(5)
        .map((step) => step.state),
    ).toEqual(["done", "current"]);
    expect(view("merge-refused")).toMatchObject({
      screen: "merge-refused",
      currentStep: { number: 7, name: "Merge into main" },
    });
    const stop = mergeFixtures["push-refused"].snapshot.run?.stop;
    if (stop === undefined) throw new Error("Stopped fixture needs a stop");
    const closedPr = updatedRunFixture(mergeFixtures["pr-closed"], (run) => ({
      ...run,
      status: "stopped",
      stop,
    }));
    expect(mergeView(source(closedPr), null, gt).screen).toBe("pr-refused");
  });

  it("maps a rebuilding removal to rules without offering discard", () => {
    const rebuilding = updatedRunFixture(mergeFixtures.rules, (run) => ({
      ...run,
      status: "removing",
      removal: {
        reason: "rebuild",
        stage: "folder",
        from: { step: "rules", status: "running" },
      },
    }));
    expect(mergeView(source(rebuilding), null, gt)).toMatchObject({
      screen: "rules",
      tone: "working",
      headline: "The merge is being rebuilt. Your choices are kept.",
      button: { label: "Merge v9.9.0", detail: "Rebuilding the merge", badge: false },
      canDiscard: false,
    });
    const failed = updatedRunFixture(rebuilding, (run) => {
      if (run.removal === undefined) throw new Error("Rebuild fixture needs removal state");
      return { ...run, removal: { ...run.removal, error: "The folder is locked." } };
    });
    expect(mergeView(source(failed), null, gt).screen).toBe("removal-failed");
  });

  it("counts failed checks during AI check and CI fixes", () => {
    const wrongFixedCount = updatedRunFixture(mergeFixtures["ai-fixing-checks"], (run) => ({
      ...run,
      checks: { ...run.checks, fixed: { you: 0, ai: 9 } },
    }));
    expect(mergeView(source(wrongFixedCount), null, gt)).toMatchObject({
      screen: "ai-fixing-checks",
      headline: "AI is fixing 2 checks",
    });

    const ai = mergeFixtures["ai-fixing-checks"].snapshot.run?.ai;
    const items = mergeFixtures["self-checks"].snapshot.run?.items;
    if (ai === undefined || items === undefined) throw new Error("AI fixture needs AI state");
    const ci = updatedRunFixture(mergeFixtures["ci-failed"], (run) => ({
      ...run,
      status: "running",
      items,
      ai: { ...ai, purpose: "ci" },
    }));
    expect(mergeView(source(ci), null, gt)).toMatchObject({
      screen: "ai-fixing-checks",
      headline: "AI is fixing 2 checks",
    });
  });

  it("shows what AI asks while it fixes checks or CI, at the step it asks from", () => {
    const requests = [
      { fixture: "ai-question", headline: "AI has a question." },
      { fixture: "ai-reopen", headline: "AI asks to reopen one of your choices." },
    ] as const;
    const steps = [
      { fixture: "checks-failed", purpose: "checks", number: 4, name: "Checks" },
      { fixture: "ci-failed", purpose: "ci", number: 6, name: "Push and PR" },
    ] as const;
    for (const asked of requests) {
      const ai = mergeFixtures[asked.fixture].snapshot.run?.ai;
      if (ai === undefined) throw new Error("AI fixture needs AI state");
      for (const step of steps) {
        const fixing = updatedRunFixture(mergeFixtures[step.fixture], (run) => ({
          ...run,
          ai: { ...ai, purpose: step.purpose },
        }));
        expect(mergeView(source(fixing), null, gt)).toMatchObject({
          screen: asked.fixture,
          tone: "waiting",
          headline: asked.headline,
          currentStep: { number: step.number, name: step.name },
        });
      }
    }
  });

  it("names the removal, not the step it came from, after a restart", () => {
    const interrupted = (reason: "discard" | "close") =>
      updatedRunFixture(mergeFixtures["resume-checks"], (run) => ({
        ...run,
        removal: { reason, stage: "folder", from: { step: "checks", status: "running" } },
      }));
    expect(mergeView(source(interrupted("discard")), null, gt)).toMatchObject({
      screen: "resume",
      headline: "The app restarted during the removal.",
      canDiscard: false,
    });
    expect(mergeView(source(interrupted("close")), null, gt)).toMatchObject({
      screen: "resume",
      headline: "The app restarted while closing the merge.",
    });
  });

  it("reports the checks AI fixed after the checks pass", () => {
    const ai = mergeFixtures["ai-fixing-checks"].snapshot.run?.ai;
    const items = mergeFixtures["self-checks"].snapshot.run?.items;
    if (ai === undefined || items === undefined) throw new Error("AI fixture needs AI state");
    for (const purpose of ["checks", "ci"] as const) {
      const passed = updatedRunFixture(mergeFixtures["checks-pass"], (run) => ({
        ...run,
        items,
        checks: { ...run.checks, fixed: { you: 0, ai: 2 } },
        ai: { ...ai, purpose, state: "finished" },
      }));
      expect(mergeView(source(passed), null, gt).steps[2]?.detail).toBe("AI fixed 2 checks");
    }
    const nothingCounted = (["checks", "ci"] as const).map((purpose) =>
      updatedRunFixture(mergeFixtures["ci-failed"], (run) => ({
        ...run,
        items,
        ai: { ...ai, purpose },
      })),
    );
    for (const fixture of nothingCounted) {
      expect(mergeView(source(fixture), null, gt).steps[2]?.detail).toBe("0 by AI, 0 left for AI");
    }
  });

  it("maps settled AI work and unusual shipping states without losing their meaning", () => {
    const runningFix = updatedRunFixture(mergeFixtures["ci-failed"], (run) => ({
      ...run,
      checks: { ...run.checks, state: "running" },
    }));
    expect(mergeView(source(runningFix), null, gt)).toMatchObject({
      screen: "checks-running",
      tone: "working",
      headline: "Checks are running",
    });

    const stoppedCi = updatedRunFixture(mergeFixtures["ci-failed"], (run) => ({
      ...run,
      status: "stopped",
      stop: {
        step: "ship",
        code: "tool",
        lines: ["error: the check runner stopped"],
        action: "retry",
        hasOutput: false,
      },
    }));
    expect(mergeView(source(stoppedCi), null, gt)).toMatchObject({
      screen: "ci-failed",
      tone: "failed",
      headline: "error: the check runner stopped",
    });

    const resumeShip = updatedRunFixture(mergeFixtures["ship-ci"], (run) => ({
      ...run,
      status: "interrupted",
    }));
    expect(mergeView(source(resumeShip), null, gt)).toMatchObject({
      screen: "resume",
      headline: "The app restarted during Push and PR.",
      currentStep: { number: 6, name: "Push and PR" },
    });
  });

  it("shows a git stop after AI work on the shared screen, also when main moved", () => {
    const ship = mergeFixtures["main-moved"].snapshot.run?.ship;
    if (ship === undefined) throw new Error("Main-moved fixture needs shipping state");
    const stoppedIn = (code: "git" | "ai", shipping?: typeof ship) =>
      updatedRunFixture(mergeFixtures["ai-stopped"], (run) => ({
        ...run,
        ...(shipping === undefined ? {} : { ship: shipping }),
        stop: { step: "ai", code, lines: ["The branch moved."], action: "retry", hasOutput: false },
      }));

    for (const fixture of [stoppedIn("git"), stoppedIn("git", ship)]) {
      expect(mergeView(source(fixture), null, gt)).toMatchObject({
        screen: "stopped",
        tone: "failed",
        headline: "AI stopped.",
        currentStep: { number: 3 },
      });
    }
    expect(mergeView(source(stoppedIn("ai")), null, gt).screen).toBe("ai-stopped");
  });

  it("removes the step list only after a discard is verified", () => {
    expect(view("discard-gone")).toMatchObject({ steps: [], currentStep: null, countsLine: null });
    expect(view("discard-removing").steps).toHaveLength(7);
  });

  it("keeps merge into main done while a close removal runs", () => {
    const closing = updatedRunFixture(mergeFixtures.merged, (run) => ({
      ...run,
      status: "removing",
      removal: {
        reason: "close",
        stage: "folder",
        from: { step: "land", status: "done" },
      },
    }));
    expect(mergeView(source(closing), null, gt)).toMatchObject({
      screen: "discard-removing",
      tone: "working",
      headline: "The merge folder is being removed.",
      button: { label: "Merge v9.9.0", detail: "Removing the folder", badge: false },
    });
    expect(mergeView(source(closing), null, gt).steps[6]).toMatchObject({
      state: "done",
      detail: "v9.9.0 is in main",
    });

    const failed = updatedRunFixture(closing, (run) => {
      if (run.removal === undefined) throw new Error("Closing fixture needs removal state");
      return { ...run, removal: { ...run.removal, error: "The folder is locked." } };
    });
    expect(mergeView(source(failed), null, gt)).toMatchObject({
      screen: "removal-failed",
      headline: "The folder could not be removed.",
    });
    expect(mergeView(source(failed), null, gt).headline).not.toContain("discard");
  });

  it("does not claim an outside run was entirely decided without user decisions", () => {
    const outside = updatedRunFixture(mergeFixtures.outside, (run) => ({ ...run, items: [] }));
    const steps = mergeView(source(outside), null, gt).steps;
    expect(steps[2]?.state).not.toBe("skipped");
    expect(steps[2]?.detail).not.toBe("Not needed, you decided everything");
  });

  it("offers fixing here only when a finding names a merged item", () => {
    const named = updatedRunFixture(mergeFixtures["checks-failed"], (run) => ({
      ...run,
      checks: {
        ...run.checks,
        results: run.checks.results.map((check) => ({
          ...check,
          findings: [{ path: run.items[0]!.path, message: "Fake." }],
        })),
      },
    }));
    expect(mergeView(source(named), null, gt).need).toBe("Fix them here or let AI do it.");
    expect(view("checks-failed").need).toBe(
      "Let AI fix them, or fix them in the merge folder and run the checks again.",
    );
  });

  it("asks only for the user's own steps when no finding is AI's to fix", () => {
    const yours = updatedRunFixture(mergeFixtures["checks-failed"], (run) => ({
      ...run,
      checks: {
        ...run.checks,
        results: run.checks.results.map((check) => ({
          ...check,
          findings: [{ message: "Fake.", userOnly: true }],
        })),
      },
    }));
    expect(mergeView(source(yours), null, gt).need).toBe(
      "Only you can do these steps. Then run the checks again.",
    );
  });

  it("maps need cards and release errors without losing server copy", () => {
    expect(view("decide").need).toBe("2 items are undecided.");
    expect(view("self-decide").need).toBe(
      "The checks come next. Your choices are locked from then on.",
    );
    expect(view("ai-question").need).toBe("Which result should I keep?");
    expect(view("ai-reopen").need).toBe("src/file-3.ts: May I reconsider this choice?");
    expect(view("release-check-failed").need).toBe("Could not reach GitHub.");
    expect(view("blocked-tools").need).toBe("Install the missing merge tools.");
  });
});

describe("shared copy", () => {
  it("pluralises item and check labels", () => {
    expect([1, 2].map((count) => mergeItemCount(count, gt))).toEqual(["1 item", "2 items"]);
    expect([1, 2].map((count) => mergeCheckCount(count, gt))).toEqual(["1 check", "2 checks"]);
  });

  it("formats release dates in the requested locale and SAST", () => {
    const value = "2026-12-27T08:00:00.000Z";
    const locale = "fr-FR";
    expect(mergeSastDate(value, locale)).toBe(
      new Intl.DateTimeFormat(locale, {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "Africa/Johannesburg",
      }).format(new Date(value)),
    );
  });
});

it("reads a merged pull request on its way into main, with nothing left to do or discard", () => {
  const { snapshot, review } = mergeFixtures["ship-merge"];
  const run = snapshot.run!;
  const merged = { ...run, ship: { ...run.ship!, mergedAt: "2026-12-27T09:08:00.000Z" } };
  const view = mergeRunView(
    {
      state: "ready",
      snapshot: {
        ...snapshot,
        run: { ...merged, facts: mergeFixtures.discard.snapshot.run!.facts },
      },
      reconnecting: false,
    },
    review,
    gt,
  )!;

  expect(view.headline).toBe("PR #42 is merged. Reading origin/main.");
  expect(view.button?.detail).toBe("Reading origin/main");
  expect(view.tone).toBe("working");
  expect(view.need).toBeNull();
  expect(view.canDiscard).toBe(false);
});
