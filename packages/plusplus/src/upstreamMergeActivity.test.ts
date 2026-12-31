import { describe, expect, it } from "@effect/vitest";

import { activityText, isImportantActivity } from "./upstreamMergeActivity.ts";

const BRANCH = "keep-08bd351";
const SHA = "0123456789abcdef0123456789abcdef01234567";

const LINES: Record<keyof typeof activityText, readonly ["always" | "step", string, string]> = {
  folderSaved: [
    "always",
    activityText.folderSaved(BRANCH, "/work/app"),
    "The old merge folder is saved on branch keep-08bd351 in /work/app. To see one file of it, run there: git show keep-08bd351:<path>. Files that the project's own .gitignore names are not on it.",
  ],
  editsSaved: [
    "always",
    activityText.editsSaved(BRANCH, "/work/app"),
    "Before the rules went on, the merge folder was saved on branch keep-08bd351 in /work/app, because it may hold your changes. To see one file of it, run there: git show keep-08bd351:<path>",
  ],
  oldVersions: [
    "always",
    activityText.oldVersions(BRANCH, 2, "a.ts, b.ts"),
    "Not carried over: 2 files whose version in the old merge folder was the one from before the merge: a.ts, b.ts. The new folder holds the merged version. The old state is on branch keep-08bd351.",
  ],
  editsMoved: [
    "always",
    activityText.editsMoved(BRANCH, 2, "a.ts, b.ts"),
    "Your edits in 2 files may have stood on the version from before the merge, so they were merged with the release again. Check them: a.ts, b.ts. Your version is on branch keep-08bd351.",
  ],
  checkRelease: [
    "always",
    activityText.checkRelease(BRANCH, "a.ts, b.ts"),
    "Check that the release's change is in: a.ts, b.ts. Your version is on branch keep-08bd351.",
  ],
  backAtOurs: [
    "always",
    activityText.backAtOurs("a.ts (git show 368da00e1234)", "/work/app"),
    "Found at your fork's version from before the merge, which skips the release's change: a.ts (git show 368da00e1234). AI had decided otherwise. To change that, edit the file in the merge folder and run the checks again. A command behind a name shows AI's earlier text; run it in /work/app. Git keeps that text until it cleans up.",
  ],
  nowOurs: [
    "always",
    activityText.nowOurs("a.ts, b.ts"),
    "A file that AI had decided otherwise is now at your fork's version, which skips the release's change: a.ts, b.ts.",
  ],
  decidedChanged: [
    "always",
    activityText.decidedChanged("a.ts (git show 368da00e1234)", {
      checkout: "/work/app",
      inAiTurn: true,
    }),
    "The result of your decision was changed while checks were being fixed: a.ts (git show 368da00e1234). The app found this during or right after a turn of AI. A command behind a name shows the text from before this change; run it in /work/app. Git keeps that text until it cleans up.",
  ],
  editReplaced: [
    "always",
    activityText.editReplaced("a.ts (git show 368da00e1234)", "/work/app"),
    'The app put its saved state back over an edit in the merge folder: a.ts (git show 368da00e1234). It cannot tell whose edit it was. To change a file you decided, use the page ("Fix it here") or let AI fix the check. A command behind a name shows the text that was there; run it in /work/app. Git keeps that text until it cleans up.',
  ],
  commitKept: [
    "always",
    activityText.commitKept(BRANCH, "/work/app"),
    "A commit that only the missing merge folder held is saved on branch keep-08bd351 in /work/app.",
  ],
  changesUnread: [
    "always",
    activityText.changesUnread(),
    "The changes inside the files could not be read, so a file on the list may offer only whole versions. Choose one of them, or discard this merge and start it again to read the changes.",
  ],
  changesLeft: [
    "always",
    activityText.changesLeft(BRANCH),
    "The changes on branch keep-08bd351 were not carried over, because nothing tells them from what the rules did.",
  ],
  unfinishedWork: [
    "always",
    activityText.unfinishedWork(BRANCH, "a.ts, b.ts"),
    "Not carried over, because a file on the list gets its text from its decision: a.ts, b.ts. This changes no decision. The old folder's text of them is on branch keep-08bd351.",
  ],
  carriedOver: [
    "always",
    activityText.carriedOver(BRANCH, 1, "a.ts"),
    "Carried over your and AI's changes in 1 file from branch keep-08bd351: a.ts.",
  ],
  unclearFiles: [
    "always",
    activityText.unclearFiles(BRANCH, "b.ts"),
    "Not carried over, check it: b.ts. The new text differs from the old one, which may hold somebody's edit from while the rules ran. The old text is on branch keep-08bd351.",
  ],
  conflicts: [
    "always",
    activityText.conflicts(BRANCH, "b.ts"),
    "Settle the conflicts in b.ts before you go on. Your version is on branch keep-08bd351.",
  ],
  filesLeft: [
    "always",
    activityText.filesLeft(BRANCH, "b.ts"),
    "Not carried over: b.ts. They are on the list now, or below a file that is in conflict. Your version is on branch keep-08bd351; git show --stat keep-08bd351 lists all of it.",
  ],
  scriptFilesLeft: [
    "always",
    activityText.scriptFilesLeft(BRANCH, "plusplus/seams.json"),
    "Not carried over: plusplus/seams.json. The merge's scripts write them, without the changes made since. Your version is on branch keep-08bd351.",
  ],
  lockfileNeedsRegistry: [
    "always",
    activityText.lockfileNeedsRegistry(BRANCH, "/work/merge"),
    'Could not rebuild pnpm-lock.yaml, because it needs a row of plusplus/seams.json, which was not carried over. Get that file back first, then choose "Rebuild it" for pnpm-lock.yaml: git -C "/work/merge" checkout keep-08bd351 -- plusplus/seams.json',
  ],
  unlistedLockfileNeedsRegistry: [
    "always",
    activityText.unlistedLockfileNeedsRegistry(BRANCH, "/work/merge"),
    'Could not rebuild pnpm-lock.yaml, because it needs a row of plusplus/seams.json, which was not carried over. Get that file back first, then run vp i --lockfile-only and git add pnpm-lock.yaml in the merge folder: git -C "/work/merge" checkout keep-08bd351 -- plusplus/seams.json',
  ],
  branchGone: [
    "always",
    activityText.branchGone(BRANCH, SHA),
    `Nothing was carried over: branch keep-08bd351 is gone or no longer holds commit ${SHA}, which the app saved there.`,
  ],
  folderLeft: [
    "always",
    activityText.folderLeft("/work/app-rebuilding-1"),
    "An old merge folder is still at '/work/app-rebuilding-1'. The app leaves it alone. Delete it when you no longer need it.",
  ],
  aiStopped: [
    "always",
    activityText.aiStopped(),
    "The app stopped AI, which had gone on by itself after a restart. What it did is still in the merge folder. It goes on when you continue the merge.",
  ],
  aiNotStopped: [
    "step",
    activityText.aiNotStopped("The AI thread did not respond."),
    "The app could not stop AI, which went on by itself after a restart, and keeps trying: The AI thread did not respond.",
  ],
  tagMoved: [
    "always",
    activityText.tagMoved("v9.9.0", SHA),
    `The upstream tag v9.9.0 no longer points at ${SHA}.`,
  ],
  landedWithoutMerge: [
    "step",
    activityText.landedWithoutMerge(),
    "Release content landed in the base by squash or rebase; git does not know the release as merged, so this run is not done.",
  ],
  skippedUnread: [
    "always",
    activityText.skippedUnread(),
    "The upstream changes skipped by the outside merge could not be read; the pull request body may not list them.",
  ],
  labelMissing: [
    "step",
    activityText.labelMissing("sync", "gh pr edit 7 -R owner/fork --add-label sync"),
    "The pull request has no sync label. Run: gh pr edit 7 -R owner/fork --add-label sync",
  ],
  descriptionNotUpdated: [
    "step",
    activityText.descriptionNotUpdated("its record markers are missing or changed."),
    "The pull request description was not updated: its record markers are missing or changed.",
  ],
  descriptionOutdated: [
    "step",
    activityText.descriptionOutdated(SHA, 7),
    `origin holds the merge commit ${SHA}, but the description of pull request #7 may still name an older one.`,
  ],
  pullRequestClosed: [
    "step",
    activityText.pullRequestClosed(7),
    "Pull request #7 is closed. Push the new merge commit; after that you can open a new pull request or discard the merge.",
  ],
  foreignPush: [
    "step",
    activityText.foreignPush("sync/upstream-v9.9.0", SHA),
    `origin/sync/upstream-v9.9.0 is at ${SHA}, which this merge did not push.`,
  ],
  foreignMerge: [
    "step",
    activityText.foreignMerge(SHA),
    `Origin has merge commit ${SHA} that this folder does not have. This run will not move the local branch to take it over.`,
  ],
  notLocked: [
    "step",
    activityText.notLocked("Git is busy."),
    "Some decisions could not be locked: Git is busy.",
  ],
  notRebuilt: [
    "step",
    activityText.notRebuilt("pnpm-lock.yaml", "Git is busy."),
    "Could not rebuild pnpm-lock.yaml: Git is busy.",
  ],
  lockfileNotRefreshed: [
    "step",
    activityText.lockfileNotRefreshed("Git is busy."),
    "Could not refresh the lockfile: Git is busy.",
  ],
};

