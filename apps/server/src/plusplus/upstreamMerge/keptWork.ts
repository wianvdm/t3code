import { MergeFailure, type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import { activityText } from "@t3tools/plusplus/upstreamMergeActivity";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";

import {
  REGENERATED_PATHS,
  SEAM_REGISTRY_PATH,
  SYNC_HISTORY_PATH,
  SYNC_STATS_PATH,
} from "../../../../../scripts/upstreamSync/paths.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { blobSha, trimActivity } from "./applyDecisions.ts";
import { findOwnFolder } from "./folder.ts";
import { hasConflictMarkers } from "./mergeResult.ts";
import { RunStore } from "./modules.ts";

const RULES_MARKER_FILE = "upstream-merge-rules";
/** The folder as the rules left it when they stopped, so that a retry can see an edit. */
const RULES_LEFT_FILE = "upstream-merge-rules-left";
const NO_OBJECT = "0".repeat(40);
const NO_MODE = "000000";
const GITLINK_MODE = "160000";
const TRANSLATED_APPS = ["apps/web", "apps/mobile"];
const MAX_NAMES = 10;
/** As `scripts/upstreamSync/apply.ts` has it for a registry that names none. */
const RENAME_SIMILARITY = 50;
const FILE_CHECKS = 64;
/** Each is a git process of its own. */
const BLOB_READS = 8;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const IDENTITY = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "upstream-merge@localhost",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "upstream-merge@localhost",
  LC_ALL: "C",
};

/** A merge folder by its git dir, because a renamed folder's own `.git` file can lead elsewhere. */
export interface Place {
  readonly gitDir: string;
  readonly workTree: string;
}

/** Written last, so a folder without it holds an unfinished rebuild or comes from an older build. */
const RulesMarker = Schema.Struct({
  /** `unclear` files hold a text that the script or somebody wrote, and nothing tells which. */
  rules: Schema.Struct({ tree: Schema.String, unclear: Schema.Array(Schema.String) }),
  carried: Schema.NullOr(
    Schema.Struct({ branch: Schema.String, conflicts: Schema.Array(Schema.String) }),
  ),
});
type RulesMarker = typeof RulesMarker.Type;

/** What the next new folder gets: `base` is the parent of `commit`, so their diff is the work. */
const CarryRecord = Schema.Struct({
  branch: Schema.String,
  commit: Schema.String,
  base: Schema.String,
  /** The fork's commit the old folder was made from. Main can have moved. Older saves have none. */
  baseSha: Schema.optionalKey(Schema.String),
  unclear: Schema.Array(Schema.String),
  /** Files a script writes that differ from `rules`, the tree it wrote. Older saves have none. */
  scriptFiles: Schema.optionalKey(
    Schema.Struct({ rules: Schema.String, changed: Schema.Array(Schema.String) }),
  ),
});
type CarryRecord = typeof CarryRecord.Type;

/** Null once somebody edited the folder: from then on nothing tells an edit from the rules' work. */
const RulesLeft = Schema.Struct({ tree: Schema.NullOr(Schema.String) });

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const failed = (message: string) => new MergeFailure({ code: "operation_failed", message });
const orFail = (message: string) =>
  Effect.mapError((cause: { readonly message: string }) => failed(`${message}: ${cause.message}`));

/** Null when the file is missing, or holds something else: that proves no more. */
const readJson = Effect.fn("KeptWork.readJson")(function* <A>(
  file: string,
  schema: Schema.Codec<A>,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(file))) return null;
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(schema));
  return Option.getOrNull(decode(yield* fs.readFileString(file)));
}, orFail("Could not read what the app saved about the merge folder"));

/** Whole or not at all, also when the app is killed. */
const writeJson = Effect.fn("KeptWork.writeJson")(function* (file: string, value: object) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(`${file}.tmp`, encodeJson(value));
  yield* fs.rename(`${file}.tmp`, file);
}, orFail("Could not save what the app needs to know about the merge folder"));

type IndexEnv = Readonly<Record<string, string>>;
interface GitOptions {
  readonly env?: IndexEnv;
  readonly stdin?: string;
  readonly allow?: ReadonlyArray<number>;
}

const git = Effect.fn("KeptWork.git")(function* (
  target: Place | string,
  args: ReadonlyArray<string>,
  { env, stdin, allow = [0] }: GitOptions = {},
) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const place =
    typeof target === "string" ? {} : { GIT_DIR: target.gitDir, GIT_WORK_TREE: target.workTree };
  const result = yield* driver
    .execute({
      operation: "KeptWork.git",
      cwd: typeof target === "string" ? target : target.workTree,
      args: ["--literal-pathspecs", "-c", "core.longpaths=true", ...args],
      env: { ...IDENTITY, ...place, ...env },
      ...(stdin === undefined ? {} : { stdin }),
      allowNonZeroExit: true,
      timeoutMs: null,
      maxOutputBytes: MAX_OUTPUT_BYTES,
    })
    .pipe(orFail("Git could not run"));
  if (result.stdoutTruncated) {
    return yield* failed(`The answer of git ${args[0]} was cut off, so it cannot be used.`);
  }
  if (allow.includes(result.exitCode)) return result;
  const lines = result.stderr.split(/\r?\n/u).map((line) => line.trim());
  const reason = lines.find((line) => /^(?:error|fatal):/u.test(line)) ?? lines.find(Boolean);
  return yield* failed(reason ?? `git ${args[0]} ended with code ${result.exitCode}.`);
});

const gitLine = (...input: Parameters<typeof git>) =>
  git(...input).pipe(Effect.map(({ stdout }) => stdout.trim()));

const listFiles = (place: Place | string, args: ReadonlyArray<string>, options: GitOptions = {}) =>
  git(place, [...args, "-z"], options).pipe(
    Effect.map(({ stdout }) => stdout.split("\0").filter((part) => part !== "")),
  );

export const nameFiles = (paths: ReadonlyArray<string>) => {
  const names = paths.slice(0, MAX_NAMES).join(", ");
  return paths.length <= MAX_NAMES ? names : `${names} and ${paths.length - MAX_NAMES} more`;
};

