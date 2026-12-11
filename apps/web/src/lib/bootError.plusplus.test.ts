import type { DesktopBridge, DesktopCliCommandState } from "@t3tools/contracts";
import {
  FORK_NEW_ISSUE_URL,
  FORK_TRIAGE_CLI_COMMAND,
} from "@t3tools/plusplus-extensions/forkIdentity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { resolveTriageCommand, showBootError } from "./bootError";

const desktopWith = (getState: () => Promise<DesktopCliCommandState>) =>
  ({ cliCommand: { getState } }) as unknown as DesktopBridge;

const notOnPath = (launcherPath: string | null): DesktopCliCommandState => ({
  supported: launcherPath !== null,
  installedPath: null,
  onPath: false,
  launcherPath,
});

interface FakeNode {
  textContent?: string;
  href?: string;
  children: Array<FakeNode | string>;
  append(...nodes: Array<FakeNode | string>): void;
  replaceChildren(...nodes: Array<FakeNode | string>): void;
  addEventListener(): void;
  setAttribute(): void;
}

const fakeNode = (): FakeNode => ({
  children: [],
  append(...nodes) {
    this.children.push(...nodes);
  },
  replaceChildren(...nodes) {
    this.children = nodes;
  },
  addEventListener() {},
  setAttribute() {},
});

const collect = (node: FakeNode | string, found: string[]) => {
  if (typeof node === "string") return;
  if (node.textContent) found.push(node.textContent);
  if (node.href) found.push(node.href);
  for (const child of node.children) collect(child, found);
};

describe("resolveTriageCommand", () => {
  it("falls back to the bare t3 command without a usable desktop launcher", async () => {
    using _warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(resolveTriageCommand(undefined)).resolves.toBe("t3 triage");
    await expect(resolveTriageCommand({} as DesktopBridge)).resolves.toBe("t3 triage");
    await expect(resolveTriageCommand(desktopWith(async () => notOnPath(null)))).resolves.toBe(
      "t3 triage",
    );
    const staleWindowsPathEntry = { ...notOnPath(null), supported: true, onPath: true };
    await expect(
      resolveTriageCommand(desktopWith(async () => staleWindowsPathEntry)),
    ).resolves.toBe("t3 triage");
    await expect(
      resolveTriageCommand(desktopWith(() => Promise.reject(new Error("ipc closed")))),
    ).resolves.toBe("t3 triage");
  });
});

describe("boot error fork identity", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("renders the fork triage command and issue URL", () => {
    const bootShell = fakeNode();
    vi.stubGlobal("document", {
      getElementById: () => bootShell,
      createElement: fakeNode,
    });
    vi.stubGlobal("window", { desktopBridge: undefined });
    vi.stubGlobal("navigator", { onLine: true, userAgent: "test" });
    vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: () => undefined });
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    showBootError(new Error("boom"));

    const rendered: string[] = [];
    collect(bootShell, rendered);
    expect(rendered).toContain(FORK_TRIAGE_CLI_COMMAND);
    expect(rendered.some((text) => text.startsWith(`${FORK_NEW_ISSUE_URL}?`))).toBe(true);
  });
});
