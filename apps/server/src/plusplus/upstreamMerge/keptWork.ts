import { MergeFailure, type Run } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { parseSeamRegistry, SEAM_REGISTRY_PATH } from "../../../../../scripts/seamRegistry.ts";
import { REGENERATED_PATHS } from "../../../../../scripts/upstreamResolver.ts";
import { GitVcsDriver } from "../facade.server.ts";
import { RunStore } from "./modules.ts";

const REF_ROOT = "refs/upstream-sync-run";
const NULL_SHA = "0000000000000000000000000000000000000000";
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
    .pipe(Effect.mapError(() => failure("Git could not inspect or save the merge folder.")));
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
      yield* fs.utimes(env.GIT_INDEX_FILE, 1, 1);
    } else {
      yield* git(run.worktreePath, ["read-tree", "HEAD"], { env });
    }
    return env;
  },
  Effect.mapError(() => failure("Could not make or read a temporary merge index.")),
);

const unmergedPaths = (run: Run) =>
  git(run.worktreePath, ["diff", "--name-only", "--diff-filter=U", "-z", "--"]);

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
  return sha;
}, Effect.scoped);

const snapshot = Effect.fn("KeptWork.snapshot")(
  function* (run: Run) {
    const env = yield* temporaryIndex(run);
    yield* git(run.worktreePath, ["add", "--all"], { env });
    return yield* writeTree(run, env);
  },
  Effect.scoped,
  Effect.mapError(() => failure("Could not save the merge folder.")),
);

const saveKept = Effect.fn("KeptWork.saveKept")(function* (
  run: Run,
  stage: NonNullable<Run["removal"]>["stage"] = "stop-work",
) {
  const fs = yield* FileSystem.FileSystem;
  const previous = yield* readRef(run, "kept");
  if (stage !== "stop-work" && previous !== null) return previous;
  const folder = yield* fs
    .exists(run.worktreePath)
    .pipe(Effect.mapError(() => failure("Could not inspect the merge folder before saving it.")));
  if (!folder) return previous;
  const dotGit = yield* fs
    .exists(`${run.worktreePath}/.git`)
    .pipe(Effect.mapError(() => failure("Could not inspect the merge folder before saving it.")));
  if (!dotGit) {
    if (previous !== null) return previous;
    return yield* failure("Could not save the merge folder. Nothing was removed.");
  }
  const tree = yield* snapshot(run);
  if (previous !== null) {
    const oldTree = (yield* git(run.forkCheckoutPath, [
      "rev-parse",
      `${previous}^{tree}`,
    ])).stdout.trim();
    if (oldTree === tree) return previous;
  }
  const head = (yield* git(run.worktreePath, ["rev-parse", "HEAD"])).stdout.trim();
  const rules = yield* readRef(run, "rules");
  const parents = [
    ...(rules === null ? [] : [rules]),
    head,
    ...(previous === null ? [] : [previous]),
  ];
  const sha = yield* commitTree(run, tree, parents);
  yield* updateRef(run, "kept", sha, previous ?? undefined);
  return sha;
});

const dropPrivateRefs = Effect.fn("KeptWork.dropPrivateRefs")(function* (run: Run) {
  for (const name of ["rules", "kept"] as const) {
    yield* git(run.forkCheckoutPath, ["update-ref", "-d", ref(run, name)]);
  }
});

