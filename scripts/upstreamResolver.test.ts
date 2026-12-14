import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, expect, it } from "vite-plus/test";

import { fingerprintOf, type Seam, type SeamAnchor, type SeamOp } from "./seamRegistry.ts";
import { mergeRoutedStops, regenerateLockfile } from "./upstream-sync.ts";
import {
  haltOrReadyEvent,
  lockfileScopeBreaches,
  lockfileStops,
  mergeStops,
  pathEvents,
  plusplusRenamedPath,
  resolvePath,
  resolveUpstreamPaths,
  rewriteImporterSpecifiers,
  stopsOf,
  syncStartedEvent,
  type PathFacts,
  type ResolverRegistry,
} from "./upstreamResolver.ts";

const PLACEHOLDER = "sha256:0000000000000000";
const MIGRATION_PATH = "apps/server/src/persistence/Migrations/030_Example.ts";

const seamOf = (
  id: string,
  anchor: SeamAnchor,
  op?: SeamOp,
  extra: Partial<Pick<Seam, "group" | "mechanism">> = {},
): Seam => ({
  id,
  feature: "feature",
  mechanism: "hook",
  anchor,
  fingerprint: PLACEHOLDER,
  ...(op === undefined ? {} : { op }),
  ...extra,
});

const registryOf = (
  files: ResolverRegistry["files"],
  siblings: ResolverRegistry["siblings"] = [],
): ResolverRegistry => ({ files, siblings });

const seamedRow = (...seams: [Seam, ...Array<Seam>]) => ({
  delta: [1, 0] as [number, number],
  seams,
});
const legacyRow = { delta: [3, 0] as [number, number], legacy: true as const };

const CODE = [
  'import { a } from "./x";',
  "",
  "export function run() {",
  "  const value = compute(1, 2);",
  "  return value;",
  "}",
  "",
].join("\n");
const COMPUTE_ANCHOR: SeamAnchor = {
  node: { symbol: "run", kind: "CallExpression", text: "compute(" },
};
const ADD_ARGUMENT: SeamOp = { kind: "addArgument", text: "3", position: "after" };
const CODE_WITH_ARGUMENT = CODE.replace("compute(1, 2)", "compute(1, 2, 3)");
const UPSTREAM_REWRITE = CODE.replace(
  "export function",
  "// upstream added a comment\nexport function",
);

const facts = (path: string, rest: Omit<PathFacts, "path">): PathFacts => ({ path, ...rest });

