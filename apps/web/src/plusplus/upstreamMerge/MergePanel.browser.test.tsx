import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import type { Snapshot } from "@t3tools/contracts/plusplus/upstreamMerge";
import { useGT } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { MergePanel, ReleaseOffer, type OfferCommands } from "./MergePanel";
import { mergeFixtures } from "./mergeFixtures";
import type { MergeCommand, MergeCommandName, MergeHandle } from "./mergeState";
import { mergeRunView, mergeView, type MergeSource } from "./mergeView.logic";

const projectRef = {
  environmentId: EnvironmentId.make("environment-test"),
  projectId: ProjectId.make("project-1"),
};

function fakeCommand<Name extends MergeCommandName>(): MergeCommand<Name> {
  return {
    allowed: true,
    pending: false,
    error: null,
    run: vi.fn().mockResolvedValue(true),
  };
}

function fakeCommands(): OfferCommands {
  return {
    start: fakeCommand<"start">(),
    setOffer: fakeCommand<"setOffer">(),
    fix: fakeCommand<"fixBlocker">(),
    cancelFix: fakeCommand<"cancelFix">(),
    checkRelease: fakeCommand<"checkRelease">(),
  };
}

function useHandle(name: keyof typeof mergeFixtures, snapshot?: Snapshot): MergeHandle {
  const gt = useGT();
  const fixture = mergeFixtures[name];
  const source: MergeSource = {
    state: "ready",
    snapshot: snapshot ?? fixture.snapshot,
    reconnecting: false,
  };
  return {
    projectRef,
    source,
    review: fixture.review,
    view: mergeView(source, fixture.review, gt),
    runView: mergeRunView(source, fixture.review, gt),
  };
}

function PanelSubject({
  name,
  snapshot,
}: {
  readonly name: keyof typeof mergeFixtures;
  readonly snapshot?: Snapshot | undefined;
}) {
  const merge = useHandle(name, snapshot);
  return <MergePanel merge={merge} onClose={() => {}} />;
}

function SourcePanelSubject({ source }: { readonly source: MergeSource }) {
  const gt = useGT();
  const merge: MergeHandle = {
    projectRef,
    source,
    review: null,
    view: mergeView(source, null, gt),
    runView: mergeRunView(source, null, gt),
  };
  return <MergePanel merge={merge} onClose={() => {}} />;
}

function OfferSubject({
  name,
  snapshot,
  commands,
  onClose,
}: {
  readonly name: keyof typeof mergeFixtures;
  readonly snapshot?: Snapshot | undefined;
  readonly commands: OfferCommands;
  readonly onClose: () => void;
}) {
  const merge = useHandle(name, snapshot);
  return <ReleaseOffer merge={merge} commands={commands} onClose={onClose} />;
}

function offer(name: keyof typeof mergeFixtures, commands: OfferCommands, onClose = () => {}) {
  return <OfferSubject name={name} commands={commands} onClose={onClose} />;
}

function offerSnapshot(
  name: keyof typeof mergeFixtures,
  commands: OfferCommands,
  snapshot: Snapshot,
) {
  return <OfferSubject name={name} commands={commands} onClose={() => {}} snapshot={snapshot} />;
}

