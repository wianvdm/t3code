// oxlint-disable effecttsgo/node-builtin-import -- runs the registry against temp git repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import {
  SEAM_REGISTRY_PATH,
  checkRegistry,
  fingerprintMismatches,
  fingerprintOf,
  locateRegion,
  seamFingerprint,
  normalizeRegion,
  opRequiredIssues,
  parseSeamRegistry,
  readFileAt,
  readFilesAt,
  readIndexFiles,
  refreshRegistry,
  serializeJson,
  serializeRegistry,
  snapshotWorkingTree,
  upsertSyncEntry,
  validateSeamRegistry,
  withLegacyEntries,
  SeamAnchor as SeamAnchorSchema,
  SeamOp as SeamOpSchema,
  type Seam,
  type SeamAnchor,
  type SeamRegistry,
} from "./seamRegistry.ts";
import { buildImpactReport } from "./upstreamSync/impact.ts";
import { syncStatsEntryOf } from "./upstreamSync/stats.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "..");
const PLACEHOLDER = "sha256:0000000000000000";

describe("normalizeRegion", () => {
  const cases: ReadonlyArray<readonly [name: string, input: string, expected: string]> = [
    ["CRLF endings", "a\r\nb\r\n", "a\nb"],
    ["trailing whitespace per line", "a  \n\tb\t \n", "a\n\tb"],
    ["outer blank lines", "\n\n  a\n\nb\n\n", "  a\n\nb"],
    ["already normal", "a\nb", "a\nb"],
  ];
  it.each(cases)("%s", (_name, input, expected) => {
    assert.strictEqual(normalizeRegion(input), expected);
  });
});

const SOURCE = `import { Schema } from "effect";

export const ServerSettings = Schema.Struct({
  alpha: Schema.String,
  usageModelFilter: Schema.optionalKey(Schema.String),
  omega: Schema.Number,
});

export class Widget {
  render() {
    return 1;
  }
  size = 3;
}

export function checkProvider(input: string) {
  const first = 1;
  const second = discoverSkills(input);
  const third = 3;
  const fourth = 4;
  const fifth = 5;
  const sixth = 6;
  return [first, second, third, fourth, fifth, sixth];
}

export function unrelated() {
  return "unrelated";
}
`;

const textOf = (path: string, source: string, anchor: SeamAnchor): string => {
  const lookup = locateRegion(path, source, anchor);
  assert.strictEqual(lookup._tag, "Found", JSON.stringify(lookup));
  return lookup._tag === "Found" ? lookup.text : "";
};
const fingerprintAt = (source: string, anchor: SeamAnchor): string =>
  fingerprintOf(textOf("a.ts", source, anchor));

describe("locateRegion fingerprints", () => {
  const symbolAnchor = { symbol: "checkProvider" } as const;
  const lineAnchor = { symbol: "checkProvider", text: "discoverSkills(" } as const;

  it("moves with edits inside the region only", () => {
    const symbolBefore = fingerprintAt(SOURCE, symbolAnchor);
    const lineBefore = fingerprintAt(SOURCE, lineAnchor);

    const elsewhere = SOURCE.replace('return "unrelated"', 'return "changed"');
    assert.strictEqual(fingerprintAt(elsewhere, symbolAnchor), symbolBefore);
    assert.strictEqual(fingerprintAt(elsewhere, lineAnchor), lineBefore);

    const inside = SOURCE.replace("const first = 1;", "const first = 10;");
    assert.notStrictEqual(fingerprintAt(inside, symbolAnchor), symbolBefore);
    assert.notStrictEqual(fingerprintAt(inside, lineAnchor), lineBefore);

    // Three lines from the text match: inside the symbol, outside the window.
    const farInside = SOURCE.replace("const fifth = 5;", "const fifth = 55;");
    assert.notStrictEqual(fingerprintAt(farInside, symbolAnchor), symbolBefore);
    assert.strictEqual(fingerprintAt(farInside, lineAnchor), lineBefore);

    // Formatting noise never moves a fingerprint.
    const noisy = SOURCE.replace(/\n/g, "  \r\n");
    assert.strictEqual(fingerprintAt(noisy, symbolAnchor), symbolBefore);
    assert.strictEqual(fingerprintAt(noisy, lineAnchor), lineBefore);
  });

  it("reports a renamed symbol as Missing and a repeated text line as Ambiguous", () => {
    const renamed = SOURCE.replace("function checkProvider", "function checkProviderStatus");
    assert.deepStrictEqual(locateRegion("a.ts", renamed, symbolAnchor), { _tag: "Missing" });

    const duplicated = SOURCE.replace("const third = 3;", "const third = discoverSkills(first);");
    assert.deepStrictEqual(locateRegion("a.ts", duplicated, lineAnchor), {
      _tag: "Ambiguous",
      matches: 2,
    });
    assert.deepStrictEqual(locateRegion("a.ts", SOURCE, { text: "nowhere" }), { _tag: "Missing" });
  });
});

describe("locateRegion anchors", () => {
  it("resolves dotted members through Schema.Struct, classes, and a file-level text", () => {
    assert.strictEqual(
      textOf("a.ts", SOURCE, { symbol: "ServerSettings.usageModelFilter" }),
      "usageModelFilter: Schema.optionalKey(Schema.String)",
    );
    assert.strictEqual(
      textOf("a.ts", SOURCE, { symbol: "Widget.render" }),
      "render() {\n    return 1;\n  }",
    );
    assert.strictEqual(textOf("a.ts", SOURCE, { symbol: "Widget.size" }), "size = 3;");
    assert.strictEqual(
      textOf("a.ts", SOURCE, { symbol: "ServerSettings" }).split("\n")[0],
      "export const ServerSettings = Schema.Struct({",
    );
    assert.deepStrictEqual(locateRegion("a.ts", SOURCE, { symbol: "Widget.absent" }), {
      _tag: "Missing",
    });
    assert.strictEqual(textOf("a.ts", SOURCE, { text: "import { Schema }" }).split("\n").length, 3);
  });

  it("prefers the value of a value and type pair that share a name", () => {
    const constAndType = "export const Seam = 1;\nexport type Seam = typeof Seam;\n";
    assert.strictEqual(textOf("a.ts", constAndType, { symbol: "Seam" }), "export const Seam = 1;");
    const typeFirst = "export interface Seam {}\nexport const Seam = 1;\n";
    assert.strictEqual(textOf("a.ts", typeFirst, { symbol: "Seam" }), "export const Seam = 1;");
  });

  it("treats overloaded declarations as Ambiguous", () => {
    const overloaded =
      "export function f(a: string): void;\nexport function f(a: number): void;\nexport function f(a: any) {}\n";
    assert.deepStrictEqual(locateRegion("a.ts", overloaded, { symbol: "f" }), {
      _tag: "Ambiguous",
      matches: 3,
    });
  });

  it("locates JSON keys by dotted path and ignores sibling keys", () => {
    const manifest = (sibling: string) =>
      JSON.stringify({ name: "x", scripts: { "knip:check": "knip", build: sibling } }, null, 2);
    const anchor = { key: "scripts.knip:check" } as const;
    assert.strictEqual(textOf("package.json", manifest("a"), anchor), '"knip"');
    assert.strictEqual(
      fingerprintOf(textOf("package.json", manifest("a"), anchor)),
      fingerprintOf(textOf("package.json", manifest("b"), anchor)),
    );
    assert.deepStrictEqual(locateRegion("package.json", manifest("a"), { key: "scripts.nope" }), {
      _tag: "Missing",
    });
    const exports = JSON.stringify({ exports: { "./plusplus/x": "x" } });
    assert.strictEqual(
      textOf("package.json", exports, { key: ["exports", "./plusplus/x"] }),
      '"x"',
    );
    assert.deepStrictEqual(locateRegion("package.json", "{oops", anchor), { _tag: "Missing" });
  });

  it("locates YAML block-mapping keys by indentation and rejects flow mappings", () => {
    const workflow = [
      "name: ci",
      "# a comment",
      "jobs:",
      "  release:",
      "    runs-on: ubuntu",
      "",
      "    steps:",
      "      - run: echo",
      "  lint:",
      "    runs-on: ubuntu",
      "env: {A: 1}",
      "",
    ].join("\n");
    assert.strictEqual(
      textOf("ci.yml", workflow, { key: "jobs.release" }),
      "  release:\n    runs-on: ubuntu\n\n    steps:\n      - run: echo",
    );
    assert.strictEqual(
      textOf("ci.yml", workflow, { key: "jobs.lint.runs-on" }),
      "    runs-on: ubuntu",
    );
    assert.strictEqual(textOf("ci.yml", workflow, { key: "name" }), "name: ci");
    for (const missing of ["jobs.nope", "env.A", "jobs.release.runs-on.deeper", "steps"]) {
      assert.deepStrictEqual(
        locateRegion("ci.yml", workflow, { key: missing }),
        { _tag: "Missing" },
        missing,
      );
    }
    assert.deepStrictEqual(locateRegion("ci.yml", "a:\n  b: 1\na:\n  b: 2\n", { key: "a" }), {
      _tag: "Ambiguous",
      matches: 2,
    });
  });

  it("extends a YAML key over a block sequence written at the key's own indent", () => {
    const matrix = (second: string) =>
      ["strategy:", "  os:", "  - linux", `  - ${second}`, "  name: x", ""].join("\n");
    const anchor = { key: "strategy.os" } as const;
    assert.strictEqual(
      textOf("ci.yml", matrix("windows"), anchor),
      "  os:\n  - linux\n  - windows",
    );
    assert.notStrictEqual(
      fingerprintOf(textOf("ci.yml", matrix("windows"), anchor)),
      fingerprintOf(textOf("ci.yml", matrix("macos"), anchor)),
    );
  });

  it("returns the whole text for a file anchor", () => {
    assert.strictEqual(textOf("x.json", "{}\n", { file: true }), "{}\n");
  });
});

