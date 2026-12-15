// oxlint-disable effecttsgo/node-builtin-import -- reads the replay script source from disk.
import * as NodeFS from "node:fs";

import { describe, expect, it } from "vite-plus/test";

import type { Seam, SeamAnchor, SeamOp } from "./seamRegistry.ts";
import { replayIdentity, replaySeams, type ReplayResult } from "./seamReplay.ts";

const PLACEHOLDER = "sha256:0000000000000000";
const BOM = "\uFEFF";

const seamOf = (id: string, anchor: SeamAnchor, op?: SeamOp): Seam => ({
  id,
  feature: "feature",
  mechanism: "hook",
  anchor,
  fingerprint: PLACEHOLDER,
  ...(op === undefined ? {} : { op }),
});

const nodeAnchor = (symbol: string, kind: string, text: string): SeamAnchor => ({
  node: { symbol, kind, text },
});

const replay = (path: string, base: string, theirs: string, ...seams: Array<Seam>) =>
  replaySeams({ path, base, theirs, seams });

const unchanged = (path: string, source: string, ...seams: Array<Seam>) =>
  replay(path, source, source, ...seams);

const expectHalt = (result: ReplayResult, stop: 1 | 2 | 3, reason: string, index = 0) => {
  expect(result.text).toBeUndefined();
  const seamResult = result.results[index]!;
  expect(seamResult.outcome).toBe("halted");
  expect(seamResult.stop).toBe(stop);
  expect(seamResult.reason).toContain(reason);
};

const expectFlagged = (result: ReplayResult, expectedText: string, reason: string) => {
  expect(result.text).toBe(expectedText);
  expect(result.results[0]!.outcome).toBe("flagged");
  expect(result.results[0]!.reason).toContain(reason);
};

const CODE = [
  'import { a } from "./x";',
  "",
  "export function run(ok: boolean) {",
  "  const value = compute(1, 2);",
  "  return value;",
  "}",
  "",
].join("\n");

const compute = nodeAnchor("run", "CallExpression", "compute(");

const JSX_SOURCE = [
  "export function View() {",
  "  return (",
  "    <div>",
  "      <Header />",
  "    </div>",
  "  );",
  "}",
  "",
].join("\n");

const PACKAGE_JSON = [
  "{",
  '  "name": "pkg",',
  '  "scripts": {',
  '    "a": "1",',
  '    "b": "2"',
  "  }",
  "}",
  "",
].join("\n");

const TEXT_LINES = ["l1", "l2", "l3", "target", "l5", "l6", "l7", "l8"].join("\n");

type TableRow = readonly [name: string, path: string, source: string, seam: Seam, expected: string];

