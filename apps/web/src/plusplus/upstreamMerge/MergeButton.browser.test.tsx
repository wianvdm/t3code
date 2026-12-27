// oxlint-disable t3code/no-mock-soup-in-tests -- the socket driver is the one fake installFakeEnvironment needs, and it has no other way in.
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import {
  UPSTREAM_MERGE_WS_METHODS,
  type Snapshot,
} from "@t3tools/contracts/plusplus/upstreamMerge";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { useGT } from "gt-react";
import { StrictMode } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { answerRpc, installFakeEnvironment, type FakeDriver } from "../../../test/fakeEnvironment";
import { act, render } from "../../../test/render";
import { MergeButton, MergeButtonView } from "./MergeButton";
import { mergeFixtures } from "./mergeFixtures";
import type { MergeCommand, MergeHandle } from "./mergeState";
import { mergeRunView, mergeView, type MergeSource, type Review } from "./mergeView.logic";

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

const fakeForkProject = {
  id: projectRef.projectId,
  title: "fork",
  repositoryIdentity: {
    canonicalKey: "github.com/wianvdm/t3code",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://example.invalid",
    },
  },
};

const successfulMarkSeen: MergeCommand<"markSeen"> = {
  allowed: true,
  pending: false,
  error: null,
  run: () => Promise.resolve(true),
};

async function realButtonSetup() {
  const stack = new AsyncDisposableStack();
  localStorage.setItem("t3code:upstream-merge-preview", "1");
  stack.defer(() => localStorage.removeItem("t3code:upstream-merge-preview"));
  stack.use(
    installFakeEnvironment([], {
      extraProjects: [fakeForkProject],
    }),
  );
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.subscribe, () =>
      Stream.concat(Stream.succeed(mergeFixtures.merged.snapshot), Stream.never),
    ),
  );
  const seen: unknown[] = [];
  stack.use(
    answerRpc(UPSTREAM_MERGE_WS_METHODS.markSeen, (input: unknown) => {
      seen.push(input);
      return Effect.succeed({ runId: "run-1", revision: 2 });
    }),
  );
  const screen = stack.use(
    await render(
      <StrictMode>
        <AppAtomRegistryProvider>
          <MergeButton />
        </AppAtomRegistryProvider>
      </StrictMode>,
    ),
  );
  return { screen, seen, [Symbol.asyncDispose]: () => stack.disposeAsync() };
}

function Subject({
  source,
  review = null,
  markSeen = successfulMarkSeen,
}: {
  readonly source: MergeSource;
  readonly review?: Review;
  readonly markSeen?: MergeCommand<"markSeen"> | undefined;
}) {
  const gt = useGT();
  const merge: MergeHandle = {
    projectRef,
    source,
    review,
    view: mergeView(source, review, gt),
    runView: mergeRunView(source, review, gt),
  };
  return (
    <div className="flex h-dvh w-60 items-end pb-2">
      <button type="button" className="fixed right-0 bottom-0">
        Outside
      </button>
      <MergeButtonView merge={merge} markSeen={markSeen} />
    </div>
  );
}

function FixtureSubject({
  name,
  snapshot,
  markSeen,
}: {
  readonly name: keyof typeof mergeFixtures;
  readonly snapshot?: Snapshot | undefined;
  readonly markSeen?: MergeCommand<"markSeen"> | undefined;
}) {
  const fixture = mergeFixtures[name];
  return (
    <Subject
      source={{ state: "ready", snapshot: snapshot ?? fixture.snapshot, reconnecting: false }}
      review={fixture.review}
      markSeen={markSeen}
    />
  );
}

function trigger() {
  return page.getByRole("button", { name: /Open upstream merge:/ });
}

async function openPanel() {
  await userEvent.click(trigger());
  await expect.element(page.getByRole("dialog", { name: "Upstream merge" })).toBeVisible();
  await expect.element(trigger()).toHaveAttribute("aria-expanded", "true");
}