const baseRegistry = (): SeamRegistry => ({
  version: 1,
  upstreamRef: "a".repeat(40),
  features: { demo: { title: "Demo", issue: 1 } },
  files: {
    "a.ts": {
      delta: [1, 0],
      seams: [
        {
          id: "demo.hook",
          feature: "demo",
          mechanism: "hook",
          op: { kind: "wrapCall", callee: "withBridge" },
          anchor: { symbol: "checkProvider" },
          fingerprint: PLACEHOLDER,
        },
      ],
    },
    "b.ts": { delta: [2, 2], legacy: true },
  },
  siblings: [],
});

describe("validateSeamRegistry", () => {
  const withSeam = (patch: Record<string, unknown>): SeamRegistry => {
    const registry = baseRegistry();
    const entry = registry.files["a.ts"];
    if (entry === undefined || "legacy" in entry) throw new Error("fixture");
    return {
      ...registry,
      files: { ...registry.files, "a.ts": { ...entry, seams: [{ ...entry.seams[0], ...patch }] } },
    } as SeamRegistry;
  };

  it("accepts a valid registry, with or without a workflows section", () => {
    assert.deepStrictEqual(validateSeamRegistry(baseRegistry()), []);
    const workflows = { disabled: ["release.yml"], allowed: ["ci.yml"] };
    assert.deepStrictEqual(validateSeamRegistry({ ...baseRegistry(), workflows }), []);
  });

  it("rejects each rule violation by name", () => {
    const cases: ReadonlyArray<readonly [name: string, registry: SeamRegistry, expected: string]> =
      [
        [
          "unknown feature",
          withSeam({ feature: "other", id: "other.hook" }),
          "unknown feature other",
        ],
        ["id prefix", withSeam({ id: "demo" }), "id must match demo."],
        [
          "override without reason",
          withSeam({ mechanism: "override" }),
          "an override needs a reason",
        ],
        ["swap without target", withSeam({ mechanism: "swap" }), "a swap needs a target"],
        [
          "generated without a file anchor",
          withSeam({ mechanism: "generated" }),
          "a generated seam needs a {file:true} anchor",
        ],
        [
          "target on a non-swap",
          withSeam({ target: "plusplus/x.ts" }),
          "only a swap carries a target",
        ],
        [
          "key anchor on a TS file",
          withSeam({ anchor: { key: "a.b" } }),
          "key anchors only work on .json, .jsonc, .yml and .yaml files",
        ],
        [
          "unsorted keys",
          {
            ...baseRegistry(),
            files: {
              "b.ts": { delta: [1, 1], legacy: true },
              "a.ts": { delta: [1, 1], legacy: true },
            },
          },
          "files keys must be unique and sorted",
        ],
        [
          "non-normalized path",
          { ...baseRegistry(), files: { "./a.ts": { delta: [1, 1], legacy: true } } },
          "not a normalized repo-relative file path",
        ],
        [
          "unknown sibling feature",
          {
            ...baseRegistry(),
            siblings: [
              { feature: "ghost", upstream: "a.md", plusplus: "p.md", fingerprint: PLACEHOLDER },
            ],
          },
          "unknown feature ghost",
        ],
        [
          "workflow on both lists",
          { ...baseRegistry(), workflows: { disabled: ["a.yml"], allowed: ["a.yml"] } },
          "a.yml is both disabled and allowed",
        ],
        [
          "unsorted workflow list",
          { ...baseRegistry(), workflows: { disabled: ["b.yml", "a.yml"], allowed: [] } },
          "workflows.disabled must be unique and sorted",
        ],
        [
          "workflow path instead of file name",
          { ...baseRegistry(), workflows: { disabled: [], allowed: [".github/workflows/ci.yml"] } },
          "workflows.allowed: .github/workflows/ci.yml is not a workflow file name",
        ],
      ];
    for (const [name, registry, expected] of cases) {
      const issues = validateSeamRegistry(registry);
      assert.isTrue(
        issues.some((issue) => issue.includes(expected)),
        `${name}: ${issues.join(" | ")}`,
      );
    }
  });

  it("rejects duplicate seam ids", () => {
    const registry = baseRegistry();
    const entry = registry.files["a.ts"];
    if (entry === undefined || "legacy" in entry) throw new Error("fixture");
    const duplicated: SeamRegistry = {
      ...registry,
      files: {
        ...registry.files,
        "a.ts": { ...entry, seams: [entry.seams[0], entry.seams[0]] },
      },
    };
    assert.isTrue(validateSeamRegistry(duplicated).some((issue) => issue.includes("duplicate")));
  });

  it.effect("rejects an entry that is both legacy and anchored, and unknown properties", () =>
    Effect.gen(function* () {
      const both = JSON.stringify({
        ...baseRegistry(),
        files: { "a.ts": { delta: [1, 0], legacy: true, seams: [] } },
      });
      assert.include((yield* Effect.flip(parseSeamRegistry(both))).message, "not valid");
      const extra = JSON.stringify({ ...baseRegistry(), surprise: true });
      assert.include((yield* Effect.flip(parseSeamRegistry(extra))).message, "not valid");
      const badFingerprint = JSON.stringify({
        ...baseRegistry(),
        siblings: [{ feature: "demo", upstream: "a.md", plusplus: "p.md", fingerprint: "md5:1" }],
      });
      assert.include((yield* Effect.flip(parseSeamRegistry(badFingerprint))).message, "not valid");
    }),
  );
});