describe("path classes", () => {
  const I18N_CATALOG = "apps/web/src/i18n/translations/de.json";
  const SEAMED_PATH = "apps/web/src/feature.ts";
  const seamedRegistry = registryOf({
    [SEAMED_PATH]: seamedRow(seamOf("feature.arg", COMPUTE_ANCHOR, ADD_ARGUMENT)),
    "apps/web/src/old-name.ts": seamedRow(seamOf("feature.moved", COMPUTE_ANCHOR, ADD_ARGUMENT)),
    "apps/web/src/gone.ts": seamedRow(seamOf("feature.gone", COMPUTE_ANCHOR, ADD_ARGUMENT)),
    "apps/web/src/legacy.ts": legacyRow,
    "apps/server/src/provider/agentContextBudget.json": seamedRow(
      seamOf("generated.budget", { file: true }, undefined, { mechanism: "generated" }),
    ),
    [I18N_CATALOG]: seamedRow(
      seamOf("generated.i18n", { file: true }, undefined, { mechanism: "generated" }),
    ),
    "pnpm-lock.yaml": seamedRow(
      seamOf("generated.lock", { file: true }, undefined, { mechanism: "generated" }),
    ),
  });

  type Row = readonly [
    name: string,
    registry: ResolverRegistry,
    facts: PathFacts,
    expected: {
      class: string;
      action: string;
      stops?: ReadonlyArray<number>;
      flags?: ReadonlyArray<number>;
    },
  ];

  const rows: ReadonlyArray<Row> = [
    [
      "++-owned",
      registryOf({}),
      facts("apps/web/src/plusplus.ts", { base: undefined, theirs: undefined, fork: "ours" }),
      { class: "plusplus-owned", action: "KeepOurs" },
    ],
    [
      "add/add renames the ++ file and flags it",
      registryOf({}),
      facts("apps/web/src/shared.ts", { base: undefined, theirs: "theirs", fork: "ours" }),
      { class: "add-add", action: "RenameForkFile", flags: [5] },
    ],
    [
      "add/add on a migration halts 4",
      registryOf({}),
      facts(MIGRATION_PATH, { base: undefined, theirs: "theirs", fork: "ours" }),
      { class: "add-add", action: "Stop", stops: [4] },
    ],
    [
      "new upstream path",
      registryOf({}),
      facts("apps/web/src/new.ts", { base: undefined, theirs: "theirs", fork: undefined }),
      { class: "new-upstream", action: "TakeUpstream" },
    ],
    [
      "upstream, no row, fork equals upstream's old blob",
      registryOf({}),
      facts("apps/web/src/plain.ts", { base: "old", theirs: "new", fork: "old" }),
      { class: "upstream-no-row", action: "TakeUpstream" },
    ],
    [
      "upstream and the fork both deleted a path with no row",
      registryOf({}),
      facts("apps/web/src/gone.ts", { base: "old", theirs: undefined, fork: undefined }),
      { class: "upstream-no-row", action: "TakeUpstream" },
    ],
    [
      "upstream, no row, fork has an unregistered delta",
      registryOf({}),
      facts("apps/web/src/plain.ts", { base: "old", theirs: "new", fork: "old plus ours" }),
      { class: "upstream-no-row", action: "Stop", stops: [3] },
    ],
    [
      "generated, fork has no delta",
      seamedRegistry,
      facts("apps/server/src/provider/agentContextBudget.json", {
        base: "{}",
        theirs: '{"a":1}',
        fork: "{}",
      }),
      { class: "generated", action: "TakeUpstream" },
    ],
    [
      "generated with a fork delta and no regenerator halts 4",
      seamedRegistry,
      facts(I18N_CATALOG, { base: '{"a":"x"}', theirs: '{"a":"y"}', fork: '{"a":"x","b":"++"}' }),
      { class: "generated", action: "Stop", stops: [4] },
    ],
    [
      "generated with a fork delta and a regenerator takes upstream",
      seamedRegistry,
      facts("pnpm-lock.yaml", { base: "lock 1", theirs: "lock 2", fork: "lock 1 plus ++" }),
      { class: "generated", action: "TakeUpstream" },
    ],
    [
      "sibling source takes upstream and flags a changed fingerprint",
      registryOf({}, [
        {
          feature: "f",
          upstream: "apps/web/src/sib.ts",
          plusplus: "apps/web/src/sib2.ts",
          fingerprint: fingerprintOf("old"),
        },
      ]),
      facts("apps/web/src/sib.ts", { base: "old", theirs: "new", fork: "old" }),
      { class: "sibling-source", action: "TakeUpstream", flags: [6] },
    ],
    [
      "sibling source with a fork delta halts 3 and keeps the flag",
      registryOf({}, [
        {
          feature: "f",
          upstream: "apps/web/src/sib.ts",
          plusplus: "apps/web/src/sib2.ts",
          fingerprint: fingerprintOf("old"),
        },
      ]),
      facts("apps/web/src/sib.ts", { base: "old", theirs: "new", fork: "old plus ours" }),
      { class: "sibling-source", action: "Stop", stops: [3], flags: [6] },
    ],
    [
      "seamed file replays",
      seamedRegistry,
      facts(SEAMED_PATH, { base: CODE, theirs: UPSTREAM_REWRITE, fork: CODE_WITH_ARGUMENT }),
      { class: "seamed", action: "Replay" },
    ],
    [
      "seamed, renamed upstream, re-keys then replays",
      seamedRegistry,
      facts("apps/web/src/new-name.ts", {
        renamedFrom: "apps/web/src/old-name.ts",
        base: CODE,
        theirs: UPSTREAM_REWRITE,
        fork: CODE_WITH_ARGUMENT,
      }),
      { class: "seamed-renamed", action: "Replay" },
    ],
    [
      "seamed, deleted upstream, halts 1",
      seamedRegistry,
      facts("apps/web/src/gone.ts", { base: CODE, theirs: undefined, fork: CODE_WITH_ARGUMENT }),
      { class: "seamed-deleted", action: "Stop", stops: [1] },
    ],
    [
      "legacy row halts 3",
      seamedRegistry,
      facts("apps/web/src/legacy.ts", { base: "a", theirs: "b", fork: "c" }),
      { class: "legacy", action: "Stop", stops: [3] },
    ],
  ];

  it.each(rows)("%s", (_name, registry, input, expected) => {
    const resolved = resolvePath({ registry, facts: input });
    expect(resolved.class).toBe(expected.class);
    expect(resolved.action._tag).toBe(expected.action);
    expect(resolved.stops.map((stop) => stop.stop)).toEqual(expected.stops ?? []);
    expect(resolved.flags.map((flag) => flag.flag)).toEqual(expected.flags ?? []);
  });

  it("add/add targets <name>.plusplus.<ext> and carries upstream's text", () => {
    const resolved = resolvePath({
      registry: registryOf({}),
      facts: facts("apps/web/src/shared.ts", { base: undefined, theirs: "theirs", fork: "ours" }),
    });
    expect(resolved.action).toEqual({
      _tag: "RenameForkFile",
      renamedPath: "apps/web/src/shared.plusplus.ts",
      text: "theirs",
    });
  });

  it("does not flag a sibling whose fingerprint is unchanged", () => {
    const resolved = resolvePath({
      registry: registryOf({}, [
        { feature: "f", upstream: "a.ts", plusplus: "b.ts", fingerprint: fingerprintOf("same") },
      ]),
      facts: facts("a.ts", { base: "same", theirs: "same", fork: "same" }),
    });
    expect(resolved.flags).toEqual([]);
  });

  it("lets a registry row win and adds the sibling flag on top", () => {
    const resolved = resolvePath({
      registry: registryOf(
        { [SEAMED_PATH]: seamedRow(seamOf("feature.arg", COMPUTE_ANCHOR, ADD_ARGUMENT)) },
        [
          {
            feature: "f",
            upstream: SEAMED_PATH,
            plusplus: "b.ts",
            fingerprint: fingerprintOf(CODE),
          },
        ],
      ),
      facts: facts(SEAMED_PATH, { base: CODE, theirs: UPSTREAM_REWRITE, fork: CODE_WITH_ARGUMENT }),
    });
    expect(resolved.class).toBe("seamed");
    expect(resolved.flags.map((flag) => flag.flag)).toEqual([6]);
  });

  it("re-keys a renamed seamed file and replays at the new path", () => {
    const resolved = resolvePath({
      registry: seamedRegistry,
      facts: facts("apps/web/src/new-name.ts", {
        renamedFrom: "apps/web/src/old-name.ts",
        base: CODE,
        theirs: UPSTREAM_REWRITE,
        fork: CODE_WITH_ARGUMENT,
      }),
    });
    expect(resolved.action).toEqual({
      _tag: "Replay",
      text: UPSTREAM_REWRITE.replace("compute(1, 2)", "compute(1, 2, 3)"),
      rekeyedFrom: "apps/web/src/old-name.ts",
    });
  });
});

