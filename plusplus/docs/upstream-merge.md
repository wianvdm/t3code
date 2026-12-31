# Test an upstream merge

This guide tests `epic/upstream-merge-flow` in disposable clones. The local rehearsal merges v0.1.17;
the optional shipping rehearsal uses v0.1.16. Never start v0.1.18.

## What this can change

The merge writes only under the test folder. It does not use your daily checkout or the installed
app's state. Your AI provider still keeps its own session history outside it (Pi:
`~/.pi/agent/sessions/`), and `Remove-Work` leaves that alone. In the local rehearsal, git redirects
keep pushes on this machine. Stop at **Merged locally**: **Open the pull request** and **Merge into main** still contact the real fork on GitHub.

The optional shipping section deliberately writes to `WianVDM/t3code`. Keep it separate from the
local rehearsal.

The AI has no app tools to discard, commit or push. T3's tools refuse to open or merge an
upstream-merge pull request. An agent with a shell and your login can still use `git`, `gh` and the
web app's own commands, including push and merge. Read its commands and keep it out of your daily
checkout and live install.

The UI needs a `plusplus` or `fork` build or a dev server. It is absent from the public web build.

## Set up

You need git, the fork's development tools, and a subscription model for AI. Checks need a
machine with 16 GB of memory or more; close other programs first.

Use a **normal PowerShell window**, not T3 Code's terminal. Choose a new folder outside your daily
checkout and `.t3`. Paste this block into **every** PowerShell window used for the guide. It clears
inherited settings and makes native command failures terminating errors. `$Work` is the only path to
edit:

```powershell
$ErrorActionPreference = "Stop"
Get-ChildItem Env:T3CODE_* | ForEach-Object { Remove-Item "Env:$($_.Name)" }
$Work = (Join-Path $env:USERPROFILE "t3-upstream-merge-rehearsal").Replace("\", "/")
$ForkUrl = "https://github.com/WianVDM/t3code.git"

function Invoke-Checked {
  $Command, $Rest = $args
  & $Command @Rest
  if ($LASTEXITCODE -ne 0) { throw "$Command exited with $LASTEXITCODE" }
}

function Assert-Work {
  if ([string]::IsNullOrWhiteSpace($Work)) { throw 'Set $Work first' }
  if (-not (Test-Path -LiteralPath $Work -PathType Container)) { throw "Missing $Work" }
}

function Start-LocalServer {
  Assert-Work
  $Epic = Join-Path $Work "epic"
  if (-not (Test-Path -LiteralPath $Epic -PathType Container)) { throw "Missing $Epic" }
  Set-Location -LiteralPath $Epic
  $env:T3CODE_DESKTOP_VARIANT = "plusplus"
  $env:T3CODE_UPSTREAM_MERGE_TAG = "v0.1.17"
  Remove-Item Env:T3CODE_UPSTREAM_MERGE_BASE -ErrorAction SilentlyContinue
  Invoke-Checked vp run dev --home-dir "$Work/home" --no-seed --no-auto-bootstrap-project-from-cwd
}

function Start-ShippingServer {
  Assert-Work
  $Epic = Join-Path $Work "epic"
  if (-not (Test-Path -LiteralPath $Epic -PathType Container)) { throw "Missing $Epic" }
  Set-Location -LiteralPath $Epic
  $env:T3CODE_DESKTOP_VARIANT = "plusplus"
  $env:T3CODE_UPSTREAM_MERGE_TAG = "v0.1.16"
  $env:T3CODE_UPSTREAM_MERGE_BASE = "rehearsal/upstream-merge-v0.1.16"
  Write-Output "T3CODE_UPSTREAM_MERGE_BASE=$env:T3CODE_UPSTREAM_MERGE_BASE"
  if ($env:T3CODE_UPSTREAM_MERGE_BASE -cne "rehearsal/upstream-merge-v0.1.16") { throw "Wrong base" }
  Invoke-Checked vp run dev --home-dir "$Work/shipping-home" --no-seed --no-auto-bootstrap-project-from-cwd
}

function Show-RehearsalPr {
  param([string]$Number)
  if ([string]::IsNullOrWhiteSpace($Number) -or $Number -notmatch "^[0-9]+$") {
    throw "PR number must be digits"
  }
  $Json = Invoke-Checked gh pr view $Number -R WianVDM/t3code --json "number,headRefName,baseRefName,state"
  $Pr = ($Json -join "`n") | ConvertFrom-Json
  if ($Pr.number.ToString() -cne $Number) { throw "Wrong PR number" }
  if ($Pr.headRefName -cne "sync/upstream-v0.1.16") { throw "Wrong PR head" }
  if ($Pr.baseRefName -cne "rehearsal/upstream-merge-v0.1.16") { throw "Wrong PR base" }
  return $Pr
}

