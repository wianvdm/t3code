import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import type { ScopedProjectRef } from "@t3tools/contracts";

// Mirrors the server constant; apps/web depends on @t3tools/plusplus-extensions, not the base @t3tools/plusplus.
export const FORK_REPOSITORY = "WianVDM/t3code";
const FORK_CANONICAL_KEY = `github.com/${FORK_REPOSITORY.toLowerCase()}`;

export const isForkDesktopBuild = import.meta.env.T3CODE_DESKTOP_VARIANT === "fork";

export function supportsUpstreamMerge(variant: string, dev: boolean): boolean {
  return dev || variant === "fork" || variant === "plusplus";
}

export function pickUpstreamMergeProject(
  projects: ReadonlyArray<EnvironmentProject>,
): ScopedProjectRef | null {
  if (!supportsUpstreamMerge(import.meta.env.T3CODE_DESKTOP_VARIANT, import.meta.env.DEV)) {
    return null;
  }
  return pickForkProject(projects);
}

interface ScoredProject {
  readonly project: EnvironmentProject;
  readonly index: number;
  readonly timestamp: number;
}

function matchesForkRepository(identity: EnvironmentProject["repositoryIdentity"]): boolean {
  if (!identity) {
    return false;
  }
  const primaryCanonicalKey = identity.canonicalKey.trim().toLowerCase();
  if (primaryCanonicalKey === FORK_CANONICAL_KEY) {
    return true;
  }
  // Fork checkouts report the fork remote under origin because the resolver prefers upstream.
  const originCanonicalKey = identity.origin?.canonicalKey.trim().toLowerCase();
  return originCanonicalKey === FORK_CANONICAL_KEY;
}

// Eligibility requires a checkout whose git remote resolves to the fork; a plain clone
// named t3code must never qualify.
function scoreProject(project: EnvironmentProject, index: number): ScoredProject | null {
  if (!matchesForkRepository(project.repositoryIdentity)) {
    return null;
  }
  return {
    project,
    index,
    timestamp: Date.parse(project.updatedAt) || 0,
  };
}

function compareScoredProjects(first: ScoredProject, second: ScoredProject): number {
  if (first.timestamp !== second.timestamp) {
    return second.timestamp - first.timestamp;
  }
  return first.index - second.index;
}

export function pickForkProject(
  projects: ReadonlyArray<EnvironmentProject>,
): ScopedProjectRef | null {
  const scoredCandidates: ScoredProject[] = [];
  for (const [index, project] of projects.entries()) {
    const candidate = scoreProject(project, index);
    if (candidate !== null) {
      scoredCandidates.push(candidate);
    }
  }

  scoredCandidates.sort(compareScoredProjects);
  const bestCandidate = scoredCandidates[0];
  if (!bestCandidate) {
    return null;
  }

  return {
    environmentId: bestCandidate.project.environmentId,
    projectId: bestCandidate.project.id,
  };
}