describe("seamed files are replayed on upstream's text", () => {
  const PATH = "apps/web/src/feature.ts";
  const registry = registryOf({
    [PATH]: seamedRow(seamOf("feature.arg", COMPUTE_ANCHOR, ADD_ARGUMENT)),
  });

  it("returns a seam outcome, never git's merged text, when git merged the seam region clean", () => {
    const upstreamChangedCall = CODE.replace("compute(1, 2)", "compute(1, 2, 9)");
    const gitMerged = CODE_WITH_ARGUMENT.replace("compute(1, 2, 3)", "compute(1, 2, 9, 3)");
    const resolved = resolvePath({
      registry,
      facts: facts(PATH, { base: CODE, theirs: upstreamChangedCall, fork: gitMerged }),
    });
    expect(resolved.action).toEqual({ _tag: "Stop" });
    expect(resolved.seamResults.map((result) => [result.seamId, result.outcome])).toEqual([
      ["feature.arg", "halted"],
    ]);
    expect(pathEvents(resolved).map((event) => event._tag)).toEqual([
      "pathResolved",
      "seamOutcome",
    ]);
  });

  it("halts when upstream moved the seam anchor away", () => {
    const resolved = resolvePath({
      registry,
      facts: facts(PATH, {
        base: CODE,
        theirs: "export const unrelated = 1;\n",
        fork: CODE_WITH_ARGUMENT,
      }),
    });
    expect(resolved.action._tag).toBe("Stop");
    expect(resolved.stops).toHaveLength(1);
    expect(resolved.seamResults[0]!.outcome).toBe("halted");
  });
});