it("shows offers and active runs with the dialog relationships", async () => {
  await page.viewport(1280, 800);
  await using screen = await render(<FixtureSubject name="found" />);
  await expect.element(trigger()).toHaveAttribute("aria-haspopup", "dialog");
  await expect.element(trigger()).toHaveAttribute("aria-expanded", "false");
  await expect.element(screen.getByText("v9.9.0 is out", { exact: true })).toBeVisible();
  const newLabel = screen.getByText("New", { exact: true });
  await expect.element(newLabel).toBeVisible();
  await expect.element(newLabel).not.toHaveAttribute("data-slot", "badge");
  expect(newLabel.element().className).toContain("text-info-foreground");
  const labelRight = screen
    .getByText("v9.9.0 is out", { exact: true })
    .element()
    .getBoundingClientRect().right;
  const newRight = newLabel.element().getBoundingClientRect().right;
  const triggerRight = trigger().element().getBoundingClientRect().right;
  expect(newRight).toBeGreaterThan(labelRight);
  expect(newRight).toBeLessThanOrEqual(triggerRight);

  await screen.rerender(<FixtureSubject name="rules" />);
  await expect.element(screen.getByText("Merge v9.9.0", { exact: true })).toBeVisible();
  await expect.element(trigger()).toHaveAttribute("aria-expanded", "false");
  expect(trigger().element().className).toContain("border-border");
});

it("stays hidden without an offer, for skipped-only and seen results, and without access", async () => {
  await using screen = await render(<FixtureSubject name="idle" />);
  await expect.element(trigger()).not.toBeInTheDocument();

  await screen.rerender(<FixtureSubject name="skipped" />);
  await expect.element(trigger()).not.toBeInTheDocument();

  const denied: Snapshot = { ...mergeFixtures.found.snapshot, access: "denied" };
  await screen.rerender(<FixtureSubject name="found" snapshot={denied} />);
  await expect.element(trigger()).not.toBeInTheDocument();

  const merged = mergeFixtures.merged.snapshot;
  if (merged.run === null) throw new Error("merged fixture needs a run");
  const seen: Snapshot = { ...merged, run: { ...merged.run, seenAt: "2026-01-02T00:00:00.000Z" } };
  await screen.rerender(<FixtureSubject name="merged" snapshot={seen} />);
  await expect.element(trigger()).not.toBeInTheDocument();
});

it("opens only on click and closes on Escape, Hide and outside click with focus returned", async () => {
  await page.viewport(1280, 800);
  await using _screen = await render(<FixtureSubject name="found" />);
  await expect
    .element(page.getByRole("dialog", { name: "Upstream merge" }))
    .not.toBeInTheDocument();

  await openPanel();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("dialog", { name: "Upstream merge" }))
    .not.toBeInTheDocument();
  await expect.element(trigger()).toHaveFocus();
  await expect.element(trigger()).toHaveAttribute("aria-expanded", "false");

  await openPanel();
  await userEvent.click(page.getByRole("button", { name: "Hide" }));
  await expect
    .element(page.getByRole("dialog", { name: "Upstream merge" }))
    .not.toBeInTheDocument();
  await expect.element(trigger()).toHaveFocus();

  await openPanel();
  await userEvent.click(page.getByRole("button", { name: "Outside" }));
  await expect
    .element(page.getByRole("dialog", { name: "Upstream merge" }))
    .not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "Outside" })).toHaveFocus();
});

it("closes when navigation changes", async () => {
  await using screen = await render(<FixtureSubject name="found" />);
  await openPanel();
  await act(async () => screen.router?.navigate({ to: "/workflows" }));
  await expect
    .element(page.getByRole("dialog", { name: "Upstream merge" }))
    .not.toBeInTheDocument();
  await act(async () => screen.router?.navigate({ to: "/" }));
  await expect
    .element(page.getByRole("dialog", { name: "Upstream merge" }))
    .not.toBeInTheDocument();
});

it("stays closed after its button disappears and a newer release arrives", async () => {
  await using screen = await render(<FixtureSubject name="found" />);
  await openPanel();

  await screen.rerender(<FixtureSubject name="idle" />);
  await expect.element(trigger()).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("dialog", { name: "Upstream merge" }))
    .not.toBeInTheDocument();

  await screen.rerender(<FixtureSubject name="newer" />);
  await expect.element(trigger()).toHaveAttribute("aria-expanded", "false");
  await expect
    .element(page.getByRole("dialog", { name: "Upstream merge" }))
    .not.toBeInTheDocument();
});

it("stays open when a retry passes through loading", async () => {
  const ready: MergeSource = {
    state: "ready",
    snapshot: mergeFixtures.found.snapshot,
    reconnecting: false,
  };
  await using screen = await render(<Subject source={ready} />);
  await openPanel();

  await screen.rerender(<Subject source={{ state: "loading" }} />);
  await expect.element(page.getByRole("dialog", { name: "Upstream merge" })).toBeVisible();
  await expect.element(screen.getByText("Loading the merge…")).toBeVisible();
  await expect.element(trigger()).toHaveAttribute("aria-expanded", "true");
  await screen.rerender(<Subject source={ready} />);
  await expect.element(page.getByRole("dialog", { name: "Upstream merge" })).toBeVisible();
  await expect.element(trigger()).toHaveAttribute("aria-expanded", "true");
});

