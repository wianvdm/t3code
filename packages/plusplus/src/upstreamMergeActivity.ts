/** `always`: matters as long as the run is shown. `step`: only while the step that wrote it runs. */
export type ActivityScope = "always" | "step";

interface FixedWords {
  readonly scope: ActivityScope;
  readonly opening: string;
  /** Follows the first value, where the opening alone is too common to recognise a line by. */
  readonly middle?: string;
}

/** A branch that holds somebody's work. Has one group, so that `split` keeps the names. */
export const KEEP_BRANCH = /\b(keep-[0-9a-f]{7}(?:-\d+)?)\b/u;

// A sentence is built from the same words it is recognised by, so rewording it cannot hide it.
const WORDS = {
  folderSaved: { scope: "always", opening: "The old merge folder is saved on branch " },
  editsSaved: {
    scope: "always",
    opening: "Before the rules went on, the merge folder was saved on branch ",
  },
  editsMoved: {
    scope: "always",
    opening: "Your edits in ",
    middle: " may have stood on the version from before the merge, ",
  },
  checkRelease: { scope: "always", opening: "Check that the release's change is in: " },
  backAtOurs: {
    scope: "always",
    opening:
      "Found at your fork's version from before the merge, which skips the release's change: ",
  },
  nowOurs: {
    scope: "always",
    opening:
      "A file that AI had decided otherwise is now at your fork's version, which skips the release's change: ",
  },
  decidedChanged: {
    scope: "always",
    opening: "The result of your decision was changed while checks were being fixed: ",
  },
  editReplaced: {
    scope: "always",
    opening: "The app put its saved state back over an edit in the merge folder: ",
  },
  commitKept: {
    scope: "always",
    opening: "A commit that only the missing merge folder held is saved on branch ",
  },
  changesUnread: { scope: "always", opening: "The changes inside the files could not be read, " },
  changesLeft: {
    scope: "always",
    opening: "The changes on branch ",
    middle: " were not carried over, because ",
  },
  unfinishedWork: {
    scope: "always",
    opening: "Not carried over, because a file on the list gets its text from its decision: ",
  },
  carriedOver: { scope: "always", opening: "Carried over your and AI's changes in " },
  unclearFiles: { scope: "always", opening: "Not carried over, check it: " },
  conflicts: { scope: "always", opening: "Settle the conflicts in " },
  filesLeft: { scope: "always", opening: "Not carried over: " },
  branchGone: { scope: "always", opening: "Nothing was carried over: branch " },
  folderLeft: { scope: "always", opening: "An old merge folder is still at '" },
  aiStopped: {
    scope: "always",
    opening: "The app stopped AI, which had gone on by itself after a restart. ",
  },
  aiNotStopped: {
    scope: "step",
    opening:
      "The app could not stop AI, which went on by itself after a restart, and keeps trying: ",
  },
  tagMoved: {
    scope: "always",
    opening: "The upstream tag ",
    middle: " no longer points at ",
  },
  landedWithoutMerge: {
    scope: "step",
    opening: "Release content landed in the base by squash or rebase; ",
  },
  skippedUnread: {
    scope: "always",
    opening: "The upstream changes skipped by the outside merge could not be read; ",
  },
  labelMissing: { scope: "step", opening: "The pull request has no ", middle: " label. Run: " },
  descriptionNotUpdated: {
    scope: "step",
    opening: "The pull request description was not updated: ",
  },
  descriptionOutdated: {
    scope: "step",
    opening: "origin holds the merge commit ",
    middle: ", but the description of pull request #",
  },
  pullRequestClosed: {
    scope: "step",
    opening: "Pull request #",
    middle: " is closed. Push the new merge commit; ",
  },
  foreignPush: {
    scope: "step",
    opening: "origin/",
    middle: ", which this merge did not push.",
  },
  foreignMerge: {
    scope: "step",
    opening: "Origin has merge commit ",
    middle: " that this folder does not have. ",
  },
  notLocked: { scope: "step", opening: "Some decisions could not be locked: " },
  notRebuilt: { scope: "step", opening: "Could not rebuild " },
  lockfileNotRefreshed: { scope: "step", opening: "Could not refresh the lockfile: " },
} as const satisfies Record<string, FixedWords>;

