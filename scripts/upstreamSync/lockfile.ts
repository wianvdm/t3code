import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type {
  UpstreamSyncAction,
  UpstreamSyncStop,
} from "@t3tools/contracts/plusplus/upstreamSync";

import {
  compareText,
  type SeamRegistry,
  keyPathSegments,
  SEAM_REGISTRY_PATH,
  parseSeamRegistry,
} from "../seamRegistry.ts";
import {
  lockfileScopeBreaches,
  type ResolverStop,
  mergeStops,
  lockfileStops,
} from "../upstreamResolver.ts";
import {
  git,
  LOCKFILE_PATH,
  runProcess,
  USER_ACTION_WITHOUT_COMMANDS,
  GATE_FAILED_STOP,
  asSyncError,
  gitPaths,
} from "./core.ts";
import { parseTreeBlobs } from "./parsers.ts";
import { shortReason } from "./events.ts";

export const treeBlobs = Effect.fn("upstream-sync.treeBlobs")(function* (cwd: string, ref: string) {
  return parseTreeBlobs(yield* git(cwd, ["ls-tree", "-r", "-z", ref]));
});
const LOCKFILE_REGENERATION_ARGS = ["install", "--offline", "--lockfile-only"] as const;
const LOCKFILE_ENTRY_KEY = /^ {2}(\S.*?):(?:\s.*)?$/;
const LOCKFILE_DEPENDENCY_NAME = /^ {6}'?([^'\s]+?)'?:/;
const LOCKFILE_DEPENDENCY_SECTION = /^ {4}(\S+):$/;
const LOCKFILE_WORKSPACE_SPECIFIER = /^ {8}specifier: workspace:\*$/;
const LOCKFILE_LINK_VERSION = /^ {8}version: link:(.*)$/;
const LOCKFILE_DEPENDENCY_INDENT = " ".repeat(6);
const LOCKFILE_PROPERTY_INDENT = " ".repeat(8);
const LOCKFILE_LINK_BLOCK_PROPERTIES = 2;
const SEAM_WORKSPACE_LINK_VALUE = "workspace:*";
const MISSING_PACKAGE_ERROR = /ERR_PNPM_NO_OFFLINE_(?:TARBALL|META)\b/;
const MISSING_PACKAGE_NAME =
  /Failed to resolve ((?!dependency(?:\s|$))[^\s,)]+)|ERR_PNPM_NO_OFFLINE_TARBALL\b[^\r\n]*?(\S+@[^\s,)]+)/g;
const SECTION_HEADER = /^(\S[^:]*):/;
const LOCKFILE_SECTIONS_WITH_PACKAGES = ["packages", "snapshots"] as const;

// pnpm-lock.yaml entries keyed `<section>/<key>`: the 2-space-indented keys of each top-level
// section with their indented body. Enough structure to diff without a YAML parser.
function lockfileEntries(text: string): Map<string, string> {
  const entries = new Map<string, string>();
  let section = "";
  let key: string | undefined;
  let body: Array<string> = [];
  const flush = () => {
    if (key !== undefined) entries.set(`${section}/${key}`, body.join("\n"));
    key = undefined;
    body = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const header = SECTION_HEADER.exec(line);
    if (header !== null) {
      flush();
      section = header[1]!;
      continue;
    }
    const entry = LOCKFILE_ENTRY_KEY.exec(line);
    if (entry !== null) {
      flush();
      key = entry[1]!.replace(/^'|'$/g, "");
      continue;
    }
    body.push(line);
  }
  flush();
  return entries;
}

export function changedLockfileEntries(input: {
  readonly before: string;
  readonly after: string;
}): Array<string> {
  const before = lockfileEntries(input.before);
  const after = lockfileEntries(input.after);
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((entry) => before.get(entry) !== after.get(entry))
    .sort(compareText);
}

const packageNameOf = (entry: string): string => {
  const key = entry.slice(entry.indexOf("/") + 1);
  const versionAt = key.indexOf("@", 1);
  return versionAt === -1 ? key : key.slice(0, versionAt);
};

const dependencyNamesOf = (body: string): Array<string> =>
  body.split("\n").flatMap((line) => LOCKFILE_DEPENDENCY_NAME.exec(line)?.[1] ?? []);

function addTransitiveNames(
  names: Set<string>,
  input: {
    readonly entries: ReadonlyMap<string, string>;
    readonly packageEntries: ReadonlyArray<string>;
  },
): void {
  for (const entry of input.packageEntries) {
    if (!names.has(packageNameOf(entry))) continue;
    for (const name of dependencyNamesOf(input.entries.get(entry) ?? "")) names.add(name);
  }
}