/** Adds lines to the activity that it does not hold yet, so a repeated step says nothing twice. */
export const note = Effect.fn("KeptWork.note")(function* (run: Run, lines: ReadonlyArray<string>) {
  if (lines.length === 0) return;
  const store = yield* RunStore;
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* store.change(run.runId, {}, (current) => {
    const known = new Set(current.activity.map(({ text }) => text));
    const added = lines
      .filter((text) => !known.has(text))
      .map((text) => ({ at, by: "app" as const, text }));
    return { ...current, activity: trimActivity([...current.activity, ...added]) };
  });
});

/**
 * The real index is only read. The copy keeps its time: with a newer one git would take a file for
 * unchanged that was edited in the second the index was written, at the same size.
 */
const copiedIndex = Effect.fn("KeptWork.copiedIndex")(function* ({ gitDir }: Place) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const index = path.join(gitDir, "index");
  const copy = path.join(yield* fs.makeTempDirectoryScoped({ prefix: "t3-index-" }), "index");
  if (yield* fs.exists(index)) {
    const written = Option.getOrElse((yield* fs.stat(index)).mtime, () => 1);
    yield* fs.copyFile(index, copy);
    yield* fs.utimes(copy, written, written);
  }
  return { GIT_INDEX_FILE: copy };
}, orFail("Could not copy the index of the merge folder"));

/** The tree of a copy of the index after `stage` worked on it. */
const treeAfter = Effect.fn("KeptWork.treeAfter")(function* <E, R>(
  place: Place,
  stage: (env: IndexEnv) => Effect.Effect<unknown, E, R>,
) {
  const env = yield* copiedIndex(place);
  yield* stage(env);
  return yield* gitLine(place, ["write-tree"], { env });
}, Effect.scoped);

/** Stages everything in the folder that git does not ignore. */
const stageAll = (place: Place) => (env: IndexEnv) =>
  git(place, ["-c", "core.fsmonitor=false", "add", "--all"], { env });

const parentsOf = (path: string) => {
  const names = path.split("/");
  return names.map((_, index) => names.slice(0, index).join("/"));
};

/** Stops at what `stageAll` cannot hold: other repositories, and files git skips. */
const requireSavable = Effect.fn("KeptWork.requireSavable")(function* (
  place: Place,
  env: IndexEnv,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const args = ["ls-files", "-v", "--stage", "--others", "--exclude-standard"];
  const entries = (yield* listFiles(place, args, { env })).map((entry) => ({
    // A small letter is assume-unchanged, S is skip-worktree.
    isSkipped: /^[a-zS]/u.test(entry),
    // Git lists an untracked repository as a folder: `? name/`.
    isLink: entry.startsWith(GITLINK_MODE, 2) || entry.endsWith("/"),
    path: entry.startsWith("? ") ? entry.slice(2) : recordPath(entry),
  }));
  const skipped = entries.filter(({ isSkipped }) => isSkipped).map((entry) => entry.path);
  if (skipped.length > 0) {
    return yield* failed(
      `Git is told to skip changes in ${nameFiles(skipped)}, so they cannot be saved. Run git update-index --no-skip-worktree --no-assume-unchanged on them in '${place.workTree}', then try again.`,
    );
  }
  const folders = [...new Set(entries.flatMap((entry) => parentsOf(entry.path)))].filter(Boolean);
  const links = entries.filter(({ isLink }) => isLink).map((entry) => entry.path);
  // Below a link git reads nothing, also without a .git. The folder of an unused one is empty.
  const found = yield* Effect.filter(
    [...folders.map((folder) => `${folder}/.git`), ...links],
    Effect.fnUntraced(function* (name) {
      const target = path.join(place.workTree, name);
      if (!(yield* fs.exists(target))) return false;
      const inside = yield* fs.readDirectory(target).pipe(Effect.orElseSucceed(() => null));
      return inside === null || inside.length > 0;
    }),
    { concurrency: FILE_CHECKS },
  ).pipe(orFail("Could not look for other repositories in the merge folder"));
  if (found.length === 0) return;
  const names = new Set(found.map((name) => name.replace(/\/(?:\.git)?$/u, "")));
  return yield* failed(
    `The merge folder '${place.workTree}' holds another repository in ${nameFiles([...names])}, which cannot be saved with it. Move it out of the folder, then try again.`,
  );
});

/** Whether a folder holds a file at any depth. Links lead elsewhere, so they count for nothing. */
export const holdsFiles = Effect.fn("KeptWork.holdsFiles")(function* (
  directory: string,
  isRoot = true,
): Effect.fn.Return<boolean, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const entry of yield* fs.readDirectoryEntries(directory)) {
    if (entry.type === "SymbolicLink" || (isRoot && entry.name === ".git")) continue;
    if (entry.type !== "Directory") return true;
    if (yield* holdsFiles(path.join(directory, entry.name), false)) return true;
  }
  return false;
});

/**
 * What to tell about files that only the user's own ignore rules hide, which no save and no status
 * shows. What the project's .gitignore names can be made again. Empty when there is none.
 */
export const hiddenLines = Effect.fn("KeptWork.hiddenLines")(function* (target: Place | string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = typeof target === "string" ? target : target.workTree;
  // Not --no-empty-directory: with it git leaves out ignored files beside other files.
  const ignoredBy = (rules: string) =>
    listFiles(target, ["ls-files", "--others", "--ignored", "--directory", rules]);
  const [all, byProject] = yield* Effect.all(
    [ignoredBy("--exclude-standard"), ignoredBy("--exclude-per-directory=.gitignore")],
    { concurrency: 2 },
  );
  const known = new Set(byProject);
  const nameOf = (entry: string) => entry.replace(/\/$/u, "");
  // Git names a folder in which all is ignored, and then each file in it once more.
  const listedInside = new Set(all.flatMap((entry) => parentsOf(nameOf(entry))));
  const hidden = yield* Effect.filter(
    all.filter((entry) => !known.has(entry) && !listedInside.has(nameOf(entry))),
    Effect.fnUntraced(function* (entry) {
      const name = nameOf(entry);
      for (const part of [...parentsOf(name).filter(Boolean), name]) {
        const link = yield* fs.readLink(path.join(root, part)).pipe(Effect.option);
        if (Option.isSome(link) && (part !== name || entry !== name)) return false;
      }
      return entry === name || (yield* holdsFiles(path.join(root, name)));
    }),
    { concurrency: FILE_CHECKS },
  ).pipe(orFail("Could not look for files that your git ignore rules hide"));
  if (hidden.length === 0) return [];
  const names = hidden.map(nameOf);
  const byTop = Map.groupBy(names, (name) => name.split("/")[0]!);
  const shown =
    names.length <= MAX_NAMES
      ? names.map((name) => path.join(root, name))
      : [...byTop].map(([top, inside]) =>
          inside.length === 1
            ? path.join(root, inside[0]!)
            : `${inside.length} entries in ${path.join(root, top)}`,
        );
  return [
    "Your own git ignore rules hide these in the merge folder, so git cannot save them:",
    ...shown.slice(0, MAX_NAMES),
    ...(shown.length > MAX_NAMES ? [`and ${shown.length - MAX_NAMES} more.`] : []),
    `Move them out of '${root}', then try again. Nothing was deleted.`,
  ];
});

