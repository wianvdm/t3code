# T3 Code ++ architecture: thin seams over upstream

Evidence: main 9198e24bb0, last merged upstream ca81b7b97a, fork delta audit #158 (358 registry rows). Rules from #157 lead the code: the `workflows.disabled`/`allowed` gate lands in #161, registry v2 in #162, replay and check 4's replay identity in #163, the resolver and `resolve` in #164, op conversion and non-TypeScript-only `text` anchors in #165, the identity scan reading `identityAllowList` in #166, the `divergentTests` skip seam and closing job in #167, the `.github/README.md` front page in #172, the i18n overlay in #177, the facades in #183 and the recorded per-sync rates in #185; until each closes, the scripts enforce the previous rule, if any.

## Model

Upstream T3 Code stays almost byte-identical in the fork. ++ code, tests, docs and release tooling live in ++-owned paths. Where ++ must change upstream behaviour, the upstream file carries the smallest possible hook (one import plus one call, mount or config line), and the ++ side does the work. Every hook is listed in a seam registry with a fingerprint of the upstream region it depends on. On every upstream merge a report says which upstream regions changed under which ++ features, so the maintainer either adapts the ++ code or drops the ++ change because upstream now does the same thing. Upstream-to-fork syncs stay real merges through `scripts/upstream-sync.ts`. Nothing is ever sent to upstream.

## Ownership

A path is **upstream-owned** when it exists at the registry's `upstreamRef` (the last merged upstream commit). Every other path is **++-owned**. Git answers this at check time, so there is no path-ownership list to maintain. If upstream later adds a file at a ++ path (add/add), the resolver renames the ++ file to `<name>.plusplus.<ext>`, rewrites every importer's specifier and takes upstream's file. An applied migration is never renamed: that halts the sync (④, Per-merge report). Every add/add is a convergence signal (⑤): upstream may now ship what ++ does.

## Rules for upstream-owned files

Allowed, each with a registry entry:

