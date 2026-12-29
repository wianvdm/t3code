import { MergeFailure, type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  REGENERATED_PATHS,
  SEAM_REGISTRY_PATH,
  SYNC_HISTORY_PATH,
  SYNC_STATS_PATH,
} from "../../../../../scripts/upstreamSync/paths.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { findOwnFolder } from "./folder.ts";
import { hasConflictMarkers } from "./mergeResult.ts";
import { RunStore } from "./modules.ts";

const RULES_MARKER_FILE = "upstream-merge-rules";
const NO_OBJECT = "0".repeat(40);
const NO_MODE = "000000";
const GITLINK_MODE = "160000";
const TRANSLATED_APPS = ["apps/web", "apps/mobile"];
const MAX_NAMES = 10;
const MAX_ACTIVITY = 50;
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
  rules: Schema.String,
  carried: Schema.NullOr(
    Schema.Struct({ branch: Schema.String, conflicts: Schema.Array(Schema.String) }),
  ),
});
type RulesMarker = typeof RulesMarker.Type;
const RulesMarkerJson = Schema.fromJsonString(RulesMarker);
const encodeMarker = Schema.encodeSync(RulesMarkerJson);
const decodeMarker = Schema.decodeUnknownEffect(RulesMarkerJson);

const failed = (message: string) => new MergeFailure({ code: "operation_failed", message });
const orFail = (message: string) =>
  Effect.mapError((cause: { readonly message: string }) => failed(`${message}: ${cause.message}`));

interface GitOptions {
  readonly env?: Readonly<Record<string, string>>;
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
  if (allow.includes(result.exitCode)) return result;
  const lines = result.stderr.split(/\r?\n/u).map((line) => line.trim());
  const reason = lines.find((line) => /^(?:error|fatal):/u.test(line)) ?? lines.find(Boolean);
  return yield* failed(reason ?? `git ${args[0]} ended with code ${result.exitCode}.`);
});

const gitLine = (...input: Parameters<typeof git>) =>
  git(...input).pipe(Effect.map(({ stdout }) => stdout.trim()));

const nullSeparated = (text: string) => text.split("\0").filter((part) => part !== "");

const nameFiles = (paths: ReadonlyArray<string>) => {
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
    return { ...current, activity: [...current.activity, ...added].slice(-MAX_ACTIVITY) };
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
  const folder = yield* fs.makeTempDirectoryScoped({ prefix: "t3-kept-index-" });
  const copy = path.join(folder, "index");
  if (yield* fs.exists(index)) {
    const written = Option.getOrElse((yield* fs.stat(index)).mtime, () => 1);
    yield* fs.copyFile(index, copy);
    yield* fs.utimes(copy, written, written);
  }
  return { GIT_INDEX_FILE: copy };
}, orFail("Could not copy the index of the merge folder"));

/** The tree of everything in the folder that git does not ignore. */
const snapshot = Effect.fn("KeptWork.snapshot")(function* (place: Place) {
  const env = yield* copiedIndex(place);
  yield* git(place, ["-c", "core.fsmonitor=false", "add", "--all"], { env });
  return yield* gitLine(place, ["write-tree"], { env });
}, Effect.scoped);

const commitTree = (place: Place, tree: string, options: ReadonlyArray<string>) =>
  gitLine(place, ["commit-tree", tree, ...options]);

interface Change {
  readonly path: string;
  readonly mode: string;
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
    const [oldMode = "", mode = "", oldSha = ""] = fields[index]!.slice(1).split(" ");
    const path = fields[index + 1]!;
    const before =
      oldMode === NO_MODE ? `0 ${NO_OBJECT}\t${path}\0` : `${oldMode} ${oldSha}\t${path}\0`;
    changes.push({ path, mode, before });
  }
  return changes;
});

const requireNoNestedRepository = (changes: ReadonlyArray<Change>) => {
  const nested = changes.find(({ mode }) => mode === GITLINK_MODE);
  if (nested === undefined) return Effect.void;
  return Effect.fail(
    failed(
      `The merge folder holds another repository at '${nested.path}', which cannot be saved with it. Move it out of the folder, then try again.`,
    ),
  );
};

const GeneratedRegistry = Schema.fromJsonString(
  Schema.Struct({
    files: Schema.Record(
      Schema.String,
      Schema.Struct({
        seams: Schema.optionalKey(Schema.Array(Schema.Struct({ mechanism: Schema.String }))),
      }),
    ),
  }),
);
const TranslationConfig = Schema.fromJsonString(
  Schema.Struct({ files: Schema.Struct({ gt: Schema.Struct({ output: Schema.String }) }) }),
);
const decodeRegistry = Schema.decodeUnknownEffect(GeneratedRegistry);
const decodeTranslations = Schema.decodeUnknownEffect(TranslationConfig);