describe("the committed registry", () => {
  it.effect("decodes and validates without git", () =>
    Effect.gen(function* () {
      const text = NodeFS.readFileSync(NodePath.join(REPO_ROOT, SEAM_REGISTRY_PATH), "utf8");
      const registry = yield* parseSeamRegistry(text);
      assert.isAbove(Object.keys(registry.files).length, 0);
      assert.strictEqual(serializeRegistry(registry), text);
    }),
  );
});

describe("upsertSyncEntry", () => {
  it("replaces the entry for the same upstreamRef instead of duplicating it", () => {
    const ref = "b".repeat(40);
    const entry = { tag: "v1.0.0", upstreamRef: ref, conflicts: [], dropped: [] };
    const once = upsertSyncEntry({ version: 1, syncs: [] }, entry);
    const twice = upsertSyncEntry(once, { ...entry, dropped: ["x.ts"] });
    assert.strictEqual(twice.syncs.length, 1);
    assert.deepStrictEqual(twice.syncs[0]?.dropped, ["x.ts"]);
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config can sign or ignore
// fixture files. Git on Windows cannot open os.devNull as a config path, so
// isolation uses a real empty file.
const emptyGitConfigDir = NodeFS.realpathSync(
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-seam-env-")),
);
const emptyGitConfig = NodePath.join(emptyGitConfigDir, "empty-git-config");
NodeFS.writeFileSync(emptyGitConfig, "");
afterAll(() => {
  NodeFS.rmSync(emptyGitConfigDir, { recursive: true, force: true });
});
const fixtureConfig = {
  "core.excludesFile": emptyGitConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyGitConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  LC_ALL: "C",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

// An upstream commit, then a fork commit on top that modifies two upstream
// files, deletes one, and adds a ++ file.
function refreshFixture() {
  const root = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-seam-")));
  const write = (file: string, content: string | Uint8Array) => {
    const target = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, content);
  };
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
  const commitAll = (message: string) => {
    git("add", "-A");
    git("-c", "commit.gpgsign=false", "commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  try {
    git("init");
    write("a.ts", SOURCE);
    write("b.ts", "export function stays() {\n  return 1;\n}\n");
    write("docs/old.md", "one\ntwo\n");
    write("docs/gone.md", "x\ny\nz\n");
    write("docs/blob.bin", Uint8Array.of(0, 1, 2));
    const upstreamRef = commitAll("upstream");
    write("a.ts", SOURCE.replace("const first = 1;", "const first = 1;\n  const hook = true;"));
    write("b.ts", "export function stays() {\n  return 2;\n}\n");
    write("docs/old.md", "one\ntwo\nthree\n");
    write("docs/blob.bin", Uint8Array.of(0, 1, 2, 3));
    git("rm", "-f", "--quiet", "docs/gone.md");
    write("plusplus/seams.json", "{}\n");
    const forkTree = (commitAll("fork"), git("rev-parse", "HEAD^{tree}"));
    return {
      root,
      upstreamRef,
      forkTree,
      write,
      git,
      [Symbol.dispose]() {
        NodeFS.rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (error) {
    NodeFS.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}

const isolated = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >,
) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* effect.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => spawner.spawn(ChildProcess.setEnv(command, env))),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

const anchoredEntry = (symbol: string) =>
  ({
    delta: [0, 0],
    seams: [
      {
        id: "demo.hook",
        feature: "demo",
        mechanism: "hook",
        op: { kind: "wrapCall", callee: "withBridge" },
        anchor: { node: { symbol, kind: "CallExpression", text: "discoverSkills(" } },
        fingerprint: PLACEHOLDER,
      },
    ],
  }) as const;

describe("refreshRegistry", () => {
  it.live("reports unregistered, dropped, and broken entries", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        const registry: SeamRegistry = {
          ...baseRegistry(),
          files: {
            "a.ts": anchoredEntry("checkProvider"),
            "b.ts": anchoredEntry("renamedAway"),
            "stale.ts": { delta: [1, 1], legacy: true },
          },
        };
        const refreshed = yield* isolated(
          refreshRegistry({
            cwd: project.root,
            registry,
            upstreamRef: project.upstreamRef,
            forkTree: project.forkTree,
          }),
        );
        assert.deepStrictEqual(refreshed.unregistered, [
          "docs/blob.bin",
          "docs/gone.md",
          "docs/old.md",
        ]);
        assert.deepStrictEqual(refreshed.dropped, ["stale.ts"]);
        assert.strictEqual(refreshed.broken.length, 1);
        assert.include(refreshed.broken[0], "demo.hook (b.ts)");
        assert.include(refreshed.broken[0], "anchor is missing");
        assert.strictEqual(refreshed.registry.upstreamRef, project.upstreamRef);

        const entry = refreshed.registry.files["a.ts"];
        assert.isTrue(entry !== undefined && "seams" in entry);
        if (entry !== undefined && "seams" in entry) {
          assert.deepStrictEqual(entry.delta, [1, 0]);
          assert.match(entry.seams[0].fingerprint, /^sha256:[0-9a-f]{16}$/);
          assert.notStrictEqual(entry.seams[0].fingerprint, PLACEHOLDER);
        }
        assert.isAbove(fingerprintMismatches(registry, refreshed.registry).length, 0);
      }),
    ),
  );

  it.live("bootstraps legacy entries with numstat deltas and is byte-stable on a second run", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        const input = {
          cwd: project.root,
          upstreamRef: project.upstreamRef,
          forkTree: project.forkTree,
        };
        const seeded: SeamRegistry = {
          ...baseRegistry(),
          files: { "a.ts": anchoredEntry("checkProvider") },
        };
        const first = yield* isolated(refreshRegistry({ ...input, registry: seeded }));
        const completed = withLegacyEntries(
          first.registry,
          first.unregistered.map((path) => ({ path, delta: first.deltas.get(path) ?? [0, 0] })),
        );
        assert.deepStrictEqual(completed.files["docs/gone.md"], { delta: [0, 3], legacy: true });
        // numstat reports a binary change without line counts.
        assert.deepStrictEqual(completed.files["docs/blob.bin"], { delta: [0, 0], legacy: true });
        assert.deepStrictEqual(completed.files["docs/old.md"], { delta: [1, 0], legacy: true });
        assert.deepStrictEqual(completed.files["b.ts"], { delta: [1, 1], legacy: true });
        assert.deepStrictEqual(validateSeamRegistry(completed), []);

        const second = yield* isolated(refreshRegistry({ ...input, registry: completed }));
        assert.deepStrictEqual(second.unregistered, []);
        assert.deepStrictEqual(second.dropped, []);
        assert.deepStrictEqual(second.broken, []);
        assert.strictEqual(serializeRegistry(second.registry), serializeRegistry(completed));
        assert.deepStrictEqual(fingerprintMismatches(completed, second.registry), []);
      }),
    ),
  );

  it.live("reads a file at a ref and distinguishes an absent path from a failure", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        const present = yield* isolated(
          readFileAt(project.root, project.upstreamRef, "docs/old.md"),
        );
        assert.deepStrictEqual(present, Option.some("one\ntwo\n"));
        const absent = yield* isolated(readFileAt(project.root, project.upstreamRef, "nope.md"));
        assert.isTrue(Option.isNone(absent));
        const failure = yield* isolated(
          Effect.flip(readFileAt(project.root, "0".repeat(40), "docs/old.md")),
        );
        assert.include(failure.message, "git ls-tree");
      }),
    ),
  );
});