// Entries the fork's own workspace packages explain: their importers, the packages they depend on
// and those packages' dependencies, whatever the version.
export function plusplusLockfileEntries(input: {
  readonly lockfile: string;
  readonly plusplusImporters: ReadonlyArray<string>;
}): Set<string> {
  const entries = lockfileEntries(input.lockfile);
  const importerEntries = input.plusplusImporters.map((dir) => `importers/${dir}`);
  const names = new Set(
    importerEntries.flatMap((entry) => dependencyNamesOf(entries.get(entry) ?? "")),
  );
  const packageEntries = [...entries.keys()].filter((entry) =>
    LOCKFILE_SECTIONS_WITH_PACKAGES.some((section) => entry.startsWith(`${section}/`)),
  );
  let size = -1;
  while (size !== names.size) {
    size = names.size;
    addTransitiveNames(names, { entries, packageEntries });
  }
  return new Set([
    ...importerEntries,
    ...packageEntries.filter((entry) => names.has(packageNameOf(entry))),
  ]);
}

const missingPackagesOf = (stderr: string): Array<string> => {
  if (!MISSING_PACKAGE_ERROR.test(stderr)) return [];
  return [
    ...new Set([...stderr.matchAll(MISSING_PACKAGE_NAME)].map((match) => match[1] ?? match[2]!)),
  ];
};

const lockfileImporters = (lockfile: string): Array<string> =>
  [...lockfileEntries(lockfile).keys()]
    .filter((entry) => entry.startsWith("importers/"))
    .map((entry) => entry.slice("importers/".length));

// Importers (workspace packages) the new tag does not have are the fork's own.
const plusplusImportersOf = (lockfile: string, targetBlobs: ReadonlyMap<string, string>) =>
  lockfileImporters(lockfile).filter((dir) => !targetBlobs.has(`${dir}/package.json`));

const seamWorkspaceLinksOf = (registry: SeamRegistry, importerDir: string) => {
  const row = registry.files[importerDir === "." ? "package.json" : `${importerDir}/package.json`];
  if (row === undefined || "legacy" in row) return [];
  return row.seams.flatMap(({ op }) => {
    if (op?.kind !== "setKey" || op.value !== SEAM_WORKSPACE_LINK_VALUE) return [];
    const [section, name, ...rest] = keyPathSegments(op.path);
    return section === undefined || name === undefined || rest.length > 0
      ? []
      : [{ section, name }];
  });
};

const workspaceLinkTarget = (lines: ReadonlyArray<string>, at: number): string | undefined => {
  const isLinkBlock =
    LOCKFILE_WORKSPACE_SPECIFIER.test(lines[at + 1] ?? "") &&
    !(lines[at + 3] ?? "").startsWith(LOCKFILE_PROPERTY_INDENT);
  return isLinkBlock ? LOCKFILE_LINK_VERSION.exec(lines[at + 2] ?? "")?.[1] : undefined;
};

// Undefined when the target climbs out of the workspace.
const resolveWorkspaceLink = (importerDir: string, target: string): string | undefined => {
  const resolved: Array<string> = [];
  for (const segment of [...importerDir.split("/"), ...target.split("/")]) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") resolved.push(segment);
    else if (resolved.pop() === undefined) return undefined;
  }
  return resolved.join("/");
};

// An importer body minus the link blocks of the given dependencies that point at a ++ importer.
// A section the stripping emptied loses its header too, as pnpm writes none for an empty section.
const withoutWorkspaceLinks = (
  body: string,
  links: ReadonlyArray<{ readonly section: string; readonly name: string }>,
  isPlusplusTarget: (target: string) => boolean,
): string => {
  const lines = body.split("\n");
  const kept: Array<string> = [];
  const emptiedSections = new Set<string>();
  let section = "";
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    section = LOCKFILE_DEPENDENCY_SECTION.exec(line)?.[1] ?? section;
    const name = LOCKFILE_DEPENDENCY_NAME.exec(line)?.[1];
    const target = name === undefined ? undefined : workspaceLinkTarget(lines, at);
    const isSeamLink =
      target !== undefined &&
      isPlusplusTarget(target) &&
      links.some((link) => link.section === section && link.name === name);
    if (!isSeamLink) {
      kept.push(line);
      continue;
    }
    emptiedSections.add(section);
    at += LOCKFILE_LINK_BLOCK_PROPERTIES;
  }
  return kept
    .filter((line, at) => {
      const header = LOCKFILE_DEPENDENCY_SECTION.exec(line)?.[1];
      const isEmptied =
        header !== undefined &&
        emptiedSections.has(header) &&
        !(kept[at + 1] ?? "").startsWith(LOCKFILE_DEPENDENCY_INDENT);
      return !isEmptied;
    })
    .join("\n");
};

