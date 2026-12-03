import { describe, expect, it } from "vite-plus/test";

import {
  buildDivergentTestTitle,
  isListedDivergentTest,
  shouldSkipDivergentTest,
  titleOfTestTask,
  toRepoRelativePath,
  type TestTaskLike,
} from "./divergentTests.ts";

const list = [
  { file: "apps/server/src/cli/pair.test.ts", title: "pair > prints the hint" },
  { file: "apps/web/src/top.test.ts", title: "runs alone" },
];
const listedInput = {
  list,
  filePath: "apps/server/src/cli/pair.test.ts",
  title: "pair > prints the hint",
};

describe("shouldSkipDivergentTest", () => {
  it("skips a listed test when the run switch is unset", () => {
    expect(shouldSkipDivergentTest({ ...listedInput, env: {} })).toBe(true);
  });

  it("skips a listed test when the run switch is not exactly 1", () => {
    expect(shouldSkipDivergentTest({ ...listedInput, env: { T3_RUN_DIVERGENT_TESTS: "0" } })).toBe(
      true,
    );
    expect(
      shouldSkipDivergentTest({ ...listedInput, env: { T3_RUN_DIVERGENT_TESTS: "true" } }),
    ).toBe(true);
  });

  it("runs a listed test when T3_RUN_DIVERGENT_TESTS=1", () => {
    expect(shouldSkipDivergentTest({ ...listedInput, env: { T3_RUN_DIVERGENT_TESTS: "1" } })).toBe(
      false,
    );
  });

  it("leaves an unlisted test alone", () => {
    expect(shouldSkipDivergentTest({ ...listedInput, title: "pair > other", env: {} })).toBe(false);
    expect(
      shouldSkipDivergentTest({
        ...listedInput,
        filePath: "apps/server/src/other.test.ts",
        env: {},
      }),
    ).toBe(false);
  });

  it("matches a top-level test by its bare title", () => {
    expect(
      shouldSkipDivergentTest({
        list,
        filePath: "apps/web/src/top.test.ts",
        title: "runs alone",
        env: {},
      }),
    ).toBe(true);
  });
});

describe("isListedDivergentTest", () => {
  it("matches an absolute host path by the entry's repo-relative tail", () => {
    expect(
      isListedDivergentTest({
        ...listedInput,
        filePath: String.raw`C:\work\t3code\apps\server\src\cli\pair.test.ts`,
      }),
    ).toBe(true);
  });

  it("does not match a path that only shares a name suffix", () => {
    expect(
      isListedDivergentTest({ ...listedInput, filePath: "apps/server/src/cli/xpair.test.ts" }),
    ).toBe(false);
  });
});

describe("toRepoRelativePath", () => {
  it("turns a Windows absolute path into a repo-relative POSIX path", () => {
    expect(
      toRepoRelativePath(
        String.raw`C:\Users\dev\t3code\apps\server\a.test.ts`,
        "C:\\Users\\dev\\t3code\\",
      ),
    ).toBe("apps/server/a.test.ts");
  });

  it("ignores drive letter case", () => {
    expect(toRepoRelativePath("c:/Users/dev/t3code/apps/a.test.ts", "C:/Users/dev/t3code")).toBe(
      "apps/a.test.ts",
    );
  });

  it("strips a POSIX root", () => {
    expect(toRepoRelativePath("/home/dev/t3code/apps/a.test.ts", "/home/dev/t3code")).toBe(
      "apps/a.test.ts",
    );
  });

  it("keeps a path outside the root", () => {
    expect(toRepoRelativePath("/elsewhere/a.test.ts", "/home/dev/t3code")).toBe(
      "/elsewhere/a.test.ts",
    );
  });
});

describe("test titles", () => {
  const file = { name: "a.test.ts", filepath: "/repo/a.test.ts" } as TestTaskLike["file"];
  const outer = { name: "pair", suite: file, file } satisfies TestTaskLike;
  const inner = { name: "flags", suite: outer, file } satisfies TestTaskLike;

  it("joins nested describe titles and the test title with ' > '", () => {
    expect(buildDivergentTestTitle(["pair", "flags"], "prints the hint")).toBe(
      "pair > flags > prints the hint",
    );
    expect(titleOfTestTask({ name: "prints the hint", suite: inner, file })).toBe(
      "pair > flags > prints the hint",
    );
  });

  it("uses the bare title for a test at the top of a file", () => {
    expect(titleOfTestTask({ name: "runs alone", suite: file, file })).toBe("runs alone");
    expect(titleOfTestTask({ name: "runs alone", file })).toBe("runs alone");
  });
});