const ALL_WORDS: ReadonlyArray<FixedWords> = Object.values(WORDS);

/** The run's activity lines a user must see. `files` is a list already joined for reading. */
export const activityText = {
  folderSaved: (branch: string, checkout: string) =>
    `${WORDS.folderSaved.opening}${branch} in ${checkout}. To see one file of it, run there: git show ${branch}:<path>. Files that the project's own .gitignore names are not on it.`,
  editsSaved: (branch: string, checkout: string) =>
    `${WORDS.editsSaved.opening}${branch} in ${checkout}, because it may hold your changes. To see one file of it, run there: git show ${branch}:<path>`,
  oldVersions: (branch: string, fileCount: number, files: string) =>
    `${WORDS.filesLeft.opening}${fileCount === 1 ? "1 file" : `${fileCount} files`} whose version in the old merge folder was the one from before the merge: ${files}. The new folder holds the merged version. The old state is on branch ${branch}.`,
  editsMoved: (branch: string, fileCount: number, files: string) =>
    `${WORDS.editsMoved.opening}${fileCount === 1 ? "1 file" : `${fileCount} files`}${WORDS.editsMoved.middle}so they were merged with the release again. Check them: ${files}. Your version is on branch ${branch}.`,
  checkRelease: (branch: string, files: string) =>
    `${WORDS.checkRelease.opening}${files}. Your version is on branch ${branch}.`,
  /** The app cannot know who put the files back, so the line names nobody. */
  backAtOurs: (files: string, checkout: string) =>
    `${WORDS.backAtOurs.opening}${files}. AI had decided otherwise. To change that, edit the file in the merge folder and run the checks again. A command behind a name shows AI's earlier text; run it in ${checkout}. Git keeps that text until it cleans up.`,
  nowOurs: (files: string) => `${WORDS.nowOurs.opening}${files}.`,
  /** Not even a turn proves the author: the user can edit the folder at any time. */
  decidedChanged: (
    files: string,
    { checkout, inAiTurn }: { readonly checkout: string; readonly inAiTurn: boolean },
  ) =>
    `${WORDS.decidedChanged.opening}${files}. ${inAiTurn ? "The app found this during or right after a turn of AI." : "The app found this while AI was not working, so it cannot tell who made it."} A command behind a name shows the text from before this change; run it in ${checkout}. Git keeps that text until it cleans up.`,
  editReplaced: (files: string, checkout: string) =>
    `${WORDS.editReplaced.opening}${files}. It cannot tell whose edit it was. To change a file you decided, use the page ("Fix it here") or let AI fix the check. A command behind a name shows the text that was there; run it in ${checkout}. Git keeps that text until it cleans up.`,
  commitKept: (branch: string, checkout: string) =>
    `${WORDS.commitKept.opening}${branch} in ${checkout}.`,
  changesUnread: () =>
    `${WORDS.changesUnread.opening}so a file on the list may offer only whole versions. Choose one of them, or discard this merge and start it again to read the changes.`,
  changesLeft: (branch: string) =>
    `${WORDS.changesLeft.opening}${branch}${WORDS.changesLeft.middle}nothing tells them from what the rules did.`,
  unfinishedWork: (branch: string, files: string) =>
    `${WORDS.unfinishedWork.opening}${files}. This changes no decision. The old folder's text of them is on branch ${branch}.`,
  carriedOver: (branch: string, fileCount: number, files: string) =>
    `${WORDS.carriedOver.opening}${fileCount === 1 ? "1 file" : `${fileCount} files`} from branch ${branch}: ${files}.`,
  unclearFiles: (branch: string, files: string) =>
    `${WORDS.unclearFiles.opening}${files}. The new text differs from the old one, which may hold somebody's edit from while the rules ran. The old text is on branch ${branch}.`,
  conflicts: (branch: string, files: string) =>
    `${WORDS.conflicts.opening}${files} before you go on. Your version is on branch ${branch}.`,
  filesLeft: (branch: string, files: string) =>
    `${WORDS.filesLeft.opening}${files}. They are on the list now, or below a file that is in conflict. Your version is on branch ${branch}; git show --stat ${branch} lists all of it.`,
  scriptFilesLeft: (branch: string, files: string) =>
    `${WORDS.filesLeft.opening}${files}. The merge's scripts write them, without the changes made since. Your version is on branch ${branch}.`,
  lockfileNeedsRegistry: (branch: string, folder: string) =>
    needsRegistry(branch, folder, 'choose "Rebuild it" for pnpm-lock.yaml'),
  unlistedLockfileNeedsRegistry: (branch: string, folder: string) =>
    needsRegistry(
      branch,
      folder,
      "run vp i --lockfile-only and git add pnpm-lock.yaml in the merge folder",
    ),
  branchGone: (branch: string, commit: string) =>
    `${WORDS.branchGone.opening}${branch} is gone or no longer holds commit ${commit}, which the app saved there.`,
  folderLeft: (folder: string) =>
    `${WORDS.folderLeft.opening}${folder}'. The app leaves it alone. Delete it when you no longer need it.`,
  aiStopped: () =>
    `${WORDS.aiStopped.opening}What it did is still in the merge folder. It goes on when you continue the merge.`,
  aiNotStopped: (reason: string) => `${WORDS.aiNotStopped.opening}${reason}`,
  tagMoved: (tag: string, sha: string) =>
    `${WORDS.tagMoved.opening}${tag}${WORDS.tagMoved.middle}${sha}.`,
  landedWithoutMerge: () =>
    `${WORDS.landedWithoutMerge.opening}git does not know the release as merged, so this run is not done.`,
  skippedUnread: () => `${WORDS.skippedUnread.opening}the pull request body may not list them.`,
  labelMissing: (label: string, command: string) =>
    `${WORDS.labelMissing.opening}${label}${WORDS.labelMissing.middle}${command}`,
  descriptionNotUpdated: (reason: string) => `${WORDS.descriptionNotUpdated.opening}${reason}`,
  descriptionOutdated: (sha: string, pullRequest: number) =>
    `${WORDS.descriptionOutdated.opening}${sha}${WORDS.descriptionOutdated.middle}${pullRequest} may still name an older one.`,
  pullRequestClosed: (pullRequest: number) =>
    `${WORDS.pullRequestClosed.opening}${pullRequest}${WORDS.pullRequestClosed.middle}after that you can open a new pull request or discard the merge.`,
  foreignPush: (branch: string, sha: string) =>
    `${WORDS.foreignPush.opening}${branch} is at ${sha}${WORDS.foreignPush.middle}`,
  foreignMerge: (sha: string) =>
    `${WORDS.foreignMerge.opening}${sha}${WORDS.foreignMerge.middle}This run will not move the local branch to take it over.`,
  notLocked: (reason: string) => `${WORDS.notLocked.opening}${reason}`,
  notRebuilt: (path: string, reason: string) => `${WORDS.notRebuilt.opening}${path}: ${reason}`,
  lockfileNotRefreshed: (reason: string) => `${WORDS.lockfileNotRefreshed.opening}${reason}`,
};

/** The command comes last, so that nothing is copied with it. Both Windows shells take it. */
const needsRegistry = (branch: string, folder: string, next: string) =>
  `${WORDS.notRebuilt.opening}pnpm-lock.yaml, because it needs a row of plusplus/seams.json, which was not carried over. Get that file back first, then ${next}: git -C "${folder}" checkout ${branch} -- plusplus/seams.json`;

const holds = (text: string, { opening, middle = "" }: FixedWords) =>
  text.startsWith(opening) && text.includes(middle, opening.length);

/** How long the user must keep seeing an activity line, or null for one that is only history. */
export const isImportantActivity = (text: string): ActivityScope | null => {
  if (KEEP_BRANCH.test(text)) return "always";
  return ALL_WORDS.find((words) => holds(text, words))?.scope ?? null;
};
