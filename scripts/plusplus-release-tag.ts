interface StableVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: ReadonlyArray<string>;
}

const PLUSPLUS_PRERELEASE = /^plusplus\.(\d+)$/;

const plusPlusRevision = (version: StableVersion): number | undefined => {
  const revision = PLUSPLUS_PRERELEASE.exec(version.prerelease.join("."))?.[1];
  return revision === undefined ? undefined : Number(revision);
};

const stableRevisionRank = (version: StableVersion, revision: number | undefined): number => {
  if (revision !== undefined) return 2;
  return version.prerelease.length > 0 ? 0 : 1;
};

// A ++ release supersedes its plain upstream base; other prereleases keep upstream's ordering.
export const comparePlusPlusStableVersions = (
  left: StableVersion,
  right: StableVersion,
): number | undefined => {
  const leftRevision = plusPlusRevision(left);
  const rightRevision = plusPlusRevision(right);
  if (leftRevision === undefined && rightRevision === undefined) {
    return undefined;
  }
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  if (left.patch !== right.patch) return left.patch - right.patch;

  const rankDifference =
    stableRevisionRank(left, leftRevision) - stableRevisionRank(right, rightRevision);
  if (rankDifference !== 0) return rankDifference;
  return (leftRevision ?? 0) - (rightRevision ?? 0);
};
