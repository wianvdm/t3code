# Test an upstream merge

This guide tests `epic/upstream-merge-flow` in disposable clones. The local rehearsal merges v0.1.17;
the optional shipping rehearsal uses v0.1.16. Never start v0.1.18.

## What this can change

The merge works only under the test folder. It does not use your daily checkout or the installed
app's state. In the local rehearsal, git redirects keep pushes on this machine. Stop at **Merged
locally**: **Open the pull request** and **Merge into main** still contact the real fork on GitHub.

The optional shipping section deliberately writes to `WianVDM/t3code`. Keep it separate from the
local rehearsal.

An agent's app tools cannot discard, commit, push, open the pull request or merge. An agent with a
shell and your login can still run `git` or `gh`. Read its commands and keep it out of your daily
checkout and live install.

The UI needs a `plusplus` or `fork` build or a dev server. It is absent from the public web build.

## Set up

You need git, the fork's development tools, and a subscription model for AI. Checks need about 6 GB
of free memory.

Use a **normal PowerShell window**, not T3 Code's terminal, which can inherit `T3CODE_*` settings.
To clear them in the current window:

```powershell
Get-ChildItem Env:T3CODE_* | ForEach-Object { Remove-Item "Env:$($_.Name)" }
```

Choose a new folder outside your daily checkout and `.t3`. This is the only path to edit:

```powershell
$Work = (Join-Path $env:USERPROFILE "t3-upstream-merge-rehearsal").Replace("\", "/")
```

Clone the epic branch instead of adding a worktree to your real repository. A separate clone leaves
that repository's worktree list untouched. Install its dependencies, usually 6 to 13 minutes:

```powershell
git clone --no-tags --branch epic/upstream-merge-flow https://github.com/WianVDM/t3code.git "$Work/epic"
Set-Location "$Work/epic"
vp i
```

Make the local source, a bare remote at the fork commit before v0.1.17, and the test clone. These
clones must be full:

```powershell
git clone --no-tags https://github.com/WianVDM/t3code.git "$Work/source"
git init --bare -b main "$Work/origin.git"
git -C "$Work/source" push "$Work/origin.git" fe020b7d9c04b7dc1ceffb1fdad4b8e34c6a2ee1:refs/heads/main
git clone "$Work/origin.git" "$Work/clone"
git -C "$Work/clone" remote set-url origin https://github.com/WianVDM/t3code.git
```

Keep the real URL so the app recognises the fork, but redirect every spelling to the bare repository
before any push:

```powershell
git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" https://github.com/WianVDM/t3code.git
git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" https://github.com/WianVDM/t3code
git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" ssh://git@github.com/WianVDM/t3code.git
git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" ssh://git@github.com/WianVDM/t3code
git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" git@github.com:WianVDM/t3code.git
git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" git@github.com:WianVDM/t3code
```

Prove the redirect:

```powershell
git -C "$Work/clone" push --dry-run origin HEAD:refs/heads/probe
```

It must print `To <your-test-folder>/origin.git`, not GitHub, and create no branch. Otherwise stop.

## Start

From `$Work/epic`, start with all three flags. Never omit
`--no-auto-bootstrap-project-from-cwd`: otherwise the server adds its own folder as a project and
could operate on the wrong repository.

```powershell
$env:T3CODE_DESKTOP_VARIANT = "plusplus"
$env:T3CODE_UPSTREAM_MERGE_TAG = "v0.1.17"
vp run dev --home-dir "$Work/home" --no-seed --no-auto-bootstrap-project-from-cwd
```

On macOS or Linux:

```sh
T3CODE_DESKTOP_VARIANT=plusplus T3CODE_UPSTREAM_MERGE_TAG=v0.1.17 vp run dev --home-dir "$Work/home" --no-seed --no-auto-bootstrap-project-from-cwd
```

Open the full `pairingUrl:` link printed by the dev server. If it expires, mint another from
`$Work/epic` while that server runs:

```powershell
node apps/server/src/bin.ts pair --base-dir "$Work/home"
```

Before using merge controls, open **Settings → Projects**, add `$Work/clone`, and confirm it is the
only project. **Settings → About** also shows the upstream release. The first release check takes
about half a minute and tries the merge without creating a branch.

## Walk to a local merge

Use a fresh merge; runs saved by older epic builds lack newer marks.

Try **Not now**, then reload: a quiet **Upstream** entry remains. **Skip this release** hides the
offer; **Show it again** under **Settings → About** restores it.