const everyOpRows: ReadonlyArray<TableRow> = [
  [
    "insertStatement after",
    "a.ts",
    CODE,
    seamOf("s", compute, { kind: "insertStatement", text: "log(value);", position: "after" }),
    CODE.replace("compute(1, 2);\n", "compute(1, 2);\n  log(value);\n"),
  ],
  [
    "insertStatement before",
    "a.ts",
    CODE,
    seamOf("s", compute, { kind: "insertStatement", text: "log();", position: "before" }),
    CODE.replace("  const value", "  log();\n  const value"),
  ],
  [
    "addArgument after",
    "a.ts",
    CODE,
    seamOf("s", compute, { kind: "addArgument", text: "3", position: "after" }),
    CODE.replace("compute(1, 2)", "compute(1, 2, 3)"),
  ],
  [
    "addArgument before",
    "a.ts",
    CODE,
    seamOf("s", compute, { kind: "addArgument", text: "0", position: "before" }),
    CODE.replace("compute(1, 2)", "compute(0, 1, 2)"),
  ],
  [
    "addArgument to an empty call",
    "a.ts",
    "export const v = f();\n",
    seamOf("s", nodeAnchor("v", "CallExpression", "f("), {
      kind: "addArgument",
      text: "1",
      position: "after",
    }),
    "export const v = f(1);\n",
  ],
  [
    "addArgument on a multi-line list",
    "a.ts",
    "export const v = f(\n  1,\n  2,\n);\n",
    seamOf("s", nodeAnchor("v", "CallExpression", "f("), {
      kind: "addArgument",
      text: "3",
      position: "after",
    }),
    "export const v = f(\n  1,\n  2,\n  3,\n);\n",
  ],
  [
    "insertProperty before inserts at the object's first property",
    "a.ts",
    "const x = { a: 1, b: 2, c: 3 };\n",
    seamOf("s", nodeAnchor("x", "PropertyAssignment", "b:"), {
      kind: "insertProperty",
      text: "...A",
      position: "before",
    }),
    "const x = { ...A, a: 1, b: 2, c: 3 };\n",
  ],
  [
    "insertProperty after inserts at the object's last property",
    "a.ts",
    "const x = { a: 1, b: 2, c: 3 };\n",
    seamOf("s", nodeAnchor("x", "PropertyAssignment", "b:"), {
      kind: "insertProperty",
      text: "...A",
      position: "after",
    }),
    "const x = { a: 1, b: 2, c: 3, ...A };\n",
  ],
  [
    "addJsxChild after",
    "a.tsx",
    JSX_SOURCE,
    seamOf("s", nodeAnchor("View", "JsxSelfClosingElement", "<Header"), {
      kind: "addJsxChild",
      text: "<Footer />",
      position: "after",
    }),
    JSX_SOURCE.replace("<Header />\n", "<Header />\n      <Footer />\n"),
  ],
  [
    "addJsxChild before",
    "a.tsx",
    JSX_SOURCE,
    seamOf("s", nodeAnchor("View", "JsxSelfClosingElement", "<Header"), {
      kind: "addJsxChild",
      text: "<Nav />",
      position: "before",
    }),
    JSX_SOURCE.replace("<Header />", "<Nav />\n      <Header />"),
  ],
  [
    "wrapCall",
    "a.ts",
    CODE,
    seamOf("s", compute, { kind: "wrapCall", callee: "wrap" }),
    CODE.replace("compute(1, 2)", "wrap(compute(1, 2))"),
  ],
  [
    "replaceNode on a node",
    "a.ts",
    CODE,
    seamOf("s", compute, { kind: "replaceNode", with: "compute(9)" }),
    CODE.replace("compute(1, 2)", "compute(9)"),
  ],
  [
    "replaceNode on an import specifier replaces the declaration",
    "a.ts",
    CODE,
    seamOf(
      "s",
      { import: { from: "./x", specifier: "a" } },
      {
        kind: "replaceNode",
        with: 'import { b } from "./y";',
      },
    ),
    CODE.replace('import { a } from "./x";', 'import { b } from "./y";'),
  ],
  [
    "insertImport appends to the same module",
    "a.ts",
    CODE,
    seamOf(
      "s",
      { import: { from: "./x" } },
      { kind: "insertImport", from: "./x", names: ["b", "c"] },
    ),
    CODE.replace("{ a }", "{ a, b, c }"),
  ],
  [
    "insertImport from another module goes after the anchor",
    "a.ts",
    CODE,
    seamOf("s", { import: { from: "./x" } }, { kind: "insertImport", from: "./y", names: ["b"] }),
    CODE.replace('"./x";', '"./x";\nimport { b } from "./y";'),
  ],
  [
    "insertImport for a missing module goes after the last import",
    "a.ts",
    CODE,
    seamOf(
      "s",
      { import: { from: "./new" } },
      { kind: "insertImport", from: "./new", names: ["n"] },
    ),
    CODE.replace('"./x";', '"./x";\nimport { n } from "./new";'),
  ],
  [
    "insertImport without imports goes before the first statement",
    "a.ts",
    "export const v = 1;\n",
    seamOf(
      "s",
      { import: { from: "./new" } },
      { kind: "insertImport", from: "./new", names: ["n"] },
    ),
    'import { n } from "./new";\nexport const v = 1;\n',
  ],
  [
    "setKey replaces an existing key",
    "package.json",
    PACKAGE_JSON,
    seamOf("s", { key: "scripts" }, { kind: "setKey", path: "scripts.b", value: "9" }),
    PACKAGE_JSON.replace('"2"', '"9"'),
  ],
  [
    "setKey adds a key after the last member",
    "package.json",
    PACKAGE_JSON,
    seamOf("s", { key: "scripts" }, { kind: "setKey", path: "scripts.c", value: "3" }),
    PACKAGE_JSON.replace('"b": "2"', '"b": "2",\n    "c": "3"'),
  ],
  [
    "setKey fills an empty object",
    "package.json",
    '{\n  "scripts": {}\n}\n',
    seamOf("s", { key: "scripts" }, { kind: "setKey", path: "scripts.a", value: { x: 1 } }),
    '{\n  "scripts": {\n    "a": {\n      "x": 1\n    }\n  }\n}\n',
  ],
  [
    "replaceText on a text window",
    "notes.txt",
    TEXT_LINES,
    seamOf("s", { text: "target" }, { kind: "replaceText", lines: ["new1", "new2"] }),
    "l1\nnew1\nnew2\nl7\nl8",
  ],
  [
    "replaceText on a whole file",
    "notes.txt",
    TEXT_LINES,
    seamOf("s", { file: true }, { kind: "replaceText", lines: ["only"] }),
    "only",
  ],
];

