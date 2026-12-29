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
import { RunStore } from "./modules.ts";

const REF_ROOT = "refs/upstream-sync-run";
const NULL_SHA = "0000000000000000000000000000000000000000";
const RULES_MARKER = "upstream-merge-rules";
const WORKER_ASIDE = /^\.removing-[a-zA-Z0-9]{6}$/u;
const RACY_INDEX_WINDOW_MS = 2_000;
const IDENTITY = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "upstream-merge@localhost",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "upstream-merge@localhost",
  LC_ALL: "C",
};

const failure = (message: string) => new MergeFailure({ code: "operation_failed", message });
const ref = (run: Run, name: "rules" | "kept") => `${REF_ROOT}/${run.runId}/${name}`;

interface GitOptions {
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string | Uint8Array;
  readonly allow?: ReadonlyArray<number>;
}

const git = Effect.fn("KeptWork.git")(function* (
  cwd: string,
  args: ReadonlyArray<string>,
  options: GitOptions = {},
) {
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const result = yield* driver
    .execute({
      operation: "KeptWork.git",
      cwd,
      args,
      env: { ...IDENTITY, ...options.env },
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
      allowNonZeroExit: true,
      timeoutMs: null,
      maxOutputBytes: 64 * 1024 * 1024,
    })
    .pipe(Effect.mapError((error) => failure(error.message)));
  if ((options.allow ?? [0]).includes(result.exitCode)) return result;
  const detail = result.stderr.trim().split(/\r?\n/u)[0];
  return yield* failure(detail || "Git could not save the merge work.");
});

const readRef = Effect.fn("KeptWork.readRef")((run: Run, name: "rules" | "kept") =>
  git(run.forkCheckoutPath, ["rev-parse", "--verify", `${ref(run, name)}^{commit}`], {
    allow: [0, 1, 128],
  }).pipe(Effect.map((found) => (found.exitCode === 0 ? found.stdout.trim() : null))),
);

const writeTree = Effect.fn("KeptWork.writeTree")(
  (run: Run, env: Readonly<Record<string, string>>) =>
    git(run.worktreePath, ["write-tree"], { env }).pipe(
      Effect.map((result) => result.stdout.trim()),
    ),
);

const commitTree = Effect.fn("KeptWork.commitTree")(
  (run: Run, tree: string, parents: ReadonlyArray<string>) =>
    git(run.worktreePath, [
      "commit-tree",
      tree,
      ...parents.flatMap((parent) => ["-p", parent]),
      "-m",
      "Keep upstream merge work",
    ]).pipe(Effect.map((result) => result.stdout.trim())),
);

interface KeptMetadata {
  readonly base: string | null;
  readonly previous: string | null;
  readonly activity: number;
  readonly items: ReadonlyArray<string> | null;
}

const decodeItemPaths = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);

const keptMetadata = Effect.fn("KeptWork.metadata")(function* (run: Run, sha: string) {
  const text = (yield* git(run.forkCheckoutPath, ["cat-file", "-p", sha])).stdout;
  const read = (name: string) =>
    text
      .split(/\r?\n/u)
      .find((line) => line.startsWith(`${name}: `))
      ?.slice(name.length + 2);
  const base = read("Base");
  const previous = read("Previous");
  const items = read("Items");
  return {
    base: base === undefined || base === "none" ? null : base,
    previous: previous === undefined || previous === "none" ? null : previous,
    activity: Number(read("Activity") ?? 0),
    items:
      items === undefined
        ? null
        : yield* decodeItemPaths(items).pipe(
            Effect.mapError(() => failure("The saved item list is invalid.")),
          ),
  } satisfies KeptMetadata;
});

const updateRef = Effect.fn("KeptWork.updateRef")(function* (
  run: Run,
  name: "rules" | "kept",
  sha: string,
  expected?: string,
) {
  const target = ref(run, name);
  yield* git(run.forkCheckoutPath, ["update-ref", target, sha, expected ?? NULL_SHA]);
  const saved = yield* readRef(run, name);
  const tree = yield* git(run.forkCheckoutPath, ["rev-parse", `${target}^{tree}`]);
  if (
    saved !== sha ||
    tree.stdout.trim() !==
      (yield* git(run.forkCheckoutPath, ["rev-parse", `${sha}^{tree}`])).stdout.trim()
  ) {
    return yield* failure("The saved merge work could not be read back. Nothing was removed.");
  }
});

