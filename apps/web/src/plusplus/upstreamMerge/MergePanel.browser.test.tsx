// oxlint-disable t3code/no-mock-soup-in-tests -- only the socket driver is replaced; all merge state crosses the real RPC boundary.
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  MergeFailure,
  UPSTREAM_MERGE_WS_METHODS,
  type Run,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { useGT } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { render } from "../../../test/render";
import { MergePanel, ReleaseOffer, type OfferCommands } from "./MergePanel";
import {
  folderCommit,
  folderConfirmationSnapshot,
  keptBranch,
  mergeFixtures,
  rebuiltActivity,
  STOP_STATES,
} from "./mergeFixtures";
import {
  closeReview,
  openReview,
  useMerge,
  type MergeCommand,
  type MergeCommandName,
  type MergeHandle,
} from "./mergeState";
import { mergeRunView, mergeView, type MergeSource, type ScreenName } from "./mergeView.logic";

vi.mock(
  "../../../../../packages/client-runtime/src/connection/driver.ts",
  async (importOriginal) => {
    const [actual, { fakeDriver }, Layer] = await Promise.all([
      importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
      import("../../../test/fakeEnvironment"),
      import("effect/Layer"),
    ]);
    return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
  },
);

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

function refusedFolderCommands(commands: OfferCommands): OfferCommands {
  return {
    ...commands,
    fix: {
      ...commands.fix,
      error: {
        code: "has_files",
        message: "The folder has files or commits.",
        input: { projectId: projectRef.projectId, kind: "folder" as const },
      },
    },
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

it("names the commits removing the old folder would lose and how to keep them", async () => {
  const commands = fakeCommands();
  vi.mocked(commands.fix.run).mockResolvedValue(false);
  await using screen = await render(
    offerSnapshot("blocked-folder", commands, folderConfirmationSnapshot),
  );
  await userEvent.click(screen.getByRole("button", { name: "Remove the old folder" }));
  await screen.rerender(
    offerSnapshot("blocked-folder", refusedFolderCommands(commands), folderConfirmationSnapshot),
  );

  await expect
    .element(screen.getByText("An older merge left its folder or branch here. It has to go first."))
    .toBeVisible();
  await expect.element(screen.getByText(/discarded merge/)).not.toBeInTheDocument();
  await expect
    .element(screen.getByText("1 commit exists only here and would be lost."))
    .toBeVisible();
  await expect.element(screen.getByText(folderCommit, { exact: true })).toBeVisible();
  const command = `git branch keep-${folderCommit.slice(0, 7)} ${folderCommit}`;
  await expect.element(screen.getByText(command, { exact: true })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Copy" })).toBeVisible();
  await expect
    .element(screen.getByText("Run the command to keep a commit, then try again."))
    .toBeVisible();
  await expect
    .element(screen.getByText("Confirm again to remove the folder with these files and commits."))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Remove the old folder" }))
    .toHaveClass(/bg-destructive/);
});

it("confirms commits without files and notices when those commits change", async () => {
  const commands = fakeCommands();
  vi.mocked(commands.fix.run).mockResolvedValue(false);
  const blocker = folderConfirmationSnapshot.release.blocker;
  if (blocker === undefined) throw new Error("folder fixture needs a blocker");
  const secondCommit = "fedcba9876543210fedcba9876543210fedcba98";
  const replacementCommit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const commitsOnly: Snapshot = {
    ...folderConfirmationSnapshot,
    release: {
      ...folderConfirmationSnapshot.release,
      blocker: { ...blocker, files: [], fileCount: 0, commits: [folderCommit, secondCommit] },
    },
  };
  await using screen = await render(offerSnapshot("blocked-folder", commands, commitsOnly));

  await userEvent.click(screen.getByRole("button", { name: "Remove the old folder" }));
  await screen.rerender(
    offerSnapshot("blocked-folder", refusedFolderCommands(commands), commitsOnly),
  );
  await expect
    .element(screen.getByText("2 commits exist only here and would be lost."))
    .toBeVisible();
  await expect
    .element(screen.getByText(/files are still in the old folder/))
    .not.toBeInTheDocument();
  await expect
    .element(
      screen.getByText(`git branch keep-${secondCommit.slice(0, 7)} ${secondCommit}`, {
        exact: true,
      }),
    )
    .toBeVisible();
  await expect
    .element(screen.getByText("Confirm again to remove the folder with these commits."))
    .toBeVisible();

  await userEvent.click(screen.getByRole("button", { name: "Remove the old folder" }));
  expect(commands.fix.run).toHaveBeenLastCalledWith({
    projectId: "project-1",
    kind: "folder",
    confirmFiles: 0,
    confirmed: { files: [], commits: [folderCommit, secondCommit] },
  });
  const changed: Snapshot = {
    ...commitsOnly,
    release: {
      ...commitsOnly.release,
      blocker: {
        ...blocker,
        files: [],
        fileCount: 0,
        commits: [folderCommit, replacementCommit],
      },
    },
  };
  await screen.rerender(offerSnapshot("blocked-folder", refusedFolderCommands(commands), changed));
  await expect
    .element(screen.getByText("This changed. Check the new list before confirming again."))
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Remove the old folder" }));
  expect(commands.fix.run).toHaveBeenLastCalledWith({
    projectId: "project-1",
    kind: "folder",
    confirmFiles: 0,
    confirmed: { files: [], commits: [folderCommit, replacementCommit] },
  });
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
    confirmed: { files: ["package.json", "src/local.ts"], commits: [] },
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
    .element(screen.getByText("This changed. Check the new list before confirming again."))
    .toBeVisible();
  await expect.element(screen.getByText(/3 files are still in the old folder/)).toBeVisible();
  await expect.element(screen.getByText("notes.txt", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("The folder now has 3 files.")).not.toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Remove the old folder" }));
  expect(commands.fix.run).toHaveBeenNthCalledWith(3, {
    projectId: "project-1",
    kind: "folder",
    confirmFiles: 3,
    confirmed: { files: ["package.json", "src/local.ts", "notes.txt"], commits: [] },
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
    .getByText("Confirm again to remove the folder with these files.")
    .element().parentElement;
  expect(confirmation).toHaveFocus();
  expect(getComputedStyle(confirmation!).boxShadow).not.toBe("none");
  // The box is the alert; one inside it would be read twice.
  expect(confirmation!.querySelector('[role="alert"]')).toBeNull();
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
  await expect.element(screen.getByRole("button", { name: "Discard…" })).toBeVisible();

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
  await expect.element(screen.getByRole("button", { name: "Discard merge" })).toBeVisible();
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

const PROJECT_ID = ProjectId.make("project-panel");
const TIME = "2026-12-27T08:00:00.000Z";

// The shell stays subscribed across tests, so every test serves this same project.
const forkProject = {
  id: PROJECT_ID,
  title: "fork",
  workspaceRoot: "/workspace/fork",
  repositoryIdentity: {
    canonicalKey: "github.com/wianvdm/t3code",
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: "https://example.invalid" },
  },
  defaultModelSelection: { instanceId: "codex", model: "gpt-5.5" },
  scripts: [],
  createdAt: TIME,
  updatedAt: TIME,
};

// The app keeps one merge subscription across tests, so each test pushes its run into it.
let latestSnapshot: Snapshot;
const subscribers = new Set<Queue.Queue<Snapshot>>();
const mergeSubscription = () =>
  Stream.unwrap(
    Effect.gen(function* () {
      const queue = yield* Queue.unbounded<Snapshot>();
      yield* Queue.offer(queue, latestSnapshot);
      subscribers.add(queue);
      yield* Effect.addFinalizer(() => Effect.sync(() => subscribers.delete(queue)));
      return Stream.fromQueue(queue);
    }),
  );

function publish(snapshot: Snapshot) {
  latestSnapshot = snapshot;
  for (const queue of subscribers) Queue.offerUnsafe(queue, snapshot);
}

type Fixture = keyof typeof mergeFixtures;

/** A fixture's run under the fake project, with a run id of its own for the send guard. */
function snapshotOf(name: Fixture, runId: string, edit: (run: Run) => Partial<Run> = () => ({})) {
  const { snapshot } = mergeFixtures[name];
  const run = snapshot.run!;
  return { ...snapshot, run: { ...run, ...edit(run), runId, projectId: PROJECT_ID } };
}

const COMMANDS = Object.entries(UPSTREAM_MERGE_WS_METHODS).filter(
  ([name]) => name !== "subscribe" && name !== "itemContent" && name !== "stopOutput",
);

function LivePanel({ onClose }: { readonly onClose: () => void }) {
  const merge = useMerge();
  return (
    <>
      <output data-testid="screen">{(merge.runView ?? merge.view).screen}</output>
      <MergePanel merge={merge} onClose={onClose} />
    </>
  );
}

async function livePanel(snapshot: Snapshot) {
  closeReview();
  const stack = new AsyncDisposableStack();
  await page.viewport(400, 900);
  stack.use(installFakeEnvironment([], { extraProjects: [forkProject] }));
  publish(snapshot);
  stack.use(answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, mergeSubscription));
  const sent: Array<readonly [string, unknown]> = [];
  const answers: { next: Effect.Effect<unknown, MergeFailure> } = {
    next: Effect.succeed({ runId: snapshot.run?.runId, revision: 1 }),
  };
  for (const [name, method] of COMMANDS) {
    stack.use(
      answerRpc(method, (input: unknown) => {
        sent.push([name, input]);
        return answers.next;
      }),
    );
  }
  const onClose = vi.fn();
  const screen = stack.use(
    await render(
      <AppAtomRegistryProvider>
        <LivePanel onClose={onClose} />
      </AppAtomRegistryProvider>,
    ),
  );
  const actions = () =>
    Array.from(
      screen.container.querySelectorAll('[data-slot="merge-panel-actions"] button'),
      (element) => element.textContent,
    );
  const shows = (name: ScreenName) =>
    expect.poll(() => screen.getByTestId("screen").element().textContent).toBe(name);
  return {
    screen,
    sent,
    answers,
    onClose,
    actions,
    shows,
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

const button = (name: string) => page.getByRole("button", { name, exact: true });

type RunScreen = Exclude<
  ScreenName,
  | "unavailable"
  | "no-access"
  | "access-unknown"
  | "loading"
  | "load-failed"
  | "idle"
  | "rest"
  | "found"
  | "later"
  | "skipped"
  | "release-checking"
  | "release-check-failed"
  | "blocked-history"
  | "blocked-folder"
  | "blocked-tools"
  | "blocked-app-outdated"
>;

interface PanelExpectation {
  /** The panel's action buttons, the primary first. */
  readonly buttons: ReadonlyArray<string>;
  /** What the primary does: a command with its payload besides the run, or a move to the page. */
  readonly primary: readonly [command: string, payload: object] | "page" | "shut" | null;
}

const NOTHING: PanelExpectation = { buttons: [], primary: null };
const CLOSE: PanelExpectation = { buttons: ["Close this merge"], primary: ["close", {}] };
const TRY_AGAIN: PanelExpectation = { buttons: ["Try again"], primary: ["continueRun", {}] };
const HAND_OVER: PanelExpectation = { buttons: ["Hand 3 items to AI"], primary: "page" };
const OPEN_PR: PanelExpectation = {
  buttons: ["Open the pull request"],
  primary: ["openPullRequest", {}],
};
const PUSH: PanelExpectation = {
  buttons: ["Push the branch"],
  primary: ["push", { sha: "sha-merge" }],
};
const CONTINUE_TO_SHIP: PanelExpectation = {
  buttons: ["Continue to push and PR"],
  primary: ["continueToShip", {}],
};

const PANEL_ACTIONS: Readonly<Record<RunScreen, PanelExpectation>> = {
  rules: NOTHING,
  decide: HAND_OVER,
  "self-decide": { buttons: ["Continue to checks"], primary: "page" },
  handoff: HAND_OVER,
  "ai-question": {
    buttons: ["Yes, use upstream's", "No, fit my change in", "Leave file-3.ts to me"],
    primary: ["answerRequest", { requestId: "request-question", answer: "Yes, use upstream's" }],
  },
  "ai-working": NOTHING,
  "ai-reopen": {
    buttons: ["Let AI decide it", "Keep my choice", "Decide it again myself"],
    primary: ["answerRequest", { requestId: "request-reopen", answer: "ai" }],
  },
  "yours-to-decide": { buttons: ["Decide it on the page"], primary: "page" },
  "ai-stopped": {
    buttons: ["Let AI continue", "Decide the rest yourself"],
    primary: ["continueRun", {}],
  },
  checks: { buttons: ["Run the checks"], primary: ["runChecks", {}] },
  "checks-running": { buttons: ["Cancel"], primary: ["cancel", {}] },
  // These two fixtures' findings name no file, so there is nothing to fix here.
  "checks-failed": {
    buttons: ["Ask AI to fix both", "Run the checks again"],
    primary: ["askAiToFix", {}],
  },
  "self-checks": {
    buttons: ["Ask AI to fix both", "Run the checks again"],
    primary: ["askAiToFix", {}],
  },
  "ai-fixing-checks": NOTHING,
  "checks-pass": { buttons: ["Finish the merge locally"], primary: ["commit", {}] },
  complete: CONTINUE_TO_SHIP,
  "self-complete": CONTINUE_TO_SHIP,
  "ship-push": PUSH,
  "self-ship": PUSH,
  "push-refused": TRY_AGAIN,
  "ship-pr": OPEN_PR,
  "pr-refused": TRY_AGAIN,
  "pr-closed": OPEN_PR,
  "ship-ci": { buttons: ["Merge into main"], primary: "shut" },
  // Its findings name no file, so there is nothing to fix here.
  "ci-failed": { buttons: ["Ask AI to fix them"], primary: ["askAiToFix", {}] },
  "ship-merge": {
    buttons: ["Merge into main"],
    primary: ["mergeIntoMain", { sha: "sha-merge" }],
  },
  "merge-refused": TRY_AGAIN,
  "main-moved": { buttons: ["Rebuild the merge"], primary: ["rebuild", {}] },
  merged: CLOSE,
  "self-merged": CLOSE,
  outside: CLOSE,
  stopped: TRY_AGAIN,
  resume: { buttons: ["Continue this merge", "Discard merge"], primary: ["continueRun", {}] },
  discard: { buttons: ["Discard merge work", "Keep this merge"], primary: ["discard", {}] },
  "discard-removing": NOTHING,
  "discard-gone": CLOSE,
  "removal-failed": TRY_AGAIN,
};

async function pressPrimary(
  panel: Awaited<ReturnType<typeof livePanel>>,
  { buttons, primary }: PanelExpectation,
  runId: string,
) {
  const [name] = buttons;
  if (name === undefined || primary === null) return;
  if (primary === "shut") {
    await expect.element(button(name)).toBeDisabled();
    return;
  }
  await button(name).click();
  if (primary === "page") {
    await vi.waitFor(() =>
      expect(panel.screen.router?.state.location.pathname).toBe("/upstream-merge"),
    );
    expect(panel.onClose).toHaveBeenCalledTimes(1);
    expect(panel.sent).toStrictEqual([]);
    return;
  }
  const [command, payload] = primary;
  await expect.poll(() => panel.sent).toStrictEqual([[command, { runId, ...payload }]]);
}

it.each(Object.entries(PANEL_ACTIONS) as Array<[RunScreen, PanelExpectation]>)(
  "offers the actions of %s",
  async (name, expected) => {
    const runId = `run-${name}`;
    await using panel = await livePanel(snapshotOf(name, runId));
    const { review } = mergeFixtures[name];
    if (review !== null) openReview(review, runId);
    await panel.shows(name);
    await expect.poll(panel.actions).toStrictEqual(expected.buttons);
    await pressPrimary(panel, expected, runId);
  },
);

it.each([
  { name: "main-moved", press: "Rebuild the merge", folder: "old folder" },
  { name: "merged", press: "Close this merge", folder: "merge folder" },
  // The folder is already gone, so closing deletes nothing.
  { name: "discard-gone", press: "Close this merge", folder: null },
] as const)(
  "says what the click deletes beside $press on $name",
  async ({ name, press, folder }) => {
    await using panel = await livePanel(snapshotOf(name, `loss-${name}`));
    await panel.shows(name);
    await page.viewport(420, 800);
    await expect.element(button(press)).toBeVisible();
    const sentence = page.getByText(/Files that \.gitignore hides, such as \.env\.local/);
    if (folder === null) {
      await expect.element(sentence).not.toBeInTheDocument();
      return;
    }
    await expect.element(sentence).toMatchTextContent(`are deleted with the ${folder}.`);
    await expect.element(sentence).toBeInViewport({ ratio: 1 });
  },
);

it.each(["checks", "merged", "outside", "discard-gone"] as const)(
  "names the branch with saved work above the buttons on %s",
  async (name) => {
    const newest = "keep-1234567";
    const text = `The old merge folder is saved on branch ${newest}.`;
    const activity = [
      ...rebuiltActivity,
      { at: "2026-12-27T09:00:00.000Z", by: "app", text },
    ] as const;
    const snapshot = snapshotOf(name, `kept-${name}`, () => ({ activity }));
    await using app = await livePanel(snapshot);
    await page.viewport(420, 800);

    // The newest line leads, so it needs no scroll to be seen.
    const line = page.getByRole("note").getByRole("listitem").first();
    await expect.element(line).toMatchTextContent(text.split(newest)[0]!);
    await expect.element(line).toBeInViewport({ ratio: 1 });
    await expect
      .element(line.getByRole("button", { name: `Copy ${newest}` }))
      .toBeInViewport({ ratio: 1 });
    const actions = app.screen.container.querySelector('[data-slot="merge-panel-actions"]')!;
    expect(line.element().compareDocumentPosition(actions)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    if (name === "checks") return;
    await expect.element(button("Close this merge")).toBeInViewport({ ratio: 1 });
    for (const branch of [keptBranch, newest]) {
      await expect.element(button(`Copy ${branch}`).last()).toBeInViewport({ ratio: 1 });
    }
  },
);

it("sends one push for two clicks and keeps a refusal with the step it was about", async () => {
  await using panel = await livePanel(snapshotOf("ship-push", "run-push-days"));
  const refusal = Deferred.makeUnsafe<never, MergeFailure>();
  panel.answers.next = Deferred.await(refusal);

  await userEvent.dblClick(button("Push the branch"));
  await expect.element(button("Pushing the branch…")).toBeDisabled();
  expect(panel.sent).toHaveLength(1);
  Deferred.doneUnsafe(
    refusal,
    Effect.fail(new MergeFailure({ code: "operation_failed", message: "Origin refused it." })),
  );
  await expect.element(page.getByRole("alert")).toHaveTextContent("Origin refused it.");
  await expect.element(button("Push the branch")).toBeEnabled();

  publish(snapshotOf("ship-pr", "run-push-days", () => ({ revision: 2 })));
  await panel.shows("ship-pr");
  await expect.element(page.getByText("Origin refused it.")).not.toBeInTheDocument();
});

it("shows no old error when the answer lands after the run moved on", async () => {
  await using panel = await livePanel(snapshotOf("ship-push", "run-push-late"));
  const answer = Deferred.makeUnsafe<never, MergeFailure>();
  panel.answers.next = Deferred.await(answer);

  await button("Push the branch").click();
  await expect.poll(() => panel.sent).toHaveLength(1);
  publish(snapshotOf("ship-pr", "run-push-late", () => ({ revision: 2 })));
  await panel.shows("ship-pr");
  Deferred.doneUnsafe(
    answer,
    Effect.fail(new MergeFailure({ code: "operation_failed", message: "Too late." })),
  );
  await expect.element(button("Open the pull request")).toBeEnabled();
  await expect.element(page.getByText("Too late.")).not.toBeInTheDocument();
});

it("says when origin was last read beside the push", async () => {
  await using panel = await livePanel(
    snapshotOf("ship-push", "run-push-read", (run) => ({
      facts: {
        ...run.facts,
        "branch-pushed": { state: "no", checkedAt: "2026-12-27T08:00:00.000Z" },
      },
    })),
  );

  await panel.shows("ship-push");
  await expect.element(page.getByText("Read from origin and GitHub at 10:00 SAST.")).toBeVisible();
});

it("shows the commit it pushes and what only the user can do beside it", async () => {
  const warning = {
    message: "Turn off the added workflow straight after the push.",
    userOnly: true,
    commands: ["gh workflow disable example.yml"],
  };
  const checks: Run["checks"] = {
    state: "passed",
    results: [{ id: "warn", label: "Workflows", state: "passed", findings: [warning] }],
  };
  await using panel = await livePanel(
    snapshotOf("ship-push", "run-warning", (run) => ({
      checks,
      ship: { ...run.ship!, requiredChecks: checks.results },
    })),
  );

  await panel.shows("ship-push");
  await expect.element(page.getByText("sha-merge", { exact: true })).toBeVisible();
  await expect.element(page.getByText(warning.message)).toBeVisible();
  await expect.element(page.getByText("gh workflow disable example.yml")).toBeVisible();
  await expect.element(button("Copy")).toBeVisible();
  await expect.element(button("Push the branch")).toBeEnabled();
});

it("asks AI to fix the pull request checks and links each failed one", async () => {
  await using panel = await livePanel(snapshotOf("ci-failed", "run-ci-failed"));
  await expect
    .element(page.getByRole("link", { name: "Check", exact: true }))
    .toHaveAttribute("href", "https://example.test/check");
  await button("Ask AI to fix them").click();
  await expect.poll(() => panel.sent).toStrictEqual([["askAiToFix", { runId: "run-ci-failed" }]]);
});

const notPushed = (run: Run): Partial<Run> => ({
  facts: { ...run.facts, "branch-pushed": { state: "no" } },
  ship: { stage: "push", requiredChecks: [] },
});

it("says what a discard loses and keeps the merge without a command", async () => {
  await using panel = await livePanel(snapshotOf("ship-push", "run-discard", notPushed));
  await panel.shows("ship-push");
  openReview("discard", "run-discard");
  await panel.shows("discard");
  await expect
    .element(
      page.getByText("You lose your choices, AI's work and the merge folder. main is not touched."),
    )
    .toBeVisible();
  await expect
    .element(page.getByText("The local merge commit sha-merge is lost too."))
    .toBeVisible();

  publish(snapshotOf("decide", "run-discard", () => ({ items: [] })));
  await expect
    .element(page.getByText("You lose your choices and the merge folder. main is not touched."))
    .toBeVisible();
  await expect.element(page.getByText(/local merge commit/)).not.toBeInTheDocument();

  await button("Keep this merge").click();
  await expect.element(page.getByText(/You lose your choices/)).not.toBeInTheDocument();
  expect(panel.sent).toStrictEqual([]);
});

/** The command each panel button sends, or asks the user to confirm. */
const COMMAND_OF: Readonly<Record<string, string>> = {
  "Try again": "continueRun",
  "Let AI continue": "continueRun",
  "Continue this merge": "continueRun",
  "Continue closing": "continueRun",
  "Continue removing": "continueRun",
  "Decide the rest yourself": "takeBack",
  "Rebuild the merge": "rebuild",
  "Discard merge": "discard",
  "Discard…": "discard",
  "Ask AI to fix them": "askAiToFix",
  "Push the branch": "push",
  "Push the fix": "push",
  "Open the pull request": "openPullRequest",
  "Merge into main": "mergeIntoMain",
  "Run the checks": "runChecks",
  "Finish the merge locally": "commit",
  "Continue to push and PR": "continueToShip",
};

it.each(STOP_STATES)("offers only what the server accepts for $name", async (state) => {
  const runId = `run-stop-${state.name}`;
  const base = snapshotOf("stopped", runId);
  await using panel = await livePanel({
    ...base,
    run: { ...state.run, runId: base.run.runId, projectId: PROJECT_ID },
  });
  const commands = () =>
    Array.from(panel.screen.container.querySelectorAll<HTMLButtonElement>("button"))
      .filter((element) => !element.disabled)
      .flatMap((element) => COMMAND_OF[element.textContent] ?? []);
  const accepted = () =>
    commands().filter((command) => (state.accepts as ReadonlyArray<string>).includes(command));

  await expect.poll(accepted).not.toStrictEqual([]);
  expect(commands()).toStrictEqual(accepted());
  // Rebuilding keeps the choices, so a stop that cannot be retried must not leave only discard.
  if (state.run.stop?.action === "none") expect(commands()).toContain("rebuild");
});

it("sizes the way out of a stop like the other panel buttons", async () => {
  await using _panel = await livePanel(snapshotOf("stopped", "run-stop-size"));
  const height = (name: string) => button(name).element().getBoundingClientRect().height;

  await expect.element(button("Try again")).toBeVisible();
  expect(height("Try again")).toBe(height("Open merge page"));
});

it("offers the editor on the page when CI names a merged item", async () => {
  await using panel = await livePanel(
    snapshotOf("ci-failed", "run-ci-item", (run) => ({
      ship: {
        ...run.ship!,
        requiredChecks: run.ship!.requiredChecks.map((check) => ({
          ...check,
          findings:
            check.state === "failed" ? [{ path: run.items[0]!.path, message: "Fake." }] : [],
        })),
      },
    })),
  );

  await expect.poll(panel.actions).toStrictEqual(["Fix it here", "Ask AI to fix them"]);
});

it("runs the checks again for a warning only the user can clear on a passed check", async () => {
  await using panel = await livePanel(snapshotOf("checks-pass-warning", "run-pass-warning"));

  await expect
    .poll(panel.actions)
    .toStrictEqual(["Finish the merge locally", "Run the checks again"]);
  await button("Run the checks again").click();
  await expect.poll(() => panel.sent).toStrictEqual([["runChecks", { runId: "run-pass-warning" }]]);
});

const stoppedAtCi = (run: Run): Partial<Run> => ({
  status: "stopped",
  stop: {
    step: "ship",
    code: "tool",
    lines: ["error: the checks could not be read", "fatal: example"],
    action: "retry",
    hasOutput: false,
  },
  ship: run.ship!,
});

it("retries a run that stopped on failed pull request checks instead of offering a fix", async () => {
  await using panel = await livePanel(snapshotOf("ci-failed", "run-ci-stopped", stoppedAtCi));
  await expect.element(page.getByRole("heading", { name: /fatal: example/ })).toBeVisible();
  await expect.poll(panel.actions).toStrictEqual(["Try again"]);
  await button("Try again").click();
  await expect.poll(() => panel.sent).toStrictEqual([["continueRun", { runId: "run-ci-stopped" }]]);
});

it("offers no source fix when the failed check only asks the user for a step", async () => {
  await using panel = await livePanel(snapshotOf("ship-budget-label", "run-budget"));
  await panel.shows("ci-failed");
  await expect.element(page.getByRole("link").first()).toBeVisible();
  await expect.poll(panel.actions).toStrictEqual([]);
});

it("counts problems for AI and editable files for the user", async () => {
  const results: Run["checks"]["results"] = [
    {
      id: "types",
      label: "Types",
      state: "failed",
      findings: [
        { path: "src/file-1.ts", line: 1, message: "First." },
        { path: "src/file-1.ts", line: 2, message: "Second." },
      ],
    },
    { id: "tests", label: "Tests", state: "failed", findings: [] },
  ];
  await using panel = await livePanel(
    snapshotOf("checks-failed", "run-counts", () => ({ checks: { state: "failed", results } })),
  );
  await expect
    .poll(panel.actions)
    .toStrictEqual(["Ask AI to fix all 3", "Fix it here", "Run the checks again"]);

  publish(
    snapshotOf("checks-failed", "run-counts", () => ({
      checks: {
        state: "failed",
        results: [{ ...results[0]!, findings: [results[0]!.findings[0]!] }],
      },
      revision: 2,
    })),
  );
  await expect
    .poll(panel.actions)
    .toStrictEqual(["Ask AI to fix it", "Fix it here", "Run the checks again"]);
  await button("Run the checks again").click();
  await expect.poll(() => panel.sent).toStrictEqual([["runChecks", { runId: "run-counts" }]]);

  publish(
    snapshotOf("checks-failed", "run-counts", () => ({
      checks: { state: "failed", results: [results[1]!] },
      revision: 3,
    })),
  );
  await expect.poll(panel.actions).toStrictEqual(["Ask AI to fix it", "Run the checks again"]);
});

it("leads with the editable files when the user decided everything", async () => {
  const results: Run["checks"]["results"] = [
    {
      id: "types",
      label: "Types",
      state: "failed",
      findings: [
        { path: "src/file-1.ts", message: "First." },
        { path: "src/file-2.ts", message: "Second." },
      ],
    },
  ];
  await using panel = await livePanel(
    snapshotOf("self-checks", "run-self-fix", () => ({ checks: { state: "failed", results } })),
  );
  await expect
    .poll(panel.actions)
    .toStrictEqual(["Fix both here", "Ask AI to fix both", "Run the checks again"]);
  await button("Fix both here").click();
  await vi.waitFor(() =>
    expect(panel.screen.router?.state.location.pathname).toBe("/upstream-merge"),
  );
  expect(panel.sent).toStrictEqual([]);
});

it("leaves nothing to press once the pull request is merged", async () => {
  await using panel = await livePanel(
    snapshotOf("ship-merge", "run-merged-at", (run) => ({
      ship: { ...run.ship!, mergedAt: TIME },
    })),
  );
  await expect.element(page.getByRole("button", { name: "Open merge page" })).toBeVisible();
  await expect.poll(panel.actions).toStrictEqual([]);
});
