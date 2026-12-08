# T3 Code ++ guide

This guide governs contributions and agent work in `WianVDM/t3code`. It takes precedence over inherited upstream guidance where they conflict.

## Remotes and upstream contact

- `origin` is `WianVDM/t3code`. `upstream` is `pingdotgg/t3code`, fetch-only with push disabled.
- Maintainer and agent work stays in the fork: never push, open a PR, file an issue, or send anything else to `pingdotgg/t3code`. Keep all work and reports in `WianVDM/t3code`. Security reports follow [the fork's security policy](../.github/SECURITY.md).

## Issues and pull requests

- Link each PR to the issue it addresses. Use sub-issues to divide multi-part work into focused, reviewable units.
- Keep each PR to [one problem](../.github/CONTRIBUTING.md#one-problem), including only the changes that problem needs.
- This fork is solo maintained. External PRs get best-effort review: no vouching step, no automatic closure, and no requirement that an advisory bot (CodeRabbit) approves. Say plainly when a PR is out of scope.
- Merge with squash. Conventional commit titles use plain language: `fix(web): new threads no longer spike CPU`.
- Green means the `Check`, `Agent context budget`, and `Fork Boundaries` check runs pass. Those three are required; advisory bot comments are input, not gates.
- Persistence must stay compatible with existing state: additive migrations, no breaking rewrite of stored events, rows, or the SQLite schema, since worktrees and long-lived installs read the same database.
- UI changes need before/after images. Motion or timing needs a short video. Upload PR evidence to GitHub. Never commit PR-only screenshots or assets such as `.github/pr-assets/`.
- A large integration may land as a main PR plus focused stacked child PRs that each stand alone, instead of one unfocused diff. The stack merges bottom-up.
- `agent-context-increase` is for a deliberate, argued override of the context budget check. Apply it only when the added context earns its cost on every load.
- When babysitting: call `watch_pull_request` and end your turn. T3 Code wakes you on checks, comments, or conflicts. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new. Stop when `Check`, `Agent context budget`, and `Fork Boundaries` pass on the latest commit.

See [fork development and merging](docs/development.md#merging-pull-requests) for the CI details and [upstream sync designations](docs/development.md#upstream-sync-designations).

## ++ architecture

Follow [plusplus/ARCHITECTURE.md](ARCHITECTURE.md) for ++ directory conventions, upstream ownership, and seam rules.

++ code imports its workspace's upstream modules only through `src/plusplus/facade.ts` or `facade.<area>.ts` (check 7).

## Upstream syncs and releases

Follow [the release runbook](docs/release.md#updating-from-upstream) for upstream syncs and [releases](docs/release.md). The workflow gate in `scripts/upstream-sync.ts` keeps upstream workflows from running on the fork: `prepare` and `dry-run` halt on a new or renamed workflow, a new `pull_request_target` or `workflow_run` trigger (cleared only by moving the file to `workflows.disabled`), or a new call to a workflow outside `workflows.allowed`; `verify` halts while a workflow in `workflows.disabled` is active on GitHub or the workflow state cannot be read. Clear a halt on the sync branch by listing the file in `workflows` in [seams.json](seams.json) before pushing, and disable each `disabled` file on GitHub (`prepare` prints the command). GitHub only knows a new workflow file once a pushed branch carries it, so `verify` names those and you disable them right after the first push. Still check by hand that no restored workflow's jobs stopped being skipped on the fork.

## Fork user and operations docs

- [Development and merging](docs/development.md)
- [Updating](docs/updating.md)
- [Usage limits](docs/usage.md)
- [Relay deployment](docs/relay.md)

## Verification and security

Follow the [verification expectations](../AGENTS.md#verifying) and report vulnerabilities through [the fork's security policy](../.github/SECURITY.md).

## Inherited upstream policies

Upstream's vouching and automatic closure of outside PRs, [release process](../docs/operations/03_release.md), and upstream's hosted deploy pipeline (`app.t3.codes` aliases) do not govern this fork. Leave those policies in inherited upstream files.