const temporaryIndex = Effect.fn("KeptWork.temporaryIndex")(
  function* (run: Run, tree?: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const temp = yield* fs.makeTempDirectoryScoped({ prefix: "t3-kept-index-" });
    const env = { GIT_INDEX_FILE: path.join(temp, "index") };
    if (tree !== undefined)
      return yield* git(run.worktreePath, ["read-tree", tree], { env }).pipe(Effect.as(env));
    const realIndex = path.resolve(
      run.worktreePath,
      (yield* git(run.worktreePath, ["rev-parse", "--git-path", "index"])).stdout.trim(),
    );
    if (yield* fs.exists(realIndex)) {
      yield* fs.copyFile(realIndex, env.GIT_INDEX_FILE);
      const info = yield* fs.stat(realIndex);
      const mtime = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
      const age = DateTime.toEpochMillis(yield* DateTime.now) - mtime;
      // A fresh index can be racily clean; older indexes let Git use its normal stat checks.
      if (age >= 0 && age <= RACY_INDEX_WINDOW_MS) yield* fs.utimes(env.GIT_INDEX_FILE, 1, 1);
    } else {
      yield* git(run.worktreePath, ["read-tree", "HEAD"], { env });
    }
    return env;
  },
  Effect.mapError(() => failure("Could not make or read a temporary merge index.")),
);

const unmergedPaths = (run: Run) =>
  git(run.worktreePath, ["diff", "--name-only", "--diff-filter=U", "-z", "--"]);

