import { GitCommandError } from "@t3tools/contracts";
import { MergeFailure } from "@t3tools/contracts/plusplus/upstreamMerge";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { GitVcsDriver } from "../facade.server.ts";
import { LegacyRuns } from "./legacyRuns.ts";
import type { Leftover } from "./modules.ts";
import { RunStore } from "./modules.ts";

export interface MergeFolder {
  readonly path: string;
  readonly checkout: string;
  readonly tag: string;
  readonly branch: string;
  readonly tagRef: string;
}

export type Registration = "none" | "registered" | "locked";

const MERGE_FOLDER_NAME = /^(.+)-upstream-sync-(v\d+\.\d+\.\d+)$/;
const INVENTORY_PATH_LIMIT = 50;
const isGitCommandError = Schema.is(GitCommandError);
const isMergeFailure = Schema.is(MergeFailure);

const causeMessage = (cause: unknown) => {
  if (isGitCommandError(cause)) {
    const diagnostics = cause.detail
      .split(/\r?\n/)
      .filter((line) => line.startsWith("fatal:") || line.startsWith("error:"));
    return diagnostics.length > 0 ? diagnostics.join("\n") : cause.message;
  }
  return cause instanceof Error ? cause.message : String(cause);
};

const failure = (path: string, cause: unknown) => {
  if (isMergeFailure(cause)) return cause;
  return new MergeFailure({
    code: "operation_failed",
    message: `Could not inspect the upstream merge leftover at ${path}: ${causeMessage(cause)}`,
  });
};

const normalized = (path: Path.Path, value: string) => {
  const resolved = path.resolve(value);
  return path.sep === "\\" ? resolved.toLowerCase() : resolved;
};

const samePath = (path: Path.Path, left: string, right: string) =>
  normalized(path, left) === normalized(path, right);

const isMissingOrNotLink = (error: PlatformError.PlatformError, windows: boolean) => {
  if (error.reason._tag === "NotFound") return true;
  const code = (error.reason.cause as NodeJS.ErrnoException | undefined)?.code;
  return (
    code === "ENOENT" || code === "ENOTDIR" || code === "EINVAL" || (windows && code === "UNKNOWN")
  );
};