/** Whether the merge decides or writes a path itself: the items, and what its scripts generate. */
const handledByMerge = Effect.fn("KeptWork.handledByMerge")(function* (run: Run) {
  const readBase = (file: string) =>
    git(run.forkCheckoutPath, ["show", `${run.pins.baseSha}:${file}`], { allow: [0, 128] }).pipe(
      Effect.map(({ exitCode, stdout }) => (exitCode === 0 ? stdout : null)),
    );
  const exact = new Set([
    ...run.items.map((item) => item.path),
    ...REGENERATED_PATHS,
    SEAM_REGISTRY_PATH,
    SYNC_HISTORY_PATH,
    SYNC_STATS_PATH,
  ]);
  const registry = yield* readBase(SEAM_REGISTRY_PATH);
  if (registry !== null) {
    const { files } = yield* decodeRegistry(registry).pipe(
      orFail(`Could not read ${SEAM_REGISTRY_PATH}`),
    );
    for (const [file, { seams = [] }] of Object.entries(files)) {
      if (seams.length > 0 && seams.every((seam) => seam.mechanism === "generated"))
        exact.add(file);
    }
  }
  const catalogs: Array<readonly [string, string]> = [];
  for (const app of TRANSLATED_APPS) {
    const config = yield* readBase(`${app}/gt.plusplus.config.json`);
    if (config === null) continue;
    const { files } = yield* decodeTranslations(config).pipe(
      orFail(`Could not read the translation settings of ${app}`),
    );
    const [prefix = "", suffix = ""] = files.gt.output.split("[locale]");
    catalogs.push([`${app}/${prefix}`, suffix]);
  }
  return (file: string) =>
    exact.has(file) ||
    catalogs.some(([prefix, suffix]) => file.startsWith(prefix) && file.endsWith(suffix));
});

const placeOf = Effect.fn("KeptWork.placeOf")(function* (run: Run) {
  const own = yield* findOwnFolder(run);
  return own === null ? null : ({ gitDir: own.gitDir, workTree: run.worktreePath } satisfies Place);
});

const requirePlace = Effect.fn("KeptWork.requirePlace")(function* (run: Run) {
  const place = yield* placeOf(run);
  return place ?? (yield* failed(`Git could not read the merge folder '${run.worktreePath}'.`));
});

const readMarker = Effect.fn("KeptWork.readMarker")(function* ({ gitDir }: Place) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(gitDir, RULES_MARKER_FILE);
  if (!(yield* fs.exists(file).pipe(orFail("Could not look for the rules marker")))) return null;
  return yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeMarker),
    // A marker that was cut off proves no more than a missing one.
    Effect.catchTags({ SchemaError: () => Effect.succeed(null) }),
    orFail("Could not read the rules marker"),
  );
});

/** What the rules left, for `finishRules`. Read before anybody can work in the folder. */
export const readRules = Effect.fn("KeptWork.readRules")(function* (run: Run) {
  return yield* snapshot(yield* requirePlace(run));
});

/** From here on, whatever differs from `rules` is somebody's work. */
export const finishRules = Effect.fn("KeptWork.finishRules")(function* (
  run: Run,
  marker: RulesMarker,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { gitDir } = yield* requirePlace(run);
  yield* fs
    .writeFileString(path.join(gitDir, RULES_MARKER_FILE), `${encodeMarker(marker)}\n`)
    .pipe(orFail("Could not write the rules marker"));
});