/** The dates are fixed, so the same content gives the same commit and a retry the same branch. */
const commitTree = (
  run: Run,
  place: Place,
  input: { readonly tree: string; readonly parent: string; readonly message: string },
) => {
  const date = `${Math.floor(DateTime.toEpochMillis(DateTime.makeUnsafe(run.startedAt)) / 1000)} +0000`;
  const subject = `Upstream merge ${run.tag}: ${input.message}`;
  return gitLine(place, ["commit-tree", input.tree, "-p", input.parent, "-m", subject], {
    env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
};

interface Change {
  readonly path: string;
  readonly mode: string;
  readonly sha: string;
  /** How the path is put back, in the format of `update-index --index-info`. */
  readonly before: string;
}

const readChanges = Effect.fn("KeptWork.readChanges")(function* (
  place: Place,
  from: string,
  to: string,
) {
  const args = ["diff-tree", "-r", "-z", "--no-renames", "--no-commit-id", from, to];
  const fields = (yield* git(place, args)).stdout.split("\0");
  const changes: Change[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const [oldMode = "", mode = "", oldSha = "", sha = ""] = fields[index]!.slice(1).split(" ");
    const path = fields[index + 1]!;
    const before =
      oldMode === NO_MODE ? `0 ${NO_OBJECT}\t${path}\0` : `${oldMode} ${oldSha}\t${path}\0`;
    changes.push({ path, mode, sha, before });
  }
  return changes;
});

const changedPaths = (place: Place, from: string, to: string) =>
  readChanges(place, from, to).pipe(
    Effect.map((changes) => new Set(changes.map(({ path }) => path))),
  );

const Seams = Schema.Array(Schema.Struct({ mechanism: Schema.String }));
const GeneratedRegistry = Schema.Struct({
  files: Schema.Record(Schema.String, Schema.Struct({ seams: Schema.optionalKey(Seams) })),
});
const TranslationConfig = Schema.Struct({
  defaultLocale: Schema.optionalKey(Schema.String),
  files: Schema.Struct({ gt: Schema.Struct({ output: Schema.String }) }),
});

/** A file as it is at the base of the merge. Null when it has none. */
const readBase = Effect.fn("KeptWork.readBase")(function* <A>(
  run: Run,
  file: string,
  schema: Schema.Codec<A>,
) {
  const args = ["show", `${run.pins.baseSha}:${file}`];
  const { exitCode, stdout } = yield* git(run.forkCheckoutPath, args, { allow: [0, 128] });
  if (exitCode !== 0) return null;
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
  return yield* decode(stdout).pipe(orFail(`Could not read ${file}`));
});

interface Catalogs {
  readonly holds: (file: string) => boolean;
  /** The catalog in the source language, which holds only what the script reads from the code. */
  readonly source: string;
}

const readCatalogs = Effect.fn("KeptWork.readCatalogs")(function* (run: Run) {
  const catalogs: Catalogs[] = [];
  for (const app of TRANSLATED_APPS) {
    const config = yield* readBase(run, `${app}/gt.plusplus.config.json`, TranslationConfig);
    if (config === null) continue;
    const [prefix = "", suffix = ""] = config.files.gt.output.split("[locale]");
    catalogs.push({
      holds: (file) => file.startsWith(`${app}/${prefix}`) && file.endsWith(suffix),
      source: `${app}/${prefix}${config.defaultLocale ?? "en"}${suffix}`,
    });
  }
  return catalogs;
});

/** Whether the merge handles a path itself: it is on the list, or a script writes it. */
const handledByMerge = Effect.fn("KeptWork.handledByMerge")(function* (run: Run) {
  const exact = new Set([
    ...run.items.map((item) => item.path),
    ...REGENERATED_PATHS,
    SEAM_REGISTRY_PATH,
    SYNC_HISTORY_PATH,
    SYNC_STATS_PATH,
  ]);
  const registry = yield* readBase(run, SEAM_REGISTRY_PATH, GeneratedRegistry);
  for (const [file, { seams = [] }] of Object.entries(registry?.files ?? {})) {
    const isGenerated = seams.every((seam) => seam.mechanism === "generated");
    if (seams.length > 0 && isGenerated) exact.add(file);
  }
  const catalogs = yield* readCatalogs(run);
  return (file: string) => exact.has(file) || catalogs.some(({ holds }) => holds(file));
});

const placeOf = Effect.fn("KeptWork.placeOf")(function* (run: Run) {
  const own = yield* findOwnFolder(run);
  return own === null ? null : ({ gitDir: own.gitDir, workTree: run.worktreePath } satisfies Place);
});

const requirePlace = Effect.fn("KeptWork.requirePlace")(function* (run: Run) {
  const place = yield* placeOf(run);
  return place ?? (yield* failed(`Git could not read the merge folder '${run.worktreePath}'.`));
});

const markerFile = ({ gitDir }: Place) => `${gitDir}/${RULES_MARKER_FILE}`;
const readMarker = (place: Place) => readJson(markerFile(place), RulesMarker);

interface Merged {
  readonly tree: string;
  /** Index entries of the open conflicts: `<mode> <sha> <stage>\t<path>`. */
  readonly records: ReadonlyArray<string>;
  readonly kinds: ReadonlyMap<string, ReadonlySet<string>>;
}

const recordPath = (record: string) => record.slice(record.indexOf("\t") + 1);

/** The `-z` output of `merge-tree`: the tree, index entries, an empty field, then messages. */
const parseMerged = (output: string): Merged => {
  const fields = output.split("\0");
  const end = fields.indexOf("", 1);
  const messages = fields.slice(end + 1);
  const kinds = new Map<string, Set<string>>();
  for (let index = 0; index + 1 < messages.length;) {
    const count = Number(messages[index]);
    const kind = messages[index + 1 + count]!;
    for (const path of messages.slice(index + 1, index + 1 + count)) {
      kinds.set(path, new Set([...(kinds.get(path) ?? []), kind]));
    }
    index += count + 3;
  }
  return { tree: fields[0]!, records: fields.slice(1, end), kinds };
};

const mergeTrees = (place: Place, args: ReadonlyArray<string>) =>
  git(place, args, { allow: [0, 1] }).pipe(Effect.map(({ stdout }) => parseMerged(stdout)));

/**
 * Git's own merge of the pinned commits, with the folder's text where the script writes. Not from the
 * index: somebody can edit and stage while the rules run. A text never proves who wrote it, so where
 * the script can write one (a side, a conflict, seams, a rename) the file is `unclear`.
 */
export const readRules = Effect.fn("KeptWork.readRules")(function* (run: Run) {
  const place = yield* requirePlace(run);
  const isHandled = yield* handledByMerge(run);
  const registry = yield* readBase(run, SEAM_REGISTRY_PATH, GeneratedRegistry);
  const { baseSha, upstreamSha } = run.pins;
  const args = ["merge-tree", "-z", "--write-tree", baseSha, upstreamSha];
  const { tree, records } = yield* mergeTrees(place, args);
  const conflicts = new Set(records.map(recordPath));
  const folder = yield* treeAfter(place, stageAll(place));
  const changes = yield* readChanges(place, folder, tree);
  const modesAgainst = (side: string) =>
    readChanges(place, folder, side).pipe(
      Effect.map((found) => new Map(found.map(({ path, mode }) => [path, mode]))),
    );
  const ours = yield* modesAgainst(baseSha);
  const theirs = yield* modesAgainst(upstreamSha);
  // A fork file that made room for upstream's. The script rewrites its importers too.
  const isMoved = changes.some(
    ({ path }) => conflicts.has(path.replace(".plusplus.", ".")) && !conflicts.has(path),
  );
  const isUnclear = ({ path, before }: Change) => {
    if (isHandled(path)) return false;
    if (conflicts.has(path)) return true;
    // Gone from the folder: the script removes only what git's own merge removes too.
    if (before.startsWith("0 ")) return false;
    const isSide = !ours.has(path) || !theirs.has(path);
    const isRenamed = ours.get(path) === NO_MODE && theirs.get(path) !== NO_MODE;
    const seams = registry?.files[path]?.seams ?? [];
    return isMoved || isSide || isRenamed || seams.length > 0;
  };
  const byScript = changes.filter((change) => isHandled(change.path) || isUnclear(change));
  return {
    tree: yield* withoutChanges(place, tree, byScript),
    unclear: changes.filter(isUnclear).map(({ path }) => path),
  };
});

/** In the git dir all worktrees share, because the merge folder goes between the save and the carry. */
const recordFile = (run: Run) =>
  gitLine(run.forkCheckoutPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).pipe(
    Effect.map((folder) => `${folder}/upstream-merge-carry-${run.runId}.json`),
  );

const removeRecord = Effect.fn("KeptWork.removeRecord")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* recordFile(run);
  yield* fs.remove(file, { force: true }).pipe(orFail("Could not remove the record of saved work"));
});