export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const store = yield* RunStore;
  const legacy = yield* LegacyRuns;

  const isLink = (target: string) =>
    fileSystem.readLink(target).pipe(
      Effect.as(true),
      Effect.catchIf(
        (error) => isMissingOrNotLink(error, path.sep === "\\"),
        () => Effect.succeed(false),
      ),
    );

  const mergeFolder = Effect.fn("Leftovers.mergeFolder")(function* (candidate: string) {
    if (!path.isAbsolute(candidate)) return null;
    const folderPath = path.resolve(candidate);
    const match = MERGE_FOLDER_NAME.exec(path.basename(folderPath));
    if (match === null) return null;
    const [, name, tag] = match;
    if (name === undefined || tag === undefined) return null;
    const checkout = path.join(path.dirname(folderPath), name);
    if (!(yield* fileSystem.exists(checkout))) return null;
    if ((yield* fileSystem.stat(checkout)).type !== "Directory") return null;
    if (!(yield* fileSystem.exists(path.join(checkout, ".git")))) return null;
    if (yield* isLink(folderPath)) return null;
    return {
      path: folderPath,
      checkout,
      tag,
      branch: `sync/upstream-${tag}`,
      tagRef: `refs/upstream-sync/${tag}`,
    };
  });

  const guardedMergeFolder = (candidate: string) =>
    mergeFolder(candidate).pipe(Effect.mapError((cause) => failure(candidate, cause)));

  const registration = Effect.fn("Leftovers.registration")(function* (folder: MergeFolder) {
    const realParent = yield* fileSystem.realPath(path.dirname(folder.path));
    const alternate = path.join(realParent, path.basename(folder.path));
    const result = yield* git.execute({
      operation: "Leftovers.registration",
      cwd: folder.checkout,
      args: ["worktree", "list", "--porcelain", "-z"],
    });
    for (const record of result.stdout.split("\0\0")) {
      const fields = record.split("\0");
      const worktree = fields.find((field) => field.startsWith("worktree "));
      if (worktree === undefined) continue;
      const worktreePath = worktree.slice("worktree ".length);
      if (!samePath(path, folder.path, worktreePath) && !samePath(path, alternate, worktreePath)) {
        continue;
      }
      return fields.some((field) => field === "locked" || field.startsWith("locked "))
        ? "locked"
        : "registered";
    }
    return "none";
  });

  const guardedRegistration = (folder: MergeFolder) =>
    registration(folder).pipe(Effect.mapError((cause) => failure(folder.path, cause)));

  const worktreeHead = Effect.fnUntraced(function* (folder: MergeFolder) {
    const realParent = yield* fileSystem.realPath(path.dirname(folder.path));
    const alternate = path.join(realParent, path.basename(folder.path));
    const result = yield* git.execute({
      operation: "Leftovers.worktreeHead",
      cwd: folder.checkout,
      args: ["worktree", "list", "--porcelain", "-z"],
    });
    for (const record of result.stdout.split("\0\0")) {
      const fields = record.split("\0");
      const worktree = fields.find((field) => field.startsWith("worktree "));
      if (worktree === undefined) continue;
      const worktreePath = worktree.slice("worktree ".length);
      if (!samePath(path, folder.path, worktreePath) && !samePath(path, alternate, worktreePath)) {
        continue;
      }
      return fields.find((field) => field.startsWith("HEAD "))?.slice(5) ?? null;
    }
    return null;
  });

  const ownsGitMetadata = Effect.fnUntraced(function* (folder: MergeFolder) {
    const dotGit = path.join(folder.path, ".git");
    if (!(yield* fileSystem.exists(dotGit))) return true;
    const info = yield* fileSystem.stat(dotGit);
    if (info.type === "Directory") return false;
    if (info.type !== "File") return false;
    const contents = yield* fileSystem.readFileString(dotGit);
    if (!contents.startsWith("gitdir: ")) return (yield* registration(folder)) !== "none";
    const target = contents.slice("gitdir: ".length).replace(/[\r\n]+$/u, "");
    if (target === "") return (yield* registration(folder)) !== "none";
    const result = yield* git.execute({
      operation: "Leftovers.gitCommonDir",
      cwd: folder.checkout,
      args: ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    });
    const checkout = yield* fileSystem.realPath(folder.checkout);
    const gitDirectory = path.resolve(folder.path, target);
    const isOwned = (commonDirectory: string) => {
      const relative = path.relative(path.join(commonDirectory, "worktrees"), gitDirectory);
      return (
        relative !== "" &&
        relative !== ".." &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative) &&
        !relative.includes(path.sep)
      );
    };
    const gitCommon = path.resolve(folder.checkout, result.stdout.trim());
    const realGitCommon = yield* fileSystem.realPath(gitCommon);
    return isOwned(path.resolve(checkout, result.stdout.trim())) || isOwned(realGitCommon);
  });

  const inventory = Effect.fnUntraced(function* (
    root: string,
  ): Effect.fn.Return<
    { readonly exists: boolean; readonly realFiles: Leftover["realFiles"] },
    PlatformError.PlatformError
  > {
    const exists = yield* fileSystem.exists(root);
    if (!exists || (yield* isLink(root))) {
      return { exists, realFiles: { paths: [], count: 0 } };
    }
    const paths: string[] = [];
    let count = 0;

    const walk = Effect.fnUntraced(function* (
      directory: string,
      relativeDirectory: string,
    ): Effect.fn.Return<void, PlatformError.PlatformError> {
      for (const entry of yield* fileSystem.readDirectoryEntries(directory)) {
        const absolute = path.join(directory, entry.name);
        const relative =
          relativeDirectory === "" ? entry.name : `${relativeDirectory}/${entry.name}`;
        if (yield* isLink(absolute)) continue;
        if (entry.type === "Directory") {
          yield* walk(absolute, relative);
          continue;
        }
        if (entry.type === "File" && relativeDirectory === "" && entry.name === ".git") {
          continue;
        }
        count += 1;
        paths.push(relative);
      }
    });

    yield* walk(root, "");
    return {
      exists: true,
      realFiles: { paths: paths.toSorted().slice(0, INVENTORY_PATH_LIMIT), count },
    };
  });

  const inspect = Effect.fn("Leftovers.inspect")(function* (candidate: string) {
    const folder = yield* guardedMergeFolder(candidate);
    if (folder === null) {
      return {
        path: candidate,
        exists: yield* fileSystem.exists(candidate),
        realFiles: { paths: [], count: 0 },
        registered: false,
        ownedBy: null,
      };
    }

    const run = yield* store.byWorktree(candidate);
    let ownedBy: Leftover["ownedBy"] = run === null ? null : "run";
    if (ownedBy === null) {
      const old = yield* legacy.read;
      ownedBy = old.runs.some((oldRun) => samePath(path, oldRun.worktreePath, candidate))
        ? "old-run"
        : "pattern";
    }
    const realParent = yield* fileSystem.realPath(path.dirname(folder.path));
    if (!samePath(path, realParent, path.dirname(folder.path))) {
      ownedBy = null;
    } else if (
      (ownedBy === "old-run" || ownedBy === "pattern") &&
      !(yield* ownsGitMetadata(folder))
    ) {
      ownedBy = null;
    }

    const registered = (yield* guardedRegistration(folder)) !== "none";
    const contents = yield* inventory(folder.path);
    return { path: folder.path, ...contents, registered, ownedBy };
  });

  const guardedInspect = (candidate: string) =>
    inspect(candidate).pipe(Effect.mapError((cause) => failure(candidate, cause)));

  return {
    mergeFolder: guardedMergeFolder,
    registration: guardedRegistration,
    worktreeHead,
    ownsGitMetadata,
    inspect: guardedInspect,
  };
});
