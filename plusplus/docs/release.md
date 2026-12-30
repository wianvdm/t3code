# Release runbook

> For maintainers. Using T3 Code? See [docs/user](../../docs/user/).

This fork publishes its own desktop builds from GitHub Releases. Every release is a manual
`workflow_dispatch` of `.github/workflows/plusplus-release.yml`: no schedule, no tag trigger, and merging
never publishes. Desktop artifacts come from GitHub-hosted runners for Windows x64, Linux x64, and
macOS arm64, and the GitHub Release is the only distribution point. Windows and Linux x64 install
updates from the release feed; macOS arm64 is a manual download, and no other architecture ships
(no macOS Intel, Linux ARM, or Windows ARM build).

The workflow has been switched off on GitHub since 2026-12-21. Enable it before any release:

```powershell
gh workflow list --all -R WianVDM/t3code
gh workflow enable plusplus-release.yml -R WianVDM/t3code
```

## Channels

Stable is the public channel: it is what users install, and the only channel this fork promises fixes
on. Nightly and preview exist because each serves a concrete audience stable cannot. Users who want
the next upstream patch early run nightly; maintainers testing the pipeline, a packaging change, or a
risky branch run preview. Those two audiences are the whole justification. Start from stable, and add
a channel only when someone can name its audience, who supports it, and how a change on it reaches
users.

There is no admin channel, and this fork will not add one. A build only maintainers run is
`channel=preview` or a local build. A fourth feed ordinary users cannot install from would publish
artifacts with no audience, no support promise, and no promotion path, and every client would have to
learn a channel that exists for one person.

| Channel   | Audience                        | Version                        | Release                   | Support                                                         |
| --------- | ------------------------------- | ------------------------------ | ------------------------- | --------------------------------------------------------------- |
| `stable`  | everyone                        | `X.Y.Z-plusplus.N`             | latest, not a prerelease  | supported; a defect is fixed in the next `-plusplus.N` revision |
| `nightly` | users who opt into early builds | `X.Y.Z-nightly.YYYYMMDD.<run>` | prerelease                | best effort on the newest nightly; no backports                 |
| `preview` | maintainers                     | `X.Y.Z-preview.YYYYMMDD.<run>` | prerelease with a warning | none; the release and its tag are deleted when the test ends    |

Support means this repo's maintainers answer for the channel. Stable receives fixes. A broken
nightly is dropped rather than patched, and a fix reaches nightly only if a later nightly picks it
up. Preview receives nothing: a defect found there is fixed forward on the branch or abandoned along
with the release.

`channel` defaults to `preview`, so an accidental dispatch cannot publish a stable release. The
workflow serializes nightlies and previews in one queue and gives stable its own, so a queued stable
dispatch is never dropped.