describe("replaySeams", () => {
  describe("an unchanged anchor applies its op", () => {
    it.each(everyOpRows)("%s", (_name, path, source, seam, expected) => {
      const result = unchanged(path, source, seam);
      expect(result.text).toBe(expected);
      expect(result.results).toEqual([
        { seamId: "s", outcome: "applied", reason: "anchor unchanged upstream" },
      ]);
    });
  });

  describe("anchor ladder", () => {
    it("flags insertImport when only rung 2 finds the import", () => {
      const base = 'import { a } from "./x";\n';
      const theirs = 'import { b } from "./x";\nimport { a } from "./x";\n';
      const seam = seamOf(
        "s",
        { import: { from: "./x" } },
        {
          kind: "insertImport",
          from: "./x",
          names: ["c"],
        },
      );
      expectFlagged(
        replay("a.ts", base, theirs, seam),
        'import { b } from "./x";\nimport { a, c } from "./x";\n',
        "rung 2",
      );
    });

    it("halts another op when only rung 2 finds the node", () => {
      const base = "export function checkProvider() {\n  return discover(1);\n}\n";
      const theirs = base.replace("checkProvider", "checkProviders");
      const seam = seamOf("s", nodeAnchor("checkProvider", "CallExpression", "discover("), {
        kind: "wrapCall",
        callee: "wrap",
      });
      expectHalt(replay("a.ts", base, theirs, seam), 1, "rung 2");
    });

    it("halts when only rung 3 finds the text", () => {
      const seam = seamOf("s", nodeAnchor("x", "StringLiteral", "alpha"), {
        kind: "replaceNode",
        with: '"beta"',
      });
      const result = replay(
        "a.ts",
        'export const x = "alpha";\n',
        "export const x = `alpha`;\n",
        seam,
      );
      expectHalt(result, 1, "rung 3");
    });

    it("halts when every rung misses", () => {
      const seam = seamOf("s", nodeAnchor("x", "StringLiteral", "alpha"), {
        kind: "replaceNode",
        with: '"beta"',
      });
      const result = replay("a.ts", 'export const x = "alpha";\n', "export const x = 1;\n", seam);
      expectHalt(result, 1, "anchor lost");
    });

    it("halts when the last rung is ambiguous", () => {
      const seam = seamOf("s", nodeAnchor("x", "StringLiteral", "alpha"), {
        kind: "replaceNode",
        with: '"beta"',
      });
      const theirs = 'export const w = "alpha";\nexport const v = ["alpha"];\n';
      const result = replay("a.ts", 'export const x = "alpha";\n', theirs, seam);
      expectHalt(result, 1, "2 matches");
    });

    it("reports $file ambiguity instead of using the base-text rung", () => {
      const seam = seamOf("s", nodeAnchor("$file", "StringLiteral", "y"), {
        kind: "replaceNode",
        with: '"z"',
      });
      const base = 'describe("x", () => { it("y", () => {}) })\n';
      const theirs = 'describe("x", () => { it("y", () => {}); it("yy", () => {}) })\n';
      expectHalt(replay("a.ts", base, theirs, seam), 1, "ambiguous");
    });

    it("halts each member of the usageLimits split on its own", () => {
      const base = [
        'import { collectExternalUsageLinks, CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";',
        "export const links = collectExternalUsageLinks(CHATGPT_USAGE_URL);",
        "",
      ].join("\n");
      const seam = seamOf(
        "s",
        { import: { from: "@t3tools/shared/usageLimits", specifier: "collectExternalUsageLinks" } },
        {
          kind: "replaceNode",
          with: 'import { usageLimitsCopy } from "@t3tools/shared/usageLimitsCopy";',
        },
      );
      const keepsOne = [
        'import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";',
        'import { usageLimitsCopy } from "@t3tools/shared/usageLimitsCopy";',
        "",
      ].join("\n");
      const losesAll = 'import { usageLimitsCopy } from "@t3tools/shared/usageLimitsCopy";\n';
      expectHalt(replay("a.ts", base, keepsOne, seam), 1, "rung 3");
      expectHalt(replay("b.ts", base, losesAll, seam), 1, "anchor lost");
    });

    it("halts when the anchor is missing at upstreamRef", () => {
      const seam = seamOf("s", { text: "absent" }, { kind: "replaceText", lines: ["x"] });
      expectHalt(unchanged("notes.txt", TEXT_LINES, seam), 1, "upstreamRef");
    });
  });

  describe("ancestor path", () => {
    const base = "export function run() {\n  const value = compute(1);\n  return value;\n}\n";
    const seam = seamOf("s", compute, { kind: "addArgument", text: "2", position: "after" });

    it("halts when the anchor is wrapped in a new branch", () => {
      const theirs =
        "export function run() {\n  if (flag) {\n    const value = compute(1);\n  }\n  return 0;\n}\n";
      expectHalt(replay("a.ts", base, theirs, seam), 2, "ancestor path");
    });

    it("halts on a new early return above an unchanged anchor", () => {
      const theirs =
        "export function run() {\n  if (!ok) return;\n  const value = compute(1);\n  return value;\n}\n";
      expectHalt(replay("a.ts", base, theirs, seam), 2, "ancestor path");
    });
  });

  describe("exits above the anchor", () => {
    it("halts when an early exit changes kind but not count", () => {
      const base =
        "export function run(a: boolean) {\n  if (a) return 1;\n  const value = compute(1);\n}\n";
      const theirs = base.replace("if (a) return 1;", 'if (!a) throw new Error("x");');
      const seam = seamOf("s", compute, { kind: "addArgument", text: "2", position: "after" });
      expectHalt(replay("a.ts", base, theirs, seam), 2, "ancestor path");
    });
  });

  describe("additive op with a changed anchor", () => {
    const base = "export function run() {\n  const value = compute(1);\n}\n";

    it("flags when only tokens changed", () => {
      const theirs = base.replace("compute(1)", "compute(7)");
      const seam = seamOf("s", compute, {
        kind: "insertStatement",
        text: "log();",
        position: "after",
      });
      expectFlagged(
        replay("a.ts", base, theirs, seam),
        theirs.replace("compute(7);\n", "compute(7);\n  log();\n"),
        "tokens changed",
      );
    });

    it("halts when the structure changed", () => {
      const theirs = base.replace("compute(1)", "compute(0, 1)");
      const seam = seamOf("s", compute, { kind: "addArgument", text: "2", position: "after" });
      expectHalt(replay("a.ts", base, theirs, seam), 2, "structure");
    });

    it("flags three edits to an import specifier list", () => {
      const seam = seamOf(
        "s",
        { import: { from: "./x" } },
        {
          kind: "insertImport",
          from: "./x",
          names: ["z"],
        },
      );
      const importBase = 'import { a, b } from "./x";\n';
      const cases: ReadonlyArray<readonly [string, string]> = [
        ["{ a, b, c }", "{ a, b, c, z }"],
        ["{ a }", "{ a, z }"],
        ["{ b, a }", "{ b, a, z }"],
      ];
      for (const [list, expected] of cases) {
        const result = replay("a.ts", importBase, `import ${list} from "./x";\n`, seam);
        expectFlagged(result, `import ${expected} from "./x";\n`, "changed upstream");
      }
    });

    it("flags a new key placed after upstream's addition", () => {
      const theirs = PACKAGE_JSON.replace('"b": "2"', '"b": "2",\n    "c": "3"');
      const seam = seamOf(
        "s",
        { key: "scripts" },
        { kind: "setKey", path: "scripts.x", value: "4" },
      );
      expectFlagged(
        replay("package.json", PACKAGE_JSON, theirs, seam),
        theirs.replace('"c": "3"', '"c": "3",\n    "x": "4"'),
        "changed upstream",
      );
    });
  });

  describe("setKey three-way", () => {
    const scripts = { key: "scripts" } as const;
    const setScripts = (value: Extract<SeamOp, { kind: "setKey" }>["value"]) =>
      seamOf("s", scripts, { kind: "setKey", path: "scripts", value });

    it("flags a merge of upstream's key and ours", () => {
      const theirs = PACKAGE_JSON.replace('"1"', '"5"');
      const result = replay("package.json", PACKAGE_JSON, theirs, setScripts({ a: "1", b: "9" }));
      expectFlagged(result, theirs.replace('"2"', '"9"'), "merged");
    });

    it("flags an upstream change outside the key the op sets", () => {
      const theirs = PACKAGE_JSON.replace('"1"', '"5"');
      const seam = seamOf("s", scripts, { kind: "setKey", path: "scripts.b", value: "9" });
      const result = replay("package.json", PACKAGE_JSON, theirs, seam);
      expectFlagged(result, theirs.replace('"2"', '"9"'), "merged");
    });

    it("flags a key upstream added with the same value", () => {
      const theirs = PACKAGE_JSON.replace('"b": "2"', '"b": "2",\n    "c": "3"');
      const seam = seamOf("s", scripts, { kind: "setKey", path: "scripts.c", value: "3" });
      expectFlagged(replay("package.json", PACKAGE_JSON, theirs, seam), theirs, "merged");
    });

    it("halts when both sides changed the same value", () => {
      const theirs = PACKAGE_JSON.replace('"1"', '"5"');
      const result = replay("package.json", PACKAGE_JSON, theirs, setScripts({ a: "7", b: "2" }));
      expectHalt(result, 2, 'both sides changed the same value: "a"');
    });

    it("halts when the merge would delete a key upstream kept", () => {
      const theirs = PACKAGE_JSON.replace('"1"', '"5"');
      const result = replay("package.json", PACKAGE_JSON, theirs, setScripts({ a: "1" }));
      expectHalt(result, 2, 'would delete "b"');
    });

    it("halts when upstream removed the key", () => {
      const theirs = PACKAGE_JSON.replace('    "b": "2"\n', "").replace('"a": "1",', '"a": "1"');
      const seam = seamOf("s", scripts, { kind: "setKey", path: "scripts.b", value: "9" });
      expectHalt(replay("package.json", PACKAGE_JSON, theirs, seam), 2, "removed upstream");
    });
  });

  describe("replaceText three-way", () => {
    const seam = seamOf(
      "s",
      { text: "target" },
      { kind: "replaceText", lines: ["l2", "l3", "target", "mine", "l6"] },
    );

    it("flags a merge of upstream's line and ours", () => {
      const theirs = TEXT_LINES.replace("l2", "up2");
      const result = replay("notes.txt", TEXT_LINES, theirs, seam);
      expectFlagged(result, "l1\nup2\nl3\ntarget\nmine\nl6\nl7\nl8", "merged");
    });

    it("halts when both sides changed the same line", () => {
      const theirs = TEXT_LINES.replace("l5", "up5");
      expectHalt(replay("notes.txt", TEXT_LINES, theirs, seam), 2, "token 4");
    });

    it("halts when both sides changed the line count", () => {
      const theirs = `new\n${TEXT_LINES.replace("target", "target")}`;
      const shifted = seamOf(
        "s",
        { text: "l1" },
        { kind: "replaceText", lines: ["l1", "mine", "l3"] },
      );
      expectHalt(replay("notes.txt", TEXT_LINES, theirs, shifted), 2, "number of tokens");
    });

    it("applies a Markdown table re-pad", () => {
      const base = "| a | b |\n| one | two |\n";
      const theirs = "| a   | b   |\n| one | two |\n";
      const mdSeam = seamOf("s", { text: "one" }, { kind: "replaceText", lines: ["| one | 2 |"] });
      const result = replay("doc.md", base, theirs, mdSeam);
      expect(result.text).toBe("| one | 2 |");
      expect(result.results[0]!.outcome).toBe("applied");
    });
  });

  describe("replaceNode three-way", () => {
    const call = nodeAnchor("v", "CallExpression", "f(");
    const replaceCall = (text: string) => seamOf("s", call, { kind: "replaceNode", with: text });
    const base = "export const v = f(a, b);\n";

    it("flags a merge where argument 1 is upstream's and argument 2 is ours", () => {
      const result = replay("a.ts", base, base.replace("f(a", "f(y"), replaceCall("f(a, z)"));
      expectFlagged(result, "export const v = f(y, z);\n", "merged");
    });

    it("halts when both sides changed the same child", () => {
      const result = replay("a.ts", base, base.replace("f(a", "f(y"), replaceCall("f(q, b)"));
      expectHalt(result, 2, "both sides changed token 2");
    });

    it("halts when upstream rewords the template the op turns into a call", () => {
      const template = "export function hint(cmd: string) {\n  return `Pair with ${cmd}`;\n}\n";
      const seam = seamOf("s", nodeAnchor("hint", "TemplateExpression", "Pair with"), {
        kind: "replaceNode",
        with: "protocolMismatchHint(cmd)",
      });
      const result = replay("a.ts", template, template.replace("${cmd}", "${cmd} first"), seam);
      expectHalt(result, 2, "another kind of node");
    });

    it("flags an import replacement merged with upstream's specifier edit", () => {
      const importBase = 'import { a, b } from "./x";\n';
      const seam = seamOf(
        "s",
        { import: { from: "./x", specifier: "a" } },
        { kind: "replaceNode", with: 'import { a, b } from "./y";' },
      );
      const result = replay("a.ts", importBase, 'import { a, b, c } from "./x";\n', seam);
      expectFlagged(result, 'import { a, b, c } from "./y";\n', "merged");
    });
  });

  describe("wrapCall with a changed anchor", () => {
    const base = "export function run() {\n  const v = discoverSkills(a);\n}\n";
    const seam = seamOf("s", nodeAnchor("run", "CallExpression", "discoverSkills("), {
      kind: "wrapCall",
      callee: "wrap",
    });

    it("flags an argument change", () => {
      const theirs = base.replace("(a)", "(a, b)");
      expectFlagged(
        replay("a.ts", base, theirs, seam),
        base.replace("discoverSkills(a)", "wrap(discoverSkills(a, b))"),
        "tokens changed",
      );
    });

    it("halts when the call moved under a new branch", () => {
      const theirs =
        "export function run() {\n  if (flag) {\n    const v = discoverSkills(a);\n  }\n}\n";
      expectHalt(replay("a.ts", base, theirs, seam), 2, "ancestor path");
    });
  });

  describe("same-point inserts", () => {
    const base = "export function run() {\n  const value = compute(1, 2);\n  return value;\n}\n";

    it("halts a statement upstream inserted at the same point", () => {
      const theirs = base.replace("compute(1, 2);\n", "compute(1, 2);\n  audit();\n");
      const seam = seamOf("s", compute, {
        kind: "insertStatement",
        text: "log();",
        position: "after",
      });
      expectHalt(replay("a.ts", base, theirs, seam), 2, "same point");
    });

    it("halts a JSX child upstream inserted at the same point", () => {
      const theirs = JSX_SOURCE.replace("<Header />\n", "<Header />\n      <Banner />\n");
      const seam = seamOf("s", nodeAnchor("View", "JsxSelfClosingElement", "<Header"), {
        kind: "addJsxChild",
        text: "<Footer />",
        position: "after",
      });
      expectHalt(replay("a.tsx", JSX_SOURCE, theirs, seam), 2, "same point");
    });

    it("halts an argument upstream appended at the same point", () => {
      const theirs = base.replace("compute(1, 2)", "compute(1, 2, 9)");
      const seam = seamOf("s", compute, { kind: "addArgument", text: "3", position: "after" });
      expectHalt(replay("a.ts", base, theirs, seam), 2, "same point");
    });

    it("halts a statement when upstream inserted a duplicate sibling at that point", () => {
      const duplicated =
        "export function run(n: number) {\n  c++;\n  log(c);\n  return c + n;\n}\n";
      const theirs = duplicated.replace("log(c);\n", "log(c);\n  c++;\n");
      const seam = seamOf("s", nodeAnchor("run", "CallExpression", "log("), {
        kind: "insertStatement",
        text: "hook();",
        position: "after",
      });
      expectHalt(replay("a.ts", duplicated, theirs, seam), 2, "same point");
    });

    it("flags an import added at the end of the import block", () => {
      const importBase = 'import { a } from "./x";\nexport const v = 1;\n';
      const theirs = 'import { a } from "./x";\nimport { q } from "./q";\nexport const v = 1;\n';
      const seam = seamOf(
        "s",
        { import: { from: "./new" } },
        { kind: "insertImport", from: "./y", names: ["b"] },
      );
      expectFlagged(
        replay("a.ts", importBase, theirs, seam),
        'import { a } from "./x";\nimport { q } from "./q";\nimport { b } from "./y";\nexport const v = 1;\n',
        "after upstream's added imports",
      );
    });

    it("flags an import placed after the imports upstream added", () => {
      const importBase = 'import { a } from "./x";\nexport const v = 1;\n';
      const theirs = 'import { a } from "./x";\nimport { q } from "./q";\nexport const v = 1;\n';
      const seam = seamOf(
        "s",
        { import: { from: "./x" } },
        { kind: "insertImport", from: "./y", names: ["b"] },
      );
      expectFlagged(
        replay("a.ts", importBase, theirs, seam),
        'import { a } from "./x";\nimport { q } from "./q";\nimport { b } from "./y";\nexport const v = 1;\n',
        "after upstream's added imports",
      );
    });
  });

  describe("pair support", () => {
    it("halts an op-less seam", () => {
      expectHalt(unchanged("a.ts", CODE, seamOf("s", { symbol: "run" })), 3, "no op");
    });

    it("halts a pair no op supports", () => {
      const symbolAnchor = seamOf("s", { symbol: "run" }, { kind: "wrapCall", callee: "w" });
      expectHalt(unchanged("a.ts", CODE, symbolAnchor), 1, "unsupported");
      const textInCode = seamOf("s", { text: "compute" }, { kind: "replaceText", lines: ["x"] });
      expectHalt(unchanged("a.ts", CODE, textInCode), 1, "unsupported");
      const outsideKey = seamOf(
        "s",
        { key: "scripts" },
        { kind: "setKey", path: "name", value: "x" },
      );
      expectHalt(unchanged("package.json", PACKAGE_JSON, outsideKey), 1, "unsupported");
    });
  });

  describe("several ops in one file", () => {
    const statement = (id: string, text: string) =>
      seamOf(id, compute, { kind: "insertStatement", text, position: "after" });

    it("halts the whole file when one seam halts", () => {
      const result = unchanged(
        "a.ts",
        CODE,
        statement("good", "log();"),
        seamOf("bad", { symbol: "run" }),
      );
      expect(result.text).toBeUndefined();
      expect(result.results.map((entry) => entry.outcome)).toEqual(["applied", "halted"]);
    });

    it("halts the later seam when edits overlap", () => {
      const replaceCall = (id: string) => seamOf(id, compute, { kind: "replaceNode", with: "x()" });
      const result = unchanged("a.ts", CODE, replaceCall("first"), replaceCall("second"));
      expectHalt(result, 2, "overlaps first", 1);
    });

    it("applies same-offset inserts in registry order", () => {
      const result = unchanged(
        "a.ts",
        CODE,
        statement("one", "one();"),
        statement("two", "two();"),
      );
      expect(result.text).toBe(
        CODE.replace("compute(1, 2);\n", "compute(1, 2);\n  one();\n  two();\n"),
      );
    });

    it("places an insert before a replace at the same offset", () => {
      const statementAnchor = nodeAnchor(
        "run",
        "VariableStatement",
        "const value = compute(1, 2);",
      );
      const result = unchanged(
        "a.ts",
        CODE,
        seamOf("replace", statementAnchor, { kind: "replaceNode", with: "trace();" }),
        seamOf("insert", statementAnchor, {
          kind: "insertStatement",
          text: "hook();",
          position: "before",
        }),
      );
      expect(result.text).toBe(CODE.replace("const value = compute(1, 2);", "hook();\n  trace();"));
    });

    it("writes the BOM as an escape in source", () => {
      expect(
        NodeFS.readFileSync(new URL("./seamReplay.ts", import.meta.url), "utf8"),
      ).not.toContain(BOM);
    });

    it("keeps the BOM", () => {
      const seam = seamOf("s", compute, { kind: "wrapCall", callee: "wrap" });
      const result = replay("a.ts", CODE, BOM + CODE, seam);
      expect(result.text).toBe(BOM + CODE.replace("compute(1, 2)", "wrap(compute(1, 2))"));
    });

    it("is deterministic", () => {
      const seams = [
        statement("one", "one();"),
        seamOf("w", compute, { kind: "wrapCall", callee: "w" }),
      ];
      expect(unchanged("a.ts", CODE, ...seams)).toEqual(unchanged("a.ts", CODE, ...seams));
    });
  });
});