const recorded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const commands: Array<ChildProcess.StandardCommand> = [];
    const result = yield* effect.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          if (command._tag === "StandardCommand") commands.push(command);
          return spawner.spawn(command);
        }),
      ),
    );
    return { result, commands };
  });

describe("batched file reads", () => {
  const files: Record<string, string> = {
    "empty.txt": "",
    "crlf.txt": "one\r\ntwo\r\n",
    "bom.txt": "\uFEFFmarked\n",
    "docs/ünï 日本.md": "žluťoučký kůň 🐎\n",
    "open.txt": "no final newline",
  };
  const absent = ["nope.md", "docs", "vendor/module"];
  const paths = [...Object.keys(files), ...absent];
  const expected = new Map([
    ...Object.entries(files).map(
      ([path, content]) => [path, Option.some(content.replace("\uFEFF", ""))] as const,
    ),
    ...absent.map((path) => [path, Option.none<string>()] as const),
  ]);
  const commitFiles = (project: ReturnType<typeof refreshFixture>) => {
    for (const [path, content] of Object.entries(files)) project.write(path, content);
    project.git("add", "-A");
    project.git(
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${project.upstreamRef},vendor/module`,
    );
    project.git("-c", "commit.gpgsign=false", "commit", "-m", "files");
  };

  it.live("reads at a ref what readFileAt reads, with none for what is not a file", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        commitFiles(project);
        const { result, commands } = yield* isolated(
          recorded(readFilesAt(project.root, "HEAD", paths)),
        );
        assert.deepStrictEqual(result, expected);
        assert.strictEqual(commands.length, 2);
        assert.isTrue(commands.every((command) => command.options.detached === false));
        assert.isFalse(commands.some((command) => command.args.includes("open.txt")));
        for (const path of Object.keys(files)) {
          const single = yield* isolated(readFileAt(project.root, "HEAD", path));
          assert.deepStrictEqual(result.get(path), single, path);
        }
        const failure = yield* isolated(
          Effect.flip(readFilesAt(project.root, "0".repeat(40), paths)),
        );
        assert.include(failure.message, "git ls-tree");
      }),
    ),
  );

  it.live("reads the staged content from the index, not HEAD or the working tree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        commitFiles(project);
        project.write("open.txt", "staged");
        project.git("add", "open.txt");
        project.write("open.txt", "unstaged");
        const read = yield* isolated(readIndexFiles(project.root, paths));
        assert.deepStrictEqual(read, new Map([...expected, ["open.txt", Option.some("staged")]]));
      }),
    ),
  );
});

describe("git processes per registry", () => {
  const stays = {
    delta: [0, 0],
    seams: [
      {
        id: "demo.stays",
        feature: "demo",
        mechanism: "hook",
        op: { kind: "wrapCall", callee: "withBridge" },
        anchor: { node: { symbol: "stays", kind: "ReturnStatement", text: "return" } },
        fingerprint: PLACEHOLDER,
      },
    ],
  } as const;
  const small = (upstreamRef: string): SeamRegistry => ({
    ...baseRegistry(),
    upstreamRef,
    files: { "a.ts": anchoredEntry("checkProvider") },
  });
  const large = (upstreamRef: string): SeamRegistry => ({
    ...small(upstreamRef),
    files: { "a.ts": anchoredEntry("checkProvider"), "b.ts": stays },
    siblings: ["docs/old.md", "docs/gone.md"].map((upstream) => ({
      feature: "demo",
      upstream,
      plusplus: "plusplus/seams.json",
      fingerprint: PLACEHOLDER,
    })),
  });

  it.live("does not grow with the files a check or an impact report reads", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        const processesFor = Effect.fn(function* (registry: SeamRegistry) {
          project.write(SEAM_REGISTRY_PATH, serializeRegistry(registry));
          const check = yield* isolated(recorded(Effect.exit(checkRegistry(project.root))));
          const impact = yield* isolated(
            recorded(
              buildImpactReport({
                cwd: project.root,
                registry,
                forkSha: project.git("rev-parse", "HEAD"),
                targetSha: project.upstreamRef,
              }),
            ),
          );
          return [check.commands.length, impact.commands.length];
        });
        assert.deepStrictEqual(
          yield* processesFor(large(project.upstreamRef)),
          yield* processesFor(small(project.upstreamRef)),
        );
      }),
    ),
  );
});

describe("syncStatsEntryOf", () => {
  it.live("reuses the saved entry until it is unreadable or was made for another base", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        const registry = { ...baseRegistry(), upstreamRef: project.upstreamRef };
        const next = ["commit-tree", `${project.upstreamRef}^{tree}`, "-p", project.upstreamRef];
        const input = {
          registry,
          tag: "v1.0.0",
          baseSha: project.git("rev-parse", "HEAD"),
          upstreamSha: project.git(...next, "-m", "next"),
        };
        const entryFor = Effect.fn(function* (baseSha: string) {
          const { result, commands } = yield* isolated(
            recorded(syncStatsEntryOf(project.root, { ...input, baseSha })),
          );
          const computed = commands.some((command) => command.args.includes("merge-base"));
          return { entry: result, computed };
        });

        const first = yield* entryFor(input.baseSha);
        assert.isTrue(first.computed);
        assert.deepStrictEqual(yield* entryFor(input.baseSha), {
          entry: first.entry,
          computed: false,
        });

        project.write(".git/upstream-sync.stats.json", '{"key":');
        assert.deepStrictEqual(yield* entryFor(input.baseSha), first);
        assert.isTrue((yield* entryFor(project.upstreamRef)).computed);
      }),
    ),
  );
});

describe("snapshotWorkingTree", () => {
  const entryOf = (project: ReturnType<typeof refreshFixture>, tree: string, path: string) =>
    project.git("ls-tree", tree, "--", path);

  it.live("keeps a staged executable mode when core.filemode is off", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        project.git("config", "core.filemode", "false");
        project.write("scripts/run.sh", "#!/bin/sh\n");
        project.git("update-index", "--add", "--chmod=+x", "scripts/run.sh");
        const tree = yield* isolated(snapshotWorkingTree(project.root));
        assert.match(entryOf(project, tree, "scripts/run.sh"), /^100755 blob /);
      }),
    ),
  );

  it.live("snapshots unstaged edits, deletions and untracked files outside a merge", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        assert.strictEqual(yield* isolated(snapshotWorkingTree(project.root)), project.forkTree);
        project.write("b.ts", "export function stays() {\n  return 3;\n}\n");
        project.write("fresh.ts", "export const fresh = 1;\n");
        NodeFS.rmSync(NodePath.join(project.root, "docs/old.md"));
        const tree = yield* isolated(snapshotWorkingTree(project.root));
        const blobOf = (path: string) => entryOf(project, tree, path).split(/\s+/)[2];
        assert.strictEqual(blobOf("b.ts"), project.git("hash-object", "b.ts"));
        assert.strictEqual(blobOf("fresh.ts"), project.git("hash-object", "fresh.ts"));
        assert.strictEqual(entryOf(project, tree, "docs/old.md"), "");
        assert.strictEqual(
          project.git("status", "--porcelain", "--untracked-files=no").includes(" D "),
          true,
        );
        assert.strictEqual(project.git("diff", "--cached", "--name-only"), "");
      }),
    ),
  );

  it.live("hashes a same-size edit made right after the index was written", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        project.git("update-index", "--refresh");
        project.write("b.ts", "export function stays() {\n  return 9;\n}\n");
        const tree = yield* isolated(snapshotWorkingTree(project.root));
        assert.include(entryOf(project, tree, "b.ts"), project.git("hash-object", "b.ts"));
      }),
    ),
  );
});

describe("checkRegistry", () => {
  it.live("reports required ops and skipped replay identity with the file and seam", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        const entry = anchoredEntry("checkProvider");
        const seeded: SeamRegistry = {
          ...baseRegistry(),
          files: {
            "a.ts": {
              ...entry,
              seams: [(({ op: _op, ...seam }) => seam)(entry.seams[0])],
            },
          },
        };
        const refreshed = yield* isolated(
          refreshRegistry({
            cwd: project.root,
            registry: seeded,
            upstreamRef: project.upstreamRef,
            forkTree: project.forkTree,
          }),
        );
        const completed = withLegacyEntries(
          refreshed.registry,
          refreshed.unregistered.map((path) => ({
            path,
            delta: refreshed.deltas.get(path) ?? [0, 0],
          })),
        );
        project.write(SEAM_REGISTRY_PATH, serializeRegistry(completed));

        const error = yield* isolated(Effect.flip(checkRegistry(project.root)));
        assert.include(error.message, "demo.hook (a.ts): a non-generated seam needs an op");
        assert.include(
          error.message,
          "a.ts: replay identity skipped: a seam in this file has no op",
        );
      }),
    ),
  );

  it.live("reports a replay identity mismatch with its file and reason", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const project = yield* Effect.acquireDisposable(Effect.sync(refreshFixture));
        const seeded: SeamRegistry = {
          ...baseRegistry(),
          files: { "a.ts": anchoredEntry("checkProvider") },
        };
        const refreshed = yield* isolated(
          refreshRegistry({
            cwd: project.root,
            registry: seeded,
            upstreamRef: project.upstreamRef,
            forkTree: project.forkTree,
          }),
        );
        const completed = withLegacyEntries(
          refreshed.registry,
          refreshed.unregistered.map((path) => ({
            path,
            delta: refreshed.deltas.get(path) ?? [0, 0],
          })),
        );
        project.write(SEAM_REGISTRY_PATH, serializeRegistry(completed));

        const error = yield* isolated(Effect.flip(checkRegistry(project.root)));
        assert.include(error.message, "a.ts: replay identity: line");
        assert.include(error.message, "is not produced by any op");
      }),
    ),
  );
});

const IMPORT_SOURCE = `import type { Settings } from "./settings";
import { a, type B, c as d } from "./lib";
import Default, * as Everything from "./other";
import "./side-effect";

export function run(flag: boolean, items: number[]) {
  if (flag) {
    for (const item of items) {
      return discoverSkills(item);
    }
  }
  const outer = wrapper(discoverSkills(1));
  return outer;
}

export function mapped(x: boolean, items: number[]) {
  if (x) {
    items.map((value) => {
      return convert(value);
    });
  }
  return configure(
    first,
    second,
  );
}
`;

const importAnchor = (from: string, specifier?: string): SeamAnchor =>
  specifier === undefined ? { import: { from } } : { import: { from, specifier } };
const nodeAnchor = (symbol: string, kind: string, text: string): SeamAnchor => ({
  node: { symbol, kind, text },
});

describe("locateRegion import anchors", () => {
  const lookup = (anchor: SeamAnchor, source = IMPORT_SOURCE) =>
    locateRegion("a.ts", source, anchor);
  const LIB_IMPORT = 'import { a, type B, c as d } from "./lib";';

  it("finds the value import declaration from a module", () => {
    assert.strictEqual(textOf("a.ts", IMPORT_SOURCE, importAnchor("./lib")), LIB_IMPORT);
    assert.strictEqual(
      textOf("a.ts", IMPORT_SOURCE, importAnchor("./side-effect")),
      'import "./side-effect";',
    );
  });

  it("does not match a type-only import", () => {
    assert.strictEqual(textOf("a.ts", IMPORT_SOURCE, importAnchor("./settings")), "");
    assert.deepStrictEqual(lookup(importAnchor("./settings", "Settings")), { _tag: "Missing" });
  });

  it("resolves a specifier by local name, original name, default and namespace", () => {
    for (const specifier of ["a", "c", "d"]) {
      assert.strictEqual(
        textOf("a.ts", IMPORT_SOURCE, importAnchor("./lib", specifier)),
        LIB_IMPORT,
      );
    }
    for (const specifier of ["Default", "Everything"]) {
      assert.include(textOf("a.ts", IMPORT_SOURCE, importAnchor("./other", specifier)), "./other");
    }
  });

  it("resolves a type-only specifier and reports an unknown specifier as Missing", () => {
    assert.strictEqual(textOf("a.ts", IMPORT_SOURCE, importAnchor("./lib", "B")), LIB_IMPORT);
    assert.deepStrictEqual(lookup(importAnchor("./lib", "nope")), { _tag: "Missing" });
    assert.deepStrictEqual(lookup(importAnchor("./absent", "a")), { _tag: "Missing" });
  });

  it("covers nothing when upstream has no import from the module", () => {
    const region = textOf("a.ts", IMPORT_SOURCE, importAnchor("./absent"));
    assert.strictEqual(region, "");
    assert.strictEqual(fingerprintOf(region), fingerprintOf(""));
  });

  it("reports two value imports from one module as Ambiguous", () => {
    const source = 'import { a } from "./m";\nimport { b } from "./m";\n';
    assert.deepStrictEqual(lookup(importAnchor("./m"), source), { _tag: "Ambiguous", matches: 2 });
    assert.strictEqual(
      textOf("a.ts", source, importAnchor("./m", "b")),
      'import { b } from "./m";',
    );
  });

  it("prefers a value specifier over a type-only element with the same name", () => {
    const source = 'import { A } from "./m";\nimport { type A, type B } from "./m";\n';
    assert.strictEqual(
      textOf("a.ts", source, importAnchor("./m", "A")),
      'import { A } from "./m";',
    );
  });

  it("moves the fingerprint with the import statement only", () => {
    const anchor = importAnchor("./lib");
    const before = fingerprintAt(IMPORT_SOURCE, anchor);
    assert.strictEqual(fingerprintAt(IMPORT_SOURCE.replace("run(flag", "go(flag"), anchor), before);
    const edited = IMPORT_SOURCE.replace("c as d", "c as e");
    assert.notStrictEqual(fingerprintAt(edited, anchor), before);
  });
});

describe("locateRegion node anchors", () => {
  const lookup = (anchor: SeamAnchor) => locateRegion("a.ts", IMPORT_SOURCE, anchor);
  const regionOf = (anchor: SeamAnchor) => textOf("a.ts", IMPORT_SOURCE, anchor);

  it("adds the enclosing control-flow kinds, innermost first, up to the function", () => {
    assert.strictEqual(
      regionOf(nodeAnchor("run", "CallExpression", "discoverSkills(item")),
      "discoverSkills(item)\n// control flow: ForOfStatement < IfStatement",
    );
  });

  it("stops at an enclosing function, so a callback hides the outer branch", () => {
    assert.strictEqual(
      regionOf(nodeAnchor("mapped", "CallExpression", "convert(value")),
      "convert(value)",
    );
  });

  it("picks the innermost node of the kind that holds the text", () => {
    assert.strictEqual(
      regionOf(nodeAnchor("run", "CallExpression", "discoverSkills(1")),
      "discoverSkills(1)",
    );
    assert.strictEqual(
      regionOf(nodeAnchor("run", "CallExpression", "wrapper(")),
      "wrapper(discoverSkills(1))",
    );
  });

  it("reports repeated, absent and unknown-kind anchors", () => {
    assert.deepStrictEqual(lookup(nodeAnchor("run", "CallExpression", "discoverSkills(")), {
      _tag: "Ambiguous",
      matches: 2,
    });
    assert.deepStrictEqual(lookup(nodeAnchor("run", "CallExpression", "nothing(")), {
      _tag: "Missing",
    });
    assert.deepStrictEqual(lookup(nodeAnchor("run", "NotAKind", "discoverSkills(")), {
      _tag: "Missing",
    });
    assert.deepStrictEqual(lookup(nodeAnchor("gone", "CallExpression", "wrapper(")), {
      _tag: "Missing",
    });
  });

  it("matches text with whitespace collapsed", () => {
    assert.strictEqual(
      regionOf(nodeAnchor("mapped", "CallExpression", "configure( first, second, )")),
      "configure(\n    first,\n    second,\n  )",
    );
  });

  it("moves with the control flow around the node and ignores other functions", () => {
    const anchor = nodeAnchor("run", "CallExpression", "wrapper(");
    const before = fingerprintAt(IMPORT_SOURCE, anchor);
    assert.strictEqual(fingerprintAt(IMPORT_SOURCE.replace("mapped(x", "other(x"), anchor), before);
    const guarded = IMPORT_SOURCE.replace(
      "const outer = wrapper(discoverSkills(1));",
      "const outer = flag ? wrapper(discoverSkills(1)) : 0;",
    );
    assert.notStrictEqual(fingerprintAt(guarded, anchor), before);
  });
});

describe("locateRegion JSONC keys", () => {
  const JSONC = `// header comment
{
  /* block comment */
  "scripts": {
    "knip:check": "knip", // trailing comment
    "list": [1, 2,],
  },
}
`;
  const lookup = (path: string, source: string, key: string) => locateRegion(path, source, { key });

  it("reads keys through comments and trailing commas", () => {
    assert.strictEqual(textOf("knip.jsonc", JSONC, { key: "scripts.knip:check" }), '"knip"');
    assert.strictEqual(
      textOf("knip.jsonc", JSONC, { key: "scripts.list" }),
      JSON.stringify([1, 2], null, 2),
    );
    assert.deepStrictEqual(lookup("knip.jsonc", JSONC, "scripts.absent"), { _tag: "Missing" });
  });

  it("keeps .json strict and returns Missing for unreadable JSONC", () => {
    assert.deepStrictEqual(lookup("a.json", JSONC, "scripts.list"), { _tag: "Missing" });
    assert.deepStrictEqual(lookup("a.jsonc", "{ nope", "a"), { _tag: "Missing" });
  });
});

const demoSeam = (patch: Record<string, unknown>): Seam =>
  ({
    id: "demo.hook",
    feature: "demo",
    mechanism: "hook",
    anchor: { symbol: "checkProvider" },
    fingerprint: PLACEHOLDER,
    ...patch,
  }) as Seam;

describe("seamFingerprint", () => {
  const WIDE = "| a    | b   |";
  const NARROW = "| a | b |";
  const op = { kind: "replaceText", lines: ["x"] };

  it("collapses space runs in Markdown only for a seam with an op", () => {
    assert.strictEqual(seamFingerprint("a.md", demoSeam({ op }), WIDE), fingerprintOf(NARROW));
    assert.strictEqual(seamFingerprint("a.md", demoSeam({}), WIDE), fingerprintOf(WIDE));
    assert.notStrictEqual(fingerprintOf(WIDE), fingerprintOf(NARROW));
  });

  it("keeps YAML and TypeScript text exact", () => {
    assert.strictEqual(seamFingerprint("a.yml", demoSeam({ op }), WIDE), fingerprintOf(WIDE));
    assert.strictEqual(seamFingerprint("a.ts", demoSeam({ op }), WIDE), fingerprintOf(WIDE));
  });
});

const V2_REGISTRY = {
  version: 2,
  upstreamRef: "a".repeat(40),
  renameSimilarity: 50,
  features: { demo: { title: "Demo", issue: 1 } },
  files: {
    "a.ts": {
      delta: [4, 1],
      seams: [
        {
          id: "demo.import",
          feature: "demo",
          group: "pair",
          mechanism: "hook",
          op: { kind: "insertImport", from: "./x", names: ["a", "b"] },
          anchor: { import: { from: "./x" } },
          fingerprint: PLACEHOLDER,
        },
        {
          id: "demo.statement",
          feature: "demo",
          group: "pair",
          mechanism: "hook",
          op: { kind: "insertStatement", text: "go();", position: "after" },
          anchor: { node: { symbol: "checkProvider", kind: "CallExpression", text: "x(" } },
          fingerprint: PLACEHOLDER,
        },
        {
          id: "demo.wrap",
          feature: "demo",
          mechanism: "hook",
          op: { kind: "wrapCall", callee: "withBridge" },
          anchor: { symbol: "checkProvider", text: "discoverSkills(" },
          fingerprint: PLACEHOLDER,
        },
        {
          id: "demo.argument",
          feature: "demo",
          mechanism: "hook",
          op: { kind: "addArgument", text: "extra", position: "before" },
          anchor: { symbol: "checkProvider" },
          fingerprint: PLACEHOLDER,
        },
        {
          id: "demo.specifier",
          feature: "demo",
          mechanism: "override",
          op: { kind: "replaceNode", with: "import { z } from './x';" },
          anchor: { import: { from: "./x", specifier: "a" } },
          reason: "Renamed upstream export.",
          issue: 35,
          expires: "2027-06-30",
          fingerprint: PLACEHOLDER,
        },
        {
          id: "demo.child",
          feature: "demo",
          mechanism: "override",
          op: { kind: "addJsxChild", text: "<Badge />", position: "after" },
          anchor: { symbol: "Panel" },
          reason: "Permanent fork UI.",
          issue: 35,
          permanent: true,
          fingerprint: PLACEHOLDER,
        },
      ],
    },
    "b.json": {
      delta: [1, 0],
      seams: [
        {
          id: "demo.setkey",
          feature: "demo",
          mechanism: "config",
          op: { kind: "setKey", path: "scripts.x", value: { nested: [1, "two", null, true] } },
          anchor: { key: "scripts" },
          fingerprint: PLACEHOLDER,
        },
      ],
    },
    "c.md": {
      delta: [1, 1],
      seams: [
        {
          id: "demo.text",
          feature: "demo",
          mechanism: "override",
          op: { kind: "replaceText", lines: ["one", "two"] },
          anchor: { text: "intro" },
          reason: "Docs wording.",
          issue: 35,
          permanent: true,
          fingerprint: PLACEHOLDER,
        },
      ],
    },
    "d.legacy.ts": { delta: [1, 1], legacy: true },
  },
  siblings: [],
  divergentTests: [
    {
      file: "apps/server/a.test.ts",
      title: "prints the hint",
      fingerprint: PLACEHOLDER,
      seam: "demo.wrap",
    },
  ],
  identityAllowList: ["docs/user/faq.md"],
};

const clone = <T>(value: T): T => structuredClone(value);

describe("schema v2 decoders", () => {
  const strict = { onExcessProperty: "error" } as const;

  it.effect("accepts a v2 registry with every op, anchor, group and lifetime shape", () =>
    Effect.gen(function* () {
      const registry = yield* parseSeamRegistry(JSON.stringify(V2_REGISTRY));
      assert.strictEqual(registry.version, 2);
      assert.strictEqual(registry.renameSimilarity, 50);
      assert.deepStrictEqual(registry.identityAllowList, ["docs/user/faq.md"]);
      assert.strictEqual(registry.divergentTests?.[0]?.seam, "demo.wrap");
      const text = serializeRegistry(registry);
      assert.deepStrictEqual(yield* parseSeamRegistry(text), registry);
      assert.strictEqual(serializeRegistry(yield* parseSeamRegistry(text)), text);
    }),
  );

  it("keeps a last array member inline when it fits in exactly 100 columns", () => {
    // 2 indent + `"values": ` (10) + 88 for the array, with no trailing comma on a last member.
    const values = ["x".repeat(25), "y".repeat(25), "z".repeat(26)];
    const inline = `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
    assert.strictEqual(2 + 10 + inline.length, 100);
    assert.strictEqual(serializeJson({ values }), `{\n  "values": ${inline}\n}\n`);
    const followed = serializeJson({ values, next: 1 });
    assert.include(followed, `  "values": [\n`);
  });

  it.effect("keeps a v1 registry readable, with or without the new keys", () =>
    Effect.gen(function* () {
      const v1 = JSON.stringify({ ...baseRegistry(), siblings: [] });
      assert.strictEqual((yield* parseSeamRegistry(v1)).version, 1);
      const mixed = { ...clone(V2_REGISTRY), version: 1 };
      assert.strictEqual((yield* parseSeamRegistry(JSON.stringify(mixed))).version, 1);
    }),
  );

  it("decodes each op kind and rejects malformed ops", () => {
    const decode = Schema.decodeUnknownSync(SeamOpSchema, strict);
    const valid: ReadonlyArray<unknown> = [
      { kind: "insertImport", from: "x", names: ["a"] },
      {
        kind: "insertImport",
        from: "x",
        names: ["A"],
        statement: 'import * as A from "x";',
      },
      { kind: "insertStatement", text: "t", position: "before" },
      { kind: "wrapCall", callee: "w" },
      { kind: "addArgument", text: "t", position: "after" },
      { kind: "insertProperty", text: "...A", position: "before" },
      { kind: "addJsxChild", text: "t", position: "before" },
      { kind: "replaceNode", with: "t" },
      { kind: "setKey", path: "a.b", value: [1, { c: null }] },
      { kind: "setKey", path: "a.b", value: "plain" },
      { kind: "setKey", path: ["exports", "./plusplus/x"], value: "plain" },
      { kind: "replaceText", lines: [] },
    ];
    for (const op of valid) decode(op);
    const invalid: ReadonlyArray<readonly [string, unknown]> = [
      ["unknown kind", { kind: "rewrite", text: "t" }],
      ["empty names", { kind: "insertImport", from: "x", names: [] }],
      ["bad position", { kind: "insertStatement", text: "t", position: "around" }],
      ["missing payload", { kind: "wrapCall" }],
      ["excess property", { kind: "wrapCall", callee: "w", extra: 1 }],
      ["payload of another kind", { kind: "wrapCall", with: "t" }],
      ["missing setKey value", { kind: "setKey", path: "a" }],
    ];
    for (const [name, op] of invalid) assert.throws(() => decode(op), undefined, undefined, name);
  });

  it("decodes each anchor shape and rejects mixed ones", () => {
    const decode = Schema.decodeUnknownSync(SeamAnchorSchema, strict);
    const valid: ReadonlyArray<unknown> = [
      { symbol: "A.b" },
      { symbol: "A", text: "t" },
      { text: "t" },
      { key: "a.b" },
      { key: ["exports", "./plusplus/x"] },
      { file: true },
      { import: { from: "x" } },
      { import: { from: "x", specifier: "a" } },
      { node: { symbol: "f", kind: "CallExpression", text: "g(" } },
    ];
    for (const anchor of valid) assert.deepStrictEqual(decode(anchor), anchor);
    const invalid: ReadonlyArray<unknown> = [
      { import: {} },
      { import: { from: "x", extra: 1 } },
      { node: { symbol: "f", text: "g(" } },
      { symbol: "f", kind: "CallExpression", text: "g(" },
      { node: { symbol: "f", kind: "CallExpression", text: "g(" }, text: "g(" },
      { import: { from: "x" }, key: "a" },
    ];
    for (const anchor of invalid)
      assert.throws(() => decode(anchor), undefined, undefined, JSON.stringify(anchor));
  });

  it.effect("rejects a malformed registry shape", () =>
    Effect.gen(function* () {
      const mutations: ReadonlyArray<readonly [string, (registry: typeof V2_REGISTRY) => void]> = [
        ["version 3", (registry) => void Object.assign(registry, { version: 3 })],
        [
          "renameSimilarity above 100",
          (registry) => void Object.assign(registry, { renameSimilarity: 101 }),
        ],
        [
          "negative renameSimilarity",
          (registry) => void Object.assign(registry, { renameSimilarity: -1 }),
        ],
        [
          "fractional renameSimilarity",
          (registry) => void Object.assign(registry, { renameSimilarity: 50.5 }),
        ],
        [
          "divergent test without seam",
          (registry) => void delete (registry.divergentTests[0] as Record<string, unknown>).seam,
        ],
        [
          "divergent test bad fingerprint",
          (registry) => void Object.assign(registry.divergentTests[0]!, { fingerprint: "md5:1" }),
        ],
        [
          "identityAllowList of numbers",
          (registry) => void Object.assign(registry, { identityAllowList: [1] }),
        ],
        ["unknown registry key", (registry) => void Object.assign(registry, { surprise: true })],
        [
          "expires not a date string",
          (registry) =>
            void Object.assign(registry.files["a.ts"].seams[4]!, { expires: "2027-6-30" }),
        ],
        [
          "permanent false",
          (registry) => void Object.assign(registry.files["a.ts"].seams[5]!, { permanent: false }),
        ],
        [
          "fractional issue",
          (registry) => void Object.assign(registry.files["a.ts"].seams[4]!, { issue: 1.5 }),
        ],
        [
          "non-string group",
          (registry) => void Object.assign(registry.files["a.ts"].seams[0]!, { group: 1 }),
        ],
      ];
      for (const [name, mutate] of mutations) {
        const registry = clone(V2_REGISTRY);
        mutate(registry);
        const error = yield* Effect.flip(parseSeamRegistry(JSON.stringify(registry)));
        assert.include(error.message, "not valid", name);
      }
    }),
  );
});