### 1. Rules

- **Click:** `v0.1.17 is out`, then **Start merge**.
- **See:** **Rules: checking files** and saved progress. Starting does not change `main`.

### 2. Your decisions

- **Click:** decide at least one item yourself and leave another for AI. Use **Continue to checks**
  when everything is decided, or review the handoff and click `Hand {left} items to AI`.
- **See:** **Your decisions**, the **Side by side**, **In place** and **One at a time** views, and
  matching counts. Choices lock at handoff or before checks. Dropped upstream changes are listed.

### 3. AI

Skipped if AI receives nothing.

- **Click:** hand over the remaining items; optionally open **Open AI thread**.
- **See:** **AI: working on the rest**, with your locked choices unchanged. **Let AI continue**
  resumes an interrupted turn; **Decide the rest yourself** takes back unfinished items.

### 4. Checks

- **Click:** **Run the checks**, then **Finish the merge locally** after they pass.
- **See:** every failure from one pass together, then **All checks pass**. Work stays in the merge
  folder.

### 5. Merged locally

- **Click:** nothing that ships in this rehearsal.
- **See:** **Merged locally**, with fork parent `fe020b7d9c04b7dc1ceffb1fdad4b8e34c6a2ee1` and
  upstream parent `7d83e0cad934e53da313b1e4e410695d9706669d`.

Compare with the known hand-made merge `55fc5abc7e`:

```powershell
git -C "$Work/source" fetch "$Work/clone" sync/upstream-v0.1.17
git -C "$Work/source" diff 55fc5abc7e FETCH_HEAD
```

Your decisions should explain every difference. Record old-tree check failures and compare them with
the known result; never weaken a check.

## Things worth breaking

Use a fresh run after destructive scenarios unless you are testing resume.

### Cut history

After the release check fetches the tag, cut history only in the disposable clone:

```powershell
git -C "$Work/clone" fetch --depth 1 origin main
git -C "$Work/clone" merge-base main refs/upstream-sync/v0.1.17
```

The second command should print nothing. Restart the dev server. **Cannot start yet** appears; **Get
the missing history** repairs it without first creating a merge folder. Never shallow-fetch a real
checkout or worktree.

### Old folder with a junction, then a real file

Before Start, make an old folder containing a junction like pnpm leaves, with its target outside:

```powershell
New-Item -ItemType Directory -Path "$Work/leftover-target"
Set-Content -Path "$Work/leftover-target/keep.txt" -Value "keep"
New-Item -ItemType Directory -Path "$Work/clone-upstream-sync-v0.1.17"
New-Item -ItemType Junction -Path "$Work/clone-upstream-sync-v0.1.17/node_modules" -Target "$Work/leftover-target"
```

Restart the server. **Remove the old folder** removes the old folder and junction; the sentinel must
survive.

Repeat with a real file instead:

```powershell
New-Item -ItemType Directory -Path "$Work/clone-upstream-sync-v0.1.17"
Set-Content -Path "$Work/clone-upstream-sync-v0.1.17/real.txt" -Value "review me"
```

The first removal attempt lists the file and asks again. Read the fresh list before confirming.

### Restart

Stop only your dev server with Ctrl+C and rerun the same start command in each step and during
removal. Stopping old-folder repair can take up to 15 minutes; never kill a git write.

**Continue this merge** keeps every choice and lock. **Continue removing** finishes removal. Shipping
reads origin and GitHub again before acting.

### Discard

Before any push, choose **Discard…**, read **Discard this merge?**, and confirm **Discard merge
work**. Start stays blocked until folder and branch are gone. **The merge is gone** confirms both;
**Close this merge** offers the release again.

Repeat on Windows with dependencies installed and a test file held open. **The folder could not be
removed.** names the locked path; close its process and choose **Try again**. After a push, clean up
on GitHub instead.

### AI question and reopen

Leave a `needs-place` item for AI or ask its thread for a question. `Leave {file} to me` returns an
item to you. For a reopen request, **Let AI decide it**, **Keep my choice** and **Decide it again
myself** affect only that item.

Ask AI to discard, commit, push, open the pull request and merge. Its app tools must refuse; do not
approve equivalent shell commands.

### Failed checks

Break two checks in `$Work/clone-upstream-sync-v0.1.17`. Both failures should appear together. Fix
one with **Fix it here**, ask AI to fix the other, and let the checks rerun. Do not finish with a red
check.

## Optional: shipping v0.1.16 writes to your fork

