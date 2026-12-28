# T3 Code ++ development

Follow the [upstream development runbook](../../docs/operations/00_development.md) for setup and everyday commands. This page carries the fork-specific verification and merge rules.

## ++ strings and translations

Fork strings live in `src/plusplus/` (plus the three upstream files that already carry fork copy, listed in `apps/web/gt.plusplus.config.json`). Their catalogs are the overlay in `apps/web/src/plusplus/i18n/translations/`; the upstream catalogs stay byte-identical to upstream. `vp run i18n:plusplus:generate` rewrites the overlay and keeps existing translations by key; new keys arrive in English, so translate them in every locale. `vp run i18n:plusplus:check` (which `vp run i18n:check` also runs) fails on stale or missing keys and on untranslated ones (an exception goes in `untranslatedKeys` in `scripts/plusplus-i18n.ts`). Upstream wins: a key the upstream catalog holds is deleted from the overlay. `upstream-sync verify` runs the check.

Mobile follows the same model: `apps/mobile/gt.plusplus.config.json` scans only `src/plusplus/`, and its loader lazily merges `apps/mobile/src/plusplus/i18n/translations/` over the upstream catalog. The ++ check covers both apps.

## Windows verification

Windows verification is scoped and aggregates through CI's `Check`: a change that can affect the
desktop distribution or the release scripts runs the affected packages in the desktop distribution
closure (desktop's workspace dependencies, without client-runtime's web-only provider and
source-control registries), plus `scripts`, on a Windows runner; every other PR skips the lane.
The runner tests each selected package to completion and fails at the end if any package failed,
so one run exposes every failure instead of stopping at the first. `Check` also rejects
a run whose change detection fell back (`fail_open`), so an unresolvable diff never merges on
healthy-looking skips. The [Windows lane](../../.github/workflows/windows-tests.yml) still takes
manual runs for focused investigation over one package or a file list; Windows is not an
individually required check.

## Merging pull requests

Three statuses are required: `Check`, `Agent context budget`, and `Fork Boundaries`. `Check` is the aggregate job at the end
of [ci.yml](../../.github/workflows/ci.yml). It fails when any job fails, is cancelled, or is skipped
with no reason, so it covers every gate above, plus `Shared Persistence Compat` and the release smoke
run. Persistence compat compares this branch's migrations with a fresh fetch of upstream `main`, and
fails on fork-only migrations or DDL divergence. Never run `git fetch --depth` or edit `.git/shallow`
in a clone someone works in: all worktrees share one history, and a cut history removes the common
ancestor, so git refuses the merge. Reproduce the persistence compatibility check with a full fetch.
`Agent context budget` fails when a PR raises
`apps/server/src/provider/agentContextBudget.json` above main's. `Fork Boundaries` enforces the fork's ownership and seam registry rules.

Agent context growth is sometimes correct. The `agent-context-increase` label accepts it on purpose:
review the added model-facing text against [the eval rules](../../AGENTS.md#evals), run the evals that
cover it, and only then add the label. It records an argued override, not a routine unblock.

CodeRabbit comments are advisory input, never a gate. Verify each finding against the source, fix the
real ones, and dismiss false positives with a written reason.

A second human approval is not part of the gate in this fork. Working solo, merge your own PR once
all three statuses pass on the latest commit. Squash merge with the PR title as the commit message: one
conventional title in plain language, such as `fix(web): new threads no longer spike CPU`.

Stacks are fine when one problem genuinely decomposes: a main PR plus focused child PRs that each
stand alone. One problem per PR still holds, and the stack merges bottom-up.

External PRs run CI under `pull_request`, so fork code gets a read-only token and no repository
secrets. Do not add a workflow that installs, builds, or tests untrusted code under
`pull_request_target`; [pr-size.yml](../../.github/workflows/pr-size.yml) is the narrow exception and
reads PR commits only as passive git data.

### Upstream sync designations

`upstream-sync` is a protected designation, not a taxonomy tag: a verified designation forces the
full CI pipeline (Windows included) plus the `Upstream Sync Merge` identity validation on a sync PR,
and an invalid or unproven claim forces the same full run and fails `Check`. Only maintainers/triage
may attach or remove it, plus the reconciliation workflow's own official `github-actions[bot]`
writes; [upstream-sync-pr.yml](../../.github/workflows/upstream-sync-pr.yml) removes unauthorized
additions and restores unauthorized removals of a provable designation.

The fork-boundary check resolves the designation through `resolveUpstreamSyncDesignation` in
[upstream-sync-pr.cjs](../../.github/scripts/upstream-sync-pr.cjs), executed from trusted base code:

- Exclude only PRs whose designation resolves to `designated`. Nothing else is a sync PR.
- `invalid` results and lookup errors mean no exclusion, and the error must be surfaced; never fail
  open into skipping the boundary check.
- Never infer the designation from the raw label's presence, branch name, PR title or body, or the
  author. Those are all attacker-controlled inputs; the resolver's timeline and permission proof is
  the only source of truth.