const withoutPaths = Effect.fn("KeptWork.withoutPaths")(function* (
  run: Run,
  tree: string,
  paths: ReadonlyArray<string>,
) {
  if (paths.length === 0) return tree;
  const env = yield* temporaryIndex(run, tree);
  const listed = yield* git(run.worktreePath, ["ls-files", "-z", "--", ...paths], { env });
  if (listed.stdout.length > 0) {
    yield* git(run.worktreePath, ["update-index", "-z", "--force-remove", "--stdin"], {
      env,
      stdin: listed.stdout,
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

const protectedPaths = Effect.fn("KeptWork.protectedPaths")(function* (run: Run) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const paths = [
    ...run.items.map((item) => item.path),
    ...REGENERATED_PATHS,
    SEAM_REGISTRY_PATH,
    "apps/server/src/provider/agentContextBudget.json",
  ];
  const registryText = yield* git(run.worktreePath, ["show", `:${SEAM_REGISTRY_PATH}`], {
    allow: [0, 128],
  });
  if (registryText.exitCode === 0) {
    const registry = yield* parseSeamRegistry(registryText.stdout).pipe(
      Effect.mapError(() => failure("The seam registry could not be read before carrying work.")),
    );
    for (const [name, row] of Object.entries(registry.files)) {
      if ("seams" in row && row.seams.every((seam) => seam.mechanism === "generated")) {
        paths.push(name);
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
  for (const name of unmerged.stdout.split("\0")) if (name !== "") paths.push(name);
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
    paths.push(`${app}/${config.files.gt.output.replace("[locale]", "*")}`);
  }
  return paths;
});

const ensureBranch = Effect.fn("KeptWork.ensureBranch")(function* (run: Run, sha: string) {
  const branch = `keep-${sha.slice(0, 7)}`;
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
  if (existing !== sha) return yield* failure(`${branch} already names another commit.`);
  return branch;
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
  kept: string,
  protectedNames: ReadonlyArray<string>,
) {
  const base = (yield* git(run.forkCheckoutPath, ["rev-parse", `${kept}^1`])).stdout.trim();
  const oursTree = yield* snapshot(run);
  const ours = yield* commitTree(run, oursTree, []);
  const masked = yield* Effect.forEach([base, ours, kept], (tree) =>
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
  return { carried: [...new Set([...changedPaths, ...conflicts])], conflicts };
});

const addActivity = Effect.fn("KeptWork.addActivity")(function* (
  run: Run,
  lines: ReadonlyArray<string>,
) {
  if (lines.length === 0) return run;
  const store = yield* RunStore;
  const at = DateTime.formatIso(yield* DateTime.now);
  return yield* store.change(run.runId, { status: ["removing"] }, (current) => ({
    ...current,
    activity: [
      ...current.activity,
      ...lines
        .filter((text) => !current.activity.some((entry) => entry.text === text))
        .map((text) => ({ at, by: "app" as const, text })),
    ].slice(-50),
  }));
});

const carry = Effect.fn("KeptWork.carry")(function* (run: Run) {
  const kept = yield* readRef(run, "kept");
  if (kept === null) return { carried: 0, conflicts: [], branch: null };
  const branch = `keep-${kept.slice(0, 7)}`;
  if ((yield* readRef(run, "rules")) === null) {
    yield* ensureBranch(run, kept);
    yield* addActivity(run, [
      `Your and AI's changes could not be carried because this run has no saved rules result. They are on branch ${branch}.`,
    ]);
    return { carried: 0, conflicts: [], branch };
  }
  const chain = [];
  let current: string = kept;
  while (true) {
    chain.unshift(current);
    const parents = (yield* git(run.forkCheckoutPath, [
      "rev-list",
      "--parents",
      "-n",
      "1",
      current,
    ])).stdout
      .trim()
      .split(" ");
    if (parents[3] === undefined) break;
    current = parents[3];
  }
  const carried = new Set<string>();
  const conflicts = new Set<string>();
  for (const sha of chain) {
    const protectedNames = yield* protectedPaths(run);
    const result = yield* carryOne(run, sha, protectedNames);
    for (const name of result.carried) carried.add(name);
    for (const name of result.conflicts) conflicts.add(name);
  }
  const alreadyNoted = run.activity.some((entry) =>
    entry.text.startsWith("Carried over your and AI's changes in "),
  );
  const lines =
    carried.size === 0 && conflicts.size === 0 && alreadyNoted
      ? []
      : [`Carried over your and AI's changes in ${carried.size} files that are not on the list.`];
  if (conflicts.size > 0) {
    yield* ensureBranch(run, kept);
    const names = [...conflicts].sort();
    lines.push(
      `Conflicts are in ${names.slice(0, 10).join(", ")}${names.length > 10 ? ` and ${names.length - 10} more` : ""}. Your saved work is on branch ${branch}.`,
    );
  }
  yield* addActivity(run, lines);
  yield* git(run.forkCheckoutPath, ["update-ref", "-d", ref(run, "kept"), kept]);
  return {
    carried: carried.size,
    conflicts: [...conflicts],
    branch: conflicts.size === 0 ? null : branch,
  };
});

export class KeptWorkModule extends Context.Service<
  KeptWorkModule,
  {
    readonly saveKept: (
      run: Run,
      stage?: NonNullable<Run["removal"]>["stage"],
    ) => Effect.Effect<string | null, MergeFailure>;
    readonly dropPrivateRefs: (run: Run) => Effect.Effect<void, MergeFailure>;
  }
>()("t3/plusplus/upstreamMerge/keptWork/KeptWorkModule") {}

export { carry, dropPrivateRefs, saveKept, saveRules };