| Mechanism   | What it is                                                                                      | When                                                                                                                                                                                                                                                                                                                                                                                                                        |
| :---------- | :---------------------------------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `hook`      | One added import plus one added call, argument, spread or return wrap. Upstream lines untouched | Default for code                                                                                                                                                                                                                                                                                                                                                                                                            |
| `mount`     | One typed ++ JSX mount (#82) or one sidecar field (#80)                                         | Web UI and contracts                                                                                                                                                                                                                                                                                                                                                                                                        |
| `config`    | One entry in a manifest or config (workspace, tsconfig path, knip entry, pointer line in a doc) | Wiring only                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `override`  | Replace one upstream statement or expression with a ++ call                                     | Only when an addition cannot do it. `reason` says why; `issue` plus `expires` or `permanent` say how long. Includes in-place bug fixes, which are dropped once upstream fixes it. Two standing uses: identity literals (`permanent`, one per literal), and wrapped upstream exports: an override that calls the ++ decorator directly from `packages/plusplus`, or a startup slot only when the decorator cannot live there |
| `swap`      | Build-time alias that resolves an upstream module to a ++ module                                | Defined and unused. Only when a whole module must differ. The alias line is its own `config` seam                                                                                                                                                                                                                                                                                                                           |
| `generated` | File produced by a command (`agentContextBudget.json`)                                          | Never hand-merged: take upstream, regenerate                                                                                                                                                                                                                                                                                                                                                                                |
| `legacy`    | Fork delta that predates the registry, recorded by size only                                    | Bootstrap only. May not be added by a PR; may grow only when the PR raises its recorded size, which the guard lists for review                                                                                                                                                                                                                                                                                              |

A file may mix mechanisms; every rule applies per seam.

Never:

- Delete, move or rename an upstream file or symbol. Disable it instead (workflows: repository setting, zero diff).
- Replace an upstream body with a re-export, or copy an upstream body into a ++ file. Import it and wrap it.
- Append ++ tests to an upstream test file. Added cases go in a `<module>.plusplus.test.ts` sibling. An upstream test whose assertion ++ changes stays byte-identical and goes on the expected-divergent test list (`divergentTests`), with the ++ assertion in the sibling. The named residual stays as registered overrides: non-vitest tests and platform skips.
- Rewrite an upstream doc, page or workflow. Restore it and keep the ++ version in a ++-owned sibling.
- Reformat, reorder or rename upstream lines around a hook.
- Fix an upstream bug without first checking upstream main for a fix. If one exists, take it.

## Where ++ things go

| Kind                                                                                    | Path                                                                                                                                                                                                                                                           |
| :-------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base ++ runtime: contract extensions, provider logic, anything upstream files hook into | `packages/plusplus/src/`                                                                                                                                                                                                                                       |
| ++ wrappers of upstream packages (usage limits, later #71 facades)                      | `packages/plusplus-extensions/src/`                                                                                                                                                                                                                            |
| Server, desktop, mobile code                                                            | `apps/server/src/plusplus/`, and `apps/{desktop,mobile}/src/plusplus/` when needed                                                                                                                                                                             |
| Web UI                                                                                  | `apps/web/src/plusplus/` (typed mounts)                                                                                                                                                                                                                        |
| ++ access to app internals                                                              | Facade files per workspace (`apps/*`, `packages/*`): `src/plusplus/facade.ts` plus optional `facade.<area>.ts` to keep load boundaries (for example web chat code out of the startup bundle). No other ++-owned file imports that workspace's upstream modules |
| ++ UI strings                                                                           | Per-app i18n overlay under `apps/{web,mobile}/src/plusplus/` with its own gt config (scan root `src/plusplus`). One seam in each upstream `gt.config.json` excludes that root; one loader seam per app merges the overlay                                      |
| Fork front page                                                                         | `.github/README.md` (GitHub shows it before the root one). Absolute links only; root `README.md` stays upstream's                                                                                                                                              |
| Assets                                                                                  | `assets/fork/`                                                                                                                                                                                                                                                 |
| Tests of ++ modules                                                                     | Beside the module, in the ++ path                                                                                                                                                                                                                              |
| Tests of ++ behaviour reached through an upstream module                                | Sibling `<module>.plusplus.test.ts` beside the upstream module                                                                                                                                                                                                 |
| Rule doc, registry, sync history                                                        | `plusplus/ARCHITECTURE.md`, `plusplus/seams.json`, `plusplus/sync-history.json`                                                                                                                                                                                |
| ++ user and maintainer docs                                                             | `plusplus/docs/` (install, FAQ, release runbook)                                                                                                                                                                                                               |
| ++ workflows                                                                            | `.github/workflows/plusplus-*.yml` (GitHub requires that directory)                                                                                                                                                                                            |
| ++ tooling                                                                              | New files in `scripts/`. Existing fork scripts keep their names                                                                                                                                                                                                |

Dependency direction: upstream code imports ++ only through a registered seam. `packages/plusplus` is the base those seams import, so it depends on no upstream workspace package except `@t3tools/contracts`, which depends on nothing in the workspace. ++ code that wraps another upstream package (`shared`, `provider-*`) goes in `packages/plusplus-extensions`, which may import upstream packages and the base; only apps depend on it. Breaking this makes a package cycle vp refuses to run.

## Seam registry: `plusplus/seams.json`

JSON so workflow `.cjs` scripts and TS tools read it without a build. One schema, version 2, validated with Effect Schema in `scripts/seamRegistry.ts`; v1 files stay readable. Values below are illustrative.

```json
{
  "version": 2,
  "upstreamRef": "ca81b7b97a1c4b91e5ac25768d0f6629f37732fd",
  "renameSimilarity": 50,
  "features": { "context-bridge": { "title": "Context bridge", "issue": 35 } },
  "files": {
    "apps/server/src/provider/ClaudeProvider.ts": {
      "delta": [10, 2],
      "seams": [
        {
          "id": "context-bridge.claude-skills",
          "feature": "context-bridge",
          "mechanism": "override",
          "op": { "kind": "wrapCall", "callee": "withContextBridgeSkills" },
          "anchor": {
            "node": {
              "symbol": "checkClaudeProviderStatus",
              "kind": "CallExpression",
              "text": "discoverClaudeSkills("
            }
          },
          "reason": "Skill discovery needs the ++ context bridge settings.",
          "issue": 35,
          "expires": "2027-06-30",
          "fingerprint": "sha256:3f9c0a1b7d2e4c56"
        }
      ]
    },
    "apps/server/src/terminal/Manager.ts": { "delta": [15, 0], "legacy": true }
  },
  "siblings": [
    {
      "feature": "release",
      "upstream": "docs/operations/release.md",
      "plusplus": "plusplus/docs/release.md",
      "fingerprint": "sha256:9a0e5c…"
    }
  ],
  "workflows": { "disabled": ["publish-aur.yml"], "allowed": ["ci.yml"] },
  "divergentTests": [
    {
      "file": "apps/server/src/cli/pair.test.ts",
      "title": "prints the protocol-mismatch hint",
      "fingerprint": "sha256:51c27d0e9b3a8f14",
      "seam": "fork-cli.pair-protocol-message"
    }
  ],
  "identityAllowList": ["docs/user/faq.md"]
}
```

- `delta` is `[added, removed]` from `git diff --numstat <upstreamRef> HEAD -- <path>`: the fork's whole footprint in that file.
- A binary file has no line counts in numstat and records `[0, 0]`.
- `legacy: true` entries carry only `delta`. The bootstrap wrote one per upstream file the fork already changed: 291 of the 358 rows at #158's audit, 26 of them `[0, n]` (24 deleted, 2 with lines only removed). They retire move by move (Current conflict classes).
- `op` is a typed edit with its payload, which the resolver replays as a text splice at a syntax node: `insertImport` (optional raw `statement` for namespace/default/multiline imports), `insertStatement`, `addArgument`, `insertProperty`, `addJsxChild` (additive); `wrapCall`, `replaceNode`, `replaceText` (replacing; `replaceText` only outside TypeScript); `setKey` (additive on a new key, replacing on an existing one). Every non-generated seam carries one; `seamRegistry check` enforces that rule and replay identity on every seamed file.
- Anchor variants `import` (`{ from }`, plus `specifier` for a `replaceNode` on one specifier) and `node` (`{ symbol, kind, text }`) join `key` and `file`.
- `group` (optional) joins seams that halt together and share one decision; a resolution recorded on one member replays to every member.
- Overrides carry `issue` plus `expires` (a date) or `permanent: true`.
- `renameSimilarity` pins git's rename-detection threshold, so an upstream rename of a seamed file re-keys its row the same way on every run.
- Registry lists: `workflows.disabled` and `workflows.allowed` (upstream workflows disabled on the fork, and those allowed to run); `divergentTests` (expected-divergent upstream tests: file and title, body fingerprint, seam id); `identityAllowList` (paths where an upstream identity string may stay).
- `swap` seams add `"target": "<++ module>"`; their anchor is `{ "file": true }`.

### Anchors and fingerprints

The fingerprint covers only the upstream region the hook depends on, so unrelated upstream edits elsewhere in the file do not flag it. It is computed from upstream's text at `upstreamRef`, never from the fork's file.

| Anchor            | Region located at a given upstream commit                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| :---------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node`            | TS/TSX parsed with the repo's TypeScript. The node of `kind` whose normalized text contains `text`, inside `symbol`. Reserved symbol `$file` scopes the match to the whole file for anonymous top-level expressions and halts on ambiguity. Region = that node plus the kinds of its enclosing control-flow ancestors up to the enclosing function                                                                                                                                             |
| `import`          | The value import declaration from `from` (a type-only import is a different node), or one `specifier` of it. Region = the import statement. When upstream has no import from that module, `insertImport` anchors at the end of the import block and its fingerprint covers nothing                                                                                                                                                                                                             |
| `symbol`          | v1. Dotted name (`UsageOverview`, `Foo.bar`) resolves a top-level declaration, then members. Region = the declaration's text without leading comments. When an `export const X` and an `export type X` share the name, the value declaration is the match; two values (overloads) are `ambiguous`                                                                                                                                                                                              |
| `symbol` + `text` | v1. The one line inside that symbol whose trimmed text contains `text`, plus 2 lines either side                                                                                                                                                                                                                                                                                                                                                                                               |
| `text`            | Same, searched in the whole file. Non-TypeScript files only (Markdown, YAML, shell). TypeScript and JavaScript reject a text-only anchor with or without an op (#184 rule 3)                                                                                                                                                                                                                                                                                                                   |
| `key`             | Dotted key path in JSON or YAML (`scripts.knip:check`, `jobs.release`), or an array of literal segments such as `["exports", "./plusplus/x"]` for keys containing dots. Region = the serialized JSON value, or for YAML the key line plus its indented block and any block sequence at the key's own indent. Dotted JSON paths split on `.`; a duplicated JSON key resolves to its last value. YAML support covers block mappings only; flow mappings, anchors and aliases locate as `missing` |
| `file`            | Whole file (swaps, siblings, whole-file seams such as `.github/SECURITY.md`)                                                                                                                                                                                                                                                                                                                                                                                                                   |

Normalize (LF endings, trailing whitespace stripped, outer blank lines dropped; Markdown also collapses runs of spaces, so a re-padded table is no change; YAML keeps its spaces exactly), hash with SHA-256, store the first 16 hex chars. Not found gives `missing`; more than one match gives `ambiguous`. Both fail `node scripts/seamRegistry.ts check` and block the sync refresh until the anchor is fixed.

The resolver locates each op's anchor on a three-rung ladder: (1) the node inside the named symbol; (2) symbol missing or renamed: the same node kind with the same normalized text anywhere in the file; (3) the anchor text, unique in the file. A rung 2 or 3 match applies `insertImport` with a flag and halts any other op (①); all rungs missing, or an ambiguous last rung, halts ①.

Canonical insert order: where upstream added something exactly where an op inserts, imports, object, array and list entries, and manifest keys go upstream's additions first, then the op payload, and the placement is flagged. Nothing else is reordered: statements and JSX children halt ②, because their order is behaviour.

## Per-merge report

`scripts/upstream-sync.ts` builds it for any upstream ref U: in the daily dry run (job summary and artifact) and in the sync PR hotspot comment, split across continuation comments when needed. Both surfaces use the same renderer and end with the resolver dry run (#184 rule 8): each path's resolver rule and every stop (path and reason), with an explicit empty stop list. Grouped by ++ feature, each seam and sibling shows its state (`same`, `changed`, `missing`, `ambiguous`, `file-deleted`, comparing the region at `upstreamRef` with U), whether `git merge-tree` reports a conflict on its path, and for `changed`, upstream's diff of that region with the prompt "adapt ++ or drop the ++ change".

Then: legacy files U touches (by path, with conflict flag), conflict paths and hunks outside the registry, and fork deltas with no entry (should be none). The daily dry run stays report-only: drift is information, and it fails only when the report cannot be computed. A registry refresh that would fail in `verify` (a lost anchor, an unregistered fork delta) is listed under its own heading and does not stop the test lanes.

Inside a sync the same states decide halts, numbered as in #157: ① anchor lost, ② genuine overlap, ③ no ops to replay (a legacy row, or fork delta with no row), ④ gate failed, ⑤ convergence and ⑥ sibling drift (flags only). `missing`, `ambiguous` or `file-deleted` on a seam in a file upstream touched halts that file (①). `changed` halts that file (②) when both sides changed the same child or token of a replaced node, upstream changed the ancestor path of the anchor (its control-flow ancestors, plus any return, throw, break or continue before the anchor statement), or upstream inserted a statement or JSX child at the point an op inserts one. A token edit to an additive op's anchor statement only flags.

After the sync PR resolves the stops, `verify` stages the refresh (and refuses while an anchor or a fork delta cannot be refreshed) and `finish` re-runs it and commits the merge. The refresh sets `upstreamRef` to the merged commit, recomputes every fingerprint and delta, and appends paths, hunks and affected features to `plusplus/sync-history.json`. The `seams.json` diff in the sync PR is the record of what was adapted or dropped.

## PR guard

`scripts/check-fork-boundaries.ts` (CI job `Fork Boundaries`) compares the PR head's registry and tree with the base. Policy and the checker itself come from the base; the head's registry is only decoded as JSON, so head code never runs. The job is required on main: the ruleset requires `Check`, `Agent context budget`, and `Fork Boundaries`. `Check` and `Fork Boundaries` are jobs in `.github/workflows/ci.yml`; `Agent context budget` is the `budget` job in `.github/workflows/agent-context-budget.yml`. The ruleset names these checks, so moving a required job to another workflow (a `plusplus-*.yml`) means changing the branch ruleset with it. In `ci.yml` the job still runs with `continue-on-error` and outside `Check`'s `needs`; only the ruleset requirement makes it gate. Three limits keep it short of a real gate: a PR that edits `ci.yml` runs its own copy of the job; the job restores the shared CI dependency cache (`setup-ci-deps`), which an earlier run of the same PR can seed; and the `changes` job runs `ci-changes` and `upstream-sync-pr.cjs` from the PR merge checkout, so a same-repo branch can forge the `upstream_sync` and `sync_designation_error` outputs. The trusted-base `sync` job still requires a same-repo `sync/upstream-v*` head and an exact [base, tag] merge, so the exemption still needs a maintainer-pushed merge. Any of the three can forge the result, so the guard catches honest mistakes and makes registry growth reviewable but is not a gate against a hostile PR. The job holds a read-only token and no secrets. An airtight guard needs a ruleset-required workflow that restores no cache. For each PR except designated upstream-sync PRs (#50):

0. The head registry's `upstreamRef` must equal the base's. Only a sync merge moves it.
1. A changed upstream-owned path with no `files` entry fails, and so does an entry whose file no longer differs from upstream.
2. A touched file's recorded `delta` must equal its numstat delta: a higher actual delta fails (raise the entry), and so does a recorded delta above the actual one, which would leave slack for later growth. `legacy` entries are bootstrap-only: a PR may not add one, nor convert a seams entry to one, so the legacy count may only fall on every PR, including designated sync PRs; the sync dry-run summary shows the trend. An existing one may grow when the PR raises its `delta` to the actual figure, and check 5 lists it as raised.
3. A deleted or renamed upstream-owned path fails.
4. Anchors of touched entries and siblings must resolve at `upstreamRef` with matching fingerprints, and a touched file whose non-generated seams all carry ops must pass replay identity: `replay(upstream file at upstreamRef, ops in registry order)` equals the fork file byte for byte. Added or edited non-generated seams must carry an op and pass replay identity for their file; the head registry also rejects an unchanged non-generated op-less seam. Op-less generated seams are exempt and do not suppress replay of other seams. Untouched entries' anchors and replay are not re-checked.
5. The check summary lists every entry the PR adds, raises or removes, every new seam, and every other registry edit (a changed or removed seam, a seams entry converted to `legacy`, a changed sibling), so each is a visible maintainer decision.
6. Identity scan: every changed file, and every file whose `identityAllowList` entry the PR removes, must not name the upstream repository unless it is allowed (an allow-listed path, or a file with an override seam). An unallowed hit fails. Each allow-list entry the PR adds is listed in the check 5 summary for review and does not fail.
7. Facade imports: a path absent at `upstreamRef` (++ owned) in `apps/*/src` or `packages/*/src` may not import an upstream-owned module of its workspace by relative or `~/` specifier. It goes through `<workspace>/src/plusplus/facade.ts` or `facade.<area>.ts`. Tests and the facade files themselves are exempt. An unresolved specifier is allowed.
8. Migrations: the head registry may not contain an entry for `apps/server/src/persistence/Migrations.ts`, and a diff may not rename or delete a migration file (`*.test.ts` excluded) under `apps/server/src/persistence/Migrations/` that existed at the base. Adding a migration is allowed.
9. Zero-delta fork lines (#184 rule 1): on every PR, a registry row with added fork lines in an upstream-owned zero-delta file fails unless all its seams are reasoned registered overrides, or it is a test row whose legacy reason names an approved residual (`++ service fixture:`, `++ type changes:`, `Non-vitest test:`, `Platform skip:`, `Windows Tests runs this file:`). ++-owned rows are excluded. A residual row converted to seams needs override seams with `issue` and `permanent`. Docs are `*.md` and `*.mdx`; i18n is `apps/{web,mobile}/src/i18n/translations/*.json`; workflows are `.github/workflows/**`; tests are `*.test.*` and `__tests__/` files.
10. Override lifetimes (#184 rule 4): on a non-sync PR, an added or edited override needs `issue` plus `expires` or `permanent: true`; expired overrides are listed on every PR.
11. Shared module groups (#184 rule 5): consumer overrides whose import anchors name the same upstream module share one `group` id, regardless of specifier; missing or differing groups fail.

A designated sync PR skips checks 0-5 (except check 2's legacy-count rule) and 9, still runs check 6 (upstream files arrive only through a sync PR), check 7 and check 8, and otherwise runs the whole-registry check of `node scripts/seamRegistry.ts check` on its head, and its head must be a merge commit whose second parent is the registry's `upstreamRef`. Check 8 allows a sync deletion of a migration upstream removed (present at the base registry's `upstreamRef`, absent at the head's); deletions of ++-owned migrations still fail. The exemption comes from the `changes` job's `upstream_sync` and `sync_designation_error` outputs plus the `sync` job's result, never from labels, title or branch. `vp run check:changed` runs the same checker on the working tree without the CI exemption, which needs `--head`. The app's Checks step runs `scripts/check-fork-boundaries.ts` through `apps/server/src/plusplus/upstreamMerge/checkList.ts`, with `UPSTREAM_SYNC_FINISH_TAG` set while the merge is pending (a manual `vp run check:changed HEAD` needs the same variable). That working-tree run then takes the designated-sync checks only if the merge in progress has exactly one `MERGE_HEAD`, equal to the commit of `refs/upstream-sync/<tag>` (where prepare fetches the release; a plain tag of that name never counts) and to the `upstreamRef` of the registry in a snapshot of the working tree (tracked and unignored files, staged or not). Otherwise it stays checked and the moved `upstreamRef` fails.

## Existing machinery

| Thing                                                                                                                    | Fate                                                                                                                                                                                                                                                                                                                                                                             |
| :----------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The retired path inventory and its validator (+test)                                                                     | Gone. `conflictHistory` moved to `plusplus/sync-history.json`; `exceptions` became `reason` text on legacy entries. Path categories are replaced by the git ownership rule                                                                                                                                                                                                       |
| `scripts/check-fork-boundaries.ts`                                                                                       | Enforces the PR guard above. Anchors come from `seamRegistry.ts`, so it parses no TypeScript itself                                                                                                                                                                                                                                                                              |
| `scripts/upstream-sync.ts`, dry-run and sync-PR workflows                                                                | Keep. The resolver lives here: `prepare` merges and resolves every upstream-touched path by rule, leaving only stops, and `resolve` re-runs it on the in-progress merge once stops are fixed. `verify` runs the local gates; typecheck and test suites run in the sync PR's CI. Report section replaces `classifyPath` from `pr-ownership-label.cjs`; `finish` gains the refresh |
| `.github/scripts/pr-ownership-label.cjs`                                                                                 | Keep the labels; derive "touches upstream" from the git rule and features from the registry; delete its 33-entry seam list                                                                                                                                                                                                                                                       |
| `packages/plusplus`, `packages/plusplus-extensions`, `apps/web/src/plusplus`, #80 sidecar, #82 mounts, `forkIdentity.ts` | Keep. They are the ++ side of the seams                                                                                                                                                                                                                                                                                                                                          |

## Current conflict classes (audit #158, upstreamRef ca81b7b97a)

358 registry rows: 46 seamed, 21 generated, 291 legacy. Six syncs (v0.1.6 to v0.1.16) produced 358 conflicts; in v0.1.12, 44 of 62 were on legacy rows. Legacy rows retire through the moves below, in this order, one PR series per move.

| Class (rows, issue)                                          | Handling                                                                                                                                                                                         |
| :----------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M2 docs, `.github` meta, workflows, deleted files (56, #172) | Restore upstream text and every deleted file; disable restored workflows and list them in `workflows.disabled`. ++ content in siblings (`plusplus/docs/`, `.github/README.md`, `plusplus-*.yml`) |
| M9 manifests and configs (13, #173)                          | One `setKey` seam per ++ change (Vite configs: a `node`-anchored op); the lockfile regenerates by rule                                                                                           |
| M1 ++ tests in upstream test files (95, #174)                | Added cases move to `<module>.plusplus.test.ts` siblings; changed assertions become `divergentTests` entries (#167)                                                                              |
| M4 usage and moved bodies (17, #175)                         | Restore upstream bodies; ++ decorates upstream's result by calling the decorator from `packages/plusplus` in an override, or through a startup slot only when the decorator cannot live there    |
| M6 identity (31, #176)                                       | One `permanent` `replaceNode` override per literal, reading `packages/plusplus/src/forkIdentity.ts`                                                                                              |
| M3 i18n catalogs (20 `generated` rows, #177)                 | ++ strings move to the per-app overlay; upstream catalogs return to byte-identical                                                                                                               |
| M7 hosts and contracts (20, #178)                            | One typed mount per ++ slot in the host component; contract additions as sidecar fields                                                                                                          |
| M5 adapters and drivers (20, #179)                           | A small fixed set of ++ lifecycle hooks per adapter; ++ contributors hold the state                                                                                                              |
| M2b scripts with ++ behaviour (13, #180)                     | Wrapped by ++ scripts, or a few overrides                                                                                                                                                        |
| M8 projections (1, #181)                                     | A ++ service behind one layer hook, with a table-set gate                                                                                                                                        |
| M10 remaining code (25, #182)                                | A seam design per file, ending in an M4, M5 or M7 shape                                                                                                                                          |
| Facades (#183)                                               | ++ files reach app internals only through the workspace's facade files. Check 7 enforces it as an error at count 0                                                                               |
| Already seamed (46, #165)                                    | Every seam converts to a typed op; replay identity then covers the whole registry                                                                                                                |
| Generated (`agentContextBudget.json`, 1)                     | Take upstream, regenerate                                                                                                                                                                        |

## Where this doc lives

`plusplus/ARCHITECTURE.md`, beside the registry. `AGENTS.md` and `CONTRIBUTING.md` each point to `plusplus/GUIDE.md`, which links this doc.

## Non-goals

- Rebasing, patch stacks, merge drivers (`merge=ours`), or a build-time overlay for everything. Typed ops are per-seam registry data replayed inside a real merge, not a patch series.
- Sending fixes or issues upstream.
- Gating on rates. Each sync records the share resolved by rule per unit (one upstream-touched path with fork delta), per upstream event (one upstream change counted once) and per sync, plus the gate-halt count. They are planning figures and gate no PR.
- Retiring legacy rows in one sweep. They retire on a plan: the ordered moves of #157 (Current conflict classes), one PR series per move.
- Token-efficiency work (#72 to #78) and the guidance file (#46); both follow these rules.