/** Another save would take the open conflicts of a carry-over for the user's answer. */
export const requireSettled = Effect.fn("KeptWork.requireSettled")(function* (run: Run) {
  const place = yield* placeOf(run);
  const carried = place === null ? null : ((yield* readMarker(place))?.carried ?? null);
  if (place === null || carried === null || carried.conflicts.length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const listed = yield* git(place, ["diff", "--name-only", "--diff-filter=U", "-z"]);
  const unmerged = new Set(nullSeparated(listed.stdout));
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

/** `changes` holds the outside work on top of its base, `folder` only what stood in the folder. */
type SaveKind = "changes" | "folder";

const subjectOf = ({ runId }: Run, kind: SaveKind, count: number) =>
  `Upstream merge ${runId}, save ${count}: ${kind}`;

/** The newest save of the run, which holds all work of its folder. */
const newestSave = Effect.fn("KeptWork.newestSave")(function* (
  run: Run,
  kinds: ReadonlyArray<SaveKind>,
) {
  const format = "%(refname:lstrip=2)%00%(objectname)%00%(tree)%00%(parent)%00%(subject)";
  const args = ["for-each-ref", `--format=${format}`, "refs/heads/keep-*"];
  const listed = yield* git(run.forkCheckoutPath, args);
  const saves = listed.stdout.split(/\r?\n/u).flatMap((line) => {
    const [branch = "", sha = "", tree = "", base = "", subject = ""] = line.split("\0");
    const count = Number(/, save (\d+): /u.exec(subject)?.[1] ?? 0);
    const kind = kinds.find((candidate) => subject === subjectOf(run, candidate, count));
    return kind === undefined ? [] : [{ branch, sha, tree, base, kind, count }];
  });
  return saves.toSorted((left, right) => right.count - left.count)[0] ?? null;
});

interface Work {
  readonly kind: SaveKind;
  readonly tree: string;
  /** Null for a whole folder: nothing tells its work from what the rules did. */
  readonly baseTree: string | null;
}

const saveBranch = Effect.fn("KeptWork.saveBranch")(function* (
  run: Run,
  place: Place,
  { kind, tree, baseTree }: Work,
) {
  const newest = yield* newestSave(run, ["changes", "folder"]);
  if (newest?.kind === kind && newest.tree === tree) {
    const base = yield* gitLine(place, ["rev-parse", `${newest.base}^{tree}`]);
    if (baseTree === null || base === baseTree) return newest.branch;
  }
  const head = yield* gitLine(place, ["rev-parse", "--verify", "HEAD"]);
  const parent =
    baseTree === null
      ? head
      : yield* commitTree(place, baseTree, [
          "-p",
          head,
          "-m",
          "Upstream merge: the rules result and the files on the list",
        ]);
  const subject = subjectOf(run, kind, (newest?.count ?? 0) + 1);
  const sha = yield* commitTree(place, tree, ["-p", parent, "-m", subject]);
  return yield* keepBranch(run.forkCheckoutPath, sha);
});

/** The tree with the outside work taken back, so that a diff with it shows that work alone. */
const withoutChanges = Effect.fn("KeptWork.withoutChanges")(function* (
  place: Place,
  tree: string,
  changes: ReadonlyArray<Change>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const folder = yield* fs
    .makeTempDirectoryScoped({ prefix: "t3-kept-index-" })
    .pipe(orFail("Could not make a temporary index"));
  const env = { GIT_INDEX_FILE: path.join(folder, "index") };
  yield* git(place, ["read-tree", tree], { env });
  // Removals first: a file can only return once the folder that took its name is gone.
  const lines = changes.map(({ before }) => before).toSorted();
  yield* git(place, ["update-index", "-z", "--index-info"], { env, stdin: lines.join("") });
  return yield* gitLine(place, ["write-tree"], { env });
}, Effect.scoped);

const saveFolder = Effect.fn("KeptWork.saveFolder")(function* (
  run: Run,
  place: Place,
  { tree, marker }: { readonly tree: string; readonly marker: RulesMarker | null },
) {
  const changes = yield* readChanges(place, "HEAD", tree);
  yield* requireNoNestedRepository(changes);
  const onlyMissing = changes.every(({ mode }) => mode === NO_MODE);
  // A fresh folder, or one git was cut off in: files that are only missing hold no work. The app's
  // own merge commit can hold some.
  if (marker === null && run.commit === undefined && onlyMissing) return null;
  // With itself as base it carries nothing, and no older branch is carried in its place.
  const work: Work =
    marker === null
      ? { kind: "folder", tree, baseTree: null }
      : { kind: "changes", tree, baseTree: tree };
  const branch = yield* saveBranch(run, place, work);
  yield* note(run, [
    `The old merge folder is saved on branch ${branch}. Its changes were not carried over, because nothing tells them from what the rules did.`,
  ]);
  return branch;
});

/**
 * Commits the whole folder to a branch and names it in the activity. Null when it is proven that
 * nobody worked in the folder. Repeating it without a change in the folder gives the same branch.
 */
export const save = Effect.fn("KeptWork.save")(function* (run: Run, place: Place) {
  const tree = yield* snapshot(place);
  const marker = yield* readMarker(place);
  if (marker === null) return yield* saveFolder(run, place, { tree, marker });
  const changes = yield* readChanges(place, marker.rules, tree).pipe(
    // Git may have pruned the tree of the rules.
    Effect.catchTags({ MergeFailure: () => Effect.succeed(null) }),
  );
  if (changes === null) return yield* saveFolder(run, place, { tree, marker });
  yield* requireNoNestedRepository(changes);
  const isHandled = yield* handledByMerge(run);
  const outside = changes.filter(({ path }) => !isHandled(path));
  // After a carry-over even no work is saved: the older branch must not be carried a second time.
  if (outside.length === 0 && marker.carried === null) return null;
  const baseTree = yield* withoutChanges(place, tree, outside);
  const branch = yield* saveBranch(run, place, { kind: "changes", tree, baseTree });
  yield* note(run, [`Your and AI's changes are saved on branch ${branch}.`]);
  return branch;
});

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

const isBelow = (path: string, parents: Iterable<string>) =>
  [...parents].some((parent) => path.startsWith(`${parent}/`));

interface Carried {
  readonly branch: string;
  readonly files: number;
  readonly conflicts: ReadonlyArray<string>;
  readonly left: ReadonlyArray<string>;
}

const carryLines = ({ branch, files, conflicts, left }: Carried) => [
  ...(files === 0
    ? []
    : [
        `Carried over your and AI's changes in ${files} ${files === 1 ? "file" : "files"} from branch ${branch}.`,
      ]),
  ...(conflicts.length === 0
    ? []
    : [
        `Settle the conflicts in ${nameFiles(conflicts)} before you go on. Your version is on branch ${branch}.`,
      ]),
  ...(left.length === 0
    ? []
    : [
        `Not carried over: ${nameFiles(left)}. They are on the list now, or below a file that is in conflict. Your version is on branch ${branch}; git show --stat ${branch} lists all of it.`,
      ]),
];

/** Git's three-way merge of the saved work onto the new folder. Only outside work can differ. */
const mergeInto = Effect.fn("KeptWork.mergeInto")(function* (
  run: Run,
  place: Place,
  save: { readonly branch: string; readonly base: string },
) {
  const isHandled = yield* handledByMerge(run);
  const oursTree = yield* snapshot(place);
  const ours = yield* commitTree(place, oursTree, ["-m", "The new merge folder"]);
  // The name ends up in the conflict markers. `heads/` keeps a tag of that name out.
  const theirs = `heads/${save.branch}`;
  const output = yield* git(
    place,
    [
      "-c",
      "merge.directoryRenames=false",
      "merge-tree",
      "-z",
      "--write-tree",
      `--merge-base=${save.base}`,
      ours,
      theirs,
    ],
    { allow: [0, 1] },
  );
  const merged = parseMerged(output.stdout);
  // Where a file met a folder, git adds the side to the name: `name~heads_keep-1234567`.
  const suffix = new RegExp(`~(?:${ours}|heads_${save.branch})(?:_\\d+)?$`, "u");
  const realPath = (path: string) => path.replace(suffix, "");

  const marked = yield* readMarked(place, merged);
  const conflicts = new Set(merged.records.map((record) => realPath(recordPath(record))));
  const unmerged = [...conflicts].filter((path) => !marked.has(path) && !isHandled(path));
  const changed = (yield* readChanges(place, oursTree, merged.tree)).map(({ path }) => path);
  const written = changed.filter(
    (path) =>
      !isHandled(path) &&
      realPath(path) === path &&
      !unmerged.includes(path) &&
      !isBelow(path, unmerged),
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
  return {
    branch: save.branch,
    files: written.filter((path) => !marked.has(path)).length,
    conflicts: [...written.filter((path) => marked.has(path)), ...unmerged].toSorted(),
    left: [...touched].filter((path) => !settled.has(path)).toSorted(),
  } satisfies Carried;
});

/** Brings the newest saved work of the run into its new folder. Null when there is none. */
export const carry = Effect.fn("KeptWork.carry")(function* (run: Run) {
  const newest = yield* newestSave(run, ["changes"]);
  if (newest === null) return null;
  const carried = yield* mergeInto(run, yield* requirePlace(run), newest).pipe(
    Effect.mapError((error) =>
      failed(
        `The changes on branch ${newest.branch} could not be carried over: ${error.message} Rebuild to try again. To go on without them, first rename that branch.`,
      ),
    ),
  );
  yield* note(run, carryLines(carried));
  return { branch: carried.branch, conflicts: carried.conflicts };
});