describe("engine gaps", () => {
  it("G2-sorted inserts into sorted dependency keys but appends to unsorted keys", () => {
    const sorted = '{\n  "dependencies": {\n    "a": "1",\n    "c": "1"\n  }\n}\n';
    const sortedSeam = seamOf(
      "sorted",
      { key: "dependencies" },
      { kind: "setKey", path: "dependencies.b", value: "1" },
    );
    expect(unchanged("package.json", sorted, sortedSeam).text).toBe(
      sorted.replace('    "c": "1"', '    "b": "1",\n    "c": "1"'),
    );

    const unsorted = '{\n  "scripts": {\n    "z": "1",\n    "a": "1"\n  }\n}\n';
    const unsortedSeam = seamOf(
      "unsorted",
      { key: "scripts" },
      { kind: "setKey", path: "scripts.m", value: "1" },
    );
    expect(unchanged("package.json", unsorted, unsortedSeam).text).toBe(
      unsorted.replace('    "a": "1"', '    "a": "1",\n    "m": "1"'),
    );

    const singleLine = '{"dependencies":{"a":"1","c":"1"}}\n';
    const singleLineResult = unchanged("package.json", singleLine, sortedSeam);
    expect(singleLineResult.results[0]!.outcome).toBe("applied");
    expect(JSON.parse(singleLineResult.text!)).toEqual({
      dependencies: { a: "1", b: "1", c: "1" },
    });
  });

  it("G2 appends to a single-key parent instead of treating it as sorted", () => {
    const source = '{\n  "dependencies": {\n    "c": "1"\n  }\n}\n';
    const seam = seamOf(
      "s",
      { key: "dependencies" },
      { kind: "setKey", path: "dependencies.b", value: "1" },
    );
    expect(unchanged("package.json", source, seam).text).toBe(
      source.replace('    "c": "1"', '    "c": "1",\n    "b": "1"'),
    );
  });

  it("G2-sorted appends when the next key shares a line", () => {
    const source = '{\n  "dependencies": { "a": "1", "c": "1",\n    "d": "1" }\n}';
    const seam = seamOf(
      "s",
      { key: "dependencies" },
      { kind: "setKey", path: "dependencies.b", value: "1" },
    );
    const result = unchanged("package.json", source, seam);
    expect(result.results[0]!.outcome).toBe("applied");
    expect(result.text).toBe(source.replace('    "d": "1"', '    "d": "1",\n    "b": "1"'));
    expect(JSON.parse(result.text!)).toEqual({
      dependencies: { a: "1", c: "1", d: "1", b: "1" },
    });
  });

  it("G2 follows oxfmt's code-unit dependency order", () => {
    const source =
      '{\n  "dependencies": {\n    "@scope/Z": "1",\n    "B": "1",\n    "a": "1"\n  }\n}\n';
    const seam = seamOf(
      "s",
      { key: "dependencies" },
      { kind: "setKey", path: ["dependencies", "@scope/a"], value: "1" },
    );
    expect(unchanged("package.json", source, seam).text).toBe(
      source.replace('    "B": "1"', '    "@scope/a": "1",\n    "B": "1"'),
    );
  });

  it.each([
    [
      "a default-export call",
      'export default defineConfig({ setupFiles: ["a"] })\n',
      nodeAnchor("$file", "StringLiteral", '"a"'),
      '"a", "b"',
      'export default defineConfig({ setupFiles: ["a", "b"] })\n',
    ],
    [
      "a top-level describe call",
      'describe("x", () => { it("y", () => {}) })\n',
      nodeAnchor("$file", "StringLiteral", '"y"'),
      '"z"',
      'describe("x", () => { it("z", () => {}) })\n',
    ],
  ])("G1 scopes a node anchor to %s", (_name, source, anchor, replacement, expected) => {
    const seam = seamOf("s", anchor, { kind: "replaceNode", with: replacement });
    expect(
      replayIdentity({ path: "a.ts", upstream: source, fork: expected, seams: [seam] }),
    ).toEqual({ _tag: "Identical" });
  });

  it("G3 sets an export subpath through array key segments", () => {
    const source =
      '{\n  "exports": {\n    "./plusplus/tokenEfficiency": {\n      "types": "old"\n    }\n  }\n}\n';
    const expected = source.replace('"types": "old"', '"types": "new",\n      "import": "./x.ts"');
    const seam = seamOf(
      "s",
      { key: "exports" },
      {
        kind: "setKey",
        path: ["exports", "./plusplus/tokenEfficiency"],
        value: { types: "new", import: "./x.ts" },
      },
    );
    expect(unchanged("package.json", source, seam).text).toBe(expected);
  });

  it("G4 applies ordered object-property inserts at one offset", () => {
    const source = "const x = { a: 1 };\n";
    const anchor = nodeAnchor("x", "PropertyAssignment", "a:");
    const insert = (id: string, text: string) =>
      seamOf(id, anchor, { kind: "insertProperty", text, position: "before" });
    const result = unchanged("a.ts", source, insert("first", "...A"), insert("second", "...B"));
    expect(result.text).toBe("const x = { ...A, ...B, a: 1 };\n");
    expect(result.results.map((entry) => entry.outcome)).toEqual(["applied", "applied"]);
  });

  it("G5 replaces an import anchored by a type-only specifier", () => {
    const source = 'import { type A, type B } from "x";\n';
    const expected = 'import { type A, type B, type C } from "x";\n';
    const seam = seamOf(
      "s",
      { import: { from: "x", specifier: "A" } },
      { kind: "replaceNode", with: expected.trimEnd() },
    );
    expect(unchanged("a.ts", source, seam).text).toBe(expected);
  });

  it("G5 prefers a value specifier over a type-only element with the same name", () => {
    const source = 'import { A } from "x";\nimport { type A, type B } from "x";\n';
    const seam = seamOf(
      "s",
      { import: { from: "x", specifier: "A" } },
      { kind: "replaceNode", with: 'import { C } from "x";' },
    );
    expect(unchanged("a.ts", source, seam).text).toBe(
      'import { C } from "x";\nimport { type A, type B } from "x";\n',
    );
  });

  it("G6 writes raw namespace and multiline default imports in registry order", () => {
    const source = 'import { existing } from "x";\n';
    const namespace = 'import * as A from "./a";';
    const multiline = 'import Default, {\n  B,\n  C,\n} from "./b";';
    const result = unchanged(
      "a.ts",
      source,
      seamOf(
        "namespace",
        { import: { from: "x" } },
        { kind: "insertImport", from: "./a", names: ["A"], statement: namespace },
      ),
      seamOf(
        "multiline",
        { import: { from: "x" } },
        {
          kind: "insertImport",
          from: "./b",
          names: ["Default", "B", "C"],
          statement: multiline,
        },
      ),
    );
    expect(result.text).toBe(`${source.trimEnd()}\n${namespace}\n${multiline}\n`);
  });
});