describe("grouped seams", () => {
  const GROUP = "usage-limits-split";
  const CONSUMERS = ["apps/web/src/A.tsx", "apps/web/src/B.tsx", "apps/mobile/src/C.tsx"] as const;
  const BASE = 'import { total } from "@t3tools/shared/usageLimits";\nexport const v = total();\n';
  const SPLIT =
    'import { total } from "@t3tools/shared/usageLimits/core";\nexport const v = total();\n';
  const importSeam = (id: string) =>
    seamOf(
      id,
      { import: { from: "@t3tools/shared/usageLimits", specifier: "total" } },
      { kind: "replaceNode", with: 'import { total } from "@t3tools/shared/usageLimitsCopy";' },
      { group: GROUP, mechanism: "override" },
    );
  const registry = registryOf({
    ...Object.fromEntries(
      CONSUMERS.map((path, index) => [path, seamedRow(importSeam(`usage.${index}`))]),
    ),
    "apps/web/src/Solo.tsx": seamedRow(importSeam("usage.solo")),
  });
  const decisions = resolveUpstreamPaths({
    registry,
    paths: CONSUMERS.map((path) => facts(path, { base: BASE, theirs: SPLIT, fork: BASE })),
  });

  it("emits one group stop listing every member path", () => {
    const stops = stopsOf(decisions);
    expect(decisions.every((entry) => entry.stops.length === 1)).toBe(true);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.path).toBeUndefined();
    for (const path of CONSUMERS) expect(stops[0]!.reason).toContain(path);
    expect(stops[0]!.reason).toContain(`group ${GROUP}`);
  });

  it("lists every group member on the stop, halted or not", () => {
    const [stop] = stopsOf(decisions);
    expect(stop!.paths).toEqual([...CONSUMERS, "apps/web/src/Solo.tsx"]);
  });

  it("still reports each member's seam outcome", () => {
    const outcomes = decisions.flatMap(pathEvents).filter((event) => event._tag === "seamOutcome");
    expect(outcomes).toHaveLength(CONSUMERS.length);
  });
});

describe("stops", () => {
  it("merges a path's ungrouped stops into one at the lowest number", () => {
    expect(
      mergeStops([
        { stop: 2, path: "a.ts", reason: "x" },
        { stop: 1, path: "a.ts", reason: "y" },
        { stop: 3, path: "b.ts", reason: "z" },
      ]),
    ).toEqual([
      { stop: 1, path: "a.ts", reason: "x; y" },
      { stop: 3, path: "b.ts", reason: "z" },
    ]);
  });

  it("names the lockfile breaches and missing packages as halt 4", () => {
    const breaches = lockfileScopeBreaches({
      changedEntries: ["left-pad@1.0.0", "zod@4.0.0", "@t3tools/plusplus@workspace"],
      allowedEntries: new Set(["zod@4.0.0", "@t3tools/plusplus@workspace"]),
    });
    expect(breaches).toEqual(["left-pad@1.0.0"]);
    expect(
      lockfileStops({ path: "pnpm-lock.yaml", breaches, missingFromStore: ["zod@4.0.0"] }).map(
        (entry) => entry.stop,
      ),
    ).toEqual([4, 4]);
    expect(lockfileStops({ path: "pnpm-lock.yaml", breaches: [], missingFromStore: [] })).toEqual(
      [],
    );
  });
});