describe("isImportantActivity", () => {
  it.each(Object.entries(LINES))("recognises %s", (_kind, [scope, built, text]) => {
    expect(built).toBe(text);
    expect(isImportantActivity(built)).toBe(scope);
  });

  it("keeps any line that names a branch with saved work", () => {
    expect(isImportantActivity("Look at keep-08bd351-2.")).toBe("always");
    // Written by an earlier version of the app.
    expect(
      isImportantActivity(
        "Unfinished work in files on the list is saved on branch keep-08bd351, because you decide them again: a.ts.",
      ),
    ).toBe("always");
    expect(activityText.carriedOver("keep-08bd351-2", 3, "a.ts, b.ts, c.ts")).toBe(
      "Carried over your and AI's changes in 3 files from branch keep-08bd351-2: a.ts, b.ts, c.ts.",
    );
  });

  it("names no author of a change it found while AI was not working", () => {
    const text = activityText.decidedChanged("a.ts", { checkout: "/work/app", inAiTurn: false });
    expect(text).toContain("while AI was not working, so it cannot tell who made it.");
  });

  it.each([
    `origin/main moved on from ${SHA}, where this merge starts.`,
    "The release is reachable from the base; the merge is finished.",
    "AI updated src/file-1.ts.",
  ])("leaves history alone: %s", (text) => {
    expect(isImportantActivity(text)).toBeNull();
  });
});