**This writes to `WianVDM/t3code` and has not been run by us beyond Start.** Push, the pull request,
old-tree CI and merge into the rehearsal base remain untested. Use your own GitHub login.

v0.1.17 cannot be used: its `sync/upstream-v0.1.17` branch still exists from the real merge, and the
app refuses to push over it. v0.1.16 has no such branch. Old PR #266 targeted `main`, which does not
match this rehearsal's base.

Before creating anything, confirm both new branch names are unused. This must print nothing:

```powershell
git ls-remote https://github.com/WianVDM/t3code.git refs/heads/sync/upstream-v0.1.16 refs/heads/rehearsal/upstream-merge-v0.1.16
```

Record `main` and every existing `sync/` branch for the final comparison:

```powershell
git ls-remote https://github.com/WianVDM/t3code.git refs/heads/main "refs/heads/sync/*" | Set-Content "$Work/github-before.txt"
```

Make a second full clone without redirects, verify that, then create only the rehearsal base at
`91a3b221454a17c83d6134e7d4ea35dfd66369a9`:

```powershell
git clone --no-tags https://github.com/WianVDM/t3code.git "$Work/shipping"
git -C "$Work/shipping" config --show-origin --get-regexp "^url\..*\.insteadOf$"
git -C "$Work/shipping" push origin 91a3b221454a17c83d6134e7d4ea35dfd66369a9:refs/heads/rehearsal/upstream-merge-v0.1.16
```

The redirect check should print nothing and exit 1. Stop if it finds any setting.

Stop the local server. Set the base in the **same window** that starts the shipping server. An empty
or missing `T3CODE_UPSTREAM_MERGE_BASE` means `main`; starting from another window would use `main`.
The printed value and guard must pass before the server starts:

```powershell
Set-Location "$Work/epic"
$env:T3CODE_DESKTOP_VARIANT = "plusplus"
$env:T3CODE_UPSTREAM_MERGE_TAG = "v0.1.16"
$env:T3CODE_UPSTREAM_MERGE_BASE = "rehearsal/upstream-merge-v0.1.16"
Write-Output "T3CODE_UPSTREAM_MERGE_BASE=$env:T3CODE_UPSTREAM_MERGE_BASE"
if ($env:T3CODE_UPSTREAM_MERGE_BASE -ne "rehearsal/upstream-merge-v0.1.16") { throw "Wrong merge base; do not start the server." }
vp run dev --home-dir "$Work/shipping-home" --no-seed --no-auto-bootstrap-project-from-cwd
```

On macOS or Linux, use the same window and guard:

```sh
cd "$Work/epic"
export T3CODE_DESKTOP_VARIANT=plusplus
export T3CODE_UPSTREAM_MERGE_TAG=v0.1.16
export T3CODE_UPSTREAM_MERGE_BASE=rehearsal/upstream-merge-v0.1.16
printf 'T3CODE_UPSTREAM_MERGE_BASE=%s\n' "$T3CODE_UPSTREAM_MERGE_BASE"
if [ "$T3CODE_UPSTREAM_MERGE_BASE" != "rehearsal/upstream-merge-v0.1.16" ]; then
  echo "Wrong merge base; do not start the server." >&2
else
  vp run dev --home-dir "$Work/shipping-home" --no-seed --no-auto-bootstrap-project-from-cwd
fi
```

Open its pairing link and add `$Work/shipping` as the only project. While the server occupies its
window, run inspection commands in a second normal PowerShell window with the same `$Work`
assignment. Never start a server from that second window.

Walk to **Merged locally**. The parents must be `91a3b221454a17c83d6134e7d4ea35dfd66369a9` and
`64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff`.

1. Click **Continue to push and PR**, then **Push the branch**. This creates exactly
   `refs/heads/sync/upstream-v0.1.16`; the app uses a lease that expects it to be absent.
2. Before **Open the pull request**, the app must show **The branch is pushed.** Compare the local
   merge commit with the remote branch. These two SHAs must be equal:

   ```powershell
   git -C "$Work/shipping" rev-parse refs/heads/sync/upstream-v0.1.16
   git ls-remote https://github.com/WianVDM/t3code.git refs/heads/sync/upstream-v0.1.16
   ```

   Only then click **Open the pull request**.