describe("lockfile regeneration routing", () => {
  const FAKE_PNPM_SCRIPT =
    "process.stderr.write(process.env.FAKE_PNPM_STDERR);process.exitCode = 1;";

  const regenerateWithPnpmFailure = (stderr: string) =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawner = ChildProcessSpawner.make((command) =>
        native.spawn(
          ChildProcess.isStandardCommand(command) && command.command === "pnpm"
            ? ChildProcess.make(process.execPath, ["-e", FAKE_PNPM_SCRIPT], {
                stdin: "ignore",
                env: { FAKE_PNPM_STDERR: stderr },
                extendEnv: true,
              })
            : command,
        ),
      );
      const stops = yield* regenerateLockfile(process.cwd(), { targetRef: "HEAD" }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      return mergeRoutedStops(stops);
    }).pipe(Effect.provide(NodeServices.layer));

  effectIt.live("routes packages missing from the offline store to a user instruction", () =>
    Effect.gen(function* () {
      const stops = yield* regenerateWithPnpmFailure(
        "ERR_PNPM_NO_OFFLINE_TARBALL  Could not find zod@4.0.0 in the store\n",
      );
      expect(stops).toEqual([
        {
          stop: 4,
          path: "pnpm-lock.yaml",
          reason: "Make these packages available in pnpm's offline store, then Re-run: zod@4.0.0",
          action: { kind: "user", commands: [] },
        },
      ]);
    }),
  );

  effectIt.live("routes offline metadata failures and scoped package names to the user", () =>
    Effect.gen(function* () {
      const stops = yield* regenerateWithPnpmFailure(
        [
          "ERR_PNPM_NO_OFFLINE_META: Failed to resolve rimraf in package mirror C:\\Users\\Wian\\AppData\\Local\\pnpm-cache\\v12/metadata-full\\https%3A+registry.npmjs.org\\rimraf.jsonl",
          "ERR_PNPM_NO_OFFLINE_META: Failed to resolve @scope/pkg in package mirror C:\\cache\\metadata",
          "ERR_PNPM_NO_OFFLINE_TARBALL Could not find @scope/pkg@1.0.0 in the store",
        ].join("\n"),
      );
      expect(stops).toEqual([
        {
          stop: 4,
          path: "pnpm-lock.yaml",
          reason:
            "Make these packages available in pnpm's offline store, then Re-run: rimraf, @scope/pkg, @scope/pkg@1.0.0",
          action: { kind: "user", commands: [] },
        },
      ]);
    }),
  );

  effectIt.live("routes pnpm 12 multi-line offline metadata failures to the user", () =>
    Effect.gen(function* () {
      const stops = yield* regenerateWithPnpmFailure(String.raw`Error: ERR_PNPM_NO_OFFLINE_META

  × installing dependencies
  ├─▶ Failed to resolve dependency tree: Failed to resolve vite-plus@1.8.0 in
  │   package mirror "C:\\cache\\v12/metadata\\https%3A+registry.npmjs.org\
  │   \vite-plus.jsonl"
  │${"   "}
  │   Failed to resolve vite-plus@1.8.0
  ╰─▶ Failed to resolve vite-plus@1.8.0 in package mirror "C:\\cache\\v12/
      metadata\\https%3A+registry.npmjs.org\\vite-plus.jsonl"
`);
      expect(stops).toEqual([
        {
          stop: 4,
          path: "pnpm-lock.yaml",
          reason:
            "Make these packages available in pnpm's offline store, then Re-run: vite-plus@1.8.0",
          action: { kind: "user", commands: [] },
        },
      ]);
    }),
  );

  effectIt.live("leaves any other pnpm failure for an agent", () =>
    Effect.gen(function* () {
      const stops = yield* regenerateWithPnpmFailure("ERR_PNPM_BROKEN_LOCKFILE  bad lockfile\n");
      expect(stops).toHaveLength(1);
      expect(stops[0]).not.toHaveProperty("action");
    }),
  );
});