const rulesBase = Effect.fn("KeptWork.rulesBase")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDir = (yield* git(run.worktreePath, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
  const text = yield* fs.readFileString(path.join(gitDir, RULES_MARKER)).pipe(
    Effect.catchIf(
      (cause) => cause.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
    Effect.mapError(() => failure("The rules marker could not be read.")),
  );
  if (text === null) return null;
  const base = text.trim();
  if ((yield* readRef(run, "rules")) !== base) {
    return yield* failure("The rules marker does not name the saved rules result.");
  }
  return base;
});

const saveRules = Effect.fn("KeptWork.saveRules")(function* (run: Run) {
  const env = yield* temporaryIndex(run);
  const unmerged = yield* unmergedPaths(run);
  if (unmerged.stdout.length > 0) {
    yield* git(run.worktreePath, ["update-index", "-z", "--force-remove", "--stdin"], {
      env,
      stdin: unmerged.stdout,
    });
  }
  const tree = yield* writeTree(run, env);
  const head = (yield* git(run.worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
  const sha = yield* commitTree(run, tree, [head]);
  yield* updateRef(run, "rules", sha, (yield* readRef(run, "rules")) ?? undefined);
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const gitDir = (yield* git(run.worktreePath, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
  yield* fs
    .writeFileString(path.join(gitDir, RULES_MARKER), `${sha}\n`)
    .pipe(Effect.mapError(() => failure("The rules marker could not be saved.")));
  return sha;
}, Effect.scoped);

const rejectNewGitlinks = Effect.fn("KeptWork.rejectNewGitlinks")(function* (
  run: Run,
  env: Readonly<Record<string, string>>,
) {
  const args = ["ls-files", "--stage", "-z"];
  const [before, after] = yield* Effect.all([
    git(run.worktreePath, args),
    git(run.worktreePath, args, { env }),
  ]);
  const paths = (text: string) =>
    text
      .split("\0")
      .filter((record) => record.startsWith("160000 "))
      .map((record) => record.slice(record.indexOf("\t") + 1));
  const existing = new Set(paths(before.stdout));
  const nested = paths(after.stdout).find((path) => !existing.has(path));
  if (nested !== undefined) {
    return yield* failure(
      `The nested repository '${nested}' cannot be saved. Move it out or commit its files in the outer repository first.`,
    );
  }
});

const snapshot = Effect.fn("KeptWork.snapshot")(
  function* (run: Run) {
    const env = yield* temporaryIndex(run);
    yield* git(run.worktreePath, ["add", "--all"], { env });
    yield* rejectNewGitlinks(run, env);
    return yield* writeTree(run, env);
  },
  Effect.scoped,
  Effect.mapError((error) => failure(error.message)),
);

const folderIsWhole = Effect.fn("KeptWork.folderIsWhole")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(run.worktreePath))) return false;
  if (!(yield* fs.exists(path.join(run.worktreePath, ".git")))) return false;
  const parent = path.dirname(run.worktreePath);
  const folderName = path.basename(run.worktreePath);
  const runAside = `.removing-${run.runId}`;
  const base = folderName.includes(runAside)
    ? folderName.slice(0, folderName.indexOf(runAside))
    : folderName;
  const entries = yield* fs
    .readDirectory(parent)
    .pipe(
      Effect.mapError(() => failure("The merge folder's deletion state could not be inspected.")),
    );
  return !entries.some(
    (name) => name.startsWith(`${base}.removing-`) && WORKER_ASIDE.test(name.slice(base.length)),
  );
});

const keptMessage = (run: Run, base: string, previous: string | null) =>
  [
    "Keep upstream merge work",
    "",
    `Base: ${base}`,
    `Previous: ${previous ?? "none"}`,
    `Activity: ${run.activity.length}`,
    `Items: ${JSON.stringify(run.items.map((item) => item.path))}`,
  ].join("\n");

const saveKept = Effect.fn("KeptWork.saveKept")(
  function* (run: Run) {
    const fs = yield* FileSystem.FileSystem;
    const previous = yield* readRef(run, "kept");
    if (!(yield* fs.exists(run.worktreePath))) return previous;
    if (!(yield* folderIsWhole(run))) {
      if (previous !== null) return previous;
      return yield* failure("The merge folder is not whole, so its work cannot be saved.");
    }
    const base = yield* rulesBase(run);
    if (base === null) return previous;
    const tree = yield* snapshot(run);
    if (previous !== null) {
      const oldTree = (yield* git(run.forkCheckoutPath, [
        "rev-parse",
        `${previous}^{tree}`,
      ])).stdout.trim();
      const old = yield* keptMetadata(run, previous);
      if (oldTree === tree && old.base === base && old.activity === run.activity.length) {
        return previous;
      }
    }
    const head = (yield* git(run.worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
    const parents = [base, head, ...(previous === null ? [] : [previous])];
    const message = keptMessage(run, base, previous);
    const sha = (yield* git(run.worktreePath, [
      "commit-tree",
      tree,
      ...parents.flatMap((parent) => ["-p", parent]),
      "-m",
      message,
    ])).stdout.trim();
    yield* updateRef(run, "kept", sha, previous ?? undefined);
    return sha;
  },
  Effect.mapError((error) => failure(error.message)),
);

const keptCovers = Effect.fn("KeptWork.keptCovers")(
  function* (run: Run) {
    const kept = yield* saveKept(run);
    if (kept === null) return false;
    const tree = yield* snapshot(run);
    const covered = (yield* git(run.forkCheckoutPath, [
      "rev-parse",
      `${kept}^{tree}`,
    ])).stdout.trim();
    return tree === covered;
  },
  Effect.mapError((error) => failure(error.message)),
);

const dropPrivateRefs = Effect.fn("KeptWork.dropPrivateRefs")(function* (run: Run) {
  const kept = yield* readRef(run, "kept");
  if (kept !== null) {
    const branch = yield* ensureBranch(run, kept);
    yield* addActivity(
      run,
      [`Your and AI's changes were not carried into the merge. They are on branch ${branch}.`],
      run.activity.length,
    );
  }
  for (const name of ["rules", "kept"] as const) {
    yield* git(run.forkCheckoutPath, ["update-ref", "-d", ref(run, name)]);
  }
});

interface ProtectedPaths {
  readonly exact: ReadonlySet<string>;
  readonly catalogs: ReadonlyArray<string>;
}

const withoutPaths = Effect.fn("KeptWork.withoutPaths")(function* (
  run: Run,
  tree: string,
  protectedPaths: ProtectedPaths,
) {
  const env = yield* temporaryIndex(run, tree);
  const listed = yield* git(run.worktreePath, ["ls-files", "-z"], { env });
  const paths = listed.stdout
    .split("\0")
    .filter(
      (path) =>
        protectedPaths.exact.has(path) ||
        protectedPaths.catalogs.some((prefix) => path.startsWith(prefix)),
    );
  if (paths.length > 0) {
    yield* git(run.worktreePath, ["update-index", "-z", "--force-remove", "--stdin"], {
      env,
      stdin: `${paths.join("\0")}\0`,
    });
  }
  const masked = yield* writeTree(run, env);
  return yield* commitTree(run, masked, []);
}, Effect.scoped);

const TranslationConfig = Schema.Struct({
  files: Schema.Struct({ gt: Schema.Struct({ output: Schema.String }) }),
});
const decodeTranslationConfig = Schema.decodeUnknownEffect(
  Schema.fromJsonString(TranslationConfig),
);

const GeneratedRegistry = Schema.Struct({
  files: Schema.Record(
    Schema.String,
    Schema.Struct({
      seams: Schema.optionalKey(Schema.Array(Schema.Struct({ mechanism: Schema.String }))),
    }),
  ),
});
const decodeGeneratedRegistry = Schema.decodeUnknownEffect(
  Schema.fromJsonString(GeneratedRegistry),
);

const protectedPaths = Effect.fn("KeptWork.protectedPaths")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const paths = new Set([
    ...run.items.map((item) => item.path),
    ...REGENERATED_PATHS,
    SEAM_REGISTRY_PATH,
    SYNC_HISTORY_PATH,
    SYNC_STATS_PATH,
    "apps/server/src/provider/agentContextBudget.json",
  ]);
  const catalogs: string[] = [];
  const registryText = yield* git(run.worktreePath, ["show", `HEAD:${SEAM_REGISTRY_PATH}`], {
    allow: [0, 128],
  });
  if (registryText.exitCode === 0) {
    const registry = yield* decodeGeneratedRegistry(registryText.stdout).pipe(
      Effect.mapError(() => failure("The seam registry could not be read before carrying work.")),
    );
    for (const [name, row] of Object.entries(registry.files)) {
      if (row.seams?.every((seam) => seam.mechanism === "generated")) {
        paths.add(name);
      }
    }
  }
  const unmerged = yield* git(run.worktreePath, [
    "diff",
    "--name-only",
    "--diff-filter=U",
    "-z",
    "--",
  ]);
  for (const name of unmerged.stdout.split("\0")) if (name !== "") paths.add(name);
  for (const app of ["apps/web", "apps/mobile"]) {
    const configPath = path.join(run.worktreePath, app, "gt.plusplus.config.json");
    const exists = yield* fs
      .exists(configPath)
      .pipe(
        Effect.mapError(() => failure("The translation configuration could not be inspected.")),
      );
    if (!exists) continue;
    const text = yield* fs
      .readFileString(configPath)
      .pipe(Effect.mapError(() => failure("The translation configuration could not be read.")));
    const config = yield* decodeTranslationConfig(text).pipe(
      Effect.mapError(() => failure("The translation configuration is invalid.")),
    );
    catalogs.push(`${app}/${config.files.gt.output.split("[locale]")[0]}`);
  }
  return { exact: paths, catalogs } satisfies ProtectedPaths;
});

const ensureBranch = Effect.fn("KeptWork.ensureBranch")(function* (run: Run, sha: string) {
  const base = `keep-${sha.slice(0, 7)}`;
  for (let index = 1; ; index++) {
    const branch = index === 1 ? base : `${base}-${index}`;
    const found = yield* git(
      run.forkCheckoutPath,
      ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`],
      { allow: [0, 1] },
    );
    if (found.exitCode === 1) {
      yield* git(run.forkCheckoutPath, ["branch", branch, sha]);
      return branch;
    }
    const existing = (yield* git(run.forkCheckoutPath, ["rev-parse", branch])).stdout.trim();
    if (existing === sha) return branch;
  }
});

const recordPath = (record: string) => record.slice(record.indexOf("\t") + 1);

const conflictTypes = (messages: ReadonlyArray<string>) => {
  const types = new Map<string, Set<string>>();
  for (let index = 0; index < messages.length;) {
    const count = Number(messages[index]);
    const paths = messages.slice(index + 1, index + 1 + count);
    const type = messages[index + 1 + count]!;
    for (const path of paths) types.set(path, new Set([...(types.get(path) ?? []), type]));
    index += count + 3;
  }
  return types;
};

const isTextConflict = (
  path: string,
  types: ReadonlyMap<string, ReadonlySet<string>>,
  records: ReadonlyArray<string>,
) => {
  const kinds = types.get(path) ?? new Set<string>();
  const stages = new Set(
    records
      .filter((record) => recordPath(record) === path)
      .map((record) => record.slice(0, record.indexOf("\t")).split(" ")[2]),
  );
  return (
    kinds.has("CONFLICT (contents)") &&
    [...kinds].every((kind) => !kind.startsWith("CONFLICT") || kind === "CONFLICT (contents)") &&
    ["1", "2", "3"].every((stage) => stages.has(stage))
  );
};

const restore = Effect.fn("KeptWork.restore")(
  (run: Run, source: string, paths: ReadonlyArray<string>) =>
    git(
      run.worktreePath,
      [
        "restore",
        `--source=${source}`,
        "--staged",
        "--worktree",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { stdin: `${paths.join("\0")}\0` },
    ),
);

const carryOne = Effect.fn("KeptWork.carryOne")(function* (
  run: Run,
  state: { readonly sha: string; readonly base: string },
  protectedNames: ProtectedPaths,
) {
  const oursTree = yield* snapshot(run);
  const ours = yield* commitTree(run, oursTree, []);
  const masked = yield* Effect.forEach([state.base, ours, state.sha], (tree) =>
    withoutPaths(run, tree, protectedNames),
  );
  const baseMasked = masked[0]!;
  const oursMasked = masked[1]!;
  const theirsMasked = masked[2]!;
  const merged = yield* git(
    run.worktreePath,
    ["merge-tree", "-z", "--write-tree", `--merge-base=${baseMasked}`, oursMasked, theirsMasked],
    { allow: [0, 1] },
  );
  const fields = merged.stdout.split("\0");
  const tree = fields[0]!;
  const end = fields.indexOf("", 1);
  const records = fields.slice(1, end);
  const messages = fields.slice(end + 1);
  const types = conflictTypes(messages);
  const conflicts = [...new Set(records.map(recordPath))];
  const text = new Set(conflicts.filter((path) => isTextConflict(path, types, records)));
  const changed = yield* git(run.worktreePath, [
    "diff",
    "--name-only",
    "-z",
    "--no-renames",
    oursMasked,
    tree,
    "--",
  ]);
  const changedPaths = changed.stdout.split("\0").filter(Boolean);
  if (changedPaths.length > 0) yield* restore(run, tree, changedPaths);
  const indexInfo = records.filter((record) => !text.has(recordPath(record)));
  const nonText = conflicts.filter((path) => !text.has(path));
  if (nonText.length > 0) {
    yield* restore(run, ours, nonText);
    const removals = nonText.map((name) => `0 ${NULL_SHA}\t${name}\0`);
    yield* git(run.worktreePath, ["update-index", "-z", "--index-info"], {
      stdin: [...removals, ...indexInfo.map((record) => `${record}\0`)].join(""),
    });
  }
  return { carried: changedPaths, conflicts };
});

const addActivity = Effect.fn("KeptWork.addActivity")(function* (
  run: Run,
  lines: ReadonlyArray<string>,
  start: number,
) {
  if (lines.length === 0) return run;
  const store = yield* RunStore;
  const at = DateTime.formatIso(yield* DateTime.now);
  return yield* store.change(run.runId, { status: ["removing"] }, (current) => ({
    ...current,
    activity: [
      ...current.activity,
      ...lines
        .filter((text) => !current.activity.slice(start).some((entry) => entry.text === text))
        .map((text) => ({ at, by: "app" as const, text })),
    ].slice(-50),
  }));
});

const newlyListedChanges = Effect.fn("KeptWork.newlyListedChanges")(function* (
  run: Run,
  state: { readonly sha: string; readonly metadata: KeptMetadata },
) {
  if (state.metadata.base === null) return [];
  const oldItems = state.metadata.items;
  const added = run.items
    .map((item) => item.path)
    .filter((path) => oldItems === null || !oldItems.includes(path));
  if (added.length === 0) return [];
  const changed = yield* git(run.forkCheckoutPath, [
    "diff",
    "--name-only",
    "-z",
    state.metadata.base,
    state.sha,
    "--",
  ]);
  const paths = new Set(changed.stdout.split("\0"));
  return added.filter((path) => paths.has(path));
});

const carry = Effect.fn("KeptWork.carry")(function* (run: Run) {
  const kept = yield* readRef(run, "kept");
  if (kept === null) return { carried: 0, conflicts: [], branch: null };
  let branch = `keep-${kept.slice(0, 7)}`;
  const latest = yield* keptMetadata(run, kept);
  const chain: Array<{ readonly sha: string; readonly metadata: KeptMetadata }> = [];
  let current = { sha: kept, metadata: latest };
  while (true) {
    chain.unshift(current);
    if (current.metadata.previous === null) break;
    const sha = current.metadata.previous;
    current = { sha, metadata: yield* keptMetadata(run, sha) };
  }
  if (chain.some((state) => state.metadata.base === null)) {
    branch = yield* ensureBranch(run, kept);
    yield* addActivity(
      run,
      [
        `Your and AI's changes could not be carried because this run has no saved rules result. They are on branch ${branch}.`,
      ],
      latest.activity,
    );
    yield* git(run.forkCheckoutPath, ["update-ref", "-d", ref(run, "kept"), kept]);
    return { carried: 0, conflicts: [], branch };
  }
  const newlyListed = new Set<string>();
  for (const state of chain) {
    for (const path of yield* newlyListedChanges(run, state)) newlyListed.add(path);
  }
  if (newlyListed.size > 0) {
    branch = yield* ensureBranch(run, kept);
    const names = [...newlyListed].sort();
    yield* addActivity(
      run,
      [
        `Changes in ${names.join(", ")} are now on the list to decide. Your saved work is on branch ${branch}.`,
      ],
      latest.activity,
    );
    return { carried: 0, conflicts: [], branch };
  }
  const carried = new Set<string>();
  const conflicts = new Set<string>();
  for (const state of chain) {
    const protectedNames = yield* protectedPaths(run);
    const result = yield* carryOne(
      run,
      { sha: state.sha, base: state.metadata.base! },
      protectedNames,
    );
    for (const name of result.carried) carried.add(name);
    for (const name of result.conflicts) conflicts.add(name);
  }
  const lines =
    carried.size === 0
      ? []
      : [`Carried over your and AI's changes in ${carried.size} files that are not on the list.`];
  if (conflicts.size > 0) {
    branch = yield* ensureBranch(run, kept);
    const names = [...conflicts].sort();
    lines.push(
      `Conflicts are in ${names.slice(0, 10).join(", ")}${names.length > 10 ? ` and ${names.length - 10} more` : ""}. Your saved work is on branch ${branch}.`,
    );
  }
  yield* addActivity(run, lines, latest.activity);
  const unmerged = yield* unmergedPaths(run);
  if (unmerged.stdout.length > 0) {
    return { carried: carried.size, conflicts: [...conflicts], branch };
  }
  yield* git(run.forkCheckoutPath, ["update-ref", "-d", ref(run, "kept"), kept]);
  return {
    carried: carried.size,
    conflicts: [...conflicts],
    branch: conflicts.size === 0 ? null : branch,
  };
});

export { carry, dropPrivateRefs, keptCovers, saveKept, saveRules };