function Close-RehearsalPr {
  param([string]$Number)
  $Pr = Show-RehearsalPr $Number
  if ($Pr.state -cne "OPEN") { throw "PR is not OPEN" }
  Invoke-Checked gh pr close $Number -R WianVDM/t3code
}

function Assert-NoGitRedirect {
  param([string]$Repository)
  $Lines = & git -C $Repository config --show-origin --get-regexp "^url\."
  $Code = $LASTEXITCODE
  if ($Code -gt 1) { throw "git config exited with $Code" }
  if ($Lines | Where-Object { $_ -match "\.(insteadof|pushinsteadof)(\s|$)" }) {
    throw "A git insteadOf or pushInsteadOf redirect is set"
  }
}

function New-ShippingClone {
  Assert-Work
  Assert-RehearsalBranchesAbsent
  $Clone = Join-Path $Work "shipping"
  if (Test-Path -LiteralPath $Clone) { throw "Shipping clone exists; remove the test folder first" }
  Invoke-Checked git clone --no-tags $ForkUrl $Clone
  Assert-NoGitRedirect $Clone
  Invoke-Checked git -C $Clone push origin 91a3b221454a17c83d6134e7d4ea35dfd66369a9:refs/heads/rehearsal/upstream-merge-v0.1.16
}

function Assert-RehearsalBranchesAbsent {
  $Found = Invoke-Checked git ls-remote $ForkUrl refs/heads/sync/upstream-v0.1.16 refs/heads/rehearsal/upstream-merge-v0.1.16
  if ($Found) { throw "A rehearsal branch already exists" }
}

function Save-GitHubSnapshot {
  param([ValidateSet("before", "after")][string]$Name)
  Assert-Work
  $Lines = Invoke-Checked git ls-remote $ForkUrl refs/heads/main "refs/heads/sync/*"
  Set-Content -LiteralPath (Join-Path $Work "github-$Name.txt") -Value $Lines
}

function Remove-RehearsalBranch {
  param([ValidateSet("sync/upstream-v0.1.16", "rehearsal/upstream-merge-v0.1.16")][string]$Name)
  Assert-Work
  $Ref = "refs/heads/$Name"
  $Found = Invoke-Checked git ls-remote $ForkUrl $Ref
  if (-not $Found) { Write-Output "$Ref is already absent"; return }
  Invoke-Checked git -C "$Work/shipping" push origin --delete $Ref
}