// Upstream importers whose only change is the workspace links the ++ package.json seams add.
function seamLinkedImporterEntries(input: {
  readonly before: string;
  readonly after: string;
  readonly registry: SeamRegistry;
  readonly plusplusImporters: ReadonlyArray<string>;
}): Array<string> {
  const before = lockfileEntries(input.before);
  const after = lockfileEntries(input.after);
  return lockfileImporters(input.after).flatMap((dir) => {
    const entry = `importers/${dir}`;
    const links = seamWorkspaceLinksOf(input.registry, dir);
    const beforeBody = before.get(entry);
    const afterBody = after.get(entry);
    if (links.length === 0 || beforeBody === undefined || afterBody === undefined) return [];
    const isPlusplusTarget = (target: string) => {
      const resolved = resolveWorkspaceLink(dir, target);
      return resolved !== undefined && input.plusplusImporters.includes(resolved);
    };
    const isExplained =
      withoutWorkspaceLinks(beforeBody, links, isPlusplusTarget) ===
      withoutWorkspaceLinks(afterBody, links, isPlusplusTarget);
    return isExplained ? [entry] : [];
  });
}

export function allowedLockfileEntries(input: {
  readonly before: string;
  readonly after: string;
  readonly registry: SeamRegistry;
  readonly plusplusImporters: ReadonlyArray<string>;
}): Set<string> {
  return new Set([
    ...plusplusLockfileEntries({
      lockfile: input.after,
      plusplusImporters: input.plusplusImporters,
    }),
    ...seamLinkedImporterEntries(input),
  ]);
}

export const lockfileScopeBreachesOf = Effect.fn("upstream-sync.lockfileScopeBreaches")(function* (
  cwd: string,
  input: {
    readonly targetRef: string;
    readonly lockfile: string;
    readonly registry: SeamRegistry;
  },
) {
  const targetBlobs = yield* treeBlobs(cwd, input.targetRef);
  // A release without a lockfile is compared with an empty one.
  const before = targetBlobs.has(LOCKFILE_PATH)
    ? yield* git(cwd, ["show", `${input.targetRef}:${LOCKFILE_PATH}`])
    : "";
  return lockfileScopeBreaches({
    changedEntries: changedLockfileEntries({ before, after: input.lockfile }),
    allowedEntries: allowedLockfileEntries({
      before,
      after: input.lockfile,
      registry: input.registry,
      plusplusImporters: plusplusImportersOf(input.lockfile, targetBlobs),
    }),
  });
});

// A resolver stop that already names who acts. mergeStops would fold it into its path's other
// reasons and drop the action, so mergeRoutedStops keeps it as its own stop.
export type RoutedStop = ResolverStop & { readonly action?: UpstreamSyncAction };

export function mergeRoutedStops(stops: ReadonlyArray<RoutedStop>): Array<UpstreamSyncStop> {
  const routed = stops.filter((entry) => entry.action !== undefined);
  return [
    ...mergeStops(stops.filter((entry) => entry.action === undefined)),
    ...routed.map(({ stop, path, reason, action }): UpstreamSyncStop => ({
      stop,
      path,
      reason,
      ...(action === undefined ? {} : { action }),
    })),
  ];
}

// Upstream's lockfile plus an offline, non-frozen install: the diff may only add what the ++
// workspace packages need. Anything else, or a package the local store lacks, is halt ④.
export const regenerateLockfile = Effect.fn("upstream-sync.regenerateLockfile")(function* (
  cwd: string,
  input: { readonly targetRef: string },
) {
  const fs = yield* FileSystem.FileSystem;
  const nodePath = yield* Path.Path;
  const install = yield* runProcess(cwd, { command: "pnpm", args: LOCKFILE_REGENERATION_ARGS });
  if (install.exitCode !== 0) {
    const missing = missingPackagesOf(install.stderr);
    if (missing.length > 0) {
      // Only the user can fetch what the offline store lacks.
      return lockfileStops({
        path: LOCKFILE_PATH,
        breaches: [],
        missingFromStore: missing,
      }).map((entry): RoutedStop => ({ ...entry, action: USER_ACTION_WITHOUT_COMMANDS }));
    }
    const reason = `pnpm install exited with code ${install.exitCode}: ${shortReason(install.stderr)}`;
    return [{ stop: GATE_FAILED_STOP, path: LOCKFILE_PATH, reason } satisfies RoutedStop];
  }
  const lockfile = yield* fs
    .readFileString(nodePath.join(cwd, LOCKFILE_PATH))
    .pipe(Effect.mapError(asSyncError));
  const registry = yield* readStagedRegistry(cwd);
  const breaches = yield* lockfileScopeBreachesOf(cwd, {
    targetRef: input.targetRef,
    lockfile,
    registry,
  });
  const stops = lockfileStops({ path: LOCKFILE_PATH, breaches, missingFromStore: [] });
  if (stops.length > 0) return stops;
  yield* gitPaths(cwd, ["add"], [LOCKFILE_PATH]);
  return stops;
});

export const readStagedRegistry = Effect.fn("upstream-sync.readStagedRegistry")(function* (
  cwd: string,
) {
  return yield* git(cwd, ["show", `:${SEAM_REGISTRY_PATH}`]).pipe(
    Effect.flatMap(parseSeamRegistry),
    Effect.mapError(asSyncError),
  );
});
