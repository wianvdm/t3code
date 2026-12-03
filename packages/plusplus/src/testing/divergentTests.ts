// Pure matching for the divergent-test skip seam (plusplus/ARCHITECTURE.md, `divergentTests`).
// The vitest setup files call it from a global beforeEach; the run gate is
// scripts/divergent-tests-gate.ts.

const RUN_DIVERGENT_TESTS_ENV = "T3_RUN_DIVERGENT_TESTS";

const TITLE_SEPARATOR = " > ";
const WINDOWS_DRIVE_PATH = /^[a-z]:\//i;

export interface DivergentTestEntry {
  readonly file: string;
  readonly title: string;
}

const shouldRunDivergentTests = (env: Readonly<Record<string, string | undefined>>): boolean =>
  env[RUN_DIVERGENT_TESTS_ENV] === "1";

const normalizePath = (path: string): string => path.replaceAll("\\", "/");

// Drive letters are case-insensitive on Windows, so `C:` and `c:` roots are the same root.
export function toRepoRelativePath(absolutePath: string, repoRoot: string): string {
  const path = normalizePath(absolutePath);
  const root = normalizePath(repoRoot).replace(/\/+$/, "");
  const isWindowsPath = WINDOWS_DRIVE_PATH.test(path);
  const prefix = `${root}/`;
  const isInsideRoot = isWindowsPath
    ? path.toLowerCase().startsWith(prefix.toLowerCase())
    : path.startsWith(prefix);
  return isInsideRoot ? path.slice(prefix.length) : path;
}

export const buildDivergentTestTitle = (
  describeTitles: ReadonlyArray<string>,
  testTitle: string,
): string => [...describeTitles, testTitle].join(TITLE_SEPARATOR);

// A path matches when it equals the entry's file or ends with it at a segment boundary: the
// browser project only sees absolute host paths and cannot know the repo root.
const isSameFile = (path: string, entryFile: string): boolean =>
  path === entryFile || path.endsWith(`/${entryFile}`);

export function isListedDivergentTest(input: {
  readonly list: ReadonlyArray<DivergentTestEntry>;
  readonly filePath: string;
  readonly title: string;
}): boolean {
  const path = normalizePath(input.filePath);
  return input.list.some(
    (entry) => entry.title === input.title && isSameFile(path, normalizePath(entry.file)),
  );
}

export function shouldSkipDivergentTest(input: {
  readonly list: ReadonlyArray<DivergentTestEntry>;
  readonly filePath: string;
  readonly title: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): boolean {
  if (shouldRunDivergentTests(input.env)) return false;
  return isListedDivergentTest(input);
}

export interface TestTaskLike {
  readonly name: string;
  readonly suite?: TestTaskLike | undefined;
  readonly file: TestTaskLike & { readonly filepath: string };
}

// Vitest hangs a top-level test on its file task, so the walk stops there.
export function titleOfTestTask(task: TestTaskLike): string {
  const describeTitles: Array<string> = [];
  for (let suite = task.suite; suite !== undefined && suite !== task.file; suite = suite.suite) {
    describeTitles.unshift(suite.name);
  }
  return buildDivergentTestTitle(describeTitles, task.name);
}