/** From here on, whatever differs from `rules` is somebody's work, and the old work is in place. */
export const finishRules = Effect.fn("KeptWork.finishRules")(function* (
  run: Run,
  marker: RulesMarker,
) {
  yield* writeJson(markerFile(yield* requirePlace(run)), marker);
  yield* removeRecord(run);
});

/** Another save would take the open conflicts of a carry-over for the user's answer. */
export const requireSettled = Effect.fn("KeptWork.requireSettled")(function* (run: Run) {
  const place = yield* placeOf(run);
  const carried = place === null ? null : ((yield* readMarker(place))?.carried ?? null);
  if (place === null || carried === null || carried.conflicts.length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const unmerged = new Set(yield* listFiles(place, ["diff", "--name-only", "--diff-filter=U"]));
  const open = yield* Effect.filter(carried.conflicts, (file) =>
    unmerged.has(file)
      ? Effect.succeed(true)
      : fs.readFile(path.join(place.workTree, file)).pipe(
          Effect.map(hasConflictMarkers),
          // A deleted file is settled.
          Effect.orElseSucceed(() => false),
        ),
  );
  if (open.length === 0) return;
  return yield* new MergeFailure({
    code: "invalid_state",
    message: `Settle these files in '${run.worktreePath}' first, then run git add or git rm on them: ${open.join(", ")}. They still hold a conflict from the last rebuild. Your version of them is on branch ${carried.branch}.`,
  });
});

/** Puts a commit on a branch of its own. The app never deletes or pushes that branch. */
export const keepBranch = Effect.fn("KeptWork.keepBranch")(function* (cwd: string, sha: string) {
  const base = `keep-${sha.slice(0, 7)}`;
  for (let index = 1; ; index++) {
    const branch = index === 1 ? base : `${base}-${index}`;
    const ref = `refs/heads/${branch}`;
    const found = yield* gitLine(cwd, ["rev-parse", "--verify", "--quiet", ref], { allow: [0, 1] });
    if (found === sha) return branch;
    if (found !== "") continue;
    yield* git(cwd, ["branch", "--no-track", branch, sha]);
    if ((yield* gitLine(cwd, ["rev-parse", "--verify", ref])) === sha) return branch;
    return yield* failed(`The branch ${branch} could not be read back.`);
  }
});

/** The tree with these changes taken back. */
const withoutChanges = (place: Place, tree: string, changes: ReadonlyArray<Change>) =>
  treeAfter(place, (env) => {
    // Removals first: a file can only return once the folder that took its name is gone.
    const lines = changes.map(({ before }) => before).toSorted();
    const putBack = git(place, ["update-index", "-z", "--index-info"], {
      env,
      stdin: lines.join(""),
    });
    return git(place, ["read-tree", tree], { env }).pipe(Effect.andThen(putBack));
  });

const folderTree = (place: Place) =>
  treeAfter(place, (env) => requireSavable(place, env).pipe(Effect.andThen(stageAll(place)(env))));

const leftFile = ({ gitDir }: Place) => `${gitDir}/${RULES_LEFT_FILE}`;

/** For `saveEdits`. A folder without this record can hold an edit. */
export const recordLeft = Effect.fn("KeptWork.recordLeft")(function* (run: Run) {
  const place = yield* requirePlace(run);
  if ((yield* readJson(leftFile(place), RulesLeft))?.tree === null) return;
  yield* writeJson(leftFile(place), { tree: yield* folderTree(place) });
});

/** Puts the folder on a branch before the rules repeat what they do, unless nobody changed it. */
export const saveEdits = Effect.fn("KeptWork.saveEdits")(function* (run: Run) {
  const place = yield* requirePlace(run);
  const tree = yield* folderTree(place);
  if ((yield* readJson(leftFile(place), RulesLeft))?.tree === tree) return;
  const parent = yield* gitLine(place, ["rev-parse", "--verify", "HEAD"]);
  const message = "the merge folder before the rules went on";
  const commit = yield* commitTree(run, place, { tree, parent, message });
  const branch = yield* keepBranch(run.forkCheckoutPath, commit);
  yield* note(run, [activityText.editsSaved(branch, run.forkCheckoutPath)]);
  yield* writeJson(leftFile(place), { tree: null });
});

/**
 * The files on the list whose text in the folder the run does not hold. One that stands as the fork
 * had it before the merge holds no work, and an undone merge leaves nearly all of them so.
 */
const unfinishedFiles = Effect.fn("KeptWork.unfinishedFiles")(function* (
  run: Run,
  changes: ReadonlyArray<Change>,
  differsFromFork: ReadonlySet<string>,
) {
  const store = yield* RunStore;
  const byPath = new Map(changes.map((change) => [change.path, change]));
  const unfinished: string[] = [];
  for (const { path, decision, draft } of run.items) {
    const change = byPath.get(path);
    if (change === undefined || !differsFromFork.has(path)) continue;
    if (REGENERATED_PATHS.has(path)) continue;
    const texts = [decision?.result, draft].filter((sha) => typeof sha === "string");
    const held = yield* Effect.forEach(texts, (sha) => store.getBlob(run.runId, sha));
    const isGone = change.mode === NO_MODE && decision?.result === null;
    if (!isGone && !held.some((bytes) => blobSha(bytes) === change.sha)) unfinished.push(path);
  }
  return unfinished;
});

/**
 * Commits the whole folder to a branch, names it in the activity, and records what the next folder
 * gets of it. Repeating it without a change in the folder gives the same branch. `left` tells what
 * only the branch holds, which is true once the folder is out of the way.
 */
export const save = Effect.fn("KeptWork.save")(function* (run: Run, place: Place) {
  const hidden = yield* hiddenLines(place);
  if (hidden.length > 0) return yield* failed(hidden.join("\n"));
  const tree = yield* folderTree(place);
  const head = yield* gitLine(place, ["rev-parse", "--verify", "HEAD"]);
  const message = `the merge folder of run ${run.runId}`;
  const marker = yield* readMarker(place);
  const saveOn = Effect.fnUntraced(function* (base: string) {
    const commit = yield* commitTree(run, place, { tree, parent: base, message });
    const branch = yield* keepBranch(run.forkCheckoutPath, commit);
    yield* note(run, [activityText.folderSaved(branch, run.forkCheckoutPath)]);
    return { branch, commit, base, unclear: marker?.rules.unclear ?? [] };
  });
  // Git may have pruned the tree of the rules.
  const changes =
    marker === null
      ? null
      : yield* readChanges(place, marker.rules.tree, tree).pipe(Effect.orElseSucceed(() => null));
  if (marker === null || changes === null) {
    const { branch } = yield* saveOn(head);
    // Without a marker the rebuild before this one never finished, and its record still counts.
    if (marker !== null) yield* removeRecord(run);
    return { branch, left: [activityText.changesLeft(branch)] };
  }
  const isHandled = yield* handledByMerge(run);
  const outside = changes.filter(({ path }) => !isHandled(path));
  // Without the outside work, so that a diff with it shows that work alone.
  const base = yield* commitTree(run, place, {
    tree: yield* withoutChanges(place, tree, outside),
    parent: head,
    message: "the rules result and the files on the list",
  });
  const saved = yield* saveOn(base);
  const listed = new Set(run.items.map((item) => item.path));
  const scripted = changes.filter(({ path }) => isHandled(path) && !listed.has(path));
  yield* writeJson(yield* recordFile(run), {
    ...saved,
    baseSha: run.pins.baseSha,
    scriptFiles: { rules: marker.rules.tree, changed: scripted.map(({ path }) => path) },
  });
  const differsFromFork = yield* changedPaths(place, run.pins.baseSha, tree);
  const files = yield* unfinishedFiles(run, changes, differsFromFork);
  const left = activityText.unfinishedWork(saved.branch, nameFiles(files));
  return { branch: saved.branch, left: files.length === 0 ? [] : [left] };
});

const isContentConflict = (kinds: ReadonlySet<string> = new Set()) => {
  const conflicts = [...kinds].filter((kind) => kind.startsWith("CONFLICT"));
  return conflicts.length > 0 && conflicts.every((kind) => kind === "CONFLICT (contents)");
};

/** Conflicts that git could write into the file as markers. The others can only stay unmerged. */
const readMarked = Effect.fn("KeptWork.readMarked")(function* (place: Place, merged: Merged) {
  const paths = [...new Set(merged.records.map(recordPath))];
  const candidates = paths.filter((path) => isContentConflict(merged.kinds.get(path)));
  const marked = yield* Effect.filter(candidates, (path) =>
    git(place, ["cat-file", "blob", `${merged.tree}:${path}`], { allow: [0, 128] }).pipe(
      Effect.map(({ stdout }) => hasConflictMarkers(new TextEncoder().encode(stdout))),
    ),
  );
  return new Set(marked);
});

const carryLines = (branch: string, carried: Effect.Success<ReturnType<typeof mergeInto>>) => {
  const { files, conflicts, left, unclear, old, onOld, unsure } = carried;
  const lines: string[] = [];
  if (files.length > 0) {
    lines.push(activityText.carriedOver(branch, files.length, nameFiles(files)));
  }
  if (onOld.length > 0) {
    lines.push(activityText.editsMoved(branch, onOld.length, nameFiles(onOld)));
  }
  if (unsure.length > 0) lines.push(activityText.checkRelease(branch, nameFiles(unsure)));
  if (unclear.length > 0) lines.push(activityText.unclearFiles(branch, nameFiles(unclear)));
  if (conflicts.length > 0) lines.push(activityText.conflicts(branch, nameFiles(conflicts)));
  if (left.length > 0) lines.push(activityText.filesLeft(branch, nameFiles(left)));
  if (old.length > 0) lines.push(activityText.oldVersions(branch, old.length, nameFiles(old)));
  return lines;
};

type FullRecord = CarryRecord & { readonly baseSha: string };

/** The lines of a file, or null when they cannot be compared because it is no UTF-8 text. */
const readLines = (place: Place, tree: string, path: string) =>
  git(place, ["cat-file", "blob", `${tree}:${path}`], { allow: [0, 128] }).pipe(
    Effect.map(({ exitCode, stdout }) =>
      exitCode !== 0 || /[\0\uFFFD]/u.test(stdout) ? null : stdout.split(/\r?\n/u),
    ),
  );

const countIn = (lines: ReadonlyArray<string>) => {
  const counts = Map.groupBy(lines, (line) => line);
  return (line: string) => counts.get(line)?.length ?? 0;
};

/**
 * The carried files whose text lacks a line the release brought, or still holds one it removed. The
 * base of the merge can be a wrong guess, so what comes out of it is compared. Counted, because a
 * line can repeat.
 */
const findMissingRelease = Effect.fn("KeptWork.findMissingRelease")(function* (
  run: Run,
  place: Place,
  {
    files,
    released,
    carried,
  }: { readonly files: ReadonlyArray<string>; readonly released: string; readonly carried: string },
) {
  if (files.length === 0) return [];
  const { baseSha, mergeBaseSha, upstreamSha } = run.pins;
  // The checks compare a file that only upstream changed with the release.
  const byFork = yield* changedPaths(place, mergeBaseSha, baseSha);
  const byUpstream = yield* changedPaths(place, mergeBaseSha, upstreamSha);
  const lacksRelease = Effect.fnUntraced(function* (path: string) {
    const fork = yield* readLines(place, baseSha, path);
    const merged = yield* readLines(place, released, path);
    const now = yield* readLines(place, carried, path);
    if (fork === null || merged === null || now === null) return true;
    const [before, after, found] = [countIn(fork), countIn(merged), countIn(now)];
    return [...new Set([...fork, ...merged])].some(
      (line) =>
        (after(line) > before(line) && found(line) < after(line)) ||
        (after(line) < before(line) && found(line) > after(line)),
    );
  });
  return yield* Effect.filter(
    files.filter((path) => byFork.has(path) && byUpstream.has(path)),
    lacksRelease,
    { concurrency: BLOB_READS },
  );
});

/** Which text an edited file was made on, by the lines in which the merged and the fork's differ. */
const readOrigin = Effect.fn("KeptWork.readOrigin")(function* (
  place: Place,
  save: FullRecord,
  path: string,
) {
  const linesIn = (commit: string) =>
    Effect.map(readLines(place, commit, path), (lines) => new Set(lines ?? []));
  const merged = yield* linesIn(save.base);
  const fork = yield* linesIn(save.baseSha);
  const saved = yield* linesIn(save.commit);
  const added = [...merged].filter((line) => !fork.has(line));
  const removed = [...fork].filter((line) => !merged.has(line));
  const holds = (line: string) => saved.has(line);
  if (removed.some(holds)) return "fork";
  if (added.some(holds)) return "merged";
  return added.length > 0 && removed.length === 0 ? "fork" : "unclear";
});

/**
 * Which of these edited files are merged on the fork's text from before the merge. An edit over all
 * that the release changed fits both texts, and on the fork's it becomes a conflict instead of a
 * silent choice: a normal edit of that kind costs the user one conflict.
 */
const findOnOld = Effect.fn("KeptWork.findOnOld")(function* (
  run: Run,
  place: Place,
  save: FullRecord,
  edited: ReadonlyArray<string>,
) {
  const read = (path: string) =>
    Effect.map(readOrigin(place, save, path), (origin) => ({ path, origin }));
  const files = yield* Effect.forEach(edited, read, { concurrency: BLOB_READS });
  const onFork = files.filter(({ origin }) => origin !== "merged");
  if (onFork.every(({ origin }) => origin === "fork")) return onFork.map(({ path }) => path);
  // The checks compare a file that only upstream changed with the release, so none is lost there.
  const mergeBase = yield* gitLine(place, ["merge-base", save.baseSha, run.pins.upstreamSha]);
  const byFork = yield* changedPaths(place, mergeBase, save.baseSha);
  return onFork
    .filter(({ path, origin }) => origin === "fork" || byFork.has(path))
    .map(({ path }) => path);
});

/**
 * The base for the merge of the saved work: the fork's text for each file that stands on it. An
 * aborted or reset merge leaves those, also with MERGE_HEAD in place. With the merged text as the
 * base they would take the release out again.
 */
const findBase = Effect.fn("KeptWork.findBase")(function* (
  run: Run,
  place: Place,
  save: FullRecord,
) {
  const work = yield* readChanges(place, save.base, save.commit);
  const differing = yield* changedPaths(place, save.baseSha, save.commit);
  const old = work.map(({ path }) => path).filter((path) => !differing.has(path));
  const byMerge = new Map(
    (yield* readChanges(place, save.baseSha, save.base)).map((change) => [change.path, change]),
  );
  const isInAll = ({ path, mode }: Change) => {
    const change = byMerge.get(path);
    const isAdded = change?.before.startsWith("0 ") === true;
    return change !== undefined && !isAdded && change.mode !== NO_MODE && mode !== NO_MODE;
  };
  const edited = work
    .filter((change) => differing.has(change.path) && isInAll(change))
    .map(({ path }) => path);
  const onOld = yield* findOnOld(run, place, save, edited);
  const undone = [...old, ...onOld].flatMap((path) => byMerge.get(path) ?? []);
  if (undone.length === 0) return { base: save.base, old, onOld };
  const base = yield* commitTree(run, place, {
    tree: yield* withoutChanges(place, save.base, undone),
    parent: save.base,
    message: "the rules result with the versions from before the merge",
  });
  return { base, old, onOld };
});

/** Git's three-way merge of the saved work onto the new folder. Only outside work can differ. */
const mergeInto = Effect.fn("KeptWork.mergeInto")(function* (
  run: Run,
  place: Place,
  save: FullRecord,
) {
  const isHandled = yield* handledByMerge(run);
  const oursTree = yield* treeAfter(place, stageAll(place));
  const message = "the new merge folder";
  const ours = yield* commitTree(run, place, { tree: oursTree, parent: save.base, message });
  // The name ends up in the conflict markers. `heads/` keeps a tag of that name out.
  const theirs = `heads/${save.branch}`;
  const { base, old, onOld } = yield* findBase(run, place, save);
  const options = ["-c", "merge.directoryRenames=false", "merge-tree", "-z", "--write-tree"];
  const sides = [`--merge-base=${base}`, ours, theirs];
  const merged = yield* mergeTrees(place, [...options, ...sides]);
  // Where a file met a folder, git adds the side to the name: `name~heads_keep-1234567`.
  const suffix = new RegExp(`~(?:${ours}|heads_${save.branch})(?:_\\d+)?$`, "u");
  const realPath = (path: string) => path.replace(suffix, "");

  const marked = yield* readMarked(place, merged);
  const conflicts = new Set(merged.records.map((record) => realPath(recordPath(record))));
  const unmerged = [...conflicts].filter((path) => !marked.has(path) && !isHandled(path));
  const changed = (yield* readChanges(place, oursTree, merged.tree)).map(({ path }) => path);
  const isBlocked = (path: string) =>
    unmerged.some((open) => path === open || path.startsWith(`${open}/`));
  const written = changed.filter(
    (path) => !isHandled(path) && realPath(path) === path && !isBlocked(path),
  );
  const differs = new Set(
    (yield* readChanges(place, oursTree, `${save.base}^{tree}`)).map(({ path }) => path),
  );
  const touched = new Set([...changed.map(realPath), ...conflicts]);
  const settled = new Set([...written, ...unmerged]);

  if (written.length > 0) {
    const args = ["restore", `--source=${merged.tree}`, "--staged", "--worktree"];
    yield* git(place, [...args, "--pathspec-from-file=-", "--pathspec-file-nul"], {
      stdin: `${written.join("\0")}\0`,
    });
  }
  if (unmerged.length > 0) {
    const stages = merged.records.flatMap((record) => {
      const path = realPath(recordPath(record));
      return unmerged.includes(path) ? [`${record.slice(0, record.indexOf("\t"))}\t${path}\0`] : [];
    });
    const removals = unmerged.map((path) => `0 ${NO_OBJECT}\t${path}\0`);
    yield* git(place, ["update-index", "-z", "--index-info"], {
      stdin: [...removals, ...stages].join(""),
    });
  }
  const files = written.filter((path) => !marked.has(path)).toSorted();
  const unsure = yield* findMissingRelease(run, place, {
    files: files.filter((path) => !onOld.includes(path)),
    released: oursTree,
    carried: merged.tree,
  });
  return {
    files,
    conflicts: [...written.filter((path) => marked.has(path)), ...unmerged].toSorted(),
    unclear: save.unclear.filter((path) => differs.has(path) && !settled.has(path)),
    left: [...touched].filter((path) => !settled.has(path)).toSorted(),
    old,
    onOld,
    unsure,
  };
});

/** Brings the recorded work of the old folder into the new one. Null when there is none. */
export const carry = Effect.fn("KeptWork.carry")(function* (run: Run) {
  const record = yield* readJson(yield* recordFile(run), CarryRecord);
  if (record === null) return null;
  const { branch, commit, baseSha } = record;
  const args = ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`];
  const found = yield* gitLine(run.forkCheckoutPath, args, { allow: [0, 1] });
  if (found !== commit) {
    yield* note(run, [activityText.branchGone(branch, commit)]);
    return null;
  }
  // Without the old base an undone merge looks like work.
  if (baseSha === undefined) {
    yield* note(run, [activityText.changesLeft(branch)]);
    return null;
  }
  const carried = yield* requirePlace(run).pipe(
    Effect.flatMap((place) => mergeInto(run, place, { ...record, baseSha })),
    Effect.mapError((error) =>
      failed(
        `The changes on branch ${branch} could not be carried over: ${error.message} Rebuild to try again. To go on without them, first run: git branch -m ${branch} my-${branch}`,
      ),
    ),
  );
  yield* note(run, carryLines(branch, carried));
  return { branch, files: carried.files, conflicts: carried.conflicts };
});

const Json = Schema.Record(Schema.String, Schema.Unknown);
type Json = typeof Json.Type;
const decodeText = <A>(schema: Schema.Codec<A>, text: string) =>
  Schema.decodeOption(Schema.fromJsonString(schema))(text);

/** What a file says, by name, without what the app writes in it by itself. */
type Statements = Map<string, unknown>;

/** For a file that is no list of statements, or cannot be read as one. */
const wholeText = (text: string): Statements => new Map([["", text]]);

const Registry = Schema.Struct({
  upstreamRef: Schema.optionalKey(Schema.String),
  renameSimilarity: Schema.optionalKey(Schema.Int),
  files: Schema.Record(Schema.String, Json),
  siblings: Schema.optionalKey(Schema.Array(Json)),
});
const ROW = "files ";
const isJson = Schema.is(Json);
const withoutFingerprint = (value: unknown) =>
  isJson(value) ? Struct.omit(value, ["fingerprint"]) : value;
const isLegacy = (row: unknown) => isJson(row) && row.legacy === true;

/** The refresh of the checks sets `upstreamRef`, every delta and the fingerprints of the seams. */
const registryStatements = (text: string): Statements => {
  const all = Option.getOrNull(decodeText(Json, text));
  const registry = Option.getOrNull(decodeText(Registry, text));
  if (all === null || registry === null) return wholeText(text);
  const rows = Object.entries(registry.files).map(([path, { delta: _delta, seams, ...row }]) => {
    const own = Array.isArray(seams) ? seams.map(withoutFingerprint) : seams;
    return [`${ROW}${path}`, { ...row, seams: own }] as const;
  });
  const siblings = (registry.siblings ?? []).map(
    (sibling) => [`sibling ${sibling.plusplus}`, withoutFingerprint(sibling)] as const,
  );
  return new Map([
    ...Object.entries(Struct.omit(all, ["upstreamRef", "files", "siblings"])),
    ...rows,
    ...siblings,
  ]);
};

const SyncEntries = Schema.Struct({ syncs: Schema.Array(Json) });

/** The refresh writes the entry of the release that is being merged. */
const syncStatements = (text: string, tag: string): Statements => {
  const decoded = Option.getOrNull(decodeText(SyncEntries, text));
  if (decoded === null) return wholeText(text);
  const others = decoded.syncs.filter((entry) => entry.tag !== tag);
  return new Map(others.map((entry) => [String(entry.tag), entry]));
};

/** The script gives a text without a translation the text of the source language. */
const translations = (text: string, source: string | null): Statements => {
  const catalog = Option.getOrNull(decodeText(Json, text));
  if (catalog === null) return wholeText(text);
  const untranslated = Option.getOrElse(decodeText(Json, source ?? "{}"), () => ({}) as Json);
  return new Map(
    Object.entries(catalog).filter(([key, value]) => !Equal.equals(value, untranslated[key])),
  );
};

/** The rows as the refresh has them once it moved each to the name upstream gave its file. */
const movedRows = Effect.fn("KeptWork.movedRows")(function* (
  run: Run,
  before: string,
  after: string,
) {
  const [from, to] = [before, after].map((text) => Option.getOrNull(decodeText(Registry, text)));
  if (from?.upstreamRef === undefined || to?.upstreamRef === undefined) return new Map();
  if (from.upstreamRef === to.upstreamRef) return new Map();
  const similarity = `-M${from.renameSimilarity ?? RENAME_SIMILARITY}%`;
  const args = ["diff-tree", "-r", "-z", "--name-status", "--diff-filter=R", similarity];
  // 128: one of the two is no commit here, so nothing says what moved.
  const refs = [from.upstreamRef, to.upstreamRef];
  const { stdout } = yield* git(run.forkCheckoutPath, [...args, ...refs], { allow: [0, 128] });
  const fields = stdout.split("\0");
  const moved = new Map<string, string>();
  for (let index = 0; index + 2 < fields.length; index += 3) {
    moved.set(`${ROW}${fields[index + 1]}`, `${ROW}${fields[index + 2]}`);
  }
  return moved;
});

/** The rows the refresh drops: their files no longer differ from upstream's. */
const droppedRows = Effect.fn("KeptWork.droppedRows")(function* (
  run: Run,
  commit: string,
  rows: ReadonlyMap<string, unknown>,
) {
  const names = [...rows.keys()].filter((name) => name.startsWith(ROW));
  if (names.length === 0) return [];
  const args = ["diff-tree", "-r", "-z", "--no-renames", "--name-status", run.pins.upstreamSha];
  const paths = names.map((name) => name.slice(ROW.length));
  const { stdout } = yield* git(run.forkCheckoutPath, [...args, commit, "--", ...paths]);
  const fields = stdout.split("\0");
  const statuses = new Map<string, string | undefined>(
    paths.map((path) => [`${ROW}${path}`, fields[fields.indexOf(path) - 1]] as const),
  );
  return names.filter((name) => {
    const status = statuses.get(name);
    // A row with seams stays when upstream has no such file, and the refresh asks for its removal.
    return status === undefined || (status === "A" && isLegacy(rows.get(name)));
  });
});

/** Whether the saved file says something that neither the old rules nor the new folder say. */
const holdsMore = (saved: Statements, rules: Statements, now: Statements) =>
  [...new Set([...saved.keys(), ...rules.keys()])].some(
    (name) =>
      !Equal.equals(saved.get(name), rules.get(name)) &&
      !Equal.equals(saved.get(name), now.get(name)),
  );

/** The rows of the old rules as the refresh of the checks would have left them in the saved work. */
const refreshedRows = Effect.fn("KeptWork.refreshedRows")(function* (
  run: Run,
  commit: string,
  { saved, rules }: { readonly saved: string; readonly rules: string },
) {
  const mine = registryStatements(saved);
  const moved = yield* movedRows(run, rules, saved);
  const rows = new Map(
    [...registryStatements(rules)].map(([name, row]) => [moved.get(name) ?? name, row]),
  );
  const missing = new Map([...rows].filter(([name]) => !mine.has(name)));
  for (const name of yield* droppedRows(run, commit, missing)) rows.delete(name);
  return rows;
});

/**
 * Names and returns the files a script writes whose saved text holds work that is not back. They are
 * not carried over: the registry of a folder that was checked is already the next release's, and a
 * conflict in it would stop every script.
 */
export const nameScriptFiles = Effect.fn("KeptWork.nameScriptFiles")(function* (run: Run) {
  const record = yield* readJson(yield* recordFile(run), CarryRecord);
  if (record?.scriptFiles === undefined) return [];
  const { branch, commit, scriptFiles } = record;
  const place = yield* requirePlace(run);
  const catalogs = yield* readCatalogs(run);
  const textOf = (object: string) =>
    git(place, ["cat-file", "blob", object], { allow: [0, 128] }).pipe(
      Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout : null)),
    );
  const isLeft = Effect.fnUntraced(function* (file: string) {
    const saved = yield* textOf(`${commit}:${file}`);
    const rules = yield* textOf(`${scriptFiles.rules}:${file}`);
    const now = yield* textOf(`:${file}`);
    if (saved === now) return false;
    const catalog = catalogs.find(({ holds }) => holds(file));
    if (file === catalog?.source) return false;
    const source = catalog === undefined ? null : yield* textOf(`${commit}:${catalog.source}`);
    const read = (text: string | null): Statements => {
      if (text === null) return new Map();
      if (file === SEAM_REGISTRY_PATH) return registryStatements(text);
      if (file === SYNC_HISTORY_PATH || file === SYNC_STATS_PATH) {
        return syncStatements(text, run.tag);
      }
      return catalog === undefined ? wholeText(text) : translations(text, source);
    };
    const mine = read(saved);
    if (file === SEAM_REGISTRY_PATH && saved !== null && rules !== null) {
      return holdsMore(mine, yield* refreshedRows(run, commit, { saved, rules }), read(now));
    }
    const old = [...read(rules)];
    // The script itself drops the texts the code no longer has.
    const kept = catalog === undefined ? old : old.filter(([key]) => mine.has(key));
    return holdsMore(mine, new Map(kept), read(now));
  });
  const left = yield* Effect.filter(scriptFiles.changed, isLeft);
  // All by name, because the user has to fetch each one.
  if (left.length > 0) yield* note(run, [activityText.scriptFilesLeft(branch, left.join(", "))]);
  return left;
});