it("shows loading, failure and reconnect without inventing Start", async () => {
  await using screen = await render(<Subject source={{ state: "loading" }} />);
  await expect.element(trigger()).not.toBeInTheDocument();
  await expect.element(screen.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();

  await screen.rerender(
    <Subject source={{ state: "failed", error: "Could not read the saved run." }} />,
  );
  await openPanel();
  await expect.element(screen.getByText("Could not read the saved run.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Try again" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");

  await screen.rerender(
    <Subject
      source={{ state: "ready", snapshot: mergeFixtures.found.snapshot, reconnecting: true }}
    />,
  );
  await openPanel();
  await expect.element(screen.getByText("Reconnecting…")).toBeVisible();
  await expect.element(screen.getByText("Should I merge this now?")).toBeVisible();
});

it("keeps an existing run visible when access becomes unknown", async () => {
  const snapshot: Snapshot = { ...mergeFixtures.rules.snapshot, access: "unknown" };
  await using screen = await render(<FixtureSubject name="rules" snapshot={snapshot} />);
  await openPanel();
  await expect.element(screen.getByText("Could not check your GitHub access.")).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Open merge page" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Start merge" })).not.toBeInTheDocument();
});

it("keeps the header fixed and the expanded body within the available height", async () => {
  await page.viewport(1440, 700);
  await using screen = await render(<FixtureSubject name="found" />);
  await openPanel();
  const dialog = page.getByRole("dialog", { name: "Upstream merge" }).element();
  const triggerBounds = trigger().element().getBoundingClientRect();
  const initialDialogBounds = dialog.getBoundingClientRect();
  expect(initialDialogBounds.left).toBeGreaterThanOrEqual(triggerBounds.right);
  expect(initialDialogBounds.bottom).toBeCloseTo(triggerBounds.bottom, 0);
  const body = dialog.querySelector<HTMLElement>("[data-slot='merge-panel-body']");
  expect(body).not.toBeNull();
  const initialContentHeight = body!.scrollHeight;
  await userEvent.click(screen.getByRole("button", { name: "More" }));
  await vi.waitFor(() => {
    const bounds = dialog.getBoundingClientRect();
    expect(bounds.left).toBeGreaterThanOrEqual(triggerBounds.right);
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.bottom).toBeLessThanOrEqual(700);
    expect(bounds.bottom).toBeLessThanOrEqual(initialDialogBounds.bottom + 2);
    expect(bounds.bottom).toBeGreaterThanOrEqual(initialDialogBounds.bottom - 2);
    expect(body!.scrollHeight).toBeGreaterThan(initialContentHeight);
  });
  expect(body!.scrollHeight).toBeGreaterThan(body!.clientHeight);
  const popupViewport = dialog.querySelector<HTMLElement>("[data-slot='popover-viewport']");
  expect(popupViewport).not.toBeNull();
  expect(popupViewport!.scrollHeight).toBeLessThanOrEqual(popupViewport!.clientHeight + 1);
  await act(async () => {
    body!.scrollTop = 100;
    body!.dispatchEvent(new Event("scroll"));
  });
  await act(async () => {
    screen.getByRole("button", { name: "Skip this release" }).element().scrollIntoView();
  });
  await expect.element(screen.getByRole("button", { name: "Skip this release" })).toBeVisible();
  await expect.element(screen.getByRole("heading", { name: "Merge v9.9.0" })).toBeVisible();
  const headerTop = dialog.querySelector("header")?.getBoundingClientRect().top;
  expect(headerTop).not.toBeUndefined();
  expect(headerTop! - dialog.getBoundingClientRect().top).toBeLessThanOrEqual(1);
});

it("retries a failed seen report on the next leave, then stops after success", async () => {
  await page.viewport(1280, 800);
  const run = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
  const markSeen: MergeCommand<"markSeen"> = {
    allowed: true,
    pending: false,
    error: null,
    run,
  };
  await using screen = await render(<FixtureSubject name="merged" markSeen={markSeen} />);

  await openPanel();
  await userEvent.click(screen.getByRole("button", { name: "Hide" }));
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));

  await openPanel();
  await userEvent.click(screen.getByRole("button", { name: "Hide" }));
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));

  await openPanel();
  await userEvent.click(screen.getByRole("button", { name: "Hide" }));
  await expect.element(trigger()).toHaveFocus();
  expect(run).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenNthCalledWith(1, { runId: "run-1" });
  expect(run).toHaveBeenNthCalledWith(2, { runId: "run-1" });
});