describe("events", () => {
  it("carries paths and short reasons, never file text", () => {
    const resolved = resolvePath({
      registry: registryOf({}),
      facts: facts("apps/web/src/shared.ts", {
        base: undefined,
        theirs: "SECRET-BODY",
        fork: "ours",
      }),
    });
    const [event] = pathEvents(resolved);
    expect(event).toEqual({
      _tag: "pathResolved",
      path: "apps/web/src/shared.ts",
      class: "add-add",
      rule: "rename the ++ file to apps/web/src/shared.plusplus.ts, rewrite importers, take upstream",
      flags: [5],
    });
    expect(JSON.stringify(pathEvents(resolved))).not.toContain("SECRET-BODY");
  });

  it("starts, then halts with stops or reports ready", () => {
    expect(
      syncStartedEvent({ tag: "v0.1.12", upstreamRef: "a".repeat(40), pathCount: 3 })._tag,
    ).toBe("syncStarted");
    expect(haltOrReadyEvent([])).toEqual({ _tag: "syncReady" });
    expect(haltOrReadyEvent([{ stop: 3, path: "a.ts", reason: "r" }])).toEqual({
      _tag: "syncHalted",
      stops: [{ stop: 3, path: "a.ts", reason: "r" }],
    });
  });
});

describe("add/add importer rewrite", () => {
  const RENAMED = "apps/web/src/shared.ts";

  it("names the renamed path", () => {
    expect(plusplusRenamedPath(RENAMED)).toBe("apps/web/src/shared.plusplus.ts");
    expect(plusplusRenamedPath("Makefile")).toBe("Makefile.plusplus");
    expect(plusplusRenamedPath("apps/server/src/cli/pair.test.ts")).toBe(
      "apps/server/src/cli/pair.plusplus.test.ts",
    );
    expect(plusplusRenamedPath("a.b/.eslintrc.json")).toBe("a.b/.eslintrc.plusplus.json");
  });

  it("rewrites import, export-from, dynamic import and require specifiers", () => {
    const importerText = [
      'import { a } from "./shared.ts";',
      'import type { B } from "./shared";',
      'export * from "../src/shared.js";',
      'const lazy = import("./shared.ts");',
      'const old = require("./shared");',
      'import { other } from "./other.ts";',
      'import { pkg } from "shared";',
      "",
    ].join("\n");
    expect(
      rewriteImporterSpecifiers({
        renamedPath: RENAMED,
        importerPath: "apps/web/src/user.ts",
        importerText,
      }),
    ).toBe(
      [
        'import { a } from "./shared.plusplus.ts";',
        'import type { B } from "./shared.plusplus";',
        'export * from "../src/shared.plusplus.js";',
        'const lazy = import("./shared.plusplus.ts");',
        'const old = require("./shared.plusplus");',
        'import { other } from "./other.ts";',
        'import { pkg } from "shared";',
        "",
      ].join("\n"),
    );
  });

  it("leaves a specifier that resolves to a different directory alone", () => {
    const importerText = 'import { a } from "./shared.ts";\n';
    expect(
      rewriteImporterSpecifiers({
        renamedPath: RENAMED,
        importerPath: "apps/web/other/user.ts",
        importerText,
      }),
    ).toBe(importerText);
  });

  it("leaves non-script importers alone", () => {
    expect(
      rewriteImporterSpecifiers({
        renamedPath: RENAMED,
        importerPath: "README.md",
        importerText: 'import x from "./shared.ts"',
      }),
    ).toBe('import x from "./shared.ts"');
  });
});
