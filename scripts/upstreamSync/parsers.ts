import * as Schema from "effect/Schema";

import { TAG_REF_PREFIX, SYNC_BRANCH_PREFIX, COMMIT_RECORD_START } from "./core.ts";

const UPSTREAM_TAG_PATTERN = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const NIGHTLY_TAG_PATTERN =
  /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-nightly\.((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\.(0|[1-9]\d*)$/;
const FORK_SEQUENCE_PATTERN = /^(0|[1-9]\d*)$/;
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;
const CONFLICT_MARKER_PATTERN = /^(?:<{7,}|={7,}|>{7,}|\|{7,})(?:[\t ].*)?$/;

export const DryRunConflictEntry = Schema.Struct({
  path: Schema.String,
  stages: Schema.Array(Schema.Number),
});
export type DryRunConflictEntry = typeof DryRunConflictEntry.Type;

export function parseUpstreamTag(tag: string): string | undefined {
  return UPSTREAM_TAG_PATTERN.test(tag) ? tag.slice(1) : undefined;
}

type UpstreamTagKind = "stable" | "nightly";

// Nightly tags are valid for disposable dry runs; maintainer phases stay stable-only.
export function parseUpstreamTagKind(tag: string): UpstreamTagKind | undefined {
  if (UPSTREAM_TAG_PATTERN.test(tag)) return "stable";
  const match = NIGHTLY_TAG_PATTERN.exec(tag);
  if (match === null) return undefined;
  const year = Number(match[4]);
  const month = Number(match[5]);
  const day = Number(match[6]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = month === 2 && leapYear ? 29 : MONTH_LENGTHS[month - 1]!;
  return day <= daysInMonth ? "nightly" : undefined;
}

export function parseGitHubRepository(remote: string): string | undefined {
  const match =
    /^(?:(?:https?|git):\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+)\/([^/]+?)\/?$/i.exec(
      remote.trim(),
    );
  const owner = match?.[1];
  const repository = match?.[2]?.replace(/\.git$/i, "");
  if (
    !owner ||
    !repository ||
    !/^[A-Za-z0-9-]+$/.test(owner) ||
    !/^[A-Za-z0-9_.-]+$/.test(repository)
  ) {
    return undefined;
  }
  return `${owner}/${repository}`.toLowerCase();
}

export function parseNullSeparated(output: string): string[] {
  return output.split("\0").filter((value) => value.length > 0);
}

export function parseLines(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

export function parseLsRemoteTags(output: string): string[] {
  return parseLines(output).flatMap((line) => {
    const fields = line.split(/\s+/);
    const ref = fields.length === 2 ? fields[1] : undefined;
    if (!ref?.startsWith(TAG_REF_PREFIX) || ref.endsWith("^{}")) return [];
    return [ref.slice(TAG_REF_PREFIX.length)];
  });
}

export function nextForkTag(tag: string, tags: Iterable<string>): string {
  if (parseUpstreamTag(tag) === undefined) {
    throw new Error(`Invalid upstream tag "${tag}". Expected vX.Y.Z.`);
  }

  const prefix = `${tag}-fork.`;
  let highest = 0n;
  for (const candidate of tags) {
    if (!candidate.startsWith(prefix)) continue;
    const sequence = candidate.slice(prefix.length);
    if (!FORK_SEQUENCE_PATTERN.test(sequence)) continue;
    const value = BigInt(sequence);
    if (value > highest) highest = value;
  }
  return `${prefix}${highest + 1n}`;
}

function findConflictMarkers(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => CONFLICT_MARKER_PATTERN.test(line));
}

// One entry per diff section, so a path git quoted (path undefined) never shares an entry with another file.
export const addedConflictMarkerFiles = (patch: string) => {
  const sections: Array<{ path: string | undefined; markers: Array<string> }> = [];
  let section: (typeof sections)[number] | undefined;
  let inFileHeader = false;
  for (const line of patch.split(/\r?\n/)) {
    if (line.startsWith("diff ")) {
      section = { path: undefined, markers: [] };
      sections.push(section);
      inFileHeader = true;
      continue;
    }
    if (inFileHeader && line.startsWith("+++ ")) {
      const header = line.slice(4);
      if (section !== undefined)
        section.path = header.startsWith("b/") ? header.slice(2) : undefined;
      inFileHeader = false;
      continue;
    }
    if (line.startsWith("@@")) inFileHeader = false;
    if (!line.startsWith("+") || line.startsWith("+++")) continue;
    const markers = findConflictMarkers(line.slice(1));
    if (markers.length === 0) continue;
    if (section === undefined) {
      section = { path: undefined, markers: [] };
      sections.push(section);
    }
    section.markers.push(...markers);
  }
  return sections.filter((entry) => entry.markers.length > 0);
};

// Same shapes as CONFLICT_MARKER_PATTERN, in git's order.
const MARKER_SEQUENCE = [/^<{7,}(?:[\t ]|$)/, /^={7,}(?:[\t ]|$)/, /^>{7,}(?:[\t ]|$)/] as const;

const hasFullMarkerSet = (markers: ReadonlyArray<string>) => {
  let next = 0;
  for (const marker of markers) {
    if (MARKER_SEQUENCE[next]!.test(marker)) next += 1;
    if (next === MARKER_SEQUENCE.length) return true;
  }
  return false;
};

// A full ordered marker set halts whichever parent supplied it. Any other marker line is
// ordinary text (a license rule line) unless it is new against the merge head as well.
// A path git quoted cannot be matched across diffs, so its markers always halt.
export const haltingConflictMarkerFiles = (headPatch: string, mergeHeadPatch: string) => {
  const againstMergeHead = new Map<string, Set<string>>();
  for (const { path, markers } of addedConflictMarkerFiles(mergeHeadPatch)) {
    if (path === undefined) continue;
    againstMergeHead.set(path, new Set([...(againstMergeHead.get(path) ?? []), ...markers]));
  }
  return addedConflictMarkerFiles(headPatch).flatMap(({ path, markers }) => {
    if (path === undefined || hasFullMarkerSet(markers)) return [{ path, markers }];
    const known = againstMergeHead.get(path);
    const halting = markers.filter((marker) => known?.has(marker) === true);
    return halting.length > 0 ? [{ path, markers: halting }] : [];
  });
};

export function findAddedConflictMarkers(patch: string): string[] {
  return addedConflictMarkerFiles(patch).flatMap((file) => file.markers);
}

const compareVersionParts = (a: ReadonlyArray<bigint>, b: ReadonlyArray<bigint>): number => {
  for (let index = 0; index < 3; index++) {
    if (a[index] !== b[index]) return a[index]! < b[index]! ? -1 : 1;
  }
  return 0;
};

// Greatest strict stable tag; prereleases, fork tags, and malformed names never win.
export function selectLatestUpstreamTag(tags: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bestParts: ReadonlyArray<bigint> | undefined;
  for (const candidate of tags) {
    const version = parseUpstreamTag(candidate);
    if (version === undefined) continue;
    const parts = version.split(".").map((part) => BigInt(part));
    if (bestParts !== undefined && compareVersionParts(parts, bestParts) <= 0) continue;
    best = candidate;
    bestParts = parts;
  }
  return best;
}

// `git ls-files -u -s -z` entries look like `<mode> <sha> <stage>\t<path>\0`.
export function parseConflictStages(
  paths: ReadonlyArray<string>,
  lsFilesUnmergedOutput: string,
): Array<DryRunConflictEntry> {
  const stagesByPath = new Map<string, Array<number>>();
  for (const entry of lsFilesUnmergedOutput.split("\0")) {
    if (entry.length === 0) continue;
    const tabIndex = entry.indexOf("\t");
    if (tabIndex < 0) continue;
    const stage = Number(entry.slice(0, tabIndex).split(/\s+/)[2]);
    if (!Number.isInteger(stage)) continue;
    const entryPath = entry.slice(tabIndex + 1);
    const stages = stagesByPath.get(entryPath) ?? [];
    stages.push(stage);
    stagesByPath.set(entryPath, stages);
  }
  return paths.map((path) => ({
    path,
    stages: [...(stagesByPath.get(path) ?? [])].sort((a, b) => a - b),
  }));
}

interface UpstreamChange {
  readonly path: string;
  readonly renamedFrom?: string;
}

// `git diff --name-status -z`: `M\0path\0` entries, and `R<score>\0old\0new\0` for renames.
export function parseNameStatus(output: string): Array<UpstreamChange> {
  const fields = parseNullSeparated(output);
  const changes: Array<UpstreamChange> = [];
  let index = 0;
  while (index < fields.length) {
    const isRename = /^[RC]/.test(fields[index]!);
    const [from, to] = isRename
      ? [fields[index + 1], fields[index + 2]]
      : [undefined, fields[index + 1]];
    if (to === undefined) break;
    changes.push(from === undefined ? { path: to } : { path: to, renamedFrom: from });
    index += isRename ? 3 : 2;
  }
  return changes;
}

// `git ls-tree -r -z`: `<mode> <type> <sha>\t<path>\0`. Submodules are not blobs and are skipped.
export function parseTreeBlobs(output: string): Map<string, string> {
  const blobs = new Map<string, string>();
  for (const record of parseNullSeparated(output)) {
    const tab = record.indexOf("\t");
    const [, type, sha] = record.slice(0, tab).split(" ");
    if (type === "blob" && sha !== undefined) blobs.set(record.slice(tab + 1), sha);
  }
  return blobs;
}

export function parseSyncBranchTag(headRef: string): string | undefined {
  if (!headRef.startsWith(SYNC_BRANCH_PREFIX)) return undefined;
  const tag = headRef.slice(SYNC_BRANCH_PREFIX.length);
  return parseUpstreamTag(tag) === undefined ? undefined : tag;
}
const EXPORT_DECLARATION_SOURCE =
  "export (?:default )?(?:async )?(?:function|const|let|class|interface|type|enum) ([A-Za-z_$][\\w$]*)";
const ADDED_EXPORT_LINE = new RegExp(`^\\+${EXPORT_DECLARATION_SOURCE}`);
const EXPORT_LINE = new RegExp(`^${EXPORT_DECLARATION_SOURCE}`, "gm");

export interface UpstreamCommit {
  readonly sha: string;
  readonly paths: ReadonlyArray<string>;
}

export interface ExportedName {
  readonly name: string;
  readonly path: string;
}

export function parseCommitPaths(output: string): Array<UpstreamCommit> {
  return output
    .split(COMMIT_RECORD_START)
    .filter((record) => record.length > 0)
    .map((record) => {
      const [sha = "", ...rest] = record.split("\0");
      return {
        sha,
        paths: rest.map((path) => path.replace(/^\n/, "")).filter((path) => path.length > 0),
      };
    });
}

export function parseAddedExports(diff: string): Array<ExportedName> {
  const added: Array<ExportedName> = [];
  let path: string | undefined;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("+++ ")) {
      const target = line.slice("+++ ".length).replace(/\t.*$/, "");
      path = target.startsWith("b/") ? target.slice("b/".length) : undefined;
      continue;
    }
    const name = ADDED_EXPORT_LINE.exec(line)?.[1];
    if (name !== undefined && path !== undefined) added.push({ name, path });
  }
  return added;
}

export const exportedNamesOf = (path: string, text: string): Array<ExportedName> =>
  [...text.matchAll(EXPORT_LINE)].flatMap((match) =>
    match[1] === undefined ? [] : [{ name: match[1], path }],
  );