describe("replayIdentity", () => {
  const seam = seamOf("s", compute, { kind: "wrapCall", callee: "wrap" });
  const replayed = CODE.replace("compute(1, 2)", "wrap(compute(1, 2))");

  it("is Identical when the replay equals the fork", () => {
    expect(replayIdentity({ path: "a.ts", upstream: CODE, fork: replayed, seams: [seam] })).toEqual(
      {
        _tag: "Identical",
      },
    );
  });

  it("is Skipped when a seam has no op", () => {
    const result = replayIdentity({
      path: "a.ts",
      upstream: CODE,
      fork: replayed,
      seams: [seam, seamOf("legacy", { symbol: "run" })],
    });
    expect(result._tag).toBe("Skipped");
  });

  it("is Halted when an op halts", () => {
    const lost = seamOf("lost", { text: "absent" }, { kind: "replaceText", lines: ["x"] });
    const result = replayIdentity({
      path: "notes.txt",
      upstream: TEXT_LINES,
      fork: "",
      seams: [lost],
    });
    expect(result._tag).toBe("Halted");
  });

  it("Differs names the first differing line and both sides", () => {
    const fork = `${replayed}extra\n`.replace("return value;", "return other;");
    const result = replayIdentity({ path: "a.ts", upstream: CODE, fork, seams: [seam] });
    expect(result).toEqual({
      _tag: "Differs",
      line: 5,
      fork: "  return other;",
      replayed: "  return value;",
    });
  });
});