it("skips the seen report when another surface has already marked the run", async () => {
  const run = vi.fn().mockResolvedValue(true);
  const markSeen: MergeCommand<"markSeen"> = {
    allowed: true,
    pending: false,
    error: null,
    run,
  };
  const merged = mergeFixtures.merged.snapshot;
  if (merged.run === null) throw new Error("merged fixture needs a run");
  const seen: Snapshot = { ...merged, run: { ...merged.run, seenAt: merged.run.updatedAt } };
  await using screen = await render(<FixtureSubject name="merged" markSeen={markSeen} />);
  await openPanel();

  await screen.rerender(<FixtureSubject name="merged" snapshot={seen} markSeen={markSeen} />);
  await expect.element(trigger()).not.toBeInTheDocument();
  expect(run).not.toHaveBeenCalled();
});

it("uses the real command once on a real StrictMode panel leave", async () => {
  await using app = await realButtonSetup();
  await openPanel();
  expect(app.seen).toEqual([]);

  await userEvent.click(app.screen.getByRole("button", { name: "Hide" }));

  await vi.waitFor(() => expect(app.seen).toEqual([{ runId: "run-1" }]));
});

it("does not report seen without command permission", async () => {
  const run = vi.fn().mockResolvedValue(true);
  const markSeen: MergeCommand<"markSeen"> = {
    allowed: false,
    pending: false,
    error: null,
    run,
  };
  await using screen = await render(
    <StrictMode>
      <FixtureSubject name="merged" markSeen={markSeen} />
    </StrictMode>,
  );

  await openPanel();
  await userEvent.click(screen.getByRole("button", { name: "Hide" }));

  await expect.element(trigger()).toHaveFocus();
  expect(run).not.toHaveBeenCalled();
});

it("fills the main area and keeps offer actions inside the panel at phone width", async () => {
  await page.viewport(320, 700);
  await using screen = await render(<FixtureSubject name="found" />);
  await openPanel();
  const dialog = page.getByRole("dialog", { name: "Upstream merge" }).element();
  await vi.waitFor(() => {
    const bounds = dialog.getBoundingClientRect();
    expect(bounds.width).toBe(320);
    expect(bounds.height).toBe(700);
    expect(bounds.left).toBe(0);
  });
  const start = screen.getByRole("button", { name: "Start merge" }).element();
  const later = screen.getByRole("button", { name: "Not now" }).element();
  const skip = screen.getByRole("button", { name: "Skip this release" }).element();
  const startBounds = start.getBoundingClientRect();
  const laterBounds = later.getBoundingClientRect();
  const skipBounds = skip.getBoundingClientRect();
  expect(laterBounds.top).toBe(startBounds.top);
  const panel = dialog.querySelector("header")?.parentElement;
  expect(panel).not.toBeNull();
  const panelBounds = panel!.getBoundingClientRect();
  const actionBounds = [startBounds, laterBounds, skipBounds];
  for (const bounds of actionBounds) {
    expect(bounds.left).toBeGreaterThanOrEqual(panelBounds.left);
    expect(bounds.right).toBeLessThanOrEqual(panelBounds.right);
    expect(bounds.top).toBeGreaterThanOrEqual(panelBounds.top);
    expect(bounds.bottom).toBeLessThanOrEqual(panelBounds.bottom);
  }
  const overlaps = (first: DOMRect, second: DOMRect) =>
    first.left < second.right &&
    first.right > second.left &&
    first.top < second.bottom &&
    first.bottom > second.top;
  expect(overlaps(startBounds, laterBounds)).toBe(false);
  expect(overlaps(startBounds, skipBounds)).toBe(false);
  expect(overlaps(laterBounds, skipBounds)).toBe(false);
  expect(getComputedStyle(panel!).backgroundColor).not.toBe("rgba(0, 0, 0, 0)");

  await page.viewport(375, 812);
  await vi.waitFor(() => {
    const bounds = dialog.getBoundingClientRect();
    expect(bounds.width).toBe(375);
    expect(bounds.height).toBe(812);
    expect(bounds.left).toBe(0);
    expect(bounds.top).toBe(0);
  });
});
