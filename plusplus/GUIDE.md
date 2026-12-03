# T3 Code ++ guide

This guide governs contributions and agent work in `WianVDM/t3code`. It takes precedence over inherited upstream guidance where they conflict.

## Remotes and upstream contact

- `origin` is `WianVDM/t3code`. `upstream` is `pingdotgg/t3code`, fetch-only with push disabled.
- Maintainer and agent work stays in the fork: never push, open a PR, file an issue, or send anything else to `pingdotgg/t3code`. Keep all work and reports in `WianVDM/t3code`. Security reports follow [the fork's security policy](../.github/SECURITY.md).

## Issues and pull requests

- Link each PR to the issue it addresses. Use sub-issues to divide multi-part work into focused, reviewable units.
- Keep each PR to [one problem](../CONTRIBUTING.md#one-problem), including only the changes that problem needs.
- The solo maintainer self-reviews every PR and merges only when `Check`, `Agent context budget`, and `Fork Boundaries` pass.

## ++ architecture

Follow [plusplus/ARCHITECTURE.md](ARCHITECTURE.md) for ++ directory conventions, upstream ownership, and seam rules.

++ code imports its workspace's upstream modules only through `src/plusplus/facade.ts` or `facade.<area>.ts` (check 7).

## Upstream syncs and releases

Follow [the release runbook](docs/release.md#updating-from-upstream) for upstream syncs and [releases](docs/release.md). The workflow gate in `scripts/upstream-sync.ts` keeps upstream workflows from running on the fork: `prepare` and `dry-run` halt on a new or renamed workflow, a new `pull_request_target` or `workflow_run` trigger (cleared only by moving the file to `workflows.disabled`), or a new call to a workflow outside `workflows.allowed`; `verify` halts while a workflow in `workflows.disabled` is active on GitHub or the workflow state cannot be read. Clear a halt on the sync branch by listing the file in `workflows` in [seams.json](seams.json) before pushing, and disable each `disabled` file on GitHub (`prepare` prints the command). GitHub only knows a new workflow file once a pushed branch carries it, so `verify` names those and you disable them right after the first push. Still check by hand that no restored workflow's jobs stopped being skipped on the fork.

## Verification and security

Follow the [verification expectations](../AGENTS.md#verifying) and report vulnerabilities through [the fork's security policy](../.github/SECURITY.md).

## Inherited upstream policies

Upstream's vouching and automatic closure of outside PRs, [release process](../docs/operations/03_release.md), and upstream's hosted deploy pipeline (`app.t3.codes` aliases) do not govern this fork. Leave those policies in inherited upstream files.