This is policy, not a status report. It says what the fork intends and promises; it does not assert
that any channel's artifacts currently install or upgrade. Each release verifies that separately, as
[Verifying a release](#verifying-a-release) describes, and a channel is never advertised on the
strength of this page alone.

## Versions

Stable uses the fork's ++ scheme: tag and version `X.Y.Z-plusplus.N`, where `X.Y.Z` is the upstream
base and `N` is the fork's revision on that base. User-facing text renders the display form
`X.Y.Z · ++N`; tags, package versions, and artifact filenames keep the machine-readable form.

Versioning is upstream-relative. The fork never picks a base of its own, so any ++ version names the
upstream release it extends and the fork's whole divergence is one revision number. That keeps a fork
release comparable with the upstream one, and it makes a new base arrive with an upstream sync rather
than a fork-only version bump.

- `N` is the part the fork owns. It increments with each stable release on the same upstream base and
  resets to `.1` when a new upstream base arrives.
- A ++ version is a later release of its base, not a semver prerelease: `v0.1.6-plusplus.2` supersedes
  `v0.1.6-plusplus.1`, and both supersede a plain `v0.1.6`. Release notes resolve their previous tag
  the same way.
- Never reuse or move a published `X.Y.Z-plusplus.N`, even for a broken build. A stable dispatch
  whose tag is already published is rejected. Ship the next revision.
- Nightly and preview build the next patch of the committed base in `apps/desktop/package.json`:
  committed `0.1.5` produces `0.1.6-nightly.<date>.<run>`. A stable dispatch with no `version` input
  ships that same base as `0.1.6-plusplus.1`. Passing `version` picks the base, the ++ revision, and
  the dispatched commit instead.
- Version changes land as ordinary PRs. Nothing in the release workflow writes to `main` or commits a
  bump back, and pushing a tag publishes nothing: the release job creates the tag.
- Nightly and preview `<run>` suffixes come from `run_number`, which restarted at 1 when the pipeline
  moved to `plusplus-release.yml`.

## Promotion

- Stable is where anything users should run ends up, and nothing promotes into it automatically. A
  maintainer dispatches every stable release.
- A nightly promotes by being verified and then dispatched as stable with an empty `version`. That
  ships `X.Y.Z-plusplus.N` of the same base as a new tag, so promotion is a second publication, not a
  renamed nightly. The empty fallback always asks for `.1`; a second stable on one base passes the
  revision explicitly, such as `0.1.6-plusplus.2`.
- A nightly is a candidate, never a release. It is never marked latest and never becomes stable by
  being published.
- Preview never promotes. A change tested there reaches users only by landing on `main`, passing the
  required checks on that commit, and shipping from a stable dispatch.
- Promotion never bypasses a check. Stable requires `Check` and `Agent Context Budget` green on the
  exact commit it builds, so an urgent fix is an ordinary dispatch of that commit, not an override.

## Retention

- **Stable releases are permanent.** Their assets stay attached, and a published tag and version are
  never reused or deleted. A stable release is the only copy of that build, and a broken one is
  superseded by the next revision rather than removed.
- **Nightlies accumulate as prereleases.** Delete old ones by hand once the list gets long, keeping
  the nightly a pending stable promotion will build and any nightly a stable release's notes name.
- **Previews are deleted with their tags** when the test ends. Nothing is retained for a build end
  users never receive.
- **Retention covers GitHub Releases only.** Every channel publishes there, and this fork runs no
  package registry or mirror that would hold a second copy.

## What a run does

`.github/workflows/plusplus-release.yml` builds one commit and publishes it:

1. **Resolve release commit.** Stable and nightly must be dispatched from `main`; preview may use any
   branch. Nightly and preview build the dispatched commit. So does a stable dispatch with an
   explicit `version`: it builds the dispatched default-branch commit and needs no nightly. A stable
   dispatch with an empty `version` falls back to the commit of the latest published nightly, which
   must be contained in the default branch.
2. **Preflight.** Resolves the version, tag, release name, prerelease and latest flags, and the
   previous tag in the same channel. A stable `version` that is not `X.Y.Z-plusplus.N`, or whose tag
   is already published, fails here. The Clerk and relay values baked into clients are read from the
   public, checked-in `.env.example`; no credential is involved.
3. **Build JS bundle.** Builds the server bundle, web client, and Electron main once, aligns the
   workspace package versions to the release version, and stamps the telemetry channel. Every
   platform job packages this artifact instead of rebuilding it.
4. **Desktop targets.** `desktop_linux_x64` and `desktop_win_x64` call
   `.github/workflows/plusplus-release-desktop.yml` on `ubuntu-24.04`; `desktop_mac_arm64` calls it on
   `macos-26`. Each job builds its own CLI archive and smoke-tests it, then packages the app. The
   Linux job packages the AppImage and the `.deb` together. The Windows job embeds the Linux CLI
   archive as its WSL runtime and a `windows-2025` verify job runs the packaged natives, the CLI
   archive, and the resource monitor. The macOS job mounts its DMG for the same launch check and
   publishes the unsigned DMG plus the darwin arm64 CLI archive.
5. **Required checks.** Stable and nightly run a verification job that requires the aggregate `Check`
   workflow and `Agent Context Budget` to pass on the exact commit being built; a red or missing
   check means nothing publishes. Preview skips that verification: it builds any branch with no CI
   gate, and a failed required check cannot block a preview, only a stable or nightly dispatch.
6. **Publish GitHub Release.** Writes `SHA256SUMS` from the archives it uploads, refuses updater
   metadata on preview releases, drops any macOS updater files (`*-mac.yml`, the updater app zip,
   the DMG blockmap) that no install is meant to follow, requires the channel's Windows and Linux
   updater manifests, renames the per-arch Windows one back into `latest.yml` or `nightly.yml`, and
   attaches every asset. A prerelease stays a draft until all assets are attached.
7. **Check the update feed.** Nightly only: repoints the `update-feed` release at the newest nightly
   (see [Update feed](#update-feed)).

The release workflow builds no test matrix of its own; on stable and nightly the required checks are
the gate. Dispatch a stable or nightly only once they are green on the commit you intend to ship.
Preview runs no required-check verification and does not wait on them.

Assets per release:

- `T3-Code-<version>-x64.AppImage` and `T3-Code-<version>-x64.deb` (Linux),
  `T3-Code-<version>-x64.exe` (Windows), and `T3-Code-<version>-arm64.dmg` (macOS arm64, manual
  download only).
- `t3-<version>-linux-x64.tar.gz`, `t3-<version>-win32-x64.zip`, and
  `t3-<version>-darwin-arm64.tar.gz`, the self-contained CLI archives.
- `SHA256SUMS`, written from the uploaded bytes. Installers, `t3 update`, the background service, and
  SSH environments verify an archive against it before unpacking.
- Stable and nightly also carry `*.blockmap` files and the electron-builder updater manifests.
  Preview carries none: its desktop builds have no publish config, and the release job fails rather
  than upload a feed a stable or nightly install could follow. No channel carries a macOS manifest:
  unsigned mac builds ship no publish config, so electron-builder writes no feed for them, and the
  release job drops any mac updater file that shows up. Nothing on a release can offer a macOS
  update.

Desktop updates read the GitHub Release directly (`apps/desktop/src/updates/DesktopUpdates.ts`): a
`X.Y.Z-plusplus.N` build follows the `latest` manifest, a nightly build the `nightly` one. A client
can therefore see a new version before anything else points at it, so every release must attach its
CLI archives in the same run. The `release` job does that; there is no separate publish step to
order around it. Unsigned macOS builds get no publish config, so the package holds no feed and its
updater checks are disabled: nothing to read, no failed check, no version offered. A macOS user
updates by downloading the newer `.dmg` or CLI archive.

## Stable release

1. Decide what ships. An empty `version` promotes the latest published nightly, so verify that
   nightly first: run it, exercise the areas it changes, and check its assets and checksums. An
   explicit `X.Y.Z-plusplus.N` ships the dispatched `main` commit instead and needs no nightly; check
   that commit yourself, since nothing has run it as a release yet.
2. Dispatch **++ Release** from `main` with `channel=stable`. Leave `version` empty to ship
   `-plusplus.1` of the base the nightly previewed. Pass the full version, such as
   `0.1.6-plusplus.2`, to pick the commit and revision yourself: an urgent fix on `main`, a base no
   nightly covers, or a re-release after a bad build. The empty fallback always asks for `.1`, so a
   second stable release on the same base needs the explicit revision.
3. Read the **Resolve release commit** notice. With an empty `version` it names the nightly tag and
   commit; confirm they are the ones you verified, since a newer nightly published in between is
   built instead. With an explicit `version` it names the dispatched commit.
4. Confirm the aggregate `Check` and `Agent Context Budget` runs are green on that exact commit (the
   workflow's own verification job also enforces this for stable and nightly).
5. Watch preflight, the bundle, all three desktop jobs, and the release job. A failed target means no
   release: the release job needs all three. It then waits for approval on the protected `release`
   environment (previews use the unprotected `preview` environment); approve it to publish.
6. Check the published release: not a prerelease, marked latest, named `T3 Code ++ vX.Y.Z-plusplus.N`,
   with all three installers plus the `.deb`, all three CLI archives, `SHA256SUMS`, `latest.yml`, and
   no `*-mac.yml`.
7. Smoke test the release itself: install it, open a thread, and confirm the previous ++ version is
   offered the update and installs. On macOS, mount the DMG, open the app past Gatekeeper, and
   confirm no version is offered; the DMG is the update path there. Confirm `sha256sum -c
   SHA256SUMS` passes for a CLI archive.

A stable dispatch is a real publication the moment the release job finishes. Current ++ desktop
releases are unsigned; nothing about signing blocks or delays publication.

## Nightly release

Dispatch **++ Release** from `main` with `channel=nightly`, when you want one. Nothing publishes nightly
on a timer, and a skipped night leaves no queue to clear. Publication requires the aggregate `Check`
and `Agent Context Budget` runs to be green on the dispatched commit. The release job then waits for
approval on the protected `release` environment; approve it to publish, or reject it to keep the run
a dry run.

- The version is the next patch of the committed base: committed `0.1.5` gives
  `0.1.6-nightly.<date>.<run>`.
- The release is always a prerelease, never marked latest, and its notes compare to the previous
  nightly.
- It carries the `nightly` updater feed and blockmaps, so users who opted into nightly desktop builds
  receive it.
- It commits nothing back to `main`. Retention for nightlies is in [Retention](#retention).

## Update feed

A nightly install finds the newest nightly in `releases.atom`, which lists the 10 newest git tags of
any kind, and takes its first nightly. Preview and stable tags can sort above it, so ++ builds also
read `releases/download/update-feed/nightly.json`, which names the newest nightly, and take the newer
of the two. The `update-feed` prerelease holds that file and is never marked latest. Never delete it.

Every nightly dispatch ends with **Check the update feed**, which rewrites a missing or outdated
pointer and fails when the first nightly in the feed is not the newest one. The release is already
public by then; the failure means installs that read only the feed cannot reach it. Delete the
preview tags nothing needs with `git push origin :refs/tags/<tag>`.

To pull a bad nightly, delete its release and tag, then run
`gh release delete-asset update-feed nightly.json`. Installs fall back to the feed until the next
nightly rewrites the pointer.

## Preview release

Preview is the maintainers' test train. It runs the whole pipeline (bundle, all three desktop jobs,
CLI archives, checksums, release publication) for a commit end users must never receive. Use it for a
risky branch, a packaging change, or a change to the release workflow itself.

1. Dispatch **++ Release** with `channel=preview` (the default) and select that branch. Preview does
   not run the required-check verification at all: it builds the branch with no CI gate, so a red or
   missing `Check` or `Agent Context Budget` run never blocks it (or is never waited on). Stable and
   nightly, by contrast, require those checks green on the dispatched commit.
2. Confirm the release starts as a draft prerelease named as a maintainer test build, with the
   warning body replacing generated notes.
3. Confirm it carries no `.yml` or `.blockmap` assets. Their absence is what keeps stable and nightly
   installs from ever being offered it.
4. Install the artifacts by hand and check what the change touches. Ways onto a preview are the
   release download, `T3CODE_CHANNEL=preview` with the install scripts, and
   `t3 update --channel preview`, which asks for confirmation unless the running build is already a
   preview.
5. Delete the release and its tag when you are done. Preview builds receive no fixes and are not
   supported.

Rerunning a preview for the same commit is fine and produces a new version. Prefer it over republishing
anything a user may already have installed.

## Verifying a release

- **Checksums.** `sha256sum -c SHA256SUMS` in a directory holding a CLI archive. A mismatch means the
  upload is incomplete or wrong; do not hand out the archive.
- **Desktop launch.** The Linux job opens the packaged AppImage under Xvfb against a seeded database
  and opens a thread; the macOS job mounts its DMG with `hdiutil` and runs the same check against
  `Contents/MacOS/<CFBundleExecutable>`. The database fixture in `scripts/fixtures/desktop-launch` is
  an old snapshot on purpose: the packaged server must migrate it forward, as it does for upgrading
  users. Do not regenerate it on schema changes.
- **Update path.** Install the previous release of the same channel, then confirm the new one is
  offered, downloads, and installs. For a release with migrations, confirm the app opens the existing
  database rather than starting empty. macOS arm64 updater checks are disabled and there is no feed
  to exercise; verify the download path below instead.
- **macOS manual download.** Take the DMG from the release page rather than the runner, mount it, and
  open the app: it is unsigned and unnotarized, so macOS gates the first open behind Gatekeeper
  (right-click, **Open**) and gates each replacement the same way. Confirm the DMG holds an arm64 app,
  that it opens and starts a thread, and that no update is offered because the updater is disabled
  in the unsigned build. Then unpack `t3-<version>-darwin-arm64.tar.gz`, check it against
  `SHA256SUMS`, clear the quarantine attribute macOS puts on a downloaded binary, and run
  `t3 --version`.
- **CLI archive.** The workflow extracts and runs each archive on its build runner, or on the
  Windows verify runner, so the darwin archive is smoke-tested on `macos-26`. If it fails there,
  nothing publishes.
- **Release-only steps.** CI's Release Smoke job exercises the version alignment, nightly and
  preview metadata, and checksum steps (`scripts/release-smoke.ts`) without publishing.

## Updating from upstream

Upstream stable is this fork's base. A sync is the one path where the fork deliberately takes a
merge commit instead of a squash, and the only work that should ride along is the merge itself:
land local fixes separately so the next sync stays clean. The nightly dry run below rehearses each
release; the runbook after it performs the real sync.

### Rehearsing a sync with the dry run

The **Upstream Sync Dry Run** workflow answers "would the resolver take today's upstream release to
a tree that passes our checks, and where does it stop?" without touching anything. It runs on a schedule each morning and
can be dispatched by hand from the default branch.

- **Scheduled** runs pick the greatest strict stable upstream tag (`vX.Y.Z`) themselves.
- **Manual** runs take one `tag`: either a strict `vX.Y.Z` or a nightly
  `vX.Y.Z-nightly.YYYYMMDD.N` with a valid calendar date. Branches, SHAs, other prereleases,
  `latest`, and anything option-like are rejected. A manual tag never falls back to the newest.

The merge job fetches the fork base and the tag into a disposable `refs/upstream-sync/` ref and
runs the resolver on a detached HEAD with hooks disabled, in report-only mode. It never creates a
branch, moves a tag, pushes, opens a PR, or holds a secret or write token. With no stops, the
resolved tree is replayed from scratch and verified twice: `check:changed` against the base on
Linux, and the full eight-package Windows distribution lane. The lanes are independent, so one
failing cannot hide the other. With stops, the report lists them and `Verify merge` is skipped.

Read the result from the run's job summary and the `upstream-sync-dry-run-final` artifact. The
report names the outcome, then an `## ++ impact` section grouped by ++ feature (`plusplus/seams.json`,
rules in `plusplus/ARCHITECTURE.md`). Each seam shows whether upstream changed its anchored region
and how the resolver handled it, with upstream's diff of the region. Every upstream-touched path is
listed with the rule that took it, and every stop with its reason. The run is report-only: every
outcome except **error** concludes green, so read the outcome rather than the run's colour:

- **already integrated** and **passed** need nothing until you choose to sync.
- **conflict** lists the stops the resolver could not decide. Recover with the real flow below.
- **merge verification failed** means the resolver had no stops but the tree broke an integrity
  check; treat it like a stop.
- A **clean** or **passed** run can still carry a **Seam registry refresh** section: an anchor no
  longer resolves or a fork delta has no registry entry. The lanes still run. The real sync's
  `verify` refuses until the registry is fixed.
- **verification failed** means the merged tree failed the Linux or Windows checks.
- **error** is an infrastructure failure, a missing report, a cancelled lane, a registry that
  cannot be read, or an unexpected state. Reporting fails closed: any of these outranks a passing
  sibling lane.

A dry run is reconnaissance, not the sync. It changes no ref, so it cannot land upstream code. Its
`upstream-sync-dry-run-report` artifact is also what the protected sync PR's hotspot report is
built from, so keep the schedule running while a sync is planned. The report carries a
`schemaVersion` (4 today, the rates and signals) and the hotspot check rejects any other, so after a
schema change run a fresh dry run on `main` before opening a sync PR. The **Upstream Sync PR**
workflow that posts the hotspot report never starts at the moment (`startup_failure`), so no report
comes.

### Measuring syncs against history

`scripts/upstream-replay.ts` replays each sync in `plusplus/sync-history.json` that records its refs and
counts where a three-way merge would stop. It reads git history only, so it needs a full clone
(`git fetch --unshallow`) and no network once the clone is complete.

```sh
node scripts/upstream-replay.ts baseline          # text tables
node scripts/upstream-replay.ts baseline --json   # same figures as JSON
```

For each sync the base is `previousUpstreamRef`, theirs is `upstreamRef`, and ours is the fork parent of the
merge commit whose second parent is `upstreamRef`. A unit is a path both sides changed. Each unit
runs a ladder: git-like (touching hunks conflict), zero-fuzz diff3 (only intersecting hunks
conflict), then token (the same rule on token diffs). The output also lists the seamed units that
still conflict at the token rung, with their hunks. `misses` counts recorded conflicts the git-like rung
failed to flag; it should stay 0. Under the `recorded on units X of Y` line, each
`not a unit:` row names a recorded path that was not a unit.

`node scripts/upstream-replay.ts resolver` runs the same resolver over each recorded sync and
checks that every seamed unit gets a seam outcome and the same stops a direct replay gives.

Run `baseline` before and after a resolver change and quote both in the PR.

On v0.1.16, conflicts or stops hit 119 of 192 units, leaving 73 (38.0%) resolved by rule against
#157's projected 92 to 95%. They hit 131 of 4,330 upstream events, leaving 4,199 (97.0%) resolved
by rule against the projected 95 to 99%; the per-sync rate was 1 hit on 1 sync. The 100 stops
exceeded the projected 10 to 18: ① 17 anchor losses, ② 46 genuine overlaps, ③ 35 with no ops to
replay, and ④ 2 gate failures.

### Sync runbook

#### Before the first real merge

1. Merge `epic/upstream-merge-flow` into `main` and wait for green CI there. Without it seven test
   files fail on Windows in the merge folder, which holds only `main` and the upstream release.
2. Install or start a build made from that `main`.
3. In **Settings → About**, click **Check now**. Then click the sidebar's **vX.Y.Z is out** button and
   **Start merge**.

Leave the computer alone during the checks, 15 to 25 minutes on a 16 GB Windows machine. A new
upstream release can bring new tests that fail on Windows; fix those in the merge folder.

#### App flow

A new stable upstream release appears on the sidebar's **vX.Y.Z is out** button. Its panel and
**Settings → About** show the offer and the release check. Confirm the strict tag against the newest
dry-run report, then click **Start merge** to open the merge page. The server works in its own
worktree on `sync/upstream-<tag>`, so your checkout stays untouched.

Before Start, the app fetches the base and tag and tries the merge without writing a branch. Missing
shared history and an old merge folder block the start: **Get the missing history** repairs the
history, and **Remove the old folder** clears the leftover folder after confirmation when it holds
real files. A merge begun before this version cannot continue in the app; it appears only as the old
merge folder. While its merge is pending, continue in that folder from step 2 of the manual fallback.
Never run `prepare` there: it drops the resolver record, then refuses the pending merge. Once the merge
is committed, go on from step 4. Removing the folder also deletes its branch and any merge work you
have not committed; before you confirm, the app names the files and every commit that exists only
there. Tool and app-version blockers offer another release check. Start refuses when the base
branch moved since the check, and checks the release again.

The page follows seven steps:

1. **Rules** checks the upstream-touched files and applies the fork edits that the registry can replay.
2. **Your decisions** lets you settle each remaining item yourself or leave it for AI. Choices lock
   when you hand work over or continue to the checks.
3. **AI** settles only the items handed to it, in one thread. It can ask a question or ask to reopen
   a locked choice; this step is skipped when nothing needs AI.
4. **Checks** runs the local gates and tests. Fix failures on the page, in the merge folder, or by
   asking AI; **Run the checks again** is offered after every failed pass. **Merge state** names files
   that only upstream changed and that lack upstream's version. Your own edits never stop the step;
   more than 50 files still as they were before the merge do. Once every check passes, create the
   local merge commit.
5. **Merged locally** shows the commit and its fork and upstream parents. **Continue to push and PR**
   opens the shipping step without changing a remote.
6. **Push and PR** has separate **Push the branch** and **Open the pull request** actions. The app
   applies the `upstream-sync` label when it opens the PR, then reads CI from GitHub.
7. **Merge into main** becomes available only after `Check`, `Agent context budget`, and `Fork
   Boundaries` pass. Your click creates a merge commit, never a squash, and the app reads
   `origin/main` to confirm the result.

Push, open the pull request, and merge into main are three separate user clicks. They are never
automatic and no MCP tool performs them. An agent with a shell and your login still can, with `git`,
`gh` or the web app's own commands. Tagging and releasing stay outside the app.

A stopped step shows the tool's own error and offers **Try again** when it can continue safely or
**Rebuild the merge** when the folder must be recreated. Rebuilding reapplies every saved choice,
saves the old folder on a local `keep-<sha>` branch and carries your edits over, but no file that fell
back to its state before the merge. Rebuild and Close delete what `.gitignore` names, such as
`.env.local`, and stop for files that only your own git ignore rules hide. After an app restart,
**Continue this merge** resumes saved state, and the app stops AI until then; shipping reads origin
and GitHub again before continuing.

**Discard** asks for confirmation, stops work, and removes the merge folder and branch. It is
available until the branch is pushed, and again if the PR closes unmerged. After a push, clean up the
remote branch or PR on GitHub instead. **Close this merge** retires a finished or discarded run;
closing a merged run also removes its folder and branch and archives any AI thread.

MCP exposes `t3_upstream_sync_start`, `t3_upstream_sync_current`, `t3_upstream_sync_status`,
`t3_upstream_sync_item`, `t3_upstream_sync_resolved`, and `t3_upstream_sync_ask`. No agent tool can
discard a run, create the local commit, push, open the pull request, or merge into main.

#### Manual fallback

Use the script when the app flow is unavailable or you prefer the terminal. Work through the phases
in order. Each phase refuses to run when the state the previous phase owes it is missing. Never run
`git fetch --depth` in a clone someone works in: a cut history makes git refuse the merge
([why](development.md#merging-pull-requests)).

##### 1. Prepare

- Inspect the newest dry-run report and confirm the strict tag (`vX.Y.Z`) you intend to sync.
- Review upstream's `release.yml` and `release-desktop.yml` changes since the last sync and port what
  applies into the ++ release workflows.
- Use a dedicated worktree on a detached or throwaway checkout of `origin/main`, never the checkout
  you develop in. The script requires a clean working tree and an `origin` remote of
  `WianVDM/t3code`, and fails otherwise. No `upstream` remote is needed: tags are read from
  `UPSTREAM_URL` (`https://github.com/pingdotgg/t3code.git`) in `scripts/upstream-sync.ts`.
- Run:

  ```sh
  node scripts/upstream-sync.ts prepare --tag vX.Y.Z
  ```

  This creates `sync/upstream-vX.Y.Z` from `origin/main`, fetches the tag from `UPSTREAM_URL` into
  the namespaced `refs/upstream-sync/vX.Y.Z` ref, stages the merge without committing, and resolves every
  upstream-touched path by rule. It stops only where no rule decides: ① ② a seam cannot replay,
  ③ unregistered fork changes, ④ an unsafe generated or renamed file. Flags ⑤ (add/add rename) and
  ⑥ (sibling source changed) ask for review but do not stop. The dry-run report prints three
  conflict-or-stop rates (per upstream-touched file, per upstream event, per sync), the halts that
  hit ++-owned files, and the ⑤ convergence and ⑥ drift signals, with a legend of the definitions;
  `verify` records the same per tag in `plusplus/sync-stats.json`. Add `--events jsonl` for one JSON
  event per line. The namespace exists so
  an upstream release can never clobber a same-named fork tag: every fetch runs `--no-tags`, and
  upstream tags must never be fetched into `refs/tags/`.

##### 2. Resolve stops

- Take the stopped paths from the `prepare` output, and use the dry-run report's
  `## ++ impact` section to decide each path. For a seam whose region changed, take upstream and
  re-apply the hook, or drop the ++ change when upstream now does the same. Stage each fixed path.
- Run `node scripts/upstream-sync.ts resolve --tag vX.Y.Z`. It re-runs the resolver on the
  in-progress merge for paths still stopped and never touches a path you staged. Repeat until no
  stops remain.
- A stop git merged clean is left unmerged with git's merged text and no markers. Review it
  against upstream's diff (`git diff <merge-base> <tag> -- <path>`) before staging, since staging
  it as-is keeps whatever git merged.
- The merge commit carries stop resolution only: no unrelated fixes, no scratch files.
- `git rerere` is optional and local. It is uncommitted, unavailable to a fresh CI runner, can
  replay stale resolution text onto changed content, and linked worktrees may share its cache.
  Inspect every rerere replay as if you wrote it, then rerun the semantic checks below.

##### 3. Verify and finish

```sh
node scripts/upstream-sync.ts verify --tag vX.Y.Z
UPSTREAM_SYNC_FINISH_TAG=vX.Y.Z vp run check:changed HEAD
node scripts/upstream-sync.ts finish --tag vX.Y.Z
```

- `verify` expects exactly one `MERGE_HEAD` entry equal to the namespaced tag commit, no unmerged
  paths, no unstaged tracked edits, no untracked files, no added conflict markers, and a clean
  `git diff --check` against the upstream side. It first stages a registry refresh into the merge
  (`plusplus/seams.json` gets the new `upstreamRef`, fingerprints and deltas; `plusplus/sync-history.json`
  gets one entry) and refuses while any seam anchor is `missing` or `ambiguous` or a fork delta has
  no registry entry. It records the verified state.
- `finish` re-runs the same verification (the refresh is idempotent), refuses any drift from the
  verified record (moved HEAD, changed `MERGE_HEAD`, restaged tree), commits, and then asserts the
  new commit has exactly two parents (verified HEAD first, tag commit second) and the verified tree.
- A clean merge, or a rerere replay, is not semantic verification. Add focused behavior tests for
  the fork behavior the merge touches, and run the release-note, persistence, and desktop checks
  the change affects. By hand, `check:changed HEAD` (with the tag set, so the fork-boundaries step accepts
  the merge) covers the fast lane. The app runs its Checks step before making the local merge commit,
  and CI validates the pushed pull request.

##### 4. The sync PR

- Push `sync/upstream-vX.Y.Z` and open a PR to `main` referencing the accepted sync issue.
- The app applies the protected `upstream-sync` label when it opens the PR. For a manually opened PR,
  a maintainer applies it during triage. The issue form cannot self-apply it. An invalid claim forces
  full CI and fails `Check`; it can never suppress work.
- With a verified designation, CI runs the full pipeline including the Windows lane, and the `Upstream
  Sync Merge` job re-validates the exact two-parent merge identity against the payload.
- The **Upstream Sync PR** workflow should undo unauthorized label changes and post one hotspot report
  from the newest matching dry-run artifact. It never starts at the moment (`startup_failure`), so
  neither happens.
- When upstream grows the measured agent context, `Agent context budget` fails until a maintainer
  adds the `agent-context-increase` label; check the growth comes from upstream before adding it.
- Require the full `Check`, the Windows lane, and `Agent context budget` green before merging. With
  no hotspot report, read the stops and any **Seam registry refresh** section of the newest dry-run
  report instead.

#### 5. Merge

- **Create a merge commit.** Never squash or rebase a sync PR. This is the explicit exception to
  the fork's ordinary squash rule: the two-parent ancestry is what merge validation, future merge
  bases, and the dry run's already-integrated check all depend on.
- After merging, confirm the upstream tag commit is an ancestor of `main`
  (`git merge-base --is-ancestor <tag-commit> origin/main`) and that the merge commit on `main`
  still has exactly the expected two parents.
- Re-check that nothing upstream-only now runs on the fork, per the post-sync workflow re-check in
  [the ++ guide](../GUIDE.md#upstream-syncs-and-releases).

#### 6. Release

- Confirm `apps/desktop/package.json` names the upstream base you intend to release; a version
  change is an ordinary PR.
- Confirm `Check` and `Agent context budget` are green on that exact `main` commit.
- Enable the release workflow ([above](#release-runbook)).
- Dispatch a nightly on the new base and verify it, then dispatch stable with an empty `version`
  (ships `-plusplus.1` on the new base) or an explicit `X.Y.Z-plusplus.N`. The Release workflow
  owns tag creation.
- The legacy `next-tag` command and its `vX.Y.Z-fork.N` tags are not the source of current
  `X.Y.Z-plusplus.N` versions. Do not use them for releases.

## Required credentials

None. Current ++ desktop releases are unsigned: the Windows installer and CLI archive carry no
code signature, so Windows shows SmartScreen warnings on install, the Linux AppImage never carried
one, and the macOS DMG and CLI binary are neither signed nor notarized, so Gatekeeper makes the user
confirm past it on first open and again after each replacement. The release workflow needs no
signing secrets, paid certificates, or service accounts. Release publication uses the repository's
automatic workflow token (`GITHUB_TOKEN`), and the relay and Clerk values baked into clients are
public values in `.env.example`.

## Windows packaging invariants

Windows packages the bundled server and only its runtime-external dependency closure in
`resources/server.asar`. Native modules and helper executables declared unpacked in that archive must
exist at the matching paths under `resources/server.asar.unpacked`. The Windows backend reads the
archive in place through Electron.

The packaged app also ships `resources/wsl-runtime.tar.gz` with its SHA-256 sidecar: the
`t3-<version>-linux-x64.tar.gz` archive from the Linux desktop job, copied in verbatim so WSL runs the
exact bytes a Linux user downloads. WSL verifies and extracts it into
`~/.t3/wsl-runtime/sha256-<archive-digest>` inside the selected distro and reuses it for later
launches of the same update.

`scripts/build-desktop-artifact.ts` rejects a Windows package when any of these break:

- `resources/server.asar` is absent or lacks the server entry.
- A file marked unpacked in the ASAR header is missing from `resources/server.asar.unpacked`.
- The packaged primary cannot load the fff native library through its `.unpacked` sibling.
- The extracted sidecar cannot load the server entry with plain Node.
- `--wsl-runtime` was passed but the archive or its SHA-256 sidecar is missing, or the sidecar digest
  does not match the emitted archive.
- The WSL archive is not a Linux CLI release archive: it must unpack to one `t3-<version>-linux-x64`
  directory holding `t3`, `client/`, and `node_modules/`, and must not carry a loose `bin.mjs`.
- The external resource monitor is absent.
- The unpacked application contains more than 80 files.

Keep JavaScript and package metadata inside `app.asar` and unpack only native libraries and helper
executables. Avoid enabling whole-package smart unpacking: each loose file adds work to NSIS
installation and counts against the payload limit. NSIS differential packaging stays enabled, so a
sidecar layout change costs one larger download and later releases keep small blockmap diffs.

## Troubleshooting

- **`No published nightly found. Stable releases build the latest nightly commit.`** The stable
  dispatch had no `version` input, so it needs a nightly to promote. Dispatch a nightly and let it
  publish, or pass an explicit `X.Y.Z-plusplus.N` to build the dispatched commit instead.
- **`stable releases must be dispatched from main; selected ...`** Re-dispatch from `main`. Use
  `channel=preview` for a branch build.
- **`Invalid release version ... (expected X.Y.Z-plusplus.N)`** The `version` input allows only an
  upstream base plus a ++ revision. A bare `X.Y.Z` and other suffixes are rejected.
- **A stable version's tag already exists** A published release owns its tag and version. Bump the ++
  revision; do not delete the release or move the tag to force the old version through.
- **`Preview releases must not carry updater metadata`** The packaging step emitted a feed for a
  preview version. Fix the publish-config condition; do not drop the guard.
- **`Missing updater manifest release-assets/...`** A desktop job succeeded without emitting its
  channel's feed. Publishing would strand that platform's installs; fix the publish config.
- **`The first nightly in releases.atom is not ...`** See [Update feed](#update-feed).
- **Windows verify job fails** The packaged natives, CLI archive, or resource monitor would not run
  for users. Treat the build as broken and fix it before publishing again.
- **Linux AppImage launch check fails** The shipped backend or bundle cannot start. The database
  fixture must migrate forward; do not work around a failure by regenerating it.
- **macOS launch check fails** The DMG would not mount, or the app inside could not start after
  mounting. Treat the build as broken; macOS users would get a download that never opens.
- **A `*-mac.yml` reaches a release** Unsigned macOS builds emit no updater metadata, so a mac
  manifest on a release means a publish config leaked into the build or the "Drop macOS updater
  metadata" step missed it. Fix the source of it; a mac feed advertises an update path no build is
  verified to follow.

## Recovery

- **A job failed before publication.** Rerun the failed jobs; nothing is public yet and the tag does
  not exist. Once a release is published, its version is spent.
- **The GitHub Release is public and wrong.** Users may already have updated, so unpublishing does not
  undo it. Ship the next `-plusplus.N` revision on the same base, or a new base, with the fix. The
  published tag stays rejected for future dispatches, so deleting the release buys nothing.
- **An update feed points at a bad version.** Publish a newer version rather than editing or deleting
  the older release assets: clients compare versions, and a missing asset breaks the update instead of
  skipping it.
- **A preview leaked into the wrong channel.** Check for `.yml` and `.blockmap` assets on the preview
  release. Their presence is the bug; the release job's guard is what prevents a repeat.
- **A nightly is bad.** Stop promoting it. Nothing was marked latest, so stable users were never
  offered it; publish the next nightly and let that one be the candidate.
