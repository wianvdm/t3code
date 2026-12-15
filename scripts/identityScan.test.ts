// oxlint-disable effecttsgo/node-builtin-import -- fixtures and temp directories are read with fs.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  addedAllowListEntries,
  identityAllowedPaths,
  isIdentityScannedPath,
  renderIdentityHits,
  scanBuiltOutput,
  scanText,
  unallowedIdentityHits,
} from "./identityScan.ts";

const UPSTREAM_FILE = "scripts/upstream-file.ts";
// Split so this file does not need the literal owner on one line.
const OWNER = "pingdotgg";
const TICK = "`";
const upstreamFileContent = [
  "// A file an upstream sync could add that points users at upstream.",
  `export const REPORT_ISSUE_URL = "https://github.com/${OWNER}/t3code/issues/new";`,
  "",
].join("\n");

describe("source scan", () => {
  it("flags a file that inlines the upstream repository URL", () => {
    const hits = unallowedIdentityHits(scanText(UPSTREAM_FILE, upstreamFileContent), []);
    assert.deepStrictEqual(
      hits.map(({ path, line, pattern }) => ({ path, line, pattern })),
      [{ path: UPSTREAM_FILE, line: 2, pattern: "upstream-repository" }],
    );
    assert.include(renderIdentityHits(hits), `${UPSTREAM_FILE}:2:`);
  });

  it("passes an allow-listed path", () => {
    const hits = scanText(UPSTREAM_FILE, upstreamFileContent);
    assert.deepStrictEqual(unallowedIdentityHits(hits, [UPSTREAM_FILE]), []);
  });

  it("flags the git remote form and ignores the fork slug", () => {
    assert.lengthOf(scanText("a.ts", "git@github.com:pingdotgg/t3code.git"), 1);
    assert.lengthOf(scanText("a.ts", "https://github.com/WianVDM/t3code/releases"), 0);
  });

  it("keeps a minified line's hit text short", () => {
    const line = `${"x".repeat(5000)}pingdotgg/t3code${"y".repeat(5000)}`;
    const [hit] = scanText("bundle.js", line);
    assert.isAtMost(hit?.text.length ?? Infinity, 160);
    assert.include(hit?.text ?? "", "pingdotgg/t3code");
  });

  it("scans .astro pages and exempts only the unlistable marketing locale page", () => {
    const localePage = "apps/marketing/src/pages/[...locale]/index.astro";
    const otherPage = "apps/marketing/src/pages/about.astro";
    const content = '<a href="https://github.com/pingdotgg/t3code">repo</a>';
    const allowed = identityAllowedPaths({ identityAllowList: [], files: {} });
    assert.isTrue(isIdentityScannedPath(otherPage));
    assert.deepStrictEqual(
      unallowedIdentityHits(scanText(otherPage, content), allowed).map((hit) => hit.path),
      [otherPage],
    );
    assert.deepStrictEqual(unallowedIdentityHits(scanText(localePage, content), allowed), []);
  });

  it("scans source, Markdown and issue templates only", () => {
    assert.isTrue(isIdentityScannedPath("apps/web/src/a.tsx"));
    assert.isTrue(isIdentityScannedPath("docs/user/faq.md"));
    assert.isTrue(isIdentityScannedPath(".github/ISSUE_TEMPLATE/bug.yml"));
    assert.isTrue(isIdentityScannedPath(".github/ISSUE_TEMPLATE/config.txt"));
    assert.isFalse(isIdentityScannedPath(".repos/effect/README.md"));
    assert.isFalse(isIdentityScannedPath("apps/server/fixtures/thread.ndjson"));
    assert.isFalse(isIdentityScannedPath("bun.lock"));
  });
});

describe("addedAllowListEntries", () => {
  it("reports additions and ignores removals", () => {
    assert.deepStrictEqual(addedAllowListEntries(["a.md", "b.md"], ["b.md", "d.md", "c.md"]), [
      "c.md",
      "d.md",
    ]);
    assert.deepStrictEqual(addedAllowListEntries(["a.md", "b.md"], ["a.md"]), []);
  });
});

describe("built output scan", () => {
  const scan = (directories: ReadonlyArray<string>) =>
    scanBuiltOutput(directories).pipe(Effect.provide(NodeServices.layer));

  const builtDirectory = (files: Record<string, string>) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "identity-scan-"));
        for (const [name, content] of Object.entries(files)) {
          NodeFS.writeFileSync(NodePath.join(directory, name), content);
        }
        return directory;
      }),
      (directory) => Effect.sync(() => NodeFS.rmSync(directory, { recursive: true, force: true })),
    );

  const patternsIn = (files: Record<string, string>) =>
    Effect.gen(function* () {
      const directory = yield* builtDirectory(files);
      const hits = yield* scan([directory]);
      return hits.map((hit) => [NodePath.basename(hit.path), hit.pattern]).sort();
    }).pipe(Effect.scoped);

  it.effect("fails a build that carries the upstream update feed", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* patternsIn({
          "app-update.yml": `provider: github
owner: ${OWNER}
repo: t3code
`,
          "main.js": `const feed = "https://github.com/${OWNER}/t3code/releases.atom";`,
        }),
        [
          ["app-update.yml", "upstream-publish-owner"],
          ["main.js", "upstream-release-feed"],
        ],
      );
    }),
  );

  it.effect("catches a publish owner printed as a backtick literal", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* patternsIn({
          "chunk.js": "const cfg = {" + TICK + "owner" + TICK + ": " + TICK + OWNER + TICK + "};",
          "other.js": "const cfg = {owner:" + TICK + OWNER + TICK + "};",
        }),
        [
          ["chunk.js", "upstream-publish-owner"],
          ["other.js", "upstream-publish-owner"],
        ],
      );
    }),
  );

  it.effect("accepts the GitHub API release lookup the web UI makes", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* patternsIn({
          "web.js":
            "fetch(" +
            TICK +
            "https://api.github.com/repos/" +
            OWNER +
            "/t3code/releases/latest" +
            TICK +
            ");",
        }),
        [],
      );
    }),
  );

  it.effect("accepts a bundle that only links upstream release pages", () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(
        yield* patternsIn({
          "web.js": `const tag = "https://github.com/${OWNER}/t3code/releases/tag/v1"; const repo = "${OWNER}/t3code";`,
          "web.js.map": `${OWNER}/t3code/releases.atom`,
        }),
        [],
      );
    }),
  );

  it.effect("fails closed on a missing directory", () =>
    Effect.gen(function* () {
      const result = yield* scan([NodePath.join(NodeOS.tmpdir(), "identity-scan-missing")]).pipe(
        Effect.flip,
      );
      assert.include(result, "cannot scan");
    }),
  );
});