describe("schema v2 validation", () => {
  const withSeam = (path: string, patch: Record<string, unknown>): SeamRegistry => {
    const { divergentTests: _tests, identityAllowList: _paths, ...registry } = clone(V2_REGISTRY);
    const seam = demoSeam({
      id: "demo.subject",
      op: { kind: "wrapCall", callee: "w" },
      ...patch,
    });
    return {
      ...registry,
      files: { [path]: { delta: [1, 1], seams: [seam] } },
    } as unknown as SeamRegistry;
  };
  const OVERRIDE = { mechanism: "override", reason: "Why." };
  const SYMBOL = { symbol: "checkProvider" };

  it("accepts the valid v2 registry", () => {
    assert.deepStrictEqual(validateSeamRegistry(clone(V2_REGISTRY) as unknown as SeamRegistry), []);
  });

  it("leaves required-op enforcement to the check command", () => {
    const registry = withSeam("a.ts", { op: undefined, anchor: importAnchor("x") });
    assert.deepStrictEqual(validateSeamRegistry(registry), []);
    assert.deepStrictEqual(opRequiredIssues(registry), [
      "demo.subject (a.ts): a non-generated seam needs an op",
    ]);
  });

  it("rejects each v2 rule violation by name", () => {
    const cases: ReadonlyArray<readonly [name: string, registry: SeamRegistry, expected: string]> =
      [
        [
          "expires with permanent",
          withSeam("a.ts", { ...OVERRIDE, expires: "2027-01-01", permanent: true }),
          "mutually exclusive",
        ],
        [
          "empty override reason",
          withSeam("a.ts", { mechanism: "override", reason: "" }),
          "an override needs a reason",
        ],
        [
          "whitespace-only override reason",
          withSeam("a.ts", { mechanism: "override", reason: " \t\n " }),
          "an override needs a reason",
        ],
        [
          "issue on a hook",
          withSeam("a.ts", { issue: 3 }),
          "only an override carries issue, expires or permanent",
        ],
        [
          "expires on a hook",
          withSeam("a.ts", { expires: "2027-01-01" }),
          "only an override carries",
        ],
        ["permanent on a hook", withSeam("a.ts", { permanent: true }), "only an override carries"],
        [
          "impossible date",
          withSeam("a.ts", { ...OVERRIDE, expires: "2027-02-30" }),
          "expires must be a real YYYY-MM-DD date",
        ],
        [
          "replaceText in TypeScript",
          withSeam("a.ts", { op: { kind: "replaceText", lines: [] }, anchor: SYMBOL }),
          "replaceText only works outside",
        ],
        [
          "replaceText in TSX",
          withSeam("a.tsx", { op: { kind: "replaceText", lines: [] }, anchor: SYMBOL }),
          "replaceText only works outside",
        ],
        [
          "text-only anchor in TypeScript with an op",
          withSeam("a.ts", { op: { kind: "wrapCall", callee: "w" }, anchor: { text: "x" } }),
          "text-only anchor is not allowed",
        ],
        [
          "text-only anchor in TypeScript without an op",
          withSeam("a.ts", { op: undefined, anchor: { text: "x" } }),
          "text-only anchor is not allowed",
        ],
        [
          "text-only anchor in JavaScript without an op",
          withSeam("a.mjs", { op: undefined, anchor: { text: "x" } }),
          "text-only anchor is not allowed",
        ],
        [
          "empty import specifier",
          withSeam("a.ts", {
            op: { kind: "replaceNode", with: "w" },
            anchor: importAnchor("x", ""),
          }),
          "an import anchor specifier must not be empty",
        ],
        [
          "specifier on insertImport",
          withSeam("a.ts", {
            op: { kind: "insertImport", from: "x", names: ["a"] },
            anchor: importAnchor("x", "a"),
          }),
          "only for replaceNode",
        ],
        [
          "specifier without an op",
          withSeam("a.ts", { anchor: importAnchor("x", "a") }),
          "only for replaceNode",
        ],
        [
          "whole import for replaceNode",
          withSeam("a.ts", { op: { kind: "replaceNode", with: "w" }, anchor: importAnchor("x") }),
          "only for insertImport",
        ],
        [
          "insertImport on a symbol anchor",
          withSeam("a.ts", {
            op: { kind: "insertImport", from: "x", names: ["a"] },
            anchor: SYMBOL,
          }),
          "insertImport needs an import anchor",
        ],
        [
          "raw import from another module",
          withSeam("a.ts", {
            op: {
              kind: "insertImport",
              from: "x",
              names: ["a"],
              statement: 'import { a } from "y";',
            },
            anchor: importAnchor("x"),
          }),
          "exactly one import from the op's module",
        ],
        [
          "raw import with a second statement",
          withSeam("a.ts", {
            op: {
              kind: "insertImport",
              from: "x",
              names: ["a"],
              statement: 'import { a } from "x"; const b = 1;',
            },
            anchor: importAnchor("x"),
          }),
          "exactly one import from the op's module",
        ],
        [
          "$file text anchor in TypeScript",
          withSeam("a.ts", {
            op: { kind: "wrapCall", callee: "w" },
            anchor: { symbol: "$file", text: "f(" },
          }),
          "$file text anchor",
        ],
        [
          "setKey on a symbol anchor",
          withSeam("a.ts", { op: { kind: "setKey", path: "a", value: 1 }, anchor: SYMBOL }),
          "setKey needs a key anchor",
        ],
        [
          "import anchor in Markdown",
          withSeam("a.md", { anchor: importAnchor("x") }),
          "only work on TypeScript and JavaScript",
        ],
        [
          "node anchor in YAML",
          withSeam("a.yml", { anchor: nodeAnchor("f", "CallExpression", "g(") }),
          "only work on TypeScript and JavaScript",
        ],
        [
          "key anchor in TypeScript",
          withSeam("a.ts", { anchor: { key: "a" } }),
          "key anchors only work on .json, .jsonc",
        ],
        [
          "unknown divergent seam",
          {
            ...withSeam("a.ts", {}),
            divergentTests: [
              { file: "a.test.ts", title: "t", fingerprint: PLACEHOLDER, seam: "demo.ghost" },
            ],
          },
          "unknown seam demo.ghost",
        ],
        [
          "divergent test path",
          {
            ...withSeam("a.ts", {}),
            divergentTests: [
              { file: "/a.test.ts", title: "t", fingerprint: PLACEHOLDER, seam: "demo.subject" },
            ],
          },
          "not a normalized repo-relative file path",
        ],
        [
          "identity path with a glob",
          { ...withSeam("a.ts", {}), identityAllowList: ["docs/*.md"] },
          "identityAllowList: docs/*.md is not a normalized",
        ],
        [
          "identity path with dot segments",
          { ...withSeam("a.ts", {}), identityAllowList: ["docs/../x.md"] },
          "identityAllowList: docs/../x.md is not a normalized",
        ],
      ];
    for (const [name, registry, expected] of cases) {
      const issues = validateSeamRegistry(registry);
      assert.isTrue(
        issues.some((issue) => issue.includes(expected)),
        `${name}: ${issues.join(" | ")}`,
      );
    }
  });

  it("accepts the shapes the rules allow", () => {
    const cases: ReadonlyArray<readonly [name: string, registry: SeamRegistry]> = [
      [
        "generated seam without an op",
        withSeam("a.ts", { mechanism: "generated", op: undefined, anchor: { file: true } }),
      ],
      [
        "text-only anchor with an op in Markdown",
        withSeam("a.md", { op: { kind: "replaceText", lines: ["x"] }, anchor: { text: "x" } }),
      ],
      [
        "symbol and text with an op in TypeScript",
        withSeam("a.ts", {
          op: { kind: "wrapCall", callee: "w" },
          anchor: { symbol: "f", text: "g(" },
        }),
      ],
      [
        "setKey on a JSONC key",
        withSeam("a.jsonc", { op: { kind: "setKey", path: "a", value: 1 }, anchor: { key: "a" } }),
      ],
      [
        "replaceNode on a specifier",
        withSeam("a.tsx", {
          op: { kind: "replaceNode", with: "w" },
          anchor: importAnchor("x", "a"),
        }),
      ],
      [
        "override with a permanent flag",
        withSeam("a.ts", { ...OVERRIDE, issue: 1, permanent: true }),
      ],
    ];
    for (const [name, registry] of cases) {
      assert.deepStrictEqual(validateSeamRegistry(registry), [], name);
    }
  });
});