it("shows the accepted offer and starts the page once", async () => {
  const commands = fakeCommands();
  const onClose = vi.fn();
  let finishStart: ((started: boolean) => void) | undefined;
  vi.mocked(commands.start.run).mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        finishStart = resolve;
      }),
  );
  await using screen = await render(offer("found", commands, onClose));

  await expect.element(screen.getByText("Should I merge this now?")).toBeVisible();
  await expect.element(screen.getByText("Yes, nothing is in the way")).toBeVisible();
  await expect.element(screen.getByText("Starting changes nothing on main.")).toBeVisible();
  await expect.element(screen.getByText("v9.9.0 is out.")).not.toBeInTheDocument();
  await expect.element(screen.getByText(/Estimate from a trial merge:/)).toBeVisible();
  const start = screen.getByRole("button", { name: "Start merge" });
  const more = screen.getByRole("button", { name: "More" });
  expect(
    start.element().compareDocumentPosition(more.element()) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);
  await expect.element(more).toHaveAttribute("aria-expanded", "false");
  expect(more.element().querySelector("svg")).not.toBeNull();

  await userEvent.dblClick(start);
  await expect.element(screen.getByRole("button", { name: "Starting…" })).toBeDisabled();
  expect(commands.start.run).toHaveBeenCalledTimes(1);
  finishStart?.(true);
  await vi.waitFor(() => expect(screen.router?.state.location.pathname).toBe("/upstream-merge"));
  expect(onClose).toHaveBeenCalledTimes(1);

  await userEvent.click(more);
  await expect
    .element(screen.getByRole("button", { name: "Less" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(screen.getByText("Can it merge?")).toBeVisible();
  await expect.element(screen.getByText(/\(SAST\)/)).toBeVisible();
});

it("keeps Not now and Skip distinct and closes only after success", async () => {
  const commands = fakeCommands();
  const onClose = vi.fn();
  await using screen = await render(offer("found", commands, onClose));

  await userEvent.click(screen.getByRole("button", { name: "Not now" }));
  expect(commands.setOffer.run).toHaveBeenCalledWith({
    projectId: "project-1",
    tag: "v9.9.0",
    to: "later",
  });
  expect(onClose).toHaveBeenCalledTimes(1);

  await userEvent.click(screen.getByRole("button", { name: "Skip this release" }));
  expect(commands.setOffer.run).toHaveBeenCalledWith({
    projectId: "project-1",
    tag: "v9.9.0",
    to: "skip",
  });
  expect(onClose).toHaveBeenCalledTimes(2);
});

it("keeps a quiet offer without Not now", async () => {
  const commands = fakeCommands();
  await using screen = await render(offer("later", commands));
  await expect.element(screen.getByRole("button", { name: "Start merge" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Not now" })).not.toBeInTheDocument();
  await expect.element(screen.getByText("Skip stays quiet until a newer release.")).toBeVisible();
});

it("never offers Start while checking and retries a failed check", async () => {
  const commands = fakeCommands();
  await using screen = await render(offer("release-checking", commands));
  await expect.element(screen.getByText("Checking if v9.9.0 can merge.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();

  await screen.rerender(offer("release-check-failed", commands));
  await expect.element(screen.getByText("Could not check v9.9.0.")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(commands.checkRelease.run).toHaveBeenCalledWith({ projectId: "project-1" });
});

it("shows a release-check error only for the tag checked in this panel", async () => {
  const commands = fakeCommands();
  await using screen = await render(offer("release-check-failed", commands));
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  const failed = {
    ...commands,
    checkRelease: {
      ...commands.checkRelease,
      error: {
        code: "operation_failed",
        message: "The release check failed.",
        input: { projectId: projectRef.projectId },
      },
    },
  };
  await screen.rerender(offer("release-check-failed", failed));
  await expect.element(screen.getByText("The release check failed.")).toBeVisible();

  const original = mergeFixtures["release-check-failed"].snapshot;
  const newer = {
    ...original,
    release: { ...original.release, tag: "v9.10.0" },
  };
  await screen.rerender(offerSnapshot("release-check-failed", failed, newer));
  await expect.element(screen.getByText("The release check failed.")).not.toBeInTheDocument();
});

it("shows plain blocker reasons and the matching fixes", async () => {
  const commands = fakeCommands();
  await using screen = await render(offer("blocked-history", commands));
  await expect.element(screen.getByText("Should I merge this now?")).toBeVisible();
  await expect
    .element(screen.getByText(/Part of the history you share with upstream/))
    .toBeVisible();
  const verdict = screen.getByText("Should I merge this now?").element().parentElement;
  expect(verdict?.className).toContain("bg-destructive/10");
  expect(verdict?.querySelector(".text-muted-foreground")).toBeNull();
  await expect
    .element(screen.getByText("v9.9.0 is out, but it cannot start yet."))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Get the missing history" }));
  expect(commands.fix.run).toHaveBeenCalledWith({ projectId: "project-1", kind: "history" });

  await screen.rerender(offer("blocked-tools", commands));
  await expect.element(screen.getByRole("button", { name: "Check again" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "More" }));
  expect(screen.getByText("Can it merge?").element().nextElementSibling?.textContent).toBe(
    "Install the missing merge tools.",
  );
  await screen.rerender(offer("blocked-app-outdated", commands));
  await expect.element(screen.getByRole("button", { name: "Check again" })).toBeVisible();
  expect(screen.getByText("Can it merge?").element().nextElementSibling?.textContent).toBe(
    "Update the app before starting this merge.",
  );
});

it("asks a second time before confirming real folder files", async () => {
  const commands = fakeCommands();
  vi.mocked(commands.fix.run).mockResolvedValue(false);
  const original = mergeFixtures["blocked-folder"].snapshot;
  await using screen = await render(offer("blocked-folder", commands));

  await userEvent.click(screen.getByRole("button", { name: "Remove the old folder" }));
  expect(commands.fix.run).toHaveBeenNthCalledWith(1, { projectId: "project-1", kind: "folder" });
  expect(commands.fix.run).not.toHaveBeenCalledWith(
    expect.objectContaining({ confirmFiles: expect.anything() }),
  );

  const blocker = original.release.blocker;
  if (blocker === undefined) throw new Error("folder fixture needs a blocker");
  const snapshot: Snapshot = {
    ...original,
    release: {
      ...original.release,
      blocker: {
        ...blocker,
        files: ["package.json", "src/local.ts"],
        fileCount: 2,
      },
    },
  };
  const confirmedCommands = {
    ...commands,
    fix: {
      ...commands.fix,
      error: {
        code: "has_files",
        message: "The folder has files.",
        input: { projectId: projectRef.projectId, kind: "folder" as const },
      },
    },
  };
  await screen.rerender(offerSnapshot("blocked-folder", confirmedCommands, snapshot));

  await expect.element(screen.getByText("package.json", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("src/local.ts", { exact: true })).toBeVisible();
  await expect.element(screen.getByText(/2 files are still in the old folder/)).toBeVisible();
  await expect.element(screen.getByText("The folder has files.")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Remove the old folder" }));
  expect(commands.fix.run).toHaveBeenNthCalledWith(2, {
    projectId: "project-1",
    kind: "folder",
    confirmFiles: 2,
  });

  const fixButton = screen.getByRole("button", { name: "Remove the old folder" }).element();
  const runningSnapshot: Snapshot = {
    ...snapshot,
    release: {
      ...snapshot.release,
      blocker: {
        ...blocker,
        fix: "running",
        progress: { label: "Removing files", done: 1, total: 2 },
      },
    },
  };
  const runningCommands = { ...commands, fix: { ...commands.fix, pending: true } };
  await screen.rerender(offerSnapshot("blocked-folder", runningCommands, runningSnapshot));
  await expect
    .element(screen.getByText(/2 files are still in the old folder/))
    .not.toBeInTheDocument();
  const runningButton = screen.getByRole("button", { name: "Removing the old folder" });
  expect(runningButton.element()).toBe(fixButton);
  await expect.element(runningButton).toHaveAttribute("aria-disabled", "true");
  await expect.element(screen.getByRole("progressbar", { name: "Removing files" })).toBeVisible();
  const untotalledSnapshot: Snapshot = {
    ...runningSnapshot,
    release: {
      ...runningSnapshot.release,
      blocker: { ...blocker, fix: "running", progress: { label: "Removing files", done: 1 } },
    },
  };
  await screen.rerender(offerSnapshot("blocked-folder", runningCommands, untotalledSnapshot));
  const untotalled = screen.getByRole("progressbar", { name: "Removing files" });
  await expect.element(untotalled).not.toHaveAttribute("aria-valuenow");
  await expect.element(untotalled).not.toHaveAttribute("aria-valuemax");

  const changedSnapshot: Snapshot = {
    ...snapshot,
    release: {
      ...snapshot.release,
      blocker: {
        ...blocker,
        files: ["package.json", "src/local.ts", "notes.txt"],
        fileCount: 3,
      },
    },
  };
  const changedCommands = {
    ...commands,
    fix: {
      ...commands.fix,
      error: {
        code: "has_files",
        message: "The folder now has 3 files.",
        input: { projectId: projectRef.projectId, kind: "folder" as const, confirmFiles: 2 },
      },
    },
  };
  await screen.rerender(offerSnapshot("blocked-folder", changedCommands, changedSnapshot));
  await expect
    .element(screen.getByText("The files changed. Check the new list before confirming again."))
    .toBeVisible();
  await expect.element(screen.getByText(/3 files are still in the old folder/)).toBeVisible();
  await expect.element(screen.getByText("notes.txt", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("The folder now has 3 files.")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Remove the old folder" }));
  expect(commands.fix.run).toHaveBeenNthCalledWith(3, {
    projectId: "project-1",
    kind: "folder",
    confirmFiles: 3,
  });

  await screen.rerender(
    <div>{offerSnapshot("blocked-folder", changedCommands, changedSnapshot)}</div>,
  );
  await expect
    .element(screen.getByText(/3 files are still in the old folder/))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("The folder now has 3 files.")).not.toBeInTheDocument();
});

it("requires this panel's own refusal for the current tag before confirming files", async () => {
  const commands = fakeCommands();
  const original = mergeFixtures["blocked-folder"].snapshot;
  const blocker = original.release.blocker;
  if (blocker === undefined) throw new Error("folder fixture needs a blocker");
  const snapshot: Snapshot = {
    ...original,
    release: {
      ...original.release,
      blocker: { ...blocker, files: ["notes.txt"], fileCount: 1 },
    },
  };
  await using screen = await render(
    <div>{offerSnapshot("blocked-folder", commands, snapshot)}</div>,
  );
  await expect.element(screen.getByText("notes.txt", { exact: true })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Remove the old folder" }));
  expect(commands.fix.run).toHaveBeenLastCalledWith({ projectId: "project-1", kind: "folder" });

  const refused = {
    ...commands,
    fix: {
      ...commands.fix,
      error: {
        code: "has_files",
        message: "The folder has files.",
        input: { projectId: projectRef.projectId, kind: "folder" as const },
      },
    },
  };
  await screen.rerender(<div>{offerSnapshot("blocked-folder", refused, snapshot)}</div>);
  await expect.element(screen.getByText("notes.txt", { exact: true })).toBeVisible();
  const confirmation = screen
    .getByText("Confirm again to remove the folder and these files.")
    .element().parentElement;
  expect(confirmation).toHaveFocus();
  expect(
    confirmation!.compareDocumentPosition(
      screen.getByRole("button", { name: "Remove the old folder" }).element(),
    ) & Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);

  await screen.rerender(<div />);
  await screen.rerender(<div>{offerSnapshot("blocked-folder", refused, snapshot)}</div>);
  await expect.element(screen.getByText("notes.txt", { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("The folder has files.")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Remove the old folder" }));
  expect(commands.fix.run).toHaveBeenLastCalledWith({ projectId: "project-1", kind: "folder" });

  const newerSnapshot: Snapshot = {
    ...snapshot,
    release: { ...snapshot.release, tag: "v9.10.0" },
  };
  await screen.rerender(<div>{offerSnapshot("blocked-folder", refused, newerSnapshot)}</div>);
  await expect.element(screen.getByText("notes.txt", { exact: true })).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Remove the old folder" }));
  expect(commands.fix.run).toHaveBeenLastCalledWith({ projectId: "project-1", kind: "folder" });
  expect(commands.fix.run).not.toHaveBeenCalledWith(
    expect.objectContaining({ confirmFiles: expect.anything() }),
  );
});

it("keeps a failed fix offered and cancels a running fix", async () => {
  const baseCommands = fakeCommands();
  const commands = {
    ...baseCommands,
    fix: {
      ...baseCommands.fix,
      error: {
        code: "operation_failed",
        message: "History repair failed.",
        input: { projectId: projectRef.projectId, kind: "history" as const },
      },
    },
  };
  await using screen = await render(offer("blocked-history", baseCommands));
  await userEvent.click(screen.getByRole("button", { name: "Get the missing history" }));
  await screen.rerender(offer("blocked-history", commands));
  await expect.element(screen.getByText("History repair failed.")).toBeVisible();
  expect(
    screen
      .getByText("History repair failed.")
      .element()
      .previousElementSibling?.querySelector("button"),
  ).not.toBeNull();
  await expect
    .element(screen.getByRole("button", { name: "Get the missing history" }))
    .toBeEnabled();

  await screen.rerender(offer("blocked-folder", commands));
  await expect.element(screen.getByText("History repair failed.")).not.toBeInTheDocument();

  const original = mergeFixtures["blocked-history"].snapshot;
  const newerSnapshot: Snapshot = {
    ...original,
    release: { ...original.release, tag: "v9.10.0" },
  };
  await screen.rerender(offerSnapshot("blocked-history", commands, newerSnapshot));
  await expect.element(screen.getByText("History repair failed.")).not.toBeInTheDocument();

  const blocker = original.release.blocker;
  if (blocker === undefined) throw new Error("history fixture needs a blocker");
  const snapshot: Snapshot = {
    ...original,
    release: {
      ...original.release,
      blocker: {
        ...blocker,
        fix: "running",
        progress: { label: "Fetching history", done: 2, total: 5 },
      },
    },
  };
  await screen.rerender(offerSnapshot("blocked-history", commands, snapshot));
  await expect
    .element(screen.getByRole("button", { name: "Getting the missing history" }))
    .toBeDisabled();
  await expect
    .element(screen.getByRole("progressbar", { name: "Fetching history" }))
    .toHaveAttribute("aria-valuenow", "2");
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(commands.cancelFix.run).toHaveBeenCalledWith({ projectId: "project-1" });
  const failedCancel = {
    ...commands,
    cancelFix: {
      ...commands.cancelFix,
      error: {
        code: "operation_failed",
        message: "The fix could not be cancelled.",
        input: { projectId: projectRef.projectId },
      },
    },
  };
  await screen.rerender(offerSnapshot("blocked-history", failedCancel, snapshot));
  await expect.element(screen.getByText("The fix could not be cancelled.")).toBeVisible();
  await screen.rerender(offer("blocked-history", failedCancel));
  await expect.element(screen.getByText("The fix could not be cancelled.")).not.toBeInTheDocument();
});

it("shows start and offer errors only for the release that failed", async () => {
  const base = fakeCommands();
  const stale = {
    ...base,
    start: {
      ...base.start,
      error: {
        code: "invalid_state",
        message: "The old start failed.",
        input: { projectId: projectRef.projectId, tag: "v9.8.0" },
      },
    },
    setOffer: {
      ...base.setOffer,
      error: {
        code: "invalid_tag",
        message: "The old offer failed.",
        input: { projectId: projectRef.projectId, tag: "v9.8.0", to: "skip" as const },
      },
    },
  };
  await using screen = await render(offer("found", stale));
  await expect.element(screen.getByText("The old start failed.")).not.toBeInTheDocument();
  await expect.element(screen.getByText("The old offer failed.")).not.toBeInTheDocument();

  const current = {
    ...stale,
    start: {
      ...stale.start,
      error: { ...stale.start.error, input: { projectId: projectRef.projectId, tag: "v9.9.0" } },
    },
    setOffer: {
      ...stale.setOffer,
      error: {
        ...stale.setOffer.error,
        input: { projectId: projectRef.projectId, tag: "v9.9.0", to: "skip" as const },
      },
    },
  };
  await screen.rerender(offer("found", current));
  await expect.element(screen.getByText("The old start failed.")).toBeVisible();
  await expect.element(screen.getByText("The old offer failed.")).toBeVisible();
});

it("shows loading without an offer action", async () => {
  await using screen = await render(<SourcePanelSubject source={{ state: "loading" }} />);
  await expect.element(screen.getByText("Loading the merge…")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();
});

it("offers a newer release instead of the done seen run", async () => {
  const original = mergeFixtures.merged.snapshot;
  if (original.run === null) throw new Error("merged fixture needs a run");
  const snapshot: Snapshot = {
    ...original,
    run: { ...original.run, seenAt: "2026-01-02T00:00:00.000Z" },
    release: { ...original.release, state: "ready", tag: "v9.10.0", attention: "new" },
  };
  await using screen = await render(<PanelSubject name="merged" snapshot={snapshot} />);
  await expect.element(screen.getByRole("heading", { name: "Merge v9.10.0" })).toBeVisible();
  await expect.element(screen.getByText("Should I merge this now?")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start merge" })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Open merge page" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByText("v9.9.0 is merged into main.")).not.toBeInTheDocument();
});

it("groups numbers with the locale in separate bordered tiles", async () => {
  const original = mergeFixtures.found.snapshot;
  if (original.release.trial === undefined) throw new Error("offer fixture needs a trial");
  const snapshot: Snapshot = {
    ...original,
    release: {
      ...original.release,
      trial: {
        ...original.release.trial,
        commits: 2562,
        filesChanged: 1240,
        filesBoth: 168,
        estimate: 63,
      },
    },
  };
  const commands = fakeCommands();
  await using screen = await render(offerSnapshot("found", commands, snapshot));
  await expect.element(screen.getByText("2,562")).toBeVisible();
  await expect.element(screen.getByText("168")).toBeVisible();
  await expect.element(screen.getByText("About 63")).toBeVisible();
  expect(screen.getByText("2,562").element().parentElement?.className).toContain("border");
  expect(screen.getByText("168").element().parentElement?.className).toContain("border");
  expect(screen.getByText("About 63").element().parentElement?.className).toContain("border");
  await userEvent.click(screen.getByRole("button", { name: "More" }));
  await expect.element(screen.getByText(/2,562 commits, 1,240 files changed/)).toBeVisible();
});

it("shows rules progress and the allowed discard", async () => {
  await using screen = await render(<PanelSubject name="rules" />);
  await expect.element(screen.getByText("Step 1 of 7: Rules")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Open merge page" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Discard…" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();
});

it("hides the page action while already on the merge page", async () => {
  await using screen = await render(<PanelSubject name="decide" />, { router: "/upstream-merge" });
  await expect.element(screen.getByText(/Step 2 of 7:/)).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Open merge page" }))
    .not.toBeInTheDocument();
});

it("uses only the page action for a run after rules", async () => {
  await using screen = await render(<PanelSubject name="decide" />);
  await expect.element(screen.getByText(/Step 2 of 7:/)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Open merge page" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Not now" })).not.toBeInTheDocument();
  await expect
    .element(screen.getByRole("button", { name: "Skip this release" }))
    .not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Discard…" })).not.toBeInTheDocument();

  await screen.rerender(<PanelSubject name="stopped" />);
  await expect.element(screen.getByText(/stopped\./)).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Open merge page" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Discard…" })).toBeVisible();
});

it("keeps discard available when rules were interrupted", async () => {
  const original = mergeFixtures.rules.snapshot;
  if (original.run === null) throw new Error("Rules fixture needs a run");
  const snapshot: Snapshot = { ...original, run: { ...original.run, status: "interrupted" } };
  await using screen = await render(<PanelSubject name="rules" snapshot={snapshot} />);
  await expect.element(screen.getByRole("button", { name: "Open merge page" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Discard…" })).toBeVisible();
});

it("renders reconnect, access and every unreadable path without Start", async () => {
  await using screen = await render(<PanelSubject name="unreadable" />);
  const snapshot = mergeFixtures.unreadable.snapshot;
  for (const entry of snapshot.unreadable ?? []) {
    await expect.element(screen.getByText(entry.path, { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("heading", { name: entry.error }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("listitem").getByText(entry.error, { exact: true }))
      .toBeVisible();
  }
  await expect.element(screen.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();

  const found = mergeFixtures.found.snapshot;
  const reconnecting: MergeSource = { state: "ready", snapshot: found, reconnecting: true };
  function Reconnecting() {
    const gt = useGT();
    const merge: MergeHandle = {
      projectRef,
      source: reconnecting,
      review: null,
      view: mergeView(reconnecting, null, gt),
      runView: mergeRunView(reconnecting, null, gt),
    };
    return <MergePanel merge={merge} onClose={() => {}} />;
  }
  await screen.rerender(<Reconnecting />);
  await expect.element(screen.getByText("Reconnecting…")).toBeVisible();

  const unknownSnapshot: Snapshot = { ...found, access: "unknown" };
  await screen.rerender(<PanelSubject name="found" snapshot={unknownSnapshot} />);
  await expect.element(screen.getByText("Could not check your GitHub access.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();
});
