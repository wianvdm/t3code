import type { UpstreamSyncStop } from "@t3tools/contracts/plusplus/upstreamSync";
import { describe, expect, it } from "@effect/vitest";

import {
  AGENT_ACTION,
  CHECK_CHANGED_GATE,
  FINISH_COMMIT_GATE,
  FINISH_STATE_GATE,
  I18N_OVERLAY_GATE,
  actionForGate,
  actionForStop,
  autoAction,
  decorateAction,
  isAgentAction,
  shellQuote,
  userAction,
} from "./actions.ts";

describe("actionForGate", () => {
  it.each([
    "identity",
    "identity-scan",
    "replay-identity",
    "projection-table-set",
    "lockfile-scope",
    CHECK_CHANGED_GATE,
    FINISH_COMMIT_GATE,
    I18N_OVERLAY_GATE,
    "merge-state",
    "workflow",
    "workflow-forge",
    "a-gate-nobody-has-heard-of",
  ])("routes %s to an agent", (gate) => {
    expect(actionForGate(gate)).toEqual({ kind: "agent", commands: [] });
  });

  it("routes finish-state to the user, who reruns", () => {
    expect(actionForGate(FINISH_STATE_GATE)).toEqual({
      kind: "user",
      next: "rerun",
      commands: [],
    });
  });
});

describe("action builders", () => {
  it("builds an auto action without commands", () => {
    expect(autoAction()).toEqual({ kind: "auto", commands: [] });
  });

  it("defaults commands to empty and sets cwd only when given", () => {
    expect(userAction({ next: "resume" })).toEqual({ kind: "user", next: "resume", commands: [] });
    expect(userAction({ next: "resume", commands: ["git status"], cwd: "/repo" })).toEqual({
      kind: "user",
      next: "resume",
      commands: ["git status"],
      cwd: "/repo",
    });
    expect("cwd" in userAction({ next: "discard" })).toBe(false);
  });
});

describe("decorateAction", () => {
  it("falls back when the action is absent", () => {
    expect(decorateAction(undefined, AGENT_ACTION)).toBe(AGENT_ACTION);
  });

  it("fills rerun on a user action lacking next", () => {
    expect(decorateAction({ kind: "user", commands: ["git status"] }, AGENT_ACTION)).toEqual({
      kind: "user",
      next: "rerun",
      commands: ["git status"],
    });
  });

  it("leaves an action with next, and non-user actions, unchanged", () => {
    const resume = userAction({ next: "resume" });
    expect(decorateAction(resume, AGENT_ACTION)).toBe(resume);
    const auto = autoAction();
    expect(decorateAction(auto, AGENT_ACTION)).toBe(auto);
  });
});

describe("actionForStop and isAgentAction", () => {
  const stop = (number: number, action?: UpstreamSyncStop["action"]): UpstreamSyncStop => ({
    stop: number,
    reason: "x",
    ...(action === undefined ? {} : { action }),
  });

  it.each([1, 2, 3, 4, 5, 6])("routes action-less stop %i to an agent", (number) => {
    const action = actionForStop(stop(number));
    expect(action).toEqual({ kind: "agent", commands: [] });
    expect(isAgentAction(action)).toBe(true);
  });

  it("keeps a user action a stop carries", () => {
    const action = userAction({ next: "rerun" });
    expect(actionForStop(stop(4, action))).toEqual(action);
  });

  it("treats an absent action as agent and a user action as not", () => {
    expect(isAgentAction(undefined)).toBe(true);
    expect(isAgentAction(userAction({ next: "resume" }))).toBe(false);
    expect(isAgentAction(autoAction())).toBe(false);
  });
});

describe("shellQuote", () => {
  it("leaves safe values bare", () => {
    expect(shellQuote("sync/upstream-v1.2.3")).toBe("sync/upstream-v1.2.3");
    expect(shellQuote("https://github.com/WianVDM/t3code.git")).toBe(
      "https://github.com/WianVDM/t3code.git",
    );
  });

  it("quotes a path with spaces and a single quote", () => {
    expect(shellQuote("/home/o'brien/my repo")).toBe(`'/home/o'\\''brien/my repo'`);
  });

  it("quotes the empty string", () => {
    expect(shellQuote("")).toBe("''");
  });
});