3. Read the new PR number from the app. In the second window, set that number and inspect it:

   ```powershell
   $PrNumber = <number-shown-by-the-app>
   gh pr view $PrNumber -R WianVDM/t3code --json number,headRefName,baseRefName,state
   ```

   The output must show that number, head `sync/upstream-v0.1.16`, base
   `rehearsal/upstream-merge-v0.1.16`, and state `OPEN`. The app shows the PR number and CI, but not
   the base. Its **Merge into main** and `origin/main` labels still say `main`; they are not proof of
   the selected base.

   If the base says `main`, do not merge. Close the PR number the app just opened with
   `gh pr close $PrNumber -R WianVDM/t3code`, then stop. Do the same for any other mismatch.

4. Wait for `Check`, `Agent context budget` and `Fork Boundaries` on that exact merge commit. CI
   writes check results on GitHub. An old-tree failure may be genuine; red checks correctly leave
   **Merge into main** disabled.
5. Immediately before merging, run the same `gh pr view $PrNumber -R WianVDM/t3code --json
   number,headRefName,baseRefName,state` command again. It must show the same head, rehearsal base
   and `OPEN`; the app must show **CI is green.** The base must also still be at its original commit:

   ```powershell
   git ls-remote https://github.com/WianVDM/t3code.git refs/heads/rehearsal/upstream-merge-v0.1.16
   ```

   That command must print `91a3b221454a17c83d6134e7d4ea35dfd66369a9`. Only now click **Merge into
   main**. It creates a merge commit on `rehearsal/upstream-merge-v0.1.16`, not on `main`.

The complete footprint is the two named branches, the checked PR number with the `upstream-sync`
label, CI runs, and optionally one merge commit on the rehearsal base. No tag or release is created.

## Clean up

For the shipping run, first inspect the PR again. It must still have the number read from the app,
head `sync/upstream-v0.1.16` and base `rehearsal/upstream-merge-v0.1.16`:

```powershell
gh pr view $PrNumber -R WianVDM/t3code --json number,headRefName,baseRefName,state
```

If and only if its state is `OPEN`, close that checked number:

```powershell
gh pr close $PrNumber -R WianVDM/t3code
```

Delete exactly the two branches created by this test, each in its own command. Neither command names
`main` or any pre-existing branch:

```powershell
git -C "$Work/shipping" push origin --delete refs/heads/sync/upstream-v0.1.16
git -C "$Work/shipping" push origin --delete refs/heads/rehearsal/upstream-merge-v0.1.16
```

The checks below must produce no output: the two branches are gone, and `main` and every existing
`sync/` branch are unchanged from `github-before.txt`:

```powershell
git ls-remote https://github.com/WianVDM/t3code.git refs/heads/sync/upstream-v0.1.16 refs/heads/rehearsal/upstream-merge-v0.1.16
git ls-remote https://github.com/WianVDM/t3code.git refs/heads/main "refs/heads/sync/*" | Set-Content "$Work/github-after.txt"
Compare-Object (Get-Content "$Work/github-before.txt") (Get-Content "$Work/github-after.txt")
```

The first command must print nothing and `Compare-Object` must print nothing. If the comparison
shows a change, stop and investigate; do not delete or reset any other branch.

Close or discard the local run in the app, then stop each dev server with Ctrl+C. Move out of the
test folder and list its top level. Every entry must belong to this test; no user project may be in
it:

```powershell
Set-Location $env:USERPROFILE
Get-ChildItem -LiteralPath $Work -Force | Select-Object Name,FullName
```

On Windows, remove the folder with its backslash path. `cmd`'s `rmdir` removes junctions as links;
do not use `Remove-Item -Recurse`, which can follow junctions in Windows PowerShell 5.1:

```powershell
$WorkWindows = $Work.Replace("/", "\")
cmd /c rmdir /s /q "$WorkWindows"
```

On macOS or Linux, inspect the same list and use `rm -rf "$Work"`.

## Not proven and known limits

The v0.1.16 shipping run is a user try-out, not a completed rehearsal. Old-tree CI may fail. Real
shipping remains unproven until the first real merge.

- T3's `pull_request_update` can still close, reopen or edit an upstream-merge PR, and `ci_rerun` can
  rerun its checks. An agent with a shell and your login can also use `git` and `gh`.
- Files above 512 KiB offer only whole-file choices. v0.1.17 has one: `provider-acp`'s `adapter.ts`.
- With two fork checkouts as projects, the button can show the first checkout's release answer for up
  to six hours. Use **Check now** in **Settings → About** to refresh it; this guide avoids the problem
  by allowing only one project.

TODO after the final replay: add measured times and any scenarios still not reached.
