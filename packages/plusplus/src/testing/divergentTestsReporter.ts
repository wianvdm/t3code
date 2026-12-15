// oxlint-disable effecttsgo/node-builtin-import -- runs inside the vitest main process, outside any Effect runtime.
// Vitest's JSON report omits errors thrown by a nested describe's beforeAll/afterAll and
// unhandled errors, so the divergent-tests gate (scripts/divergent-tests-gate.ts) reads this
// sidecar instead. It is always written, even when empty, so a missing sidecar means the run died.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const DIVERGENT_ERRORS_FILE_ENV = "T3_DIVERGENT_ERRORS_FILE";

interface ErrorLike {
  readonly message: string;
}

interface SuiteLike {
  readonly name: string;
  readonly fullName: string;
  errors(): ReadonlyArray<ErrorLike>;
}

interface ModuleLike {
  readonly moduleId: string;
  errors(): ReadonlyArray<ErrorLike>;
  readonly children: { allSuites(): Iterable<SuiteLike> };
}

export interface RecordedRunError {
  readonly file?: string;
  readonly suite?: string;
  readonly message: string;
}

const firstLine = (message: string): string =>
  message
    .split("\n")
    .find((line) => line.trim() !== "")
    ?.trim() ?? "(no message)";

function collectRunErrors(
  testModules: ReadonlyArray<ModuleLike>,
  unhandledErrors: ReadonlyArray<ErrorLike>,
): Array<RecordedRunError> {
  const recorded: Array<RecordedRunError> = [];
  for (const module of testModules) {
    for (const error of module.errors()) {
      recorded.push({ file: module.moduleId, message: firstLine(error.message) });
    }
    for (const suite of module.children.allSuites()) {
      for (const error of suite.errors()) {
        recorded.push({
          file: module.moduleId,
          suite: suite.fullName,
          message: firstLine(error.message),
        });
      }
    }
  }
  for (const error of unhandledErrors) recorded.push({ message: firstLine(error.message) });
  return recorded;
}

/** @public */
export default class DivergentTestsReporter {
  onTestRunEnd(
    testModules: ReadonlyArray<ModuleLike>,
    unhandledErrors: ReadonlyArray<ErrorLike>,
  ): void {
    const target = process.env[DIVERGENT_ERRORS_FILE_ENV];
    if (target === undefined) return;
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(
      target,
      JSON.stringify({ errors: collectRunErrors(testModules, unhandledErrors) }),
    );
  }
}
