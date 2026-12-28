import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  pickForkProject,
  pickUpstreamMergeProject,
  supportsUpstreamMerge,
} from "./upstreamRelease.logic";

const projectBase = {
  environmentId: "env-local" as EnvironmentId,
  id: "proj-1" as ProjectId,
  title: "Other Project",
  workspaceRoot: "C:\\projects\\other",
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
} satisfies EnvironmentProject;

const forkProject: EnvironmentProject = {
  ...projectBase,
  id: "proj-fork" as ProjectId,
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

describe("supportsUpstreamMerge", () => {
  it.each([
    { variant: "", dev: false, expected: false },
    { variant: "", dev: true, expected: true },
    { variant: "official", dev: false, expected: false },
    { variant: "official", dev: true, expected: true },
    { variant: "beta", dev: false, expected: false },
    { variant: "beta", dev: true, expected: true },
    { variant: "fork", dev: false, expected: true },
    { variant: "fork", dev: true, expected: true },
    { variant: "plusplus", dev: false, expected: true },
    { variant: "plusplus", dev: true, expected: true },
  ])("returns $expected for variant '$variant' with dev $dev", ({ variant, dev, expected }) => {
    expect(supportsUpstreamMerge(variant, dev)).toBe(expected);
  });
});

describe("pickForkProject", () => {
  it("matches the fork remote under origin when another remote is primary", () => {
    const project: EnvironmentProject = {
      ...forkProject,
      repositoryIdentity: {
        canonicalKey: "github.com/example/t3code",
        locator: {
          source: "git-remote",
          remoteName: "upstream",
          remoteUrl: "https://example.invalid",
        },
        origin: {
          canonicalKey: "GITHUB.COM/WianVDM/T3CODE",
          displayName: "WianVDM/t3code",
        },
      },
    };

    expect(pickForkProject([project])).toEqual({
      environmentId: "env-local",
      projectId: "proj-fork",
    });
  });

  it("picks the most recently updated fork checkout", () => {
    const older = { ...forkProject, id: "proj-older" as ProjectId };
    const newer = {
      ...forkProject,
      id: "proj-newer" as ProjectId,
      updatedAt: "2026-06-01T00:00:00.000Z",
    };

    expect(pickForkProject([newer, older])).toEqual({
      environmentId: "env-local",
      projectId: "proj-newer",
    });
  });

  it("rejects lookalike names and paths without a fork remote", () => {
    const other = {
      ...projectBase,
      title: "t3code",
      workspaceRoot: "C:\\code\\t3code",
      repositoryIdentity: {
        canonicalKey: "github.com/example/t3code",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://example.invalid",
        },
      },
    };

    expect(pickForkProject([other, projectBase])).toBeNull();
  });
});

describe("pickUpstreamMergeProject", () => {
  it("picks the fork checkout in the development test build", () => {
    expect(pickUpstreamMergeProject([forkProject])).toEqual({
      environmentId: "env-local",
      projectId: "proj-fork",
    });
  });

  it("rejects the fork checkout in an unsupported production build", () => {
    vi.stubEnv("DEV", false);
    try {
      expect(pickUpstreamMergeProject([forkProject])).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