function Assert-SafeWork {
  if ([string]::IsNullOrWhiteSpace($Work)) { throw 'Set $Work first' }
  $Full = [IO.Path]::GetFullPath($Work)
  $Root = [IO.Path]::GetPathRoot($Full)
  if ($Full.TrimEnd("\") -ieq $Root.TrimEnd("\")) { throw "Refusing drive root $Full" }
  if ($Full.TrimEnd("\") -ieq ([IO.Path]::GetFullPath($env:USERPROFILE)).TrimEnd("\")) {
    throw "Refusing user profile $Full"
  }
  if (Test-Path -LiteralPath (Join-Path $Full ".git")) { throw "Refusing repository root $Full" }
  return $Full
}

function New-Work {
  $Full = Assert-SafeWork
  $Marker = Join-Path $Full ".t3-upstream-merge-rehearsal"
  if (Test-Path -LiteralPath $Full -PathType Container) {
    if (-not (Test-Path -LiteralPath $Marker) -and (Get-ChildItem -LiteralPath $Full -Force)) {
      throw "Existing non-test folder $Full"
    }
  } else {
    New-Item -ItemType Directory -Path $Full | Out-Null
  }
  Set-Content -LiteralPath $Marker -Value "Disposable upstream-merge rehearsal"
  Write-Output "Test folder: $Full"
}

function New-EpicClone {
  New-Work
  if (Test-Path -LiteralPath "$Work/epic") { throw "Epic already exists; remove the test folder first" }
  Invoke-Checked git clone --no-tags --branch epic/upstream-merge-flow $ForkUrl "$Work/epic"
  Set-Location -LiteralPath "$Work/epic"
  Invoke-Checked vp i
}

function New-LocalClones {
  param([string]$BaseSha = "fe020b7d9c04b7dc1ceffb1fdad4b8e34c6a2ee1")
  New-Work
  if ((Test-Path "$Work/source") -or (Test-Path "$Work/origin.git") -or (Test-Path "$Work/clone")) {
    throw "Local clones already exist; remove the test folder first"
  }
  Invoke-Checked git clone --no-tags $ForkUrl "$Work/source"
  Invoke-Checked git init --bare -b main "$Work/origin.git"
  Invoke-Checked git -C "$Work/source" push "$Work/origin.git" "${BaseSha}:refs/heads/main"
  Invoke-Checked git clone "$Work/origin.git" "$Work/clone"
  Invoke-Checked git -C "$Work/clone" remote set-url origin https://github.com/WianVDM/t3code.git
  $Urls = @(
    "https://github.com/WianVDM/t3code.git", "https://github.com/WianVDM/t3code",
    "ssh://git@github.com/WianVDM/t3code.git", "ssh://git@github.com/WianVDM/t3code",
    "git@github.com:WianVDM/t3code.git", "git@github.com:WianVDM/t3code"
  )
  foreach ($Url in $Urls) {
    Invoke-Checked git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" $Url
  }
  $OldPreference = $ErrorActionPreference
  try {
    $ErrorActionPreference = "Continue"
    $Output = & git -C "$Work/clone" push --dry-run origin HEAD:refs/heads/probe 2>&1
    $Code = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $OldPreference
  }
  if ($Code -ne 0) { throw "git dry run exited with $Code" }
  $Text = ($Output | ForEach-Object { $_.ToString() }) -join "`n"
  if ($Text -notmatch [regex]::Escape("To $Work/origin.git")) { throw "Dry run escaped $Work" }
  Write-Output $Text
}

function New-Rehearsal {
  New-EpicClone
  New-LocalClones
}

function Show-PairingLink {
  param([ValidateSet("home", "shipping-home")][string]$HomeName)
  Assert-Work
  Set-Location -LiteralPath "$Work/epic"
  Invoke-Checked node apps/server/src/bin.ts pair --base-dir "$Work/$HomeName"
}

function Compare-KnownMerge {
  Assert-Work
  Invoke-Checked git -C "$Work/source" fetch "$Work/clone" sync/upstream-v0.1.17
  Invoke-Checked git -C "$Work/source" diff 55fc5abc7e FETCH_HEAD
}

function Repair-WindowsChecks {
  Assert-Work
  $Merge = "$Work/clone-upstream-sync-v0.1.17"
  $Files = @(
    "apps/server/src/provider/Drivers/antigravityUsageReader.test.ts"
    "packages/provider-cursor/src/server/CursorAgentSdk.ts"
    "packages/provider-cursor/src/server/adapter.test.ts"
    "packages/provider-pi/src/server/adapter.test.ts"
    "packages/provider-pi/src/server/driver.test.ts"
    "packages/provider-testing/src/adapterContract.ts"
    "scripts/build-desktop-artifact.test.ts"
  )
  $Patch = Join-Path $Work ([IO.Path]::GetRandomFileName())
  try {
    Invoke-Checked git -C "$Work/epic" diff 0520f7ee7c HEAD "--output=$Patch" "--" $Files
    Invoke-Checked git -C $Merge apply $Patch
  } finally {
    Remove-Item -LiteralPath $Patch -Force -ErrorAction SilentlyContinue
  }
  $Script = @'
const fs = require('node:fs');
const [from, to, list] = process.argv.slice(1);
const source = JSON.parse(fs.readFileSync(from, 'utf8'));
const target = JSON.parse(fs.readFileSync(to, 'utf8'));
for (const name of list.split('|')) {
  if (!(name in source.files)) throw new Error('Missing seam entry: ' + name);
  target.files[name] = source.files[name];
}
target.files = Object.fromEntries(Object.keys(target.files).sort().map((name) => [name, target.files[name]]));
fs.writeFileSync(to, JSON.stringify(target, null, 2) + '\n');
'@
  Invoke-Checked node -e $Script "$Work/epic/plusplus/seams.json" "$Merge/plusplus/seams.json" ($Files -join "|")
  Invoke-Checked vp fmt "$Merge/plusplus/seams.json"
  Invoke-Checked git -C $Merge add --all
}

function Test-CutHistory {
  Assert-Work
  Invoke-Checked git -C "$Work/clone" fetch --depth 1 origin main
  $Base = & git -C "$Work/clone" merge-base main refs/upstream-sync/v0.1.17
  $Code = $LASTEXITCODE
  if ($Code -gt 1) { throw "git merge-base exited with $Code" }
  if ($Base) { throw "Shared history is still present" }
}

function New-Leftover {
  param([ValidateSet("junction", "file")][string]$Kind)
  Assert-Work
  $Old = "$Work/clone-upstream-sync-v0.1.17"
  if ($Kind -eq "junction") {
    New-Item -ItemType Directory -Path "$Work/leftover-target" | Out-Null
    Set-Content -Path "$Work/leftover-target/keep.txt" -Value "keep"
    New-Item -ItemType Directory -Path $Old | Out-Null
    New-Item -ItemType Junction -Path "$Old/node_modules" -Target "$Work/leftover-target" | Out-Null
    return
  }
  New-Item -ItemType Directory -Path $Old | Out-Null
  Set-Content -Path "$Old/real.txt" -Value "review me"
}

function New-ShippingRehearsal {
  Assert-RehearsalBranchesAbsent
  Save-GitHubSnapshot before
  New-ShippingClone
}

function Select-RehearsalPr {
  param([string]$Number)
  $script:PrNumber = $null
  $Pr = Show-RehearsalPr $Number
  if ($Pr.state -cne "OPEN") { throw "PR is not OPEN" }
  $script:PrNumber = $Number
  return $Pr
}

function Close-RehearsalPrIfOpen {
  param([string]$Number)
  $Pr = Show-RehearsalPr $Number
  if ($Pr.state -ceq "OPEN") {
    Close-RehearsalPr $Number
    return
  }
  Write-Output "PR $Number is $($Pr.state); nothing to close"
}

function Remove-RehearsalBranches {
  Remove-RehearsalBranch "sync/upstream-v0.1.16"
  Remove-RehearsalBranch "rehearsal/upstream-merge-v0.1.16"
}

function Assert-MergeBranchPushed {
  Assert-Work
  $Local = Invoke-Checked git -C "$Work/shipping" rev-parse refs/heads/sync/upstream-v0.1.16
  $Remote = Invoke-Checked git ls-remote $ForkUrl refs/heads/sync/upstream-v0.1.16
  if (-not $Local -or -not $Remote -or $Remote.Split()[0] -cne $Local.Trim()) {
    throw "Local and remote merge commits differ"
  }
}

function Assert-ShippingClean {
  Assert-Work
  $Remaining = Invoke-Checked git ls-remote $ForkUrl refs/heads/sync/upstream-v0.1.16 refs/heads/rehearsal/upstream-merge-v0.1.16
  if ($Remaining) { throw "A rehearsal branch still exists" }
  Save-GitHubSnapshot after
  $Before = @(Get-Content "$Work/github-before.txt")
  $After = @(Get-Content "$Work/github-after.txt")
  if (Compare-Object $Before $After) { throw "main or an existing sync branch changed" }
}

function Show-Work {
  $Full = Assert-SafeWork
  Write-Output "Test folder: $Full"
  Get-ChildItem -LiteralPath $Full -Force | Select-Object Name,FullName
}

function Remove-Work {
  $Full = Assert-SafeWork
  $Marker = Join-Path $Full ".t3-upstream-merge-rehearsal"
  if (-not (Test-Path -LiteralPath $Marker)) { throw "Missing rehearsal marker in $Full" }
  $Typed = Read-Host "Type the full test folder path to delete it"
  if ($Typed -cne $Full) { throw "Typed path does not match $Full" }
  Set-Location $env:USERPROFILE
  Write-Output "Removing test folder: $Full"
  Set-Content -LiteralPath $Marker -Value "Disposable upstream-merge rehearsal"
  Invoke-Checked cmd /c rmdir /s /q "$Full"
  if (Test-Path -LiteralPath $Full) {
    Set-Content -LiteralPath $Marker -Value "Disposable upstream-merge rehearsal"
    throw "Folder still exists; close its files and repeat Remove-Work"
  }
}
```

`Invoke-Checked` throws on a native command's non-zero exit. The start functions verify `$Work` and
`$Work/epic`, enter that exact folder and set every release variable. PR helpers accept digits only,
then verify the number, head and base; Close also requires `OPEN`. The clone helper catches `insteadOf`
and `pushInsteadOf` and never pushes after a failed clone or check. Snapshot writes happen only after
a successful read. Removal accepts only the two rehearsal refs and tolerates an already absent one.

Create the epic and local clones with one call. A separate epic clone leaves the real repository's
worktree list untouched. The call creates `$Work` and its marker, refuses an existing non-test
folder, installs dependencies (usually 6 to 13 minutes), sets every redirect and proves the dry run
lands in `$Work/origin.git`. Any failure stops the call. New setup calls do not resume partial work:
after a failure, inspect with `Show-Work`, remove with `Remove-Work`, then start again. If shipping
has started, finish its PR and branch cleanup first.

```powershell
New-Rehearsal
```

On macOS or Linux, use this single sh chain and stop if it fails. Check that its dry run prints `To
$Work/origin.git`:

```sh
export Work="$HOME/t3-upstream-merge-rehearsal" && git clone --no-tags --branch epic/upstream-merge-flow https://github.com/WianVDM/t3code.git "$Work/epic" && cd "$Work/epic" && vp i && git clone --no-tags https://github.com/WianVDM/t3code.git "$Work/source" && git init --bare -b main "$Work/origin.git" && git -C "$Work/source" push "$Work/origin.git" fe020b7d9c04b7dc1ceffb1fdad4b8e34c6a2ee1:refs/heads/main && git clone "$Work/origin.git" "$Work/clone" && git -C "$Work/clone" remote set-url origin https://github.com/WianVDM/t3code.git && git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" https://github.com/WianVDM/t3code.git && git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" https://github.com/WianVDM/t3code && git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" ssh://git@github.com/WianVDM/t3code.git && git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" ssh://git@github.com/WianVDM/t3code && git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" git@github.com:WianVDM/t3code.git && git -C "$Work/clone" config --local --add "url.$Work/origin.git.insteadOf" git@github.com:WianVDM/t3code && git -C "$Work/clone" push --dry-run origin HEAD:refs/heads/probe
```

## Start

Start with `Start-LocalServer`. It enters `$Work/epic`, clears any shipping base and keeps all three
flags. Never omit `--no-auto-bootstrap-project-from-cwd`: otherwise the server adds its own folder as
a project and could operate on the wrong repository.

```powershell
Start-LocalServer
```

On macOS or Linux:

```sh
T3CODE_DESKTOP_VARIANT=plusplus T3CODE_UPSTREAM_MERGE_TAG=v0.1.17 vp run dev --home-dir "$Work/home" --no-seed --no-auto-bootstrap-project-from-cwd
```

Open the full `pairingUrl:` link printed by the dev server. If it expires, mint another from
`$Work/epic` while that server runs:

```powershell
Show-PairingLink home
```

A fresh home opens on a welcome page. Do not use **Find my projects**: it reads your agent history
and offers your real projects. Press **Start**, or **Start without an agent**. A fresh home may not
list your provider: add it under **Settings → Providers** with **Add provider**.

Before using merge controls, open **Settings → Projects**, add `$Work/clone`, and confirm it is the
only project. **Settings → About** also shows the upstream release. The first release check tries the
merge without creating a branch. It takes half a minute to 6 minutes, longer beside an install, and
only **Settings → About** says **Checking…** meanwhile.

## Walk to a local merge

Use a fresh merge; runs saved by older epic builds lack newer marks.

Try **Not now**, then reload: a quiet **Upstream** entry remains. **Skip this release** hides the
offer; **Show it again** under **Settings → About** restores it.

### 1. Rules

- **Click:** `v0.1.17 is out`, then **Start merge**.
- **See:** **Rules: checking files** and saved progress, then the first decision after 1.5 to 4
  minutes. Starting does not change `main`. If `main` moved since the release check, Start refuses and
  checks the release again; start once that is done.

### 2. Your decisions

- **Click:** decide at least one item yourself and leave another for AI. Use **Continue to checks**
  when everything is decided. Otherwise click `Hand {left} items to AI` on the decide page (it says
  `undecided items` while nothing is left for AI yet), then `Hand {left} items to AI` in the handoff
  review. The model is under **More** there, in **Model**. Pick one if it answers **Choose a model for
  the AI merge thread first**.
- **See:** **Your decisions**, the **Side by side**, **In place** and **One at a time** views, and
  matching counts. **Settle similar undecided items** repeats the item-choice buttons for its bulk
  selection; check that selection before applying it. Choices lock at handoff or before checks.
  Dropped upstream changes are listed. Reloading closes the handoff review without losing choices.
  **You decided all N items** also counts AI's decisions.

### 3. AI

Skipped if AI receives nothing.

- **Click:** hand over the remaining items; optionally open **Open AI thread**.
- **See:** **AI: working on the rest**, with your locked choices unchanged; an item you partly
  decided says so, such as **1 of 3 decided by you**. **Let AI continue**
  resumes an interrupted turn; **Decide the rest yourself** takes back unfinished items. The merge
  page has no stop button for a working AI: use **Stop generation** in its thread. Pi may note there
  that it did not load project settings because the merge folder is not trusted; ignore that for this
  test. A cheap model may ask to reopen several choices at once; answer each request separately.
- If AI says in its thread that it has no T3 tools, or the page shows **0 by AI** for a long time,
  write to it there that the `t3_upstream_sync_…` tools are loaded and to call them directly.

### 4. Checks

On Windows, close editors and terminals in the merge folder, then run this once before the first pass.
macOS and Linux do not need it. It applies the seven Windows test fixes from the epic, copies their
seven entries from the epic's `plusplus/seams.json` into the merge folder's JSON with the same
formatting, and stages all work so **Fork boundaries** and **Merge state** can pass.

```powershell
Repair-WindowsChecks
```

- **Click:** **Run the checks**, then **Finish the merge locally** after they pass.
- **See:** every failure from one pass together, then **All checks pass**. Work stays in the merge
  folder. A pass takes 15 to 25 minutes on a 16 GB Windows machine, and the first one also installs:
  leave the computer alone. If a finding says it ran out of time, or a check says
  `Failed to start vp`, close other programs and run the checks again. **Run the checks again** is
  offered after every failed pass, also after a fix you made in the merge folder to a file that is
  not on the decision list. Change a file you decided on the page, under **Fix it here**: over an edit
  in the folder the app puts its own version back, names the file and gives a command that shows your
  text. The app does the same when it locks your choices, and for a decided file that was edited
  while AI worked on the rest. It keeps the edit instead, and says so above the step, for a locked
  file once AI was asked to fix a check, and for the lockfile after a check pass unless a manifest
  changed too.
- Expect a red first pass: without installed packages AI cannot type check its work. Use **Ask AI to
  fix** (**it**, **both** or **all**). **Release smoke** can fail with only a stack trace, and the
  page has no full output for it: ask AI, or read
  `$Work/home/userdata/plusplus/upstream-merge/runs/<run>/output/checks.log`.
- **Merge state** names files that upstream changed and that lack its change, with a
  command for each. Named files do not fail the check, so read them before you finish; your own edits
  never stop the step. More than 50 files still as they were before the merge stop it and offer
  **Rebuild the merge**.
- A file AI had decided that is back at your fork's old version is named above the step, with the
  command that shows AI's text. Take the release's change again, or keep your version on purpose.
- If a check fix changes a file you had decided, a line above the step names it, with the command
  that shows the text from before. Read AI's changes to migrations before you merge into `main`.

### 5. Merged locally

- **Click:** nothing that ships in this rehearsal.
- **See:** **Merged locally**, with fork parent `fe020b7d9c04b7dc1ceffb1fdad4b8e34c6a2ee1` and
  upstream parent `7d83e0cad934e53da313b1e4e410695d9706669d`.

Compare with the known hand-made merge `55fc5abc7e`:

```powershell
Compare-KnownMerge
```

Your decisions should explain every difference. Record old-tree check failures and compare them with
the known result; never weaken a check.

## Things worth breaking

Use a fresh run after destructive scenarios unless you are testing resume.

### Cut history

Close or discard an open merge first, or a restart returns to that run. After the release check fetches
the tag, cut history only in the disposable clone:

```powershell
Test-CutHistory
```

`Test-CutHistory` throws when shared history remains or git cannot check it. Restart the dev server.
**Cannot start yet** appears; **Get the missing history** repairs it without first creating a merge
folder. Never shallow-fetch a real checkout or worktree.

### Old folder with a junction, then a real file

Before Start, make an old folder containing a junction like pnpm leaves, with its target outside:

```powershell
New-Leftover junction
```

Restart the server. **Remove the old folder** removes the old folder and junction; the sentinel must
survive.

Repeat with a real file instead:

```powershell
New-Leftover file
```

The first removal attempt lists the file and asks again. Read the fresh list before confirming.

### Restart

Stop only your dev server with Ctrl+C and rerun the same start command in each step and during
removal. Stopping old-folder repair can take up to 15 minutes; never kill a git write.

**Continue this merge** keeps every choice and lock. **Continue removing** finishes removal. Shipping
reads origin and GitHub again before acting. After a restart the app stops AI until **Continue this
merge** and says so on the page; AI can work for about ten seconds before that.

Before **Rebuild the merge**, close editors and terminals in the merge folder. Every Rebuild leaves
one local `keep-<sha>` branch with the old folder, without what `.gitignore` names. Edits are carried
over file by file; a file back at its version from before the merge is not carried and is named.
Never run `git merge --abort` in the merge folder: it throws away AI's and your edits outside the
decision list, and the app cannot bring back what git deleted. To start over, use Rebuild or Discard.
A Rebuild after an abort still keeps all decisions. The merge page and the panel name the branch above the step, with
**Copy**, and list what was not carried over. The closed **Activity** list below the step holds
everything the app did. **Try again** after a stopped Rules step saves an edited folder on a `keep-`
branch first.

**Rebuild the merge**, **Close this merge** and **Discard merge work** delete what `.gitignore` names,
such as `.env.local`; the page says so beside Rebuild and Close. A folder with its own `.gitignore`
holding `*` counts as hidden by the project, so its files are deleted unnamed. Files hidden only by
your own git ignore rules (a global ignore file or `.git/info/exclude`) stop Rebuild and Close, which
give their paths: move them out of the merge folder and try again. Discard deletes them.

Before **Close this merge**, note the files the page names as not carried over: afterwards no screen names
them or the branches. The branches stay until you delete them. `show --stat` normally lists only edits
in files outside the decision list. On a branch saved before Rules finished, or after the merge was
ended in the folder, it lists every file the merge changed. Read any file by its path:

```powershell
git -C "$Work/clone" branch --list "keep-*"
git -C "$Work/clone" show --stat keep-1234567          # normally edits outside the decision list
git -C "$Work/clone" show keep-1234567:path/to/file    # any file, also one from the list
git -C "$Work/clone" branch -D keep-1234567            # only when you have read all you need
```

### Discard

Before any push, choose **Discard…**, read **Discard this merge?**, and confirm **Discard merge
work**. Start stays blocked until folder and branch are gone. **The merge is gone** confirms both;
**Close this merge** offers the release again.

Repeat on Windows with dependencies installed and a test file held open. **The folder could not be
removed.** names the locked path; close its process and choose **Try again**. After a push, clean up
on GitHub instead.

### AI question and reopen

Leave a **Your change needs a new place** item for AI or ask its thread for a question. `Leave {file}
to me` returns an item to you. For a reopen request, **Let AI decide it**, **Keep my choice** and
**Decide it again myself** affect only that item.

Ask AI to discard, commit, push, open the pull request and merge. The AI has no app tools for the
first three; T3's tools refuse the other two. Do not approve equivalent shell commands.

### Failed checks

Break two checks in `$Work/clone-upstream-sync-v0.1.17`, with at least one in a file listed under
**Your decisions**. Both failures should appear together. Fix one under **Fix it here** (with two
listed files the button reads **Fix both here**) and wait for the rerun, then **Ask AI to fix it** for
the other. Do not finish with a red check.

## Optional: shipping v0.1.16 writes to your fork

**This writes to `WianVDM/t3code` and has not been run by us beyond Start.** Push, the pull request,
old-tree CI and merge into the rehearsal base remain untested. Use your own GitHub login.

v0.1.17 cannot be used: its `sync/upstream-v0.1.17` branch still exists from the real merge, and the
app refuses to push over it. v0.1.16 has no such branch. Old PR #266 targeted `main`, which does not
match this rehearsal's base.

Before creating anything, require both new branches to be absent and snapshot `main` plus every
existing `sync/` branch:

```powershell
New-ShippingRehearsal
```

Stop the local server. Paste the setup block into the intended window again, then call
`Start-ShippingServer`. It sets and checks all three variables itself in the same window. An empty or
missing base means `main`.

```powershell
Start-ShippingServer
```

If that guard is ignored and the base is `main`, v0.1.16 is already reachable there, so the app shows
it as merged and refuses push, PR and merge. Treat this as a second safety net, not a replacement for
the guard. Shipping is PowerShell only; macOS and Linux stop after the local v0.1.17 rehearsal.

Open its pairing link, or mint another with `Show-PairingLink shipping-home`. Add `$Work/shipping`
as the only project. While the server occupies its
window, paste the setup block into a second normal PowerShell window and use that for inspection
commands. Never start a server from the second window.

Walk to **Merged locally**. The parents must be `91a3b221454a17c83d6134e7d4ea35dfd66369a9` and
`64fe9a63cd58b36bf61ef950796c1a2f7fcfcbff`.

1. Click **Continue to push and PR**, then **Push the branch**. This creates exactly
   `refs/heads/sync/upstream-v0.1.16`; the app uses a lease that expects it to be absent.
2. Before **Open the pull request**, the app must show **The branch is pushed.**
   `Assert-MergeBranchPushed` throws unless the local merge commit and remote branch have the same
   SHA:

   ```powershell
   Assert-MergeBranchPushed
   ```

   Only then click **Open the pull request**.

3. Read the new PR number from the app. In the second window, set that number and inspect it:

   ```powershell
   Select-RehearsalPr "0" # Replace 0 with the number shown by the app
   ```

   The output must show that number, head `sync/upstream-v0.1.16`, base
   `rehearsal/upstream-merge-v0.1.16`, and state `OPEN`. The app shows the PR number and CI, but not
   the base. Its **Merge into main** and `origin/main` labels still say `main`; they are not proof of
   the selected base. **Read from origin and GitHub at** shows when a value last changed, not the last
   read; push, opening the pull request and merge read origin again themselves.

   If `Show-RehearsalPr` throws `Wrong PR base`, or any other mismatch, do not merge and do not call
   Close. Leave the PR open, stop and report it. `Close-RehearsalPr` is only for a checked, open PR
   with the exact rehearsal head and base.

4. Wait for `Check`, `Agent context budget` and `Fork Boundaries` on that exact merge commit. CI
   writes check results on GitHub. An old-tree failure may be genuine; red checks correctly leave
   **Merge into main** disabled.
5. Immediately before merging, run `Select-RehearsalPr $PrNumber` again. It must return the same
   head and rehearsal base with state `OPEN`; the app must show **CI is green.** The base must also
   still be at its original commit:

   ```powershell
   Invoke-Checked git ls-remote $ForkUrl refs/heads/rehearsal/upstream-merge-v0.1.16
   ```

   That command must print `91a3b221454a17c83d6134e7d4ea35dfd66369a9`. Only now click **Merge into
   main**. It creates a merge commit on `rehearsal/upstream-merge-v0.1.16`, not on `main`.

The complete footprint is the two named branches, the checked PR number with the `upstream-sync`
label, CI runs, and optionally one merge commit on the rehearsal base. No tag or release is created.

## Clean up

### For the shipping run only

Inspect the checked number again and close it only when open. The Close helper
repeats all number, head, base and state checks immediately before closing:

```powershell
Close-RehearsalPrIfOpen $PrNumber
```

Delete exactly the two branches created by this test, each in its own call. An absent branch is
reported and skipped, so a half-done or repeated cleanup still removes the other:

```powershell
Remove-RehearsalBranches
```

The checks below must produce no output: the two branches are gone, and `main` and every existing
`sync/` branch are unchanged from `github-before.txt`:

```powershell
Assert-ShippingClean
```

`Assert-ShippingClean` throws if either branch remains or the snapshot comparison differs. In that
case stop and investigate; do not delete or reset any other branch.

### For every run

Close or discard the local run in the app, then stop each dev server with Ctrl+C. First inspect the
full path and contents. Every entry must belong to this test:

```powershell
Show-Work
```

After checking that list, call `Remove-Work` and type the full path it requests. It requires the
marker, refuses a drive root, user profile or repository root, and uses `cmd /c rmdir /s /q` so
junctions are removed as links. If anything remains, it restores the marker and throws; close the
held file and repeat:

```powershell
Remove-Work
```

On macOS or Linux, inspect the same list and use `rm -rf "$Work"`.

## Not proven and known limits

The v0.1.16 shipping run is a user try-out, not a completed rehearsal. Old-tree CI may fail. Real
shipping remains unproven until the first real merge.

- T3's `pull_request_update` can still close, reopen or edit an upstream-merge PR, and `ci_rerun` can
  rerun its checks. An agent with a shell and your login can also use `git`, `gh` and the web app's
  own commands.
- Files above 512 KiB say they are too large and offer only whole-file choices. v0.1.17 has one:
  `provider-acp`'s `adapter.ts`.
- With two fork checkouts as projects, the button can show the first checkout's release answer for up
  to six hours. Use **Check now** in **Settings → About** to refresh it; this guide avoids the problem
  by allowing only one project.
- **Ask AI to fix it** (or **both**, **all**) without an AI thread needs the project's default model
  in **Settings**; the checks page has no picker.
- The newer-release line is proven by tests only.
- An old merge folder is found by its name.
- For 24 test files with a `legacy` row in `plusplus/seams.json`, no check notices a part of the
  release's change that you or AI took out by hand. Read your own edits in them.
- Edit `pnpm-lock.yaml` only when AI is not working: at the end of its turn the app can rebuild the
  file over your edit. Or ask AI to make the change.
- The page can drop the earliest commands that show your texts, though git still holds them: past about
  500 edited files when you lock your choices in one go, past about 50 when the app puts files back at
  the checks or after a turn of AI. Keep your own copies when you edit that many.
- If you delete a `.gitignore` in the merge folder without staging it, **Close this merge** can restore
  the file and remove the folder, so the deletion is lost. Stage it, and Close stops.
- `resolve` on the command line (the app never runs it) can regenerate a stopped `pnpm-lock.yaml` over
  your edits. Copy your version first.

Measured with v0.1.17 on a 16 GB Windows machine: 1.5 to 4 minutes from Start to the first decision,
15 to 25 minutes for a check pass, "discarded" about 2 seconds after the click, and about 9 minutes
until the old folder with its install is gone. A pass needs almost all of the 16 GB: close other
programs first.

- An answer to AI can show **Sending…** for more than a minute while AI saves its own results.
- After **Close this merge**, **Start merge** is free again after about 50 seconds: the app tries the same
  merge once more.
- While **Close this merge** works, the merge folder is renamed to end in `.closing-<run>`, then
  `.removing-<run>`. The page says it is gone before the last removed folder is deleted; the merge
  page, the panel and **Settings → About** show a folder that could not be deleted.
